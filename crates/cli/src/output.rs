//! Printing to standard output that may be gone, as in `salp … | head`. The
//! macros take the place of std's, which panic then; [`until_closed`] ends the
//! command with an ordinary error instead.

use std::fmt::Arguments;
use std::future::Future;
use std::io::{Error, Write};
use std::sync::OnceLock;

use miette::{miette, Report, Result};
use tokio::sync::Notify;

macro_rules! print {
    ($($arg:tt)*) => { $crate::output::print(::std::format_args!($($arg)*)) };
}
macro_rules! println {
    () => { print!("\n") };
    ($($arg:tt)*) => { print!("{}\n", ::std::format_args!($($arg)*)) };
}
/// Nobody is left to hear that standard error is gone too.
macro_rules! eprintln {
    ($($arg:tt)*) => {{
        use ::std::io::Write as _;
        let _ = ::std::writeln!(::std::io::stderr(), $($arg)*);
    }};
}

static FAILURE: OnceLock<String> = OnceLock::new();
static FAILED: Notify = Notify::const_new();

pub(crate) fn print(text: Arguments<'_>) {
    let result = std::io::stdout().write_fmt(text);
    if let Err(error) = result {
        fail(&error);
    }
}

/// Write all of `bytes` now.
pub(crate) fn write(bytes: &[u8]) -> Result<()> {
    let mut stdout = std::io::stdout().lock();
    stdout
        .write_all(bytes)
        .and_then(|()| stdout.flush())
        .map_err(|error| fail(&error))
}

fn fail(error: &Error) -> Report {
    let failure = FAILURE.get_or_init(|| format!("Could not write to standard output: {error}"));
    FAILED.notify_one();
    miette!("{failure}")
}

/// Ends once nobody reads standard output any more, for commands that wait
/// without printing. Windows only tells who prints.
pub(crate) async fn closed() -> Report {
    loop {
        if reader_gone() {
            return fail(&std::io::ErrorKind::BrokenPipe.into());
        }
        tokio::time::sleep(std::time::Duration::from_secs(1)).await;
    }
}

#[cfg(unix)]
fn reader_gone() -> bool {
    use nix::poll::{poll, PollFd, PollFlags, PollTimeout};
    use std::os::fd::AsFd;

    let stdout = std::io::stdout();
    // Asking whether it takes more also tells that a pipe has no other end.
    let mut fds = [PollFd::new(stdout.as_fd(), PollFlags::POLLOUT)];
    poll(&mut fds, PollTimeout::ZERO).is_ok()
        && fds[0]
            .revents()
            .is_some_and(|events| events.intersects(PollFlags::POLLERR | PollFlags::POLLHUP))
}

#[cfg(not(unix))]
fn reader_gone() -> bool {
    false
}

/// Run `command` until it ends or its output has nowhere to go. One that
/// `finishes` always runs to its end, and then fails if its output is gone,
/// unless it failed on its own.
pub(crate) async fn until_closed(
    command: impl Future<Output = Result<()>>,
    finishes: bool,
) -> Result<()> {
    let result = tokio::select! {
        biased;
        () = FAILED.notified(), if !finishes => Ok(()),
        result = command => result,
    };
    match FAILURE.get() {
        Some(failure) if !finishes || result.is_ok() => Err(miette!("{failure}")),
        _ => result,
    }
}
