//! Shared typed ownership for search, build, language, debugger, world and structure
//! sessions. Reservations consume capacity before initialization; leases travel in
//! admitted jobs; one close barrier rejects new work and drains existing leases.
//! Domains keep their queues, cancellation and I/O. Async close finalizers and
//! accepted publication run in `runtime::owned`, independently of reply awaiters.
//! No global map lock is held during domain work or value destruction.

use std::borrow::Borrow;
use std::collections::HashMap;
use std::hash::Hash;
use std::ops::Deref;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, Weak};

use futures_channel::oneshot;
use salp_protocol::{ErrorCode, HostError};

type Entries<K, V> = Mutex<HashMap<K, Arc<Slot<K, V>>>>;
#[cfg(all(feature = "lint", feature = "language"))]
type Leases<K, V> = Vec<(K, Lease<K, V>)>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RegistryError {
    Capacity,
    Occupied,
    Closed,
    Poisoned,
}
impl From<RegistryError> for HostError {
    fn from(error: RegistryError) -> Self {
        let (code, message) = match error {
            RegistryError::Capacity => (ErrorCode::InvalidInput, "session limit reached"),
            RegistryError::Occupied => (ErrorCode::InvalidInput, "session ID is already reserved"),
            RegistryError::Closed => (ErrorCode::Closed, "session closed during initialization"),
            RegistryError::Poisoned => (ErrorCode::Internal, "session registry lock poisoned"),
        };
        HostError::new(code, message)
    }
}

pub(crate) struct SessionRegistry<K: Clone + Eq + Hash, V> {
    entries: Arc<Entries<K, V>>,
    limit: usize,
}
impl<K: Clone + Eq + Hash, V> Default for SessionRegistry<K, V> {
    fn default() -> Self {
        Self::new(usize::MAX)
    }
}
impl<K: Clone + Eq + Hash, V> SessionRegistry<K, V> {
    pub(crate) fn new(limit: usize) -> Self {
        Self {
            entries: Arc::default(),
            limit,
        }
    }

    /// Reserve capacity before starting effects. Dropping a failed open rolls back.
    pub(crate) fn reserve(&self, key: K) -> Result<Reservation<K, V>, RegistryError> {
        let mut entries = self.entries.lock().map_err(|_| RegistryError::Poisoned)?;
        if entries.contains_key(&key) {
            return Err(RegistryError::Occupied);
        }
        if entries.len() >= self.limit {
            return Err(RegistryError::Capacity);
        }
        let slot = Arc::new(Slot {
            key: key.clone(),
            entries: Arc::downgrade(&self.entries),
            value: OnceLock::new(),
            admission: Mutex::new(Admission {
                phase: Phase::Opening,
                active: 1,
                finalizer: false,
                result: None,
                drained: Vec::new(),
                closed: Vec::new(),
            }),
        });
        entries.insert(key, Arc::clone(&slot));
        Ok(Reservation {
            slot,
            published: false,
        })
    }

    pub(crate) fn lease<Q: Eq + Hash + ?Sized>(
        &self,
        key: &Q,
    ) -> Result<Option<Lease<K, V>>, RegistryError>
    where
        K: Borrow<Q>,
    {
        let slot = self
            .entries
            .lock()
            .map_err(|_| RegistryError::Poisoned)?
            .get(key)
            .cloned();
        Ok(slot.and_then(|slot| {
            let mut admission = slot.state();
            if !admission.phase.admits_leases() {
                return None;
            }
            admission.active += 1;
            drop(admission);
            Some(Lease { slot })
        }))
    }

    #[cfg(any(
        all(feature = "lint", feature = "language"),
        all(feature = "debugger", not(target_arch = "wasm32"))
    ))]
    pub(crate) fn keys(&self) -> Result<Vec<K>, RegistryError> {
        let entries = self.entries.lock().map_err(|_| RegistryError::Poisoned)?;
        Ok(entries.keys().cloned().collect())
    }

    #[cfg(all(feature = "lint", feature = "language"))]
    pub(crate) fn leases(&self) -> Result<Leases<K, V>, RegistryError> {
        let mut leases = Vec::new();
        for key in self.keys()? {
            if let Some(lease) = self.lease(&key)? {
                leases.push((key, lease));
            }
        }
        Ok(leases)
    }

    /// The first caller finalizes; repeated closes join the same completion.
    pub(crate) fn begin_close<Q: Eq + Hash + ?Sized>(
        &self,
        key: &Q,
    ) -> Result<Option<CloseBarrier<K, V>>, RegistryError>
    where
        K: Borrow<Q>,
    {
        let slot = self
            .entries
            .lock()
            .map_err(|_| RegistryError::Poisoned)?
            .get(key)
            .cloned();
        Ok(slot.and_then(|slot| {
            let mut admission = slot.state();
            let (phase, leader) = admission.phase.begin_close()?;
            admission.phase = phase;
            if leader {
                admission.finalizer = true;
            }
            drop(admission);
            Some(CloseBarrier { slot, leader })
        }))
    }

    /// Every session that isn't closed, also while it opens or closes.
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn ids(&self) -> Vec<K> {
        let entries = self.entries.lock();
        let entries = entries.unwrap_or_else(|error| error.into_inner());
        entries.keys().cloned().collect()
    }
}
impl<K: Clone + Eq + Hash, V> Drop for SessionRegistry<K, V> {
    fn drop(&mut self) {
        let entries = std::mem::take(
            &mut *self
                .entries
                .lock()
                .unwrap_or_else(|error| error.into_inner()),
        );
        // Values can own worker joins or callbacks. Never drop them under the map lock.
        for slot in entries.into_values() {
            {
                let mut state = slot.state();
                // Only the first closer becomes leader; drop must not steal an
                // in-flight finalizer by clearing `finalizer` on a follower.
                if let Some((phase, true)) = state.phase.begin_close() {
                    state.phase = phase;
                    state.finalizer = false;
                }
            }
            slot.progress();
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    Opening,
    Open,
    Closing,
    Closed,
}

impl Phase {
    /// Reservation finished initializing; admit leases.
    fn publish(self) -> Result<Self, RegistryError> {
        match self {
            Self::Opening => Ok(Self::Open),
            _ => Err(RegistryError::Closed),
        }
    }

    /// Failed open rolls into closing so capacity is released.
    fn abort_open(self) -> Self {
        match self {
            Self::Opening => Self::Closing,
            other => other,
        }
    }

    /// First closer is the leader; later closers join the same barrier.
    /// Returns `None` when already closed.
    fn begin_close(self) -> Option<(Self, bool)> {
        match self {
            Self::Closed => None,
            Self::Closing => Some((Self::Closing, false)),
            Self::Opening | Self::Open => Some((Self::Closing, true)),
        }
    }

    /// Active work drained and finalizer released; remove the slot.
    fn finish_close(self) -> Self {
        Self::Closed
    }

    fn admits_leases(self) -> bool {
        self == Self::Open
    }
}

struct Admission {
    phase: Phase,
    active: usize,
    finalizer: bool,
    result: Option<Result<(), HostError>>,
    drained: Vec<oneshot::Sender<()>>,
    closed: Vec<oneshot::Sender<()>>,
}
struct Slot<K: Clone + Eq + Hash, V> {
    key: K,
    entries: Weak<Entries<K, V>>,
    value: OnceLock<V>,
    admission: Mutex<Admission>,
}
impl<K: Clone + Eq + Hash, V> Slot<K, V> {
    fn state(&self) -> MutexGuard<'_, Admission> {
        self.admission
            .lock()
            .unwrap_or_else(|error| error.into_inner())
    }
    fn release(&self) {
        self.state().active -= 1;
        self.progress();
    }
    fn progress(&self) {
        let (drained, closed, remove) = {
            let mut state = self.state();
            if state.active != 0 {
                return;
            }
            let drained = std::mem::take(&mut state.drained);
            let remove = state.phase == Phase::Closing && !state.finalizer;
            let closed = if remove {
                state.phase = state.phase.finish_close();
                std::mem::take(&mut state.closed)
            } else {
                Vec::new()
            };
            (drained, closed, remove)
        };
        if remove {
            let removed = self.entries.upgrade().and_then(|entries| {
                let mut entries = entries.lock().unwrap_or_else(|error| error.into_inner());
                if entries
                    .get(&self.key)
                    .is_some_and(|slot| std::ptr::eq(slot.as_ref(), self))
                {
                    entries.remove(&self.key)
                } else {
                    None
                }
            });
            drop(removed);
        }
        for waiter in drained.into_iter().chain(closed) {
            let _ = waiter.send(());
        }
    }
    async fn wait(&self, closing: bool) {
        let receiver = {
            let mut state = self.state();
            if if closing {
                state.phase == Phase::Closed
            } else {
                state.active == 0
            } {
                return;
            }
            let (send, receive) = oneshot::channel();
            if closing {
                state.closed.push(send);
            } else {
                state.drained.push(send);
            }
            receive
        };
        let _ = receiver.await;
    }
}

pub(crate) struct Reservation<K: Clone + Eq + Hash, V> {
    slot: Arc<Slot<K, V>>,
    published: bool,
}
impl<K: Clone + Eq + Hash, V> Reservation<K, V> {
    pub(crate) fn publish(mut self, value: V) -> Result<(), RegistryError> {
        let mut state = self.slot.state();
        let next = state.phase.publish()?;
        let initialized = self.slot.value.set(value).is_ok();
        assert!(initialized, "reserved session initialized once");
        state.phase = next;
        self.published = true;
        Ok(())
    }
}
impl<K: Clone + Eq + Hash, V> Drop for Reservation<K, V> {
    fn drop(&mut self) {
        if !self.published {
            let mut state = self.slot.state();
            state.phase = state.phase.abort_open();
        }
        self.slot.release();
    }
}

/// Carry this guard inside a queued job, through publication, not in its awaiter.
pub(crate) struct Lease<K: Clone + Eq + Hash, V> {
    slot: Arc<Slot<K, V>>,
}
impl<K: Clone + Eq + Hash, V> Deref for Lease<K, V> {
    type Target = V;
    fn deref(&self) -> &V {
        self.slot
            .value
            .get()
            .expect("only initialized sessions admit work")
    }
}
impl<K: Clone + Eq + Hash, V> Drop for Lease<K, V> {
    fn drop(&mut self) {
        self.slot.release();
    }
}

pub(crate) struct CloseBarrier<K: Clone + Eq + Hash, V> {
    slot: Arc<Slot<K, V>>,
    leader: bool,
}
impl<K: Clone + Eq + Hash, V> CloseBarrier<K, V> {
    pub(crate) fn is_leader(&self) -> bool {
        self.leader
    }
    pub(crate) fn value(&self) -> Option<&V> {
        self.slot.value.get()
    }
    /// Leaders drain accepted operations, then perform their domain's cleanup.
    pub(crate) async fn drained(&self) {
        self.slot.wait(false).await;
    }
    /// Followers wait until accepted work and the leader's cleanup both finish.
    pub(crate) async fn wait(&self) -> Result<(), HostError> {
        self.slot.wait(true).await;
        self.slot.state().result.clone().unwrap_or(Ok(()))
    }
    pub(crate) async fn finish(mut self, result: Result<(), HostError>) -> Result<(), HostError> {
        assert!(self.leader, "only the first close finalizes a session");
        self.drained().await;
        self.finalize(result.clone());
        result
    }
    fn finalize(&mut self, result: Result<(), HostError>) {
        {
            let mut state = self.slot.state();
            state.result = Some(result);
            state.finalizer = false;
        }
        self.leader = false;
        self.slot.progress();
    }
}
impl<K: Clone + Eq + Hash, V> Drop for CloseBarrier<K, V> {
    fn drop(&mut self) {
        // A cancelled close still refuses admissions and waits for accepted jobs.
        if self.leader {
            self.finalize(Ok(()));
        }
    }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests {
    use super::*;
    use futures_util::FutureExt;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    #[test]
    fn reservations_count_against_capacity_and_drop_rolls_back_failed_open() {
        let registry = SessionRegistry::<String, usize>::new(1);
        let pending = registry.reserve("pending".into()).unwrap();
        assert!(matches!(
            registry.reserve("second".into()),
            Err(RegistryError::Capacity)
        ));
        assert!(registry.lease("pending").unwrap().is_none());
        drop(pending);
        registry
            .reserve("second".into())
            .unwrap()
            .publish(7)
            .unwrap();
        assert_eq!(**registry.lease("second").unwrap().as_ref().unwrap(), 7);
    }

    #[test]
    fn concurrent_open_reservations_cannot_exceed_capacity() {
        let registry = Arc::new(SessionRegistry::<usize, ()>::new(1));
        let gate = Arc::new(std::sync::Barrier::new(9));
        let accepted = AtomicUsize::new(0);
        std::thread::scope(|scope| {
            for id in 0..8 {
                let registry = Arc::clone(&registry);
                let gate = Arc::clone(&gate);
                let accepted = &accepted;
                scope.spawn(move || {
                    let reservation = registry.reserve(id);
                    if reservation.is_ok() {
                        accepted.fetch_add(1, Ordering::Relaxed);
                    }
                    gate.wait();
                    drop(reservation);
                });
            }
            gate.wait();
        });
        assert_eq!(accepted.load(Ordering::Relaxed), 1);
    }

    #[tokio::test]
    async fn close_during_open_rejects_late_publication_and_releases_capacity() {
        let registry = SessionRegistry::<String, usize>::new(1);
        let pending = registry.reserve("id".into()).unwrap();
        let closing = registry.begin_close("id").unwrap().unwrap();
        let repeated = registry.begin_close("id").unwrap().unwrap();
        assert!(closing.is_leader());
        assert!(!repeated.is_leader());
        assert!(closing.value().is_none());
        assert!(closing.drained().now_or_never().is_none());
        assert_eq!(pending.publish(4), Err(RegistryError::Closed));
        closing.finish(Ok(())).await.unwrap();
        repeated.wait().await.unwrap();
        registry.reserve("id".into()).unwrap().publish(9).unwrap();
        // Dropping an old follower cannot remove a replacement with the same ID.
        drop(repeated);
        assert_eq!(**registry.lease("id").unwrap().as_ref().unwrap(), 9);
    }

    #[tokio::test]
    async fn close_denies_new_work_and_all_callers_wait_for_admitted_work() {
        let registry = SessionRegistry::<String, usize>::new(1);
        registry.reserve("id".into()).unwrap().publish(7).unwrap();
        let first = registry.lease("id").unwrap().unwrap();
        let second = registry.lease("id").unwrap().unwrap();
        let closing = registry.begin_close("id").unwrap().unwrap();
        let repeated = registry.begin_close("id").unwrap().unwrap();
        assert!(registry.lease("id").unwrap().is_none());
        assert!(matches!(
            registry.reserve("replacement".into()),
            Err(RegistryError::Capacity)
        ));
        let finishing = closing.finish(Ok(()));
        tokio::pin!(finishing);
        assert!(finishing.as_mut().now_or_never().is_none());
        assert!(repeated.wait().now_or_never().is_none());
        drop(first);
        assert!(finishing.as_mut().now_or_never().is_none());
        drop(second);
        tokio::time::timeout(Duration::from_secs(2), finishing)
            .await
            .unwrap()
            .unwrap();
        repeated.wait().await.unwrap();
        assert!(registry.begin_close("id").unwrap().is_none());
    }

    #[tokio::test]
    async fn followers_wait_for_cleanup_and_receive_the_same_typed_failure() {
        let registry = SessionRegistry::<String, ()>::default();
        registry.reserve("id".into()).unwrap().publish(()).unwrap();
        let closing = registry.begin_close("id").unwrap().unwrap();
        let repeated = registry.begin_close("id").unwrap().unwrap();
        closing.drained().await;
        assert!(repeated.wait().now_or_never().is_none());
        let failure = HostError::new(ErrorCode::RollbackFailed, "repair requires retry");
        assert_eq!(
            closing.finish(Err(failure.clone())).await.unwrap_err().code,
            failure.code
        );
        let observed = repeated.wait().await.unwrap_err();
        assert_eq!(observed.code, failure.code);
        assert_eq!(observed.message, failure.message);
    }

    #[tokio::test]
    async fn accepted_publication_retains_lease_inside_owned_job_after_awaiter_drops() {
        let registry = SessionRegistry::<String, Arc<AtomicUsize>>::default();
        let saved = Arc::new(AtomicUsize::new(0));
        registry
            .reserve("id".into())
            .unwrap()
            .publish(Arc::clone(&saved))
            .unwrap();
        let lease = registry.lease("id").unwrap().unwrap();
        let (release, held) = oneshot::channel::<()>();
        let job = tokio::spawn(async move {
            let _ = held.await;
            lease.store(42, Ordering::Release);
        });
        let awaiter = tokio::spawn(async move {
            let _ = job.await;
        });
        awaiter.abort();
        let closing = registry.begin_close("id").unwrap().unwrap();
        assert!(closing.drained().now_or_never().is_none());
        release.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(2), closing.finish(Ok(())))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(saved.load(Ordering::Acquire), 42);
    }

    #[tokio::test]
    async fn dropping_close_awaiter_still_drains_work_for_a_repeated_close() {
        let registry = SessionRegistry::<String, ()>::new(1);
        registry.reserve("id".into()).unwrap().publish(()).unwrap();
        let operation = registry.lease("id").unwrap().unwrap();
        let closing = registry.begin_close("id").unwrap().unwrap();
        let repeated = registry.begin_close("id").unwrap().unwrap();
        drop(closing);
        assert!(repeated.wait().now_or_never().is_none());
        assert!(registry.lease("id").unwrap().is_none());
        drop(operation);
        repeated.wait().await.unwrap();
        registry.reserve("new".into()).unwrap().publish(()).unwrap();
    }

    #[tokio::test]
    async fn owner_drop_rejects_open_but_keeps_accepted_work_and_existing_finalizer_alive() {
        let registry = SessionRegistry::<String, Arc<AtomicUsize>>::default();
        let pending = registry.reserve("pending".into()).unwrap();
        let saved = Arc::new(AtomicUsize::new(0));
        registry
            .reserve("id".into())
            .unwrap()
            .publish(Arc::clone(&saved))
            .unwrap();
        let operation = registry.lease("id").unwrap().unwrap();
        let closing = registry.begin_close("id").unwrap().unwrap();
        let repeated = registry.begin_close("id").unwrap().unwrap();
        drop(registry);
        assert_eq!(
            pending.publish(Arc::clone(&saved)),
            Err(RegistryError::Closed)
        );
        operation.store(8, Ordering::Release);
        drop(operation);
        assert!(repeated.wait().now_or_never().is_none());
        closing.finish(Ok(())).await.unwrap();
        repeated.wait().await.unwrap();
        assert_eq!(saved.load(Ordering::Acquire), 8);
    }

    #[test]
    fn unrelated_session_access_never_waits_on_a_domain_value_lock() {
        let registry = SessionRegistry::<usize, Mutex<usize>>::default();
        registry.reserve(1).unwrap().publish(Mutex::new(1)).unwrap();
        registry.reserve(2).unwrap().publish(Mutex::new(2)).unwrap();
        let first = registry.lease(&1).unwrap().unwrap();
        let _guard = first.lock().unwrap();
        assert_eq!(*registry.lease(&2).unwrap().unwrap().lock().unwrap(), 2);
    }

    #[tokio::test]
    async fn last_domain_value_drop_runs_outside_global_map_lock() {
        struct Probe(Option<Box<dyn FnOnce()>>);
        impl Drop for Probe {
            fn drop(&mut self) {
                self.0.take().unwrap()();
            }
        }
        let registry = SessionRegistry::<usize, Probe>::default();
        let entries = Arc::downgrade(&registry.entries);
        let observed = Arc::new(AtomicUsize::new(0));
        let value = Arc::clone(&observed);
        registry
            .reserve(1)
            .unwrap()
            .publish(Probe(Some(Box::new(move || {
                if entries.upgrade().unwrap().try_lock().is_ok() {
                    value.store(1, Ordering::Release);
                }
            }))))
            .unwrap();
        registry
            .begin_close(&1)
            .unwrap()
            .unwrap()
            .finish(Ok(()))
            .await
            .unwrap();
        assert_eq!(observed.load(Ordering::Acquire), 1);
    }

    #[tokio::test]
    async fn local_browser_values_need_no_send_or_sync_bound() {
        let registry = SessionRegistry::<usize, std::rc::Rc<std::cell::Cell<usize>>>::default();
        registry
            .reserve(1)
            .unwrap()
            .publish(std::rc::Rc::new(std::cell::Cell::new(2)))
            .unwrap();
        {
            let operation = registry.lease(&1).unwrap().unwrap();
            operation.set(3);
        }
        let closing = registry.begin_close(&1).unwrap().unwrap();
        assert_eq!(closing.value().unwrap().get(), 3);
        closing.finish(Ok(())).await.unwrap();
    }

    #[test]
    fn poisoned_registry_reports_canonical_internal_error() {
        let registry = SessionRegistry::<usize, ()>::default();
        let entries = Arc::clone(&registry.entries);
        let _ = std::thread::spawn(move || {
            let _guard = entries.lock().unwrap();
            panic!("poison fixture");
        })
        .join();
        let failure: HostError = registry.reserve(1).err().unwrap().into();
        assert_eq!(failure.code, ErrorCode::Internal);
    }
}
