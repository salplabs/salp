//! Shell-only supervision of the packaged agent host. Project tools remain in the IDE.
use crate::{agent_node::resolve_node, agent_path::agent_path};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::PathBuf,
    process::Stdio,
    sync::{Arc, Mutex as SyncMutex, MutexGuard, PoisonError},
};
use tauri::{ipc::Channel, AppHandle, Manager, State};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout, Command},
    sync::{oneshot, watch, Mutex, Notify},
    time::{sleep, timeout, Duration},
};

const MAX_FRAME: u64 = 1_000_000;

struct Operation {
    events: Channel<Value>,
    cancelled: Arc<Notify>,
    done: oneshot::Sender<Result<(), String>>,
}

/// The running host. It stays between turns, so a provider can wait for the next message.
struct AgentHost {
    /// `None` once the host was asked to end.
    stdin: Mutex<Option<ChildStdin>>,
    operations: SyncMutex<HashMap<String, Operation>>,
    kill: Notify,
    closed: watch::Sender<bool>,
}

impl AgentHost {
    fn start(command: &mut Command) -> Result<Arc<Self>, String> {
        let mut child = command
            .spawn()
            .map_err(|_| "Could not start the packaged agent runtime.")?;
        let stdin = child.stdin.take().ok_or("Missing agent input pipe")?;
        let stdout = child.stdout.take().ok_or("Missing agent output pipe")?;
        let host = Arc::new(Self {
            stdin: Mutex::new(Some(stdin)),
            operations: SyncMutex::default(),
            kill: Notify::new(),
            closed: watch::Sender::new(false),
        });
        tauri::async_runtime::spawn(host.clone().supervise(child, stdout));
        Ok(host)
    }

    fn operations(&self) -> MutexGuard<'_, HashMap<String, Operation>> {
        self.operations
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    fn finish(&self, session: &str, result: Result<(), String>) {
        let operation = self.operations().remove(session);
        if let Some(operation) = operation {
            let _ = operation.done.send(result);
        }
    }

    async fn send(&self, session: &str, message: Value) -> Result<(), String> {
        let mut bytes = serde_json::to_vec(&json!({ "session": session, "message": message }))
            .map_err(|e| e.to_string())?;
        if bytes.len() > MAX_FRAME as usize {
            return Err("This message to the agent is too large.".into());
        }
        bytes.push(b'\n');
        let ended = "The agent runtime has stopped. Try again.";
        let mut stdin = self.stdin.lock().await;
        let pipe = stdin.as_mut().ok_or(ended)?;
        pipe.write_all(&bytes).await.map_err(|_| ended.into())
    }

    /// Run one operation until the host closes it.
    async fn run(
        &self,
        session: String,
        input: Value,
        events: Channel<Value>,
    ) -> Result<(), String> {
        let (done, finished) = oneshot::channel();
        let cancelled = Arc::new(Notify::new());
        {
            let mut operations = self.operations();
            if operations.contains_key(&session) {
                return Err("This agent operation already exists.".into());
            }
            operations.insert(
                session.clone(),
                Operation {
                    events: events.clone(),
                    cancelled: cancelled.clone(),
                    done,
                },
            );
        }
        // The host may have stopped before it could end this operation.
        if *self.closed.borrow() {
            self.operations().remove(&session);
            return Err("The agent runtime has stopped. Try again.".into());
        }
        // Admission acknowledgement lets an already-aborted renderer cancel again; it is never shown.
        let _ = events.send(json!({ "type": "admitted" }));
        if let Err(error) = self.send(&session, input).await {
            self.operations().remove(&session);
            return Err(error);
        }
        let overdue = async {
            cancelled.notified().await;
            sleep(Duration::from_secs(3)).await;
        };
        tokio::select! {
            result = finished => result.unwrap_or(Ok(())),
            () = overdue => {
                self.operations().remove(&session);
                Ok(())
            }
        }
    }

    async fn cancel(&self, session: &str) {
        let Some(cancelled) = self
            .operations()
            .get(session)
            .map(|operation| operation.cancelled.clone())
        else {
            return;
        };
        cancelled.notify_one();
        let _ = self.send(session, json!({ "type": "cancel" })).await;
    }

    async fn supervise(self: Arc<Self>, mut child: Child, stdout: ChildStdout) {
        let result = tokio::select! {
            result = self.clone().route(stdout) => result,
            () = self.kill.notified() => Ok(()),
        };
        // Without its input the host ends by itself, and its providers with it.
        // A host that stopped reading leaves a send holding the lock, so that wait is bounded too.
        let ended = async {
            self.stdin.lock().await.take();
            child.wait().await
        };
        if timeout(Duration::from_secs(3), ended).await.is_err() {
            let _ = child.kill().await;
        }
        self.closed.send_replace(true);
        let error = result
            .err()
            .unwrap_or_else(|| "The agent runtime stopped unexpectedly. Try again.".into());
        let operations = std::mem::take(&mut *self.operations());
        for operation in operations.into_values() {
            let _ = operation.done.send(Err(error.clone()));
        }
    }

    async fn route(self: Arc<Self>, stdout: ChildStdout) -> Result<(), String> {
        let mut reader = BufReader::new(stdout);
        let mut line = Vec::new();
        loop {
            line.clear();
            let count = (&mut reader)
                .take(MAX_FRAME)
                .read_until(b'\n', &mut line)
                .await
                .map_err(|e| e.to_string())?;
            if count == 0 {
                return Ok(());
            }
            if !line.ends_with(b"\n") {
                return Err("The agent runtime returned an oversized or incomplete event.".into());
            }
            let mut frame: Value = serde_json::from_slice(&line)
                .map_err(|_| "The agent runtime returned an invalid event.")?;
            let event = frame.get_mut("event").map(Value::take);
            let Some(session) = frame.get("session").and_then(Value::as_str) else {
                return Err("The agent runtime returned an invalid event.".into());
            };
            let Some(event) = event else {
                self.finish(session, Ok(()));
                continue;
            };
            let sent = self
                .operations()
                .get(session)
                .is_none_or(|operation| operation.events.send(event).is_ok());
            if !sent {
                self.finish(session, Err("The agent window disconnected.".into()));
                // The host may be waiting for this reader, so its input cannot be awaited here.
                let (host, session) = (self.clone(), session.to_owned());
                tauri::async_runtime::spawn(async move {
                    let _ = host.send(&session, json!({ "type": "cancel" })).await;
                });
            }
        }
    }

    async fn shutdown(&self) {
        let mut closed = self.closed.subscribe();
        let ended = async {
            self.stdin.lock().await.take();
            closed.wait_for(|closed| *closed).await.is_ok()
        };
        if timeout(Duration::from_secs(3), ended).await.is_err() {
            self.kill.notify_one();
            let _ = timeout(Duration::from_secs(4), closed.wait_for(|closed| *closed)).await;
        }
    }
}

#[derive(Default)]
pub struct AgentManager {
    host: Mutex<Option<Arc<AgentHost>>>,
}

impl AgentManager {
    pub async fn shutdown(&self) {
        let host = self.host.lock().await.take();
        if let Some(host) = host {
            host.shutdown().await;
        }
    }

    async fn running(&self) -> Option<Arc<AgentHost>> {
        self.host.lock().await.clone()
    }

    /// The running host, or a new one if there is none.
    async fn host(&self, app: &AppHandle) -> Result<Arc<AgentHost>, String> {
        let mut current = self.host.lock().await;
        if let Some(host) = current.as_ref().filter(|host| !*host.closed.borrow()) {
            return Ok(host.clone());
        }
        let host = AgentHost::start(&mut host_command(app).await?)?;
        *current = Some(host.clone());
        Ok(host)
    }
}

/// The host is plain JavaScript; the user's Node.js runs it.
fn host_script(app: &AppHandle) -> Result<PathBuf, String> {
    let packaged = app
        .path()
        .resource_dir()
        .map_err(|e| e.to_string())?
        .join("agent/host.mjs");
    #[cfg(debug_assertions)]
    let host = if packaged.is_file() {
        packaged
    } else {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../target/agent-host/host.mjs")
    };
    #[cfg(not(debug_assertions))]
    let host = packaged;
    if host.is_file() {
        Ok(host)
    } else {
        Err("The agent runtime is missing. Reinstall Salp.".into())
    }
}

async fn host_command(app: &AppHandle) -> Result<Command, String> {
    let host = host_script(app)?;
    // The providers are the user's own installs, found on this PATH.
    let path = agent_path().await;
    let node = resolve_node(&path).await?;
    let mut command = Command::new(node);
    command
        .arg(host)
        .env("PATH", path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    Ok(command)
}

#[tauri::command]
pub async fn native_agent_status(app: AppHandle) -> Result<Value, String> {
    let mut command = match host_command(&app).await {
        Ok(command) => command,
        // Without Node the providers cannot run; say so where their status is shown.
        Err(detail) => {
            return Ok(json!({ "providers": [
                { "id": "claude", "label": "Claude Code", "available": false, "detail": detail },
                { "id": "codex", "label": "Codex", "available": false, "detail": detail },
            ] }))
        }
    };
    host_answer(command.arg("--status")).await
}

/// How much of the user's plan each provider has used.
#[tauri::command]
pub async fn native_agent_limits(app: AppHandle) -> Result<Value, String> {
    host_answer(host_command(&app).await?.arg("--limits")).await
}

/// Run the host for one question and read its JSON answer.
async fn host_answer(command: &mut Command) -> Result<Value, String> {
    let output = timeout(Duration::from_secs(45), command.output())
        .await
        .map_err(|_| "The agent runtime did not answer in time.")?
        .map_err(|_| "Could not start the packaged agent runtime.")?;
    if !output.status.success() {
        return Err("The agent runtime could not check its providers.".into());
    }
    serde_json::from_slice(&output.stdout)
        .map_err(|_| "The agent runtime returned an invalid answer.".into())
}

#[tauri::command]
pub async fn run_native_agent(
    app: AppHandle,
    manager: State<'_, AgentManager>,
    session_id: String,
    input: Value,
    events: Channel<Value>,
) -> Result<(), String> {
    if uuid::Uuid::parse_str(&session_id).is_err()
        || !matches!(
            input.get("type").and_then(Value::as_str),
            Some("turn" | "login" | "warm")
        )
        || input.get("version").and_then(Value::as_u64) != Some(1)
    {
        return Err("Invalid agent operation.".into());
    }
    let host = manager.host(&app).await?;
    host.run(session_id, input, events).await
}

#[tauri::command]
pub async fn answer_native_agent(
    manager: State<'_, AgentManager>,
    session_id: String,
    message: Value,
) -> Result<(), String> {
    if !matches!(
        message.get("type").and_then(Value::as_str),
        Some("tool" | "permission" | "input" | "steer" | "signInCode")
    ) {
        return Err("Invalid agent answer.".into());
    }
    let host = manager
        .running()
        .await
        .filter(|host| host.operations().contains_key(&session_id))
        .ok_or("The agent operation ended.")?;
    host.send(&session_id, message).await
}

#[tauri::command]
pub async fn cancel_native_agent(
    manager: State<'_, AgentManager>,
    session_id: String,
) -> Result<(), String> {
    if let Some(host) = manager.running().await {
        host.cancel(&session_id).await;
    }
    Ok(())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    fn host(script: &str) -> Arc<AgentHost> {
        AgentHost::start(
            Command::new("sh")
                .args(["-c", script])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .kill_on_drop(true),
        )
        .unwrap()
    }

    fn collect() -> (Channel<Value>, Arc<SyncMutex<Vec<Value>>>) {
        let seen = Arc::new(SyncMutex::new(Vec::new()));
        let sink = seen.clone();
        let channel = Channel::new(move |body| {
            sink.lock().unwrap().push(body.deserialize().unwrap());
            Ok(())
        });
        (channel, seen)
    }

    #[tokio::test]
    async fn one_host_serves_several_operations_until_shutdown() {
        let host = host(
            r#"while read -r line; do
                case "$line" in *'"session":"a"'*) s=a;; *) s=b;; esac
                echo "{\"session\":\"$s\",\"event\":{\"from\":\"$s\"}}"
                echo "{\"session\":\"$s\",\"closed\":true}"
            done"#,
        );
        for session in ["a", "b", "a"] {
            let (channel, seen) = collect();
            let result = host.run(session.into(), json!({}), channel).await;
            assert_eq!(result, Ok(()));
            assert_eq!(
                *seen.lock().unwrap(),
                [json!({ "type": "admitted" }), json!({ "from": session })]
            );
        }
        assert!(!*host.closed.borrow());
        host.shutdown().await;
        assert!(*host.closed.borrow());
        let (channel, _) = collect();
        assert!(host.run("a".into(), json!({}), channel).await.is_err());
    }

    #[tokio::test]
    async fn a_host_that_stops_fails_its_operations() {
        let host = host("read -r line");
        let (channel, _) = collect();
        let result = host.run("a".into(), json!({}), channel).await;
        assert!(result.unwrap_err().contains("stopped"));
        assert!(host.operations().is_empty());
    }

    #[tokio::test]
    async fn a_cancelled_operation_ends_when_the_host_confirms_it() {
        let host = host(
            r#"while read -r line; do
                case "$line" in *cancel*) echo '{"session":"a","closed":true}';; esac
            done"#,
        );
        let (channel, _) = collect();
        let running = host.run("a".into(), json!({ "type": "turn" }), channel);
        let cancel = async {
            sleep(Duration::from_millis(50)).await;
            host.cancel("a").await;
        };
        let (result, ()) = timeout(Duration::from_secs(2), async {
            tokio::join!(running, cancel)
        })
        .await
        .unwrap();
        assert_eq!(result, Ok(()));
    }
}
