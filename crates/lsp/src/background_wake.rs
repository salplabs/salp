//! Coalesced worker notifications for hosts that drive deferred analysis.
use std::sync::{Arc, Mutex};
use std::task::{Poll, Waker};

#[derive(Debug, Default)]
struct State {
    epoch: u64,
    wakers: Vec<Option<Waker>>,
}

/// One event can wake every subscriber. An epoch change also survives the gap
/// between polling analysis and registering the task that will wait for it.
#[derive(Debug, Clone, Default)]
pub struct BackgroundWake(Arc<Mutex<State>>);

impl BackgroundWake {
    /// Worker results, progress and changes to scheduler deadlines all invalidate
    /// the host's previous decision about how long it may sleep.
    pub fn notify(&self) {
        let wakers = {
            let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
            state.epoch = state.epoch.wrapping_add(1);
            std::mem::take(&mut state.wakers)
        };
        for waker in wakers.into_iter().flatten() {
            waker.wake();
        }
    }

    /// Subscribe before polling analysis so completions during that turn survive.
    pub fn subscribe(&self) -> WakeCursor {
        WakeCursor {
            state: self.0.clone(),
            seen: self.0.lock().unwrap_or_else(|e| e.into_inner()).epoch,
            registration: None,
        }
    }
}

/// One consumer's position in the notification stream.
#[derive(Debug)]
pub struct WakeCursor {
    state: Arc<Mutex<State>>,
    seen: u64,
    registration: Option<usize>,
}

impl WakeCursor {
    pub fn poll(&mut self, waker: &Waker) -> Poll<()> {
        // Check and subscribe under the same lock. A concurrent notify either
        // changes the epoch first or takes this registration and wakes it.
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if self.seen != state.epoch {
            self.seen = state.epoch;
            self.registration = None;
            return Poll::Ready(());
        }
        let slot = *self.registration.get_or_insert_with(|| {
            state
                .wakers
                .iter()
                .position(Option::is_none)
                .unwrap_or_else(|| {
                    state.wakers.push(None);
                    state.wakers.len() - 1
                })
        });
        if !state.wakers[slot]
            .as_ref()
            .is_some_and(|old| old.will_wake(waker))
        {
            let replaced = state.wakers[slot].replace(waker.clone());
            drop(state);
            drop(replaced);
        }
        Poll::Pending
    }

    pub async fn wait(&mut self) {
        futures_util::future::poll_fn(|cx| self.poll(cx.waker())).await
    }
}

impl Drop for WakeCursor {
    fn drop(&mut self) {
        let Some(slot) = self.registration else {
            return;
        };
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        // Notify already detached the entire previous generation, so even a
        // new cursor using the same slot must be left alone.
        if self.seen == state.epoch {
            let removed = state.wakers[slot].take();
            drop(state);
            drop(removed);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::task::Wake;

    #[derive(Default)]
    struct Counter(AtomicUsize);
    impl Wake for Counter {
        fn wake(self: Arc<Self>) {
            self.0.fetch_add(1, Ordering::Relaxed);
        }
    }

    #[test]
    fn completion_before_and_after_registration_is_observed() {
        let signal = BackgroundWake::default();
        let mut cursor = signal.subscribe();
        signal.notify();
        let counter = Arc::new(Counter::default());
        let waker = Waker::from(counter.clone());
        assert!(cursor.poll(&waker).is_ready());
        assert!(cursor.poll(&waker).is_pending());
        let worker = signal.clone();
        std::thread::spawn(move || worker.notify()).join().unwrap();
        assert_eq!(counter.0.load(Ordering::Relaxed), 1);
        assert!(cursor.poll(&waker).is_ready());
        assert!(cursor.poll(&waker).is_pending());
    }

    #[test]
    fn cancelled_and_replaced_waiters_release_their_tasks() {
        let signal = BackgroundWake::default();
        let old = Arc::new(Counter::default());
        let current = Arc::new(Counter::default());
        for _ in 0..1000 {
            let mut cursor = signal.subscribe();
            assert!(cursor.poll(&Waker::from(old.clone())).is_pending());
            assert!(cursor.poll(&Waker::from(current.clone())).is_pending());
            assert_eq!(Arc::strong_count(&old), 1);
        }
        assert_eq!(Arc::strong_count(&current), 1);
        assert_eq!(signal.0.lock().unwrap().wakers.len(), 1);
        signal.notify();
        assert_eq!(current.0.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn dropping_a_notified_cursor_cannot_remove_a_reused_slot() {
        let signal = BackgroundWake::default();
        let mut first = signal.subscribe();
        let counter = Arc::new(Counter::default());
        let waker = Waker::from(counter.clone());
        assert!(first.poll(&waker).is_pending());
        signal.notify();
        let mut second = signal.subscribe();
        assert!(second.poll(&waker).is_pending());
        drop(first);
        for _ in 0..1000 {
            signal.notify();
        }
        assert_eq!(counter.0.load(Ordering::Relaxed), 2);
        assert!(second.poll(&waker).is_ready());
        assert!(second.poll(&waker).is_pending());
    }

    #[test]
    fn registration_racing_notification_always_observes_the_event() {
        let signal = BackgroundWake::default();
        let barrier = Arc::new(std::sync::Barrier::new(2));
        let worker = {
            let signal = signal.clone();
            let barrier = barrier.clone();
            std::thread::spawn(move || {
                for _ in 0..100 {
                    barrier.wait();
                    signal.notify();
                    barrier.wait();
                }
            })
        };
        for _ in 0..100 {
            let mut cursor = signal.subscribe();
            let counter = Arc::new(Counter::default());
            let waker = Waker::from(counter.clone());
            barrier.wait();
            let pending = cursor.poll(&waker).is_pending();
            barrier.wait();
            assert_eq!(counter.0.load(Ordering::Relaxed), usize::from(pending));
            assert_eq!(cursor.poll(&waker).is_ready(), pending);
        }
        worker.join().unwrap();
    }

    #[test]
    fn every_consumer_observes_each_notification() {
        let signal = BackgroundWake::default();
        let (mut first, mut second) = (signal.subscribe(), signal.subscribe());
        let counters = [Arc::new(Counter::default()), Arc::new(Counter::default())];
        let wakers = counters.clone().map(Waker::from);
        assert!(first.poll(&wakers[0]).is_pending());
        assert!(second.poll(&wakers[1]).is_pending());
        signal.notify();
        assert!(counters.iter().all(|c| c.0.load(Ordering::Relaxed) == 1));
        assert!(first.poll(&wakers[0]).is_ready());
        assert!(second.poll(&wakers[1]).is_ready());
    }
}

/// How long to sleep for a deadline `wait` away so the wake lands on it.
///
/// Timed waits wake late: macOS defers a wake by half the wait, at most
/// 10 ms, so a 40 ms debounce would deliver at 50 ms. Sleeping for this
/// shortened slice puts that slack back inside the wait; a host that wakes
/// early simply sleeps the short remainder again.
pub fn timer_slice(wait: std::time::Duration) -> std::time::Duration {
    const MAX_SLACK: std::time::Duration = std::time::Duration::from_millis(10);
    wait - (wait / 3).min(MAX_SLACK)
}

#[cfg(test)]
mod timer_slice_tests {
    use super::timer_slice;
    use std::time::Duration;

    #[test]
    fn slices_leave_room_for_late_wakes() {
        let ms = Duration::from_millis;
        assert_eq!(timer_slice(Duration::ZERO), Duration::ZERO);
        assert_eq!(timer_slice(ms(15)), ms(10));
        assert_eq!(timer_slice(ms(40)), ms(30));
        assert_eq!(timer_slice(ms(250)), ms(240));
    }
}
