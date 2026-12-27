//! Which window is in front while Minecraft follows a link on Windows. The game
//! ignores links while it is in front, and else can come there and take the mouse.

use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{CloseHandle, HWND};
use windows_sys::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, SendInput, INPUT, VK_LBUTTON, VK_LMENU, VK_LWIN, VK_RBUTTON, VK_RWIN,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    ClipCursor, GetForegroundWindow, GetShellWindow, GetSystemMetrics, GetTopWindow, GetWindow,
    GetWindowLongW, GetWindowThreadProcessId, IsIconic, IsWindowVisible, SetForegroundWindow,
    SetWindowPos, GWL_EXSTYLE, GW_HWNDNEXT, HWND_NOTOPMOST, HWND_TOPMOST, SM_SWAPBUTTON,
    SWP_ASYNCWINDOWPOS, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, WS_EX_TOPMOST,
};

/// How long Minecraft may take to come to the front after a link. Fast PCs need
/// a second or two; this and the next are for slow ones.
const WATCH: Duration = Duration::from_secs(20);
/// How long Minecraft may take to notice a link. Getting the focus back earlier
/// makes it ignore the link.
const NOTICE: Duration = Duration::from_secs(10);
/// How long its world may take to load. It takes the mouse once that is done.
const LOADS: Duration = Duration::from_secs(90);
/// How long Minecraft has the focus so that it notices losing it.
const BLINK: Duration = Duration::from_millis(50);
const POLL: Duration = Duration::from_millis(30);
/// A click or key this shortly before means the user switched to Minecraft.
const SWITCH: Duration = Duration::from_millis(500);

/// Counts the links. Only the thread of the last one goes on.
static LINKS: AtomicU32 = AtomicU32::new(0);
/// The window that stays above all others for a while, or zero.
static PINNED: Mutex<usize> = Mutex::new(0);
/// The window of the game while the desktop has the focus in its place, or zero.
static PARKED: AtomicUsize = AtomicUsize::new(0);
/// Whether Minecraft didn't come to the front after the last link. Windows can
/// refuse it that, but the game still believes to be there and ignores links
/// until it really loses the focus.
static MISLED: AtomicBool = AtomicBool::new(false);

/// Run `follow`, which makes Minecraft follow a link, and bring the window in
/// front back if the game takes its place. Salp's own window stays above the game
/// meanwhile, so it doesn't flash up. If the user switches to the game, it stays.
/// If the game already is in front, the desktop has the focus until the game
/// noticed the link.
pub(crate) fn keep<T>(follow: impl FnOnce() -> T) -> T {
    let Some(front) = Window::in_front() else {
        return follow();
    };
    // From here on, the thread of the link before this one does nothing.
    let link = LINKS.fetch_add(1, Ordering::Relaxed) + 1;
    // SAFETY: no arguments; null without a desktop.
    let desktop = Window(unsafe { GetShellWindow() } as usize);
    let parked = Window(PARKED.swap(0, Ordering::Relaxed));
    if front.is_minecraft() || (front == desktop && parked.0 != 0) {
        let game = if front == desktop { parked } else { front };
        Window::unpin(&mut pinned(), Some(game));
        if front == desktop {
            game.blink(desktop);
        } else if desktop.0 != 0 {
            desktop.take_over();
        }
        PARKED.store(game.0, Ordering::Relaxed);
        let followed = follow();
        std::thread::spawn(move || game.resume(desktop, link));
        return followed;
    }
    front.pin();
    if MISLED.swap(true, Ordering::Relaxed) {
        if let Some(game) = Window::minecraft() {
            game.blink(front);
        }
    }
    let followed = follow();
    std::thread::spawn(move || front.watch(link));
    followed
}

/// The address of a window, which any thread may use.
#[derive(Clone, Copy, PartialEq, Eq)]
struct Window(usize);

impl Window {
    fn in_front() -> Option<Self> {
        // SAFETY: no arguments; null while no window has the focus.
        let window = unsafe { GetForegroundWindow() };
        (!window.is_null()).then_some(Self(window as usize))
    }

    fn handle(self) -> HWND {
        self.0 as HWND
    }

    /// Its process; zero once it is closed.
    fn process(self) -> u32 {
        let mut process = 0;
        // SAFETY: `process` outlives the call, which accepts any handle.
        unsafe { GetWindowThreadProcessId(self.handle(), &mut process) };
        process
    }

    fn is_minecraft(self) -> bool {
        let mut path = [0u16; 1024];
        let mut length = path.len() as u32;
        // SAFETY: the process handle is checked and closed, and `length` is
        // the size of `path`, which both outlive the call.
        let read = unsafe {
            let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, self.process());
            if process.is_null() {
                return false;
            }
            let read = QueryFullProcessImageNameW(process, 0, path.as_mut_ptr(), &mut length);
            CloseHandle(process);
            read
        };
        read != 0
            && String::from_utf16_lossy(&path[..length as usize])
                .to_ascii_lowercase()
                .ends_with("\\minecraft.windows.exe")
    }

    /// The window of the game, unless it is minimized.
    fn minecraft() -> Option<Self> {
        // SAFETY: these accept any handle, and null ends the list. It may change
        // meanwhile, so its length is limited.
        let windows = unsafe {
            std::iter::successors(Some(GetTopWindow(std::ptr::null_mut())), |window| {
                Some(GetWindow(*window, GW_HWNDNEXT))
            })
            .take_while(|window| !window.is_null())
            .take(5_000)
            .filter(|window| IsWindowVisible(*window) != 0 && IsIconic(*window) == 0)
        };
        let mut windows = windows.map(|window| Self(window as usize));
        windows.find(|window| window.is_minecraft())
    }

    /// Give this window the focus for a moment, so that it notices losing it.
    fn blink(self, front: Self) {
        std::thread::sleep(BLINK); // until `front` is pinned
        self.take_over();
        std::thread::sleep(BLINK);
        front.take_over();
    }

    /// Give the game the focus back once it noticed the link, unless it came to
    /// the front by itself or the user went elsewhere.
    fn resume(self, desktop: Self, link: u32) {
        let started = Instant::now();
        loop {
            std::thread::sleep(POLL);
            if LINKS.load(Ordering::Relaxed) != link {
                return;
            }
            if Self::in_front().is_some_and(|now| now != desktop) {
                break;
            }
            if started.elapsed() > NOTICE {
                self.take_over();
                break;
            }
        }
        PARKED.store(0, Ordering::Relaxed);
    }

    /// Bring this window back whenever Minecraft takes its place, or the one the
    /// user went to since, and free the
    /// mouse if the game catches it from behind.
    fn watch(self, link: u32) {
        let started = Instant::now();
        // Forget the click or key that asked for the reload.
        switches_windows();
        let mut switched = None;
        let mut last = Some(self);
        // Where the user works by now.
        let mut works = self;
        let mut plays = false;
        while started.elapsed() < LOADS {
            if LINKS.load(Ordering::Relaxed) != link {
                return;
            }
            if started.elapsed() > WATCH {
                Self::unpin(&mut pinned(), None);
            }
            if switches_windows() {
                switched = Some(Instant::now());
            }
            let now = Self::in_front();
            if now != last {
                plays = now.is_some_and(Self::is_minecraft);
                if plays {
                    MISLED.store(false, Ordering::Relaxed);
                    let asked = switched.is_some_and(|at| at.elapsed() < SWITCH);
                    if asked || started.elapsed() > WATCH {
                        Self::unpin(&mut pinned(), now);
                        return;
                    }
                    works.take_over();
                } else if let Some(now) = now {
                    works = now;
                    if now != self {
                        Self::unpin(&mut pinned(), Some(now));
                    }
                }
            }
            if !plays {
                // SAFETY: null lets the mouse go everywhere.
                unsafe { ClipCursor(std::ptr::null()) };
            }
            last = now;
            std::thread::sleep(POLL);
        }
    }

    /// Keep this window above all others, if it is Salp's: one of another
    /// program would stay there if Salp ended meanwhile.
    fn pin(self) {
        let mut pinned = pinned();
        if *pinned != self.0 {
            Self::unpin(&mut pinned, Some(self));
            if self.is_own() && !self.is_pinned() && self.place(HWND_TOPMOST) {
                *pinned = self.0;
            }
        }
    }

    /// Undo `pin`. The window goes behind `front`, where another one has the focus.
    fn unpin(pinned: &mut usize, front: Option<Self>) {
        let window = Self(std::mem::take(pinned));
        if window.0 != 0 {
            // Behind a window that always is on top, it would stay there too.
            let front = front.filter(|front| *front != window && !front.is_pinned());
            // The one in front may just have closed.
            if !front.is_some_and(|front| window.place(front.handle())) {
                window.place(HWND_NOTOPMOST);
            }
        }
    }

    fn is_own(self) -> bool {
        self.process() == std::process::id()
    }

    fn is_pinned(self) -> bool {
        // SAFETY: accepts any handle.
        let style = unsafe { GetWindowLongW(self.handle(), GWL_EXSTYLE) };
        style as u32 & WS_EX_TOPMOST != 0
    }

    fn place(self, after: HWND) -> bool {
        let flags = SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_ASYNCWINDOWPOS;
        // SAFETY: accepts any handle, and `after` may also be one of the constants.
        unsafe { SetWindowPos(self.handle(), after, 0, 0, 0, 0, flags) != 0 }
    }

    /// Get the focus. Windows lets only some programs choose the window in
    /// front: the one that is there, or the one that made the last input. An
    /// empty input counts.
    fn take_over(self) {
        if !self.focus() {
            // SAFETY: a single input of that size, which outlives the call.
            unsafe { SendInput(1, &INPUT::default(), size_of::<INPUT>() as i32) };
            self.focus();
        }
    }

    /// Ask for the focus, and say whether this window gets it. No window has it
    /// until a busy program answers.
    fn focus(self) -> bool {
        // SAFETY: accepts any handle.
        if unsafe { SetForegroundWindow(self.handle()) } == 0 {
            return false;
        }
        (0..3).any(|_| {
            let gets = Self::in_front().is_none_or(|now| now == self);
            if !gets {
                std::thread::sleep(POLL);
            }
            gets
        })
    }
}

fn pinned() -> MutexGuard<'static, usize> {
    PINNED.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Whether a key or button that switches windows is down, or was since last time.
/// The right Alt key types characters on many keyboards.
fn switches_windows() -> bool {
    // SAFETY: takes a plain number.
    let swapped = unsafe { GetSystemMetrics(SM_SWAPBUTTON) } != 0;
    let click = if swapped { VK_RBUTTON } else { VK_LBUTTON };
    [click, VK_LMENU, VK_LWIN, VK_RWIN]
        .into_iter()
        // SAFETY: takes a plain number. All are asked, so none is kept for later.
        .filter(|key| unsafe { GetAsyncKeyState(i32::from(*key)) } != 0)
        .count()
        > 0
}
