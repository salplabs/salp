//! Native command-runner sessions for the IDE terminal panel.
//!
//! Sessions deliberately use pipes instead of a PTY. They preserve shell
//! state such as `cd` and environment changes, while keeping the first
//! terminal implementation focused on command execution and scrollback.
//!
//! Without a PTY there is no line discipline to turn Ctrl+C into a signal, so
//! each shell leads its own process group and `interrupt` signals that group.
//!
//! Output streams over the session's own IPC channel: ordered, delivered only
//! to the panel that opened it, and without a broadcast event per chunk.

use crate::error::AppError;
pub use salp_protocol::NativeTerminalOpened as TerminalSessionDto;
use salp_protocol::{
    NativeTerminalEvent as TerminalOutputEvent, NativeTerminalEventKind, NativeTerminalStream,
};
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use tauri::ipc::Channel;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{oneshot, Mutex as AsyncMutex};
use uuid::Uuid;

const OUTPUT_BUFFER_SIZE: usize = 8192;
/// Keeps helper processes of the windowed app from flashing a console.
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
/// The panel draws its own prompt. `cmd` prints one even when piped, so make it a
/// cwd report, which the panel reads and hides like the output of `cwd_probe`.
#[cfg(windows)]
const CMD_PROMPT: &str = "__SALP_CWD__$P__SALP_CWD_END__";

struct TerminalHandle {
    stdin: Arc<AsyncMutex<ChildStdin>>,
    /// Shell process id; on Unix also the id of the process group it leads.
    pid: Option<u32>,
    stop: Option<oneshot::Sender<()>>,
}

#[derive(Default)]
struct TerminalPage {
    generation: u64,
    handles: HashMap<String, TerminalHandle>,
}

#[derive(Clone, Default)]
pub struct TerminalManager {
    sessions: Arc<Mutex<TerminalPage>>,
}

impl TerminalManager {
    pub async fn open(
        &self,
        output: Channel<TerminalOutputEvent>,
        root_path: &str,
    ) -> Result<TerminalSessionDto, AppError> {
        let generation = self.sessions.lock()?.generation;
        let root = PathBuf::from(root_path);
        let metadata = tokio::fs::metadata(&root).await?;
        if !metadata.is_dir() {
            return Err(
                format!("Terminal working directory is not a directory: {root_path}").into(),
            );
        }

        let session_id = Uuid::new_v4().to_string();
        let ShellProfile {
            program: shell,
            args,
            label,
            cwd_probe,
            init,
        } = default_shell();
        let mut command = Command::new(&shell);
        command
            .args(args)
            .current_dir(&root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(unix)]
        command.process_group(0);
        #[cfg(windows)]
        command.creation_flags(CREATE_NO_WINDOW);
        let mut child = command.spawn().map_err(|error| {
            format!(
                "Unable to start terminal shell `{}`: {error}",
                shell.display()
            )
        })?;
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| AppError::from("Terminal shell did not expose stdin"))?;
        let mut stdout = child
            .stdout
            .take()
            .ok_or_else(|| AppError::from("Terminal shell did not expose stdout"))?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| AppError::from("Terminal shell did not expose stderr"))?;

        if let Some(init) = init {
            stdin.write_all(init.as_bytes()).await?;
            stdin.flush().await?;
            // An interrupt that lands before the trap is installed would end the shell.
            let startup = read_until_ready(&mut stdout).await;
            if !startup.is_empty() {
                emit_output(&output, &session_id, NativeTerminalStream::Stdout, &startup);
            }
        }

        let (stop_tx, stop_rx) = oneshot::channel();
        let handle = TerminalHandle {
            stdin: Arc::new(AsyncMutex::new(stdin)),
            pid: child.id(),
            stop: Some(stop_tx),
        };
        let current = {
            let mut page = self.sessions.lock()?;
            if page.generation == generation {
                page.handles.insert(session_id.clone(), handle);
                true
            } else {
                false
            }
        };
        if !current {
            if let Some(pid) = child.id() {
                kill_processes(pid).await;
            }
            return Err(AppError::from("The terminal page was closed"));
        }

        spawn_output_reader(
            output.clone(),
            session_id.clone(),
            NativeTerminalStream::Stdout,
            stdout,
        );
        spawn_output_reader(
            output.clone(),
            session_id.clone(),
            NativeTerminalStream::Stderr,
            stderr,
        );
        spawn_waiter(
            output,
            session_id.clone(),
            self.sessions.clone(),
            child,
            stop_rx,
        );

        Ok(TerminalSessionDto {
            session_id,
            shell: label,
            cwd: root_path.to_string(),
            cwd_probe,
        })
    }

    pub async fn write(&self, session_id: &str, input: &str) -> Result<(), AppError> {
        let stdin = self
            .sessions
            .lock()?
            .handles
            .get(session_id)
            .map(|handle| Arc::clone(&handle.stdin))
            .ok_or_else(|| AppError::from("Terminal session not found"))?;
        let mut stdin = stdin.lock().await;
        stdin.write_all(input.as_bytes()).await?;
        stdin.flush().await?;
        Ok(())
    }

    /// Stop what the shell is running, like Ctrl+C in a PTY, and keep the shell.
    pub async fn interrupt(&self, session_id: &str) -> Result<(), AppError> {
        let pid = self
            .sessions
            .lock()?
            .handles
            .get(session_id)
            .map(|handle| handle.pid)
            .ok_or_else(|| AppError::from("Terminal session not found"))?;
        match pid {
            Some(pid) => interrupt_processes(pid).await,
            None => Ok(()),
        }
    }

    pub fn close(&self, session_id: &str) -> Result<(), AppError> {
        if let Some(mut handle) = self.sessions.lock()?.handles.remove(session_id) {
            if let Some(stop) = handle.stop.take() {
                let _ = stop.send(());
            }
        }
        Ok(())
    }

    /// Detach synchronously so the task cannot close terminals opened by the next page.
    pub fn close_all(&self) -> impl std::future::Future<Output = ()> + Send + 'static {
        let handles = {
            let mut page = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            page.generation += 1;
            std::mem::take(&mut page.handles)
        };
        async move {
            for mut handle in handles.into_values() {
                // The waiter task may not run again before exit, so signal from here.
                if let Some(pid) = handle.pid {
                    kill_processes(pid).await;
                }
                if let Some(stop) = handle.stop.take() {
                    let _ = stop.send(());
                }
            }
        }
    }
}

fn spawn_output_reader<T>(
    output: Channel<TerminalOutputEvent>,
    session_id: String,
    stream: NativeTerminalStream,
    mut reader: T,
) where
    T: AsyncRead + Unpin + Send + 'static,
{
    tokio::spawn(async move {
        let mut buffer = vec![0; OUTPUT_BUFFER_SIZE];
        // Bytes of a multi-byte character cut by the read boundary, completed by the next read.
        let mut carry: Vec<u8> = Vec::new();
        loop {
            match reader.read(&mut buffer).await {
                Ok(0) => {
                    if !carry.is_empty() {
                        emit_output(&output, &session_id, stream, &carry);
                    }
                    break;
                }
                Ok(size) => {
                    carry.extend_from_slice(&buffer[..size]);
                    let complete = complete_utf8_len(&carry);
                    if complete > 0 {
                        emit_output(&output, &session_id, stream, &carry[..complete]);
                        carry.drain(..complete);
                    }
                }
                Err(error) => {
                    let event = TerminalOutputEvent {
                        session_id: session_id.clone(),
                        kind: NativeTerminalEventKind::Output,
                        stream: Some(NativeTerminalStream::Stderr),
                        data: Some(format!("Terminal output failed: {error}\n")),
                        exit_code: None,
                    };
                    let _ = output.send(event);
                    break;
                }
            }
        }
    });
}

fn emit_output(
    output: &Channel<TerminalOutputEvent>,
    session_id: &str,
    stream: NativeTerminalStream,
    bytes: &[u8],
) {
    let event = TerminalOutputEvent {
        session_id: session_id.to_string(),
        kind: NativeTerminalEventKind::Output,
        stream: Some(stream),
        data: Some(String::from_utf8_lossy(bytes).into_owned()),
        exit_code: None,
    };
    let _ = output.send(event);
}

/// Read stdout until the shell reports that `SHELL_INIT` ran; returns what it printed besides the marker.
async fn read_until_ready<T: AsyncRead + Unpin>(stdout: &mut T) -> Vec<u8> {
    let mut output = Vec::new();
    let mut buffer = [0; 256];
    let ready = async {
        loop {
            match stdout.read(&mut buffer).await {
                Ok(0) | Err(_) => break,
                Ok(size) => output.extend_from_slice(&buffer[..size]),
            }
            let marker = SHELL_READY.as_bytes();
            if let Some(at) = output.windows(marker.len()).position(|part| part == marker) {
                output.drain(at..at + marker.len());
                break;
            }
        }
    };
    // A shell that never answers still gets a session; only the early-interrupt guard is lost.
    let _ = tokio::time::timeout(SHELL_READY_TIMEOUT, ready).await;
    output
}

/// Length of the prefix that does not end inside a truncated UTF-8 sequence.
fn complete_utf8_len(bytes: &[u8]) -> usize {
    match std::str::from_utf8(bytes) {
        Ok(_) => bytes.len(),
        Err(error) if error.error_len().is_none() => error.valid_up_to(),
        // Invalid bytes mid-stream: flush everything and let lossy decoding replace them.
        Err(_) => bytes.len(),
    }
}

fn spawn_waiter(
    output: Channel<TerminalOutputEvent>,
    session_id: String,
    sessions: Arc<Mutex<TerminalPage>>,
    mut child: Child,
    mut stop_rx: oneshot::Receiver<()>,
) {
    tokio::spawn(async move {
        tokio::select! {
            status = child.wait() => {
                let exit_code = status.ok().and_then(|status| status.code());
                remove_session(&sessions, &session_id);
                let event = TerminalOutputEvent {
                    session_id,
                    kind: NativeTerminalEventKind::Exit,
                    stream: None,
                    data: None,
                    exit_code,
                };
                let _ = output.send(event);
            }
            _ = &mut stop_rx => {
                // The shell is not reaped yet, so its pid still names this session's processes.
                if let Some(pid) = child.id() {
                    kill_processes(pid).await;
                }
                let _ = child.kill().await;
                let _ = child.wait().await;
            }
        }
    });
}

fn remove_session(sessions: &Arc<Mutex<TerminalPage>>, session_id: &str) {
    if let Ok(mut sessions) = sessions.lock() {
        sessions.handles.remove(session_id);
    }
}

/// Signal the shell's process group. The shell traps the signal (see `SHELL_INIT`); what it runs does not.
#[cfg(unix)]
async fn interrupt_processes(pid: u32) -> Result<(), AppError> {
    signal_group(pid, libc::SIGINT)?;
    Ok(())
}

#[cfg(unix)]
async fn kill_processes(pid: u32) {
    let _ = signal_group(pid, libc::SIGKILL);
}

#[cfg(unix)]
fn signal_group(pid: u32, signal: libc::c_int) -> std::io::Result<()> {
    // Group 0 and 1 would address this app's own group or every process.
    let group = libc::pid_t::try_from(pid)
        .ok()
        .filter(|group| *group > 1)
        .ok_or_else(|| std::io::Error::other("Terminal shell has no process group"))?;
    // SAFETY: `kill` takes plain integers and has no memory-safety preconditions.
    if unsafe { libc::kill(-group, signal) } == 0 {
        return Ok(());
    }
    let error = std::io::Error::last_os_error();
    // The group already ended: nothing is left to signal.
    if error.raw_os_error() == Some(libc::ESRCH) {
        return Ok(());
    }
    Err(error)
}

/// A piped shell has no console to deliver Ctrl+C through, so end the process trees it started.
#[cfg(windows)]
async fn interrupt_processes(pid: u32) -> Result<(), AppError> {
    let script = format!(
        "Get-CimInstance Win32_Process -Filter \"ParentProcessId={pid} AND Name<>'conhost.exe'\" \
         | ForEach-Object {{ taskkill.exe /T /F /PID $_.ProcessId }}"
    );
    run_hidden(
        "powershell.exe",
        &["-NoProfile", "-NonInteractive", "-Command", &script],
    )
    .await?;
    Ok(())
}

#[cfg(windows)]
async fn kill_processes(pid: u32) {
    let _ = run_hidden("taskkill.exe", &["/T", "/F", "/PID", &pid.to_string()]).await;
}

#[cfg(windows)]
async fn run_hidden(program: &str, args: &[&str]) -> std::io::Result<std::process::ExitStatus> {
    Command::new(program)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .status()
        .await
}

struct ShellProfile {
    program: PathBuf,
    args: Vec<String>,
    label: String,
    cwd_probe: String,
    /// Written to the shell before any command.
    init: Option<&'static str>,
}

/// Keeps the shell alive through `interrupt` and ends the loop it is running, as an interactive shell would.
#[cfg(not(windows))]
const SHELL_INIT: &str = "trap 'break 99 2>/dev/null' INT; echo __SALP_READY__\n";
const SHELL_READY: &str = "__SALP_READY__\n";
const SHELL_READY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// Shells that read POSIX commands from stdin with `-s`; other login shells fall back to `/bin/sh`.
#[cfg(not(windows))]
fn is_posix_shell(shell: &std::path::Path) -> bool {
    shell
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| matches!(name, "sh" | "bash" | "zsh" | "dash" | "ksh"))
}

fn default_shell() -> ShellProfile {
    #[cfg(windows)]
    {
        let shell = std::env::var_os("ComSpec")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("cmd.exe"));
        return ShellProfile {
            program: shell,
            // Starting with a `/K` command also skips the version and copyright banner.
            args: ["/Q", "/D", "/K", "prompt", CMD_PROMPT]
                .map(String::from)
                .to_vec(),
            label: "Command Prompt".into(),
            cwd_probe: "echo __SALP_CWD__%cd%__SALP_CWD_END__".into(),
            init: None,
        };
    }

    #[cfg(not(windows))]
    {
        let shell = std::env::var_os("SHELL")
            .map(PathBuf::from)
            .filter(|path| is_posix_shell(path))
            .unwrap_or_else(|| PathBuf::from("/bin/sh"));
        let label = shell
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("shell")
            .to_string();
        ShellProfile {
            program: shell,
            args: vec!["-s".into()],
            label,
            cwd_probe: "printf '__SALP_CWD__%s__SALP_CWD_END__\\n' \"$PWD\"".into(),
            init: Some(SHELL_INIT),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{complete_utf8_len, default_shell};

    #[test]
    fn utf8_split_is_held_until_complete() {
        let bytes = "a€".as_bytes();
        assert_eq!(complete_utf8_len(&bytes[..2]), 1);
        assert_eq!(complete_utf8_len(bytes), bytes.len());
    }

    #[test]
    fn default_shell_has_stdin_mode() {
        let args = default_shell().args;
        #[cfg(windows)]
        assert_eq!(args, ["/Q", "/D", "/K", "prompt", super::CMD_PROMPT]);
        #[cfg(not(windows))]
        assert_eq!(args, ["-s"]);
    }

    #[cfg(unix)]
    mod sessions {
        use super::super::{is_posix_shell, TerminalManager};
        use std::path::Path;
        use std::time::Duration;

        async fn wait_for(mut done: impl FnMut() -> bool) -> bool {
            for _ in 0..200 {
                if done() {
                    return true;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            false
        }

        #[test]
        fn only_posix_shells_are_used_directly() {
            assert!(is_posix_shell(Path::new("/bin/zsh")));
            assert!(!is_posix_shell(Path::new("/opt/homebrew/bin/fish")));
            assert!(!is_posix_shell(Path::new("")));
        }

        #[tokio::test(flavor = "multi_thread")]
        async fn interrupt_stops_the_running_command_and_keeps_the_shell() {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().to_str().unwrap();
            let terminals = TerminalManager::default();
            let session = terminals
                .open(tauri::ipc::Channel::new(|_| Ok(())), root)
                .await
                .unwrap();
            let id = &session.session_id;

            // Idle interrupts must not end the shell either.
            terminals.interrupt(id).await.unwrap();
            let input = "touch started; while true; do sleep 30; done\ntouch resumed\n";
            terminals.write(id, input).await.unwrap();
            assert!(wait_for(|| dir.path().join("started").exists()).await);
            assert!(!dir.path().join("resumed").exists());

            terminals.interrupt(id).await.unwrap();
            assert!(wait_for(|| dir.path().join("resumed").exists()).await);
            terminals.close(id).unwrap();
        }

        #[tokio::test(flavor = "multi_thread")]
        async fn close_ends_processes_the_shell_started() {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().to_str().unwrap();
            let terminals = TerminalManager::default();
            let session = terminals
                .open(tauri::ipc::Channel::new(|_| Ok(())), root)
                .await
                .unwrap();
            let id = &session.session_id;

            let input = "sleep 300 &\necho $! > pid.tmp; mv pid.tmp pid\nsleep 300\n";
            terminals.write(id, input).await.unwrap();
            assert!(wait_for(|| dir.path().join("pid").exists()).await);
            let pid: libc::pid_t = std::fs::read_to_string(dir.path().join("pid"))
                .unwrap()
                .trim()
                .parse()
                .unwrap();

            terminals.close(id).unwrap();
            // SAFETY: signal 0 only probes whether the process still exists.
            assert!(wait_for(|| unsafe { libc::kill(pid, 0) } != 0).await);
        }

        #[tokio::test]
        async fn replaced_page_cleanup_spares_the_reopened_windows_terminal() {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().to_str().unwrap();
            let terminals = TerminalManager::default();
            let open = || terminals.open(tauri::ipc::Channel::new(|_| Ok(())), root);
            let old = open().await.unwrap();
            let closing = terminals.close_all();
            let new = open().await.unwrap();
            closing.await;
            assert!(terminals.write(&old.session_id, "").await.is_err());
            terminals.write(&new.session_id, "").await.unwrap();
            terminals.close_all().await;
        }

        #[tokio::test(flavor = "multi_thread")]
        async fn close_all_ends_every_session_for_app_exit() {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().to_str().unwrap();
            let terminals = TerminalManager::default();
            let mut pids: Vec<libc::pid_t> = Vec::new();
            for name in ["one", "two"] {
                let session = terminals
                    .open(tauri::ipc::Channel::new(|_| Ok(())), root)
                    .await
                    .unwrap();
                let input = format!("echo $$ > {name}.tmp; mv {name}.tmp {name}\nsleep 300\n");
                terminals.write(&session.session_id, &input).await.unwrap();
                assert!(wait_for(|| dir.path().join(name).exists()).await);
                let pid = std::fs::read_to_string(dir.path().join(name)).unwrap();
                pids.push(pid.trim().parse().unwrap());
            }

            terminals.close_all().await;
            assert!(terminals.sessions.lock().unwrap().handles.is_empty());
            for pid in pids {
                // SAFETY: signal 0 only probes whether the process group still exists.
                assert!(wait_for(|| unsafe { libc::kill(-pid, 0) } != 0).await);
            }
        }
    }
}
