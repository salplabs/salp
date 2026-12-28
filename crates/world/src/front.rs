//! Keeps the user where they work while Minecraft leaves its world on Windows:
//! the game comes to the front when it follows a link.

use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{CloseHandle, HWND};
use windows_sys::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, SendInput, INPUT, VK_LBUTTON, VK_LMENU, VK_LWIN, VK_RBUTTON, VK_RWIN,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    GetForegroundWindow, GetSystemMetrics, GetWindowThreadProcessId, SetForegroundWindow,
    SM_SWAPBUTTON,
};

/// How long Minecraft may take to come to the front after a link. Fast PCs need
/// a second or two; this is for slow ones.
const WATCH: Duration = Duration::from_secs(20);
const POLL: Duration = Duration::from_millis(30);
/// A click or key this shortly before means the user switched to Minecraft.
const SWITCH: Duration = Duration::from_millis(500);

/// Run `follow`, which makes Minecraft follow a link, and bring the window in
/// front back if the game takes its place. If the user switches to the game, it
/// stays.
pub(crate) fn keep<T>(follow: impl FnOnce() -> T) -> T {
    let front = Window::in_front().filter(|front| !front.is_minecraft());
    let followed = follow();
    if let Some(front) = front {
        std::thread::spawn(move || front.watch());
    }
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

    fn is_minecraft(self) -> bool {
        let mut process = 0;
        let mut path = [0u16; 1024];
        let mut length = path.len() as u32;
        // SAFETY: the first call accepts any handle and leaves zero for a closed
        // window. The process handle is checked and closed, and `length` is the
        // size of `path`. All three outlive the calls.
        let read = unsafe {
            GetWindowThreadProcessId(self.handle(), &mut process);
            let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, process);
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

    /// Bring this window back whenever Minecraft takes its place, or the one the
    /// user went to since.
    fn watch(self) {
        let started = Instant::now();
        // Forget the click or key that asked to leave.
        switches_windows();
        let mut switched = None;
        let mut last = Some(self);
        // Where the user works by now.
        let mut works = self;
        while started.elapsed() < WATCH {
            if switches_windows() {
                switched = Some(Instant::now());
            }
            let now = Self::in_front();
            if let Some(window) = now.filter(|_| now != last) {
                if !window.is_minecraft() {
                    works = window;
                } else if switched.is_some_and(|at| at.elapsed() < SWITCH) {
                    return;
                } else {
                    works.take_over();
                }
            }
            last = now;
            std::thread::sleep(POLL);
        }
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
