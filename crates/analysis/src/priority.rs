//! Scheduling priority of the threads that answer the editor.
//!
//! A request thread sleeps under a real-time constraint, so it wakes at once
//! and answers on a fast core however busy the machine is. A real-time thread
//! that computes for long would starve audio and games, so the constraint is
//! only ever held asleep or under a running timer: [`woken`] starts the timer
//! and a watchdog thread takes the constraint away when it fires, wherever the
//! request thread is by then. Long work gives it back itself with [`long_work`].
//!
//! Every function is a no-op on threads that did not call [`enter`] and on
//! systems other than macOS.

#[cfg(target_os = "macos")]
pub use macos::{enter, long_work, request, waiting, woken};

/// Make this thread a request thread until it ends. It must then call
/// [`waiting`] before each time it blocks for work and [`woken`] after it.
#[cfg(not(target_os = "macos"))]
pub fn enter() {}
/// The thread is about to block until there is work: take the constraint.
#[cfg(not(target_os = "macos"))]
pub fn waiting() {}
/// The thread has work: it keeps the constraint for a few milliseconds.
#[cfg(not(target_os = "macos"))]
pub fn woken() {}
/// An answer to the editor comes next, without a wait before it.
#[cfg(not(target_os = "macos"))]
pub fn request() {}
/// The work ahead is not an answer to the editor: give the constraint back.
#[cfg(not(target_os = "macos"))]
pub fn long_work() {}

/// How long a request thread may compute under the constraint.
#[cfg(any(test, target_os = "macos"))]
mod allowance {
    use std::time::Duration;

    /// The longest stretch.
    pub(super) const LONGEST: Duration = Duration::from_millis(4);
    /// Below this the thread does without: a system call costs a microsecond.
    const SHORTEST: Duration = Duration::from_micros(250);
    /// One part under the constraint needs this many parts without it, so
    /// requests that follow each other closely add up to a quarter of a core.
    const REST: u32 = 3;

    #[derive(Debug)]
    pub(super) struct Allowance(Duration);

    impl Allowance {
        pub(super) const FULL: Self = Self(LONGEST);

        /// The thread slept or computed without the constraint for `time`.
        pub(super) fn rest(&mut self, time: Duration) {
            self.0 = LONGEST.min(self.0 + time / REST);
        }

        /// The thread computed under the constraint for `time`.
        pub(super) fn spend(&mut self, time: Duration) {
            self.0 = self.0.saturating_sub(time);
        }

        /// How long the thread may go on under the constraint, if at all.
        pub(super) fn left(&self) -> Option<Duration> {
            (self.0 >= SHORTEST).then_some(self.0)
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn requests_without_a_pause_get_a_quarter_of_a_core() {
            for request in [100, 600, 3_000, 50_000].map(Duration::from_micros) {
                let (mut allowance, mut held, mut total) =
                    (Allowance::FULL, Duration::ZERO, Duration::ZERO);
                while total < Duration::from_secs(1) {
                    let stretch = allowance.left().unwrap_or_default().min(request);
                    assert!(stretch <= LONGEST);
                    allowance.spend(stretch);
                    allowance.rest(request - stretch);
                    held += stretch;
                    total += request;
                }
                assert!(held <= total / 4 + LONGEST, "{request:?}: {held:?}");
            }
        }

        #[test]
        fn typing_never_runs_out() {
            let mut allowance = Allowance::FULL;
            for _ in 0..1_000 {
                assert!(allowance.left() >= Some(Duration::from_millis(2)));
                allowance.spend(Duration::from_millis(2));
                allowance.rest(Duration::from_millis(28));
            }
        }
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use std::cell::RefCell;
    use std::ptr;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Mutex, MutexGuard, OnceLock};
    use std::time::{Duration, Instant};

    use super::allowance::{Allowance, LONGEST};

    /// What the scheduler is told: work of `COMPUTATION`, done `CONSTRAINT`
    /// after the wake, about every `PERIOD`. Audio has shorter deadlines and
    /// goes first.
    const PERIOD: Duration = Duration::from_millis(80);
    const COMPUTATION: Duration = Duration::from_micros(500);
    const CONSTRAINT: Duration = Duration::from_millis(5);

    #[derive(Debug, Clone, Copy, PartialEq)]
    enum Phase {
        /// Under the constraint, blocked.
        Waiting,
        /// Under the constraint since the first instant, until the second.
        Held(Instant, Instant),
        /// Without the constraint.
        GivenBack,
    }

    struct RequestThread {
        id: u64,
        port: libc::mach_port_t,
        phase: Phase,
        allowance: Allowance,
        /// When the thread last stopped computing under the constraint.
        rested: Instant,
    }

    impl RequestThread {
        fn give_back(&mut self, now: Instant) {
            if let Phase::Held(since, _) = self.phase {
                self.allowance.spend(now.saturating_duration_since(since));
            }
            self.rested = now;
            constrain(self.port, false);
            self.phase = Phase::GivenBack;
        }
    }

    /// The request threads. A thread leaves before it ends, so every port in
    /// here is alive while the lock is held.
    static THREADS: Mutex<Vec<RequestThread>> = Mutex::new(Vec::new());

    fn threads() -> MutexGuard<'static, Vec<RequestThread>> {
        THREADS.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// This thread's place in [`THREADS`], given up when the thread ends.
    struct Member(u64);

    impl Drop for Member {
        fn drop(&mut self) {
            set_timer(self.0, None);
            threads().retain(|thread| thread.id != self.0);
        }
    }

    thread_local! {
        static MEMBER: RefCell<Option<Member>> = const { RefCell::new(None) };
    }

    fn with_thread(f: impl FnOnce(&mut RequestThread)) {
        let id = MEMBER.try_with(|member| member.borrow().as_ref().map(|member| member.0));
        if let Ok(Some(id)) = id {
            if let Some(thread) = threads().iter_mut().find(|thread| thread.id == id) {
                f(thread);
            }
        }
    }

    pub fn enter() {
        // Without a watchdog nothing would bound the constraint.
        if watchdog().is_none() {
            return;
        }
        MEMBER.with(|member| {
            let mut member = member.borrow_mut();
            if member.is_some() {
                return;
            }
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let id = NEXT.fetch_add(1, Ordering::Relaxed);
            threads().push(RequestThread {
                id,
                port: this_thread(),
                phase: Phase::GivenBack,
                allowance: Allowance::FULL,
                rested: Instant::now(),
            });
            *member = Some(Member(id));
        });
    }

    pub fn waiting() {
        with_thread(|thread| match thread.phase {
            Phase::Waiting => {}
            Phase::Held(since, _) => {
                let now = Instant::now();
                thread.allowance.spend(now.saturating_duration_since(since));
                thread.rested = now;
                thread.phase = Phase::Waiting;
                set_timer(thread.id, None);
            }
            Phase::GivenBack => {
                if constrain(thread.port, true) {
                    thread.phase = Phase::Waiting;
                }
            }
        });
    }

    pub fn woken() {
        with_thread(|thread| {
            if thread.phase != Phase::Waiting {
                return;
            }
            let now = Instant::now();
            thread
                .allowance
                .rest(now.saturating_duration_since(thread.rested));
            match thread.allowance.left() {
                Some(left) if set_timer(thread.id, Some(left)) => {
                    thread.phase = Phase::Held(now, now + left);
                }
                _ => thread.give_back(now),
            }
        });
    }

    pub fn request() {
        waiting();
        woken();
    }

    pub fn long_work() {
        with_thread(|thread| {
            if thread.phase != Phase::GivenBack {
                set_timer(thread.id, None);
                thread.give_back(Instant::now());
            }
        });
    }

    /// The queue of the timers, once the watchdog waits on it.
    fn watchdog() -> Option<libc::c_int> {
        static QUEUE: OnceLock<Option<libc::c_int>> = OnceLock::new();
        *QUEUE.get_or_init(|| {
            // SAFETY: takes no arguments. The descriptor is never closed.
            let queue = unsafe { libc::kqueue() };
            if queue < 0 {
                return None;
            }
            std::thread::Builder::new()
                .name("salp-priority".into())
                .stack_size(64 * 1024)
                .spawn(move || watch(queue))
                .ok()
                .map(|_| queue)
        })
    }

    /// Takes the constraint from threads whose timer fired. It has one itself,
    /// so a full machine cannot delay it, and does a microsecond of work.
    fn watch(queue: libc::c_int) {
        constrain(this_thread(), true);
        loop {
            let mut event = timer(0, None);
            // SAFETY: one valid event to fill, no timeout.
            if unsafe { libc::kevent64(queue, ptr::null(), 0, &mut event, 1, 0, ptr::null()) } != 1
            {
                if std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted {
                    continue;
                }
                // The queue is gone, so no timer starts any more either and
                // `woken` gives every constraint back.
                return;
            }
            let mut threads = threads();
            let Some(thread) = threads.iter_mut().find(|thread| thread.id == event.ident) else {
                continue;
            };
            // The timer can have fired just before the thread went back to
            // sleep, or before it woke again.
            let now = Instant::now();
            if matches!(thread.phase, Phase::Held(_, until) if now >= until) {
                thread.give_back(now);
            }
        }
    }

    fn timer(id: u64, after: Option<Duration>) -> libc::kevent64_s {
        libc::kevent64_s {
            ident: id,
            filter: libc::EVFILT_TIMER,
            flags: match after {
                Some(_) => libc::EV_ADD | libc::EV_ONESHOT,
                None => libc::EV_DELETE,
            },
            fflags: libc::NOTE_NSECONDS | libc::NOTE_CRITICAL,
            data: after.unwrap_or_default().min(LONGEST).as_nanos() as i64,
            udata: 0,
            ext: [0; 2],
        }
    }

    /// Start the timer of a thread over, or stop it.
    fn set_timer(id: u64, after: Option<Duration>) -> bool {
        let Some(queue) = watchdog() else {
            return false;
        };
        // SAFETY: one valid change to read, no event to fill.
        unsafe {
            libc::kevent64(
                queue,
                &timer(id, after),
                1,
                ptr::null_mut(),
                0,
                0,
                ptr::null(),
            ) == 0
        }
    }

    fn this_thread() -> libc::mach_port_t {
        // SAFETY: `pthread_self` is valid on every thread.
        unsafe { libc::pthread_mach_thread_np(libc::pthread_self()) }
    }

    /// Give the thread behind `port` the constraint, or an ordinary priority.
    #[allow(deprecated)] // `libc` points to another crate for the time base.
    fn constrain(port: libc::mach_port_t, on: bool) -> bool {
        let ticks = |time: Duration| {
            static BASE: OnceLock<(u64, u64)> = OnceLock::new();
            let (numer, denom) = *BASE.get_or_init(|| {
                let mut base = libc::mach_timebase_info { numer: 1, denom: 1 };
                // SAFETY: fills the valid struct it is given.
                unsafe { libc::mach_timebase_info(&mut base) };
                (base.numer.into(), base.denom.into())
            });
            (time.as_nanos() as u64 * denom / numer) as u32
        };
        let mut policy = libc::thread_time_constraint_policy_data_t {
            period: ticks(PERIOD),
            computation: ticks(COMPUTATION),
            constraint: ticks(CONSTRAINT),
            preemptible: 1,
        };
        let (flavor, count) = if on {
            (
                libc::THREAD_TIME_CONSTRAINT_POLICY,
                libc::THREAD_TIME_CONSTRAINT_POLICY_COUNT,
            )
        } else {
            // Reads no data.
            (libc::THREAD_STANDARD_POLICY, 0)
        };
        // SAFETY: `policy` holds the `count` integers this flavor reads.
        unsafe {
            libc::thread_policy_set(port, flavor as _, ptr::from_mut(&mut policy).cast(), count)
                == 0
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        fn is_real_time() -> bool {
            let mut info = std::mem::MaybeUninit::<libc::thread_extended_info>::zeroed();
            let mut count = (size_of::<libc::thread_extended_info>() / 4) as _;
            // SAFETY: `info` has room for the `count` integers of this flavor,
            // which are valid as zeroes.
            let info = unsafe {
                assert_eq!(
                    libc::thread_info(
                        this_thread(),
                        libc::THREAD_EXTENDED_INFO as _,
                        info.as_mut_ptr().cast(),
                        &mut count,
                    ),
                    0
                );
                info.assume_init()
            };
            info.pth_priority > 63
        }

        fn spin(time: Duration) {
            let start = Instant::now();
            while start.elapsed() < time {
                std::hint::spin_loop();
            }
        }

        fn on_a_request_thread(test: fn()) {
            std::thread::spawn(move || {
                enter();
                waiting();
                assert!(is_real_time());
                test();
            })
            .join()
            .unwrap();
        }

        #[test]
        fn a_slow_request_loses_the_constraint_and_the_next_one_has_it_again() {
            on_a_request_thread(|| {
                for _ in 0..3 {
                    std::thread::sleep(Duration::from_millis(20));
                    woken();
                    assert!(is_real_time());
                    spin(Duration::from_millis(100));
                    assert!(!is_real_time());
                    waiting();
                    assert!(is_real_time());
                }
            });
        }

        #[test]
        fn long_work_runs_without_the_constraint() {
            on_a_request_thread(|| {
                woken();
                long_work();
                assert!(!is_real_time());
                // A nested wait of other code changes nothing.
                woken();
                assert!(!is_real_time());
                waiting();
                assert!(is_real_time());
            });
        }

        #[test]
        fn a_thread_that_did_not_enter_and_one_that_ended_are_left_alone() {
            std::thread::spawn(|| {
                waiting();
                woken();
                assert!(!is_real_time());
            })
            .join()
            .unwrap();
            let id = std::thread::spawn(|| {
                enter();
                waiting();
                woken();
                MEMBER.with(|member| member.borrow().as_ref().unwrap().0)
            })
            .join()
            .unwrap();
            assert!(threads().iter().all(|thread| thread.id != id));
        }
    }
}
