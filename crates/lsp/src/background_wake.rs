//! Coalesced worker notifications for hosts that drive deferred analysis.
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Poll, Waker};

#[derive(Debug, Default)]
struct State {
    epoch: AtomicU64,
    wakers: Mutex<Vec<Waker>>,
}

/// Worker completions bump an epoch that every [`WakeCursor`] compares with
/// the last one it observed, so a notification survives the gap between
/// polling analysis and waiting for workers, and any number of consumers
/// each see it.
#[derive(Debug, Clone, Default)]
pub struct BackgroundWake(Arc<State>);

impl BackgroundWake {
    #[cfg(any(test, not(target_arch = "wasm32")))]
    pub(crate) fn notify(&self) {
        self.0.epoch.fetch_add(1, Ordering::AcqRel);
        let wakers = std::mem::take(&mut *self.0.wakers.lock().unwrap_or_else(|e| e.into_inner()));
        for waker in wakers {
            waker.wake();
        }
    }

    /// Observe notifications from now on. Subscribe before polling analysis
    /// so completions during that turn are not lost.
    pub fn subscribe(&self) -> WakeCursor {
        WakeCursor {
            state: self.0.clone(),
            seen: self.0.epoch.load(Ordering::Acquire),
        }
    }
}

/// One consumer's position in the notification stream.
#[derive(Debug)]
pub struct WakeCursor {
    state: Arc<State>,
    seen: u64,
}

impl WakeCursor {
    fn advance(&mut self) -> bool {
        let epoch = self.state.epoch.load(Ordering::Acquire);
        std::mem::replace(&mut self.seen, epoch) != epoch
    }

    pub fn poll(&mut self, waker: &Waker) -> Poll<()> {
        if self.advance() {
            return Poll::Ready(());
        }
        {
            let mut wakers = self.state.wakers.lock().unwrap_or_else(|e| e.into_inner());
            if !wakers.iter().any(|queued| queued.will_wake(waker)) {
                wakers.push(waker.clone());
            }
        }
        // A notification between the check and the registration found no waker.
        if self.advance() {
            Poll::Ready(())
        } else {
            Poll::Pending
        }
    }

    pub async fn wait(&mut self) {
        futures_util::future::poll_fn(|cx| self.poll(cx.waker())).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;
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
