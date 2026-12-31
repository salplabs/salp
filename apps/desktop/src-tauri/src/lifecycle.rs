use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

/// Native close requests must pass through the frontend's save/discard guard.
/// Before the frontend registers its listener there can be no editor state.
#[derive(Default)]
pub struct CloseGuard {
    ready: AtomicBool,
    pending: AtomicBool,
    approved: AtomicBool,
    /// The pending request quits the app rather than only closing its window.
    quitting: AtomicBool,
}

impl CloseGuard {
    pub fn set_ready(&self, ready: bool) {
        self.ready.store(ready, Ordering::SeqCst);
    }

    pub fn should_guard(&self) -> bool {
        self.ready.load(Ordering::SeqCst) && !self.approved.load(Ordering::SeqCst)
    }

    /// Start a confirmation unless one is pending. A quit joining a pending window
    /// close upgrades it, so the confirmed answer still quits.
    pub fn begin_request(&self, quit: bool) -> bool {
        let first = !self.pending.swap(true, Ordering::SeqCst);
        if first || quit {
            self.quitting.store(quit, Ordering::SeqCst);
        }
        first
    }

    /// Resolve the pending confirmation; returns whether it was a quit.
    pub fn resolve(&self, allow_exit: bool) -> bool {
        let quit = self.quitting.swap(false, Ordering::SeqCst);
        // Approval only outlives the request when the app is about to exit.
        self.approved.store(allow_exit && quit, Ordering::SeqCst);
        self.pending.store(false, Ordering::SeqCst);
        quit
    }

    /// Approve (or withdraw approval of) an exit the host starts itself, like an update restart.
    pub fn allow_exit(&self, allowed: bool) {
        self.approved.store(allowed, Ordering::SeqCst);
        self.pending.store(false, Ordering::SeqCst);
        self.quitting.store(false, Ordering::SeqCst);
    }

    /// The window that registered this guard is gone; the next one registers anew.
    #[cfg(any(target_os = "macos", test))]
    pub fn reset(&self) {
        self.ready.store(false, Ordering::SeqCst);
        self.pending.store(false, Ordering::SeqCst);
        self.approved.store(false, Ordering::SeqCst);
        self.quitting.store(false, Ordering::SeqCst);
    }
}

/// Teardown that outlives the window: the app closes at once while a running
/// dedicated server saves its world, and the process exits when that is done.
#[derive(Default)]
pub struct BackgroundShutdown {
    started: AtomicBool,
    finished: AtomicBool,
}

impl BackgroundShutdown {
    /// `true` for the one caller that must perform the teardown.
    pub fn begin(&self) -> bool {
        !self.started.swap(true, Ordering::SeqCst)
    }

    pub fn finish(&self) {
        self.finished.store(true, Ordering::SeqCst);
    }

    pub fn in_progress(&self) -> bool {
        self.started.load(Ordering::SeqCst) && !self.finished.load(Ordering::SeqCst)
    }

    pub fn wait(&self) {
        while self.in_progress() {
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{BackgroundShutdown, CloseGuard};

    #[test]
    fn background_shutdown_runs_once_and_can_be_awaited() {
        let shutdown = BackgroundShutdown::default();
        assert!(!shutdown.in_progress());
        assert!(shutdown.begin());
        assert!(!shutdown.begin());
        assert!(shutdown.in_progress());
        shutdown.finish();
        assert!(!shutdown.in_progress());
        shutdown.wait();
    }

    #[test]
    fn guards_ready_windows_and_coalesces_repeated_close_requests() {
        let guard = CloseGuard::default();
        assert!(!guard.should_guard());
        guard.set_ready(true);
        assert!(guard.should_guard());
        assert!(guard.begin_request(true));
        assert!(!guard.begin_request(true));
        assert!(guard.resolve(false));
        assert!(guard.should_guard());
        assert!(guard.begin_request(true));
        assert!(guard.resolve(true));
        assert!(!guard.should_guard());
    }

    #[test]
    fn a_confirmed_window_close_keeps_guarding_and_a_joining_quit_wins() {
        let guard = CloseGuard::default();
        guard.set_ready(true);
        assert!(guard.begin_request(false));
        assert!(!guard.resolve(true));
        assert!(guard.should_guard());

        assert!(guard.begin_request(false));
        assert!(!guard.begin_request(true));
        assert!(guard.resolve(true));
        assert!(!guard.should_guard());

        guard.reset();
        assert!(!guard.should_guard());
        guard.set_ready(true);
        assert!(guard.should_guard());
    }
}
