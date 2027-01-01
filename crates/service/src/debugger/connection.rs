//! One connection to Minecraft over its JSON TCP debugger protocol (8 hex
//! digits + LF, then JSON + LF). A session owns its socket, correlated
//! requests, a bounded event queue and what the game is doing, so reloads wait
//! while scripts are paused and nobody's absence leaves the game stuck.
use super::sources;
use crate::error::{internal, invalid};
use salp_protocol::{DebuggerCommand, DebuggerPlugin, ErrorCode, HostError, PackReload};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, VecDeque},
    net::SocketAddr,
    sync::{
        atomic::{AtomicBool, AtomicU32, Ordering},
        Arc, Mutex, OnceLock, Weak,
    },
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    net::{tcp::OwnedWriteHalf, TcpStream},
    sync::{oneshot, watch, Notify},
    task::JoinHandle,
    time::Instant,
};
const MAX_FRAME: usize = 8 * 1024 * 1024;
pub(crate) const TIMEOUT: Duration = Duration::from_secs(10);
/// A step that finds no more code to stop in lets scripts run on.
const STEP_LIMIT: Duration = Duration::from_secs(1);
const fn times(real: u64, test: u64) -> Duration {
    Duration::from_millis(if cfg!(test) { test } else { real })
}
/// Loads every pack again: Minecraft leaves the world and opens it by itself.
/// Only the host player may do that, and a debugger's commands come from no
/// player. Dedicated servers ignore it.
const RELOAD_PACKS: &str = "execute as @a run reload all";
/// Minecraft that is still in its world this long after [`RELOAD_PACKS`] is
/// paused in the background, and runs it once its window is in front again.
const RELOAD_WAIT: Duration = times(5_000, 1_500);
/// How long Minecraft may take to leave its world for good.
const LEAVE_LIMIT: Duration = times(30_000, 3_000);
/// How long a world that just connected may still be loading. Until then, it
/// may have no player yet and doesn't close.
const LOAD_TIME: Duration = times(10_000, 100);

/// Makes Minecraft on this computer leave its open world, if Salp can tell
/// which it is. Returns whether that reached it.
pub(crate) type CloseWorld = Arc<dyn Fn() -> bool + Send + Sync>;

type Pending = Arc<Mutex<HashMap<u32, oneshot::Sender<Result<Value, HostError>>>>>;
type Answer = oneshot::Receiver<Result<Value, HostError>>;

async fn read_body(
    reader: &mut (impl AsyncRead + Unpin),
    body: &mut Vec<u8>,
) -> Result<(), HostError> {
    let mut header = [0; 9];
    reader.read_exact(&mut header).await.map_err(internal)?;
    if header[8] != b'\n' || !header[..8].iter().all(u8::is_ascii_hexdigit) {
        return Err(invalid("Invalid debugger frame header"));
    }
    let length = usize::from_str_radix(std::str::from_utf8(&header[..8]).map_err(invalid)?, 16)
        .map_err(invalid)?;
    if length == 0 || length > MAX_FRAME {
        return Err(invalid("Debugger frame exceeds size limit"));
    }
    body.resize(length, 0);
    reader.read_exact(body).await.map_err(internal)?;
    Ok(())
}
pub(crate) async fn read_frame(reader: &mut (impl AsyncRead + Unpin)) -> Result<Value, HostError> {
    let mut body = Vec::new();
    read_body(reader, &mut body).await?;
    serde_json::from_slice(&body).map_err(invalid)
}
fn encode_frame(value: &Value) -> Result<Vec<u8>, HostError> {
    let mut frame = vec![0; 9];
    serde_json::to_writer(&mut frame, value).map_err(invalid)?;
    frame.push(b'\n');
    let length = frame.len() - 9;
    if length > MAX_FRAME {
        return Err(invalid("Debugger frame exceeds size limit"));
    }
    frame[..9].copy_from_slice(format!("{length:08x}\n").as_bytes());
    Ok(frame)
}
pub(crate) async fn write_frame(
    writer: &mut (impl AsyncWrite + Unpin),
    value: &Value,
) -> Result<(), HostError> {
    let frame = encode_frame(value)?;
    writer.write_all(&frame).await.map_err(internal)
}
/// A frame on its way to Minecraft. Dropping it halfway, as on a timeout or
/// when the caller gives up, hangs up: later frames would get lost in it.
struct Sending<'a> {
    session: &'a Session,
    writer: &'a mut Option<OwnedWriteHalf>,
    frame: Vec<u8>,
    sent: usize,
}
impl Drop for Sending<'_> {
    fn drop(&mut self) {
        if self.sent > 0 && self.sent < self.frame.len() {
            // Without its writer, the connection closes with its reader.
            self.writer.take();
            self.session.reader.abort();
            if self.session.connected() {
                self.session.inbox.close("Minecraft stopped reading");
            }
        }
    }
}
fn enqueue(events: &Mutex<VecDeque<Value>>, event: Value) {
    let mut events = events.lock().unwrap();
    let stopped = event["event"]["type"] == "StoppedEvent";
    if stopped {
        // The most recent pause is authoritative, even during an output flood.
        events.retain(|queued| queued["event"]["type"] != "StoppedEvent");
    }
    if events.len() == 512 {
        let expendable = events
            .iter()
            .position(|queued| queued["event"]["type"] == "PrintEvent");
        if let Some(index) = expendable {
            events.remove(index);
        } else if event["event"]["type"] == "PrintEvent" {
            return;
        } else if let Some(index) = events
            .iter()
            .position(|queued| queued["event"]["type"] != "StoppedEvent")
        {
            events.remove(index);
        } else {
            return;
        }
    }
    events.push_back(event);
}
/// Inbound peers from another computer only claim to be Minecraft, so the user
/// must confirm the address before a passcode is sent. Loopback peers are local.
fn passcode_needs_confirmation(
    untrusted_peer: bool,
    passcode: Option<&str>,
    confirmed_peer_address: Option<&str>,
    peer_address: &str,
) -> bool {
    untrusted_peer
        && passcode.is_some_and(|code| !code.is_empty())
        && confirmed_peer_address != Some(peer_address)
}
// Removing this guard also cleans up requests if their caller cancels the future.
struct PendingRequest<'a> {
    pending: &'a Pending,
    sequence: u32,
}
impl Drop for PendingRequest<'_> {
    fn drop(&mut self) {
        self.pending.lock().unwrap().remove(&self.sequence);
    }
}
#[derive(Default)]
struct Breakpoints {
    sources: BTreeMap<String, Vec<u32>>,
    remote_paths: BTreeSet<String>,
}
/// What Minecraft's scripts are doing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    /// Connected; the world waits for `resume`.
    Starting,
    Running,
    Paused,
    /// Stepping since then: it usually pauses again at once.
    Stepping(Instant),
    /// Asked to continue; Minecraft hasn't answered yet.
    Continuing,
}

#[derive(Debug, Clone, Copy)]
struct Flow {
    connected: bool,
    /// A debugger follows this session and decides when a pause ends.
    debugged: bool,
    phase: Phase,
    /// The thread that last ran or paused.
    thread: Option<u64>,
    /// The strongest reload to run once scripts run.
    pending: Option<PackReload>,
    /// What builds since the connection opened still need.
    stale: Option<PackReload>,
    /// When Minecraft was asked to load its packs again. The connection ends
    /// once it does, and what builds until then is loaded with them.
    reloading: Option<Instant>,
    /// It didn't yet, so it most likely waits for its window to be in front.
    waits: bool,
    /// The user wants out of the world. Nothing reloads it any more.
    leaving: bool,
}

/// The parts of a message that say whether it matters here. Minecraft streams
/// diagnostics all the time. Keep their payloads out of the debugger queue.
#[derive(Deserialize)]
struct Head<'a> {
    #[serde(borrow, default, rename = "type")]
    kind: Option<std::borrow::Cow<'a, str>>,
    #[serde(borrow, default)]
    event: Option<EventHead<'a>>,
}
#[derive(Deserialize)]
struct EventHead<'a> {
    #[serde(borrow, default, rename = "type")]
    kind: Option<std::borrow::Cow<'a, str>>,
}
impl Head<'_> {
    fn matters(&self) -> bool {
        self.kind.as_deref() == Some("response")
            || matches!(
                self.event.as_ref().and_then(|event| event.kind.as_deref()),
                Some("StoppedEvent" | "ThreadEvent" | "PrintEvent" | "NotificationEvent")
            )
    }
}

/// The reading half's share of a session.
#[derive(Clone)]
struct Inbox {
    samples: Arc<Samples>,
    events: Arc<Mutex<VecDeque<Value>>>,
    ready: Arc<Notify>,
    pending: Pending,
    flow: Arc<watch::Sender<Flow>>,
}
impl Inbox {
    fn receive(&self, message: Value) {
        if message["type"] == "response" {
            let Some(sequence) = message["request_seq"]
                .as_u64()
                .and_then(|sequence| u32::try_from(sequence).ok())
            else {
                return;
            };
            let Some(reply) = self.pending.lock().unwrap().remove(&sequence) else {
                return;
            };
            let failed = message.get("error").is_some_and(|error| match error {
                Value::Null | Value::Bool(false) => false,
                Value::String(text) => !text.is_empty(),
                _ => true,
            });
            let _ = reply.send(if failed {
                Err(invalid(message["error"].to_string()))
            } else {
                Ok(message["body"].clone())
            });
            return;
        }
        let event = &message["event"];
        let thread = event["thread"].as_u64();
        match event["type"].as_str() {
            Some("StoppedEvent") => {
                self.flow.send_modify(|flow| {
                    flow.thread = thread.or(flow.thread);
                    if flow.phase != Phase::Starting {
                        flow.phase = Phase::Paused;
                    }
                });
            }
            Some("ThreadEvent") if event["reason"] != "exited" => {
                self.flow
                    .send_modify(|flow| flow.thread = thread.or(flow.thread));
            }
            _ => {}
        }
        self.tell(message);
    }
    /// Queue an event for the debugger, if one listens.
    fn tell(&self, event: Value) {
        if self.flow.borrow().debugged {
            enqueue(&self.events, event);
            self.ready.notify_waiters();
        }
    }
    fn close(&self, reason: &str) {
        self.tell(json!({"type":"disconnected","message":reason}));
        self.flow.send_modify(|flow| flow.connected = false);
        for (_, reply) in self.pending.lock().unwrap().drain() {
            let _ = reply.send(Err(invalid("Debugger disconnected")));
        }
        self.ready.notify_waiters();
    }
}

mod diagnostics;
use diagnostics::{Samples, Subscription};

pub(crate) struct Session {
    /// A replacement world can have the same peer address and packs.
    pub(crate) world: String,
    pub(crate) peer: SocketAddr,
    pub(crate) loopback: bool,
    inbound: bool,
    version: u32,
    pub(crate) plugins: Vec<DebuggerPlugin>,
    pub(crate) requires_passcode: bool,
    configured: Arc<AtomicBool>,
    /// Minecraft sent something after the handshake, so it accepted it.
    accepted: Arc<AtomicBool>,
    target: Mutex<Option<String>>,
    pub(super) maps: Mutex<sources::SourceMappings>,
    breakpoints: tokio::sync::Mutex<Breakpoints>,
    /// `None` once the connection was hung up.
    writer: tokio::sync::Mutex<Option<OwnedWriteHalf>>,
    inbox: Inbox,
    subscription: tokio::sync::Mutex<Subscription>,
    sequence: AtomicU32,
    reader: JoinHandle<()>,
    close_world: OnceLock<CloseWorld>,
    /// The Dedicated Server this process runs; it ignores [`RELOAD_PACKS`].
    server: AtomicBool,
    opened: Instant,
}
impl Drop for Session {
    fn drop(&mut self) {
        self.reader.abort();
    }
}
impl Session {
    /// Read Minecraft's greeting. The world waits until [`Self::configure`]
    /// and [`Self::start`].
    pub(crate) async fn open(socket: TcpStream, inbound: bool) -> Result<Arc<Self>, HostError> {
        let peer = socket.peer_addr().map_err(internal)?;
        let mut socket = socket;
        let (protocol, initial) = tokio::time::timeout(TIMEOUT, async {
            let mut initial = Vec::new();
            loop {
                let message = read_frame(&mut socket).await?;
                if message["type"] == "event" && message["event"]["type"] == "ProtocolEvent" {
                    break Ok::<_, HostError>((message["event"].clone(), initial));
                }
                if initial.len() >= 512 {
                    return Err(invalid("Missing debugger handshake"));
                }
                initial.push(message);
            }
        })
        .await
        .map_err(|_| invalid("Debugger attach timed out"))??;
        let version = protocol["version"]
            .as_u64()
            .and_then(|version| u32::try_from(version).ok())
            .unwrap_or(0);
        if !(6..=11).contains(&version) {
            return Err(HostError::new(
                ErrorCode::ProtocolMismatch,
                format!("Unsupported Minecraft debugger protocol {version}; supported: 6–11"),
            ));
        }
        // A world without script packs advertises none; commands still work.
        let plugins = protocol["plugins"]
            .as_array()
            .map_or(&[][..], Vec::as_slice)
            .iter()
            .map(|plugin| {
                let text = |key: &str, missing: &str| {
                    plugin[key]
                        .as_str()
                        .map(str::to_owned)
                        .ok_or_else(|| invalid(missing))
                };
                Ok(DebuggerPlugin {
                    name: text("name", "Minecraft advertised a script pack without a name")?,
                    module_uuid: text(
                        "module_uuid",
                        "Minecraft advertised a script pack without a module UUID",
                    )?,
                })
            })
            .collect::<Result<Vec<_>, HostError>>()?;
        let (mut half, writer) = socket.into_split();
        let inbox = Inbox {
            samples: Arc::default(),
            events: Arc::default(),
            ready: Arc::default(),
            pending: Arc::default(),
            flow: Arc::new(
                watch::channel(Flow {
                    connected: true,
                    debugged: !inbound,
                    phase: Phase::Starting,
                    thread: None,
                    pending: None,
                    stale: None,
                    reloading: None,
                    waits: false,
                    leaving: false,
                })
                .0,
            ),
        };
        for message in initial {
            if message["event"]["type"] == "SchemaEvent" {
                inbox
                    .samples
                    .store(true, serde_json::to_vec(&message).map_err(invalid)?);
            } else {
                inbox.receive(message);
            }
        }
        let configured = Arc::new(AtomicBool::new(false));
        let accepted = Arc::new(AtomicBool::new(false));
        let reader = tokio::spawn({
            let (inbox, configured, accepted) =
                (inbox.clone(), configured.clone(), accepted.clone());
            async move {
                let mut body = Vec::new();
                let error = loop {
                    if let Err(error) = read_body(&mut half, &mut body).await {
                        break error;
                    }
                    if configured.load(Ordering::Acquire) {
                        accepted.store(true, Ordering::Release);
                    }
                    match serde_json::from_slice::<Head>(&body) {
                        Ok(head) if !head.matters() => {
                            let kind = head.event.and_then(|event| event.kind);
                            let schema = kind.as_deref() == Some("SchemaEvent");
                            if schema
                                || (kind.as_deref() == Some("StatEvent2")
                                    && inbox.samples.enabled.load(Ordering::Acquire))
                            {
                                inbox.samples.store(schema, std::mem::take(&mut body));
                            }
                            continue;
                        }
                        Ok(_) => {}
                        Err(error) => break invalid(error),
                    }
                    match serde_json::from_slice(&body) {
                        Ok(message) => inbox.receive(message),
                        Err(error) => break invalid(error),
                    }
                };
                inbox.close(&error.message);
            }
        });
        let session = Arc::new(Self {
            world: uuid::Uuid::new_v4().to_string(),
            peer,
            loopback: peer.ip().to_canonical().is_loopback(),
            inbound,
            version,
            plugins,
            requires_passcode: protocol["require_passcode"] == true,
            configured,
            accepted,
            target: Mutex::default(),
            maps: Mutex::default(),
            breakpoints: tokio::sync::Mutex::default(),
            writer: tokio::sync::Mutex::new(Some(writer)),
            inbox,
            subscription: Default::default(),
            sequence: AtomicU32::new(1),
            reader,
            close_world: OnceLock::new(),
            server: AtomicBool::new(false),
            opened: Instant::now(),
        });
        tokio::spawn(supervise(
            Arc::downgrade(&session),
            session.inbox.flow.subscribe(),
        ));
        Ok(session)
    }

    /// Leave the world for good through `close`.
    pub(crate) fn leave_with(&self, close: CloseWorld) {
        let _ = self.close_world.set(close);
    }
    fn flow(&self) -> Flow {
        *self.inbox.flow.borrow()
    }
    pub(crate) fn connected(&self) -> bool {
        self.flow().connected
    }
    pub(crate) fn configured(&self) -> bool {
        self.configured.load(Ordering::Acquire)
    }
    /// The script pack this connection debugs, once configured.
    pub(crate) fn target(&self) -> Option<String> {
        self.target.lock().unwrap().clone()
    }
    /// Whether Minecraft closed the connection right after a handshake with a passcode.
    pub(crate) fn passcode_rejected(&self) -> bool {
        self.requires_passcode && self.configured() && !self.accepted.load(Ordering::Acquire)
    }
    /// Call `on_change` whenever something happened, until the connection ends.
    pub(crate) async fn watch(&self, on_change: impl Fn()) {
        let mut flow = self.inbox.flow.subscribe();
        while flow.borrow_and_update().connected {
            on_change();
            if flow.changed().await.is_err() {
                return;
            }
        }
    }
    /// Resolves once the world runs or the connection ended.
    pub(crate) async fn started(&self) {
        let mut flow = self.inbox.flow.subscribe();
        let _ = flow
            .wait_for(|flow| !flow.connected || flow.phase != Phase::Starting)
            .await;
    }

    /// Finish the handshake, debugging `target`; without one, only commands work.
    pub(crate) async fn configure(
        &self,
        target: Option<&str>,
        passcode: Option<&str>,
    ) -> Result<(), HostError> {
        let mut writer = self.writer.lock().await;
        // Manifests may spell UUIDs in any case; echo the spelling Minecraft advertised.
        let target = target
            .map(|target| {
                self.plugins
                    .iter()
                    .find(|plugin| plugin.module_uuid.eq_ignore_ascii_case(target))
                    .map(|plugin| plugin.module_uuid.clone())
                    .ok_or_else(|| invalid("This script pack is not loaded in Minecraft"))
            })
            .transpose()?;
        if self.configured() {
            return if self.target() == target {
                Ok(())
            } else {
                Err(invalid(
                    "This connection already debugs another script pack. Rejoin the world to change it.",
                ))
            };
        }
        let passcode = passcode.filter(|passcode| !passcode.is_empty());
        if self.requires_passcode && passcode.is_none() {
            return Err(invalid("Enter the debugger passcode shown by Minecraft"));
        }
        let mut message = json!({"type":"protocol","version":self.version});
        if let Some(target) = &target {
            message["target_module_uuid"] = target.as_str().into();
        }
        if let Some(passcode) = passcode {
            message["passcode"] = passcode.into();
        }
        tokio::time::timeout(TIMEOUT, self.write(&mut writer, &message))
            .await
            .map_err(|_| invalid("Minecraft handshake timed out"))??;
        *self.target.lock().unwrap() = target;
        self.configured.store(true, Ordering::Release);
        Ok(())
    }

    /// Whether the user must confirm the address before `passcode` goes there.
    pub(super) fn needs_confirmation(
        &self,
        passcode: Option<&str>,
        confirmed_peer_address: Option<&str>,
    ) -> bool {
        passcode_needs_confirmation(
            self.inbound && !self.loopback,
            passcode,
            confirmed_peer_address,
            &self.peer.to_string(),
        )
    }

    /// Let the world run. Does nothing once it does.
    pub(crate) async fn start(&self) -> Result<(), HostError> {
        self.require_ready()?;
        // The lock keeps a second caller from resuming twice.
        let mut writer = self.writer.lock().await;
        if self.flow().phase != Phase::Starting {
            return Ok(());
        }
        // Before asking: Minecraft may pause at once. Whatever waits for running
        // scripts still comes after `resume`, as the lock is held until then.
        self.set_phase(Phase::Starting, Phase::Running);
        // Nothing waits in a world without scripts, and Minecraft logs a
        // warning about the message there. Before 3 it didn't name its scripts.
        if self.plugins.is_empty() && self.version >= 3 {
            return Ok(());
        }
        let resumed =
            tokio::time::timeout(TIMEOUT, self.write(&mut writer, &json!({"type":"resume"})))
                .await
                .map_err(|_| invalid("Debugger request timed out"))
                .and_then(|written| written);
        if resumed.is_err() {
            self.set_phase(Phase::Running, Phase::Starting);
        }
        resumed
    }

    /// Move from `from` to `to`, unless something else happened meanwhile.
    fn set_phase(&self, from: Phase, to: Phase) {
        self.inbox.flow.send_if_modified(|flow| {
            let applies = flow.phase == from;
            if applies {
                flow.phase = to;
            }
            applies
        });
    }

    /// A debugger takes over; it sees what happens from now on.
    pub(crate) fn follow(&self) {
        let mut thread = None;
        self.inbox.flow.send_modify(|flow| {
            flow.debugged = true;
            thread = flow.thread;
        });
        self.inbox.events.lock().unwrap().clear();
        if let Some(thread) = thread {
            self.inbox.tell(
                json!({"type":"event","event":{"type":"ThreadEvent","reason":"started","thread":thread}}),
            );
        }
    }

    /// The debugger leaves and the game plays on: nothing may pause it any more.
    pub(crate) async fn unfollow(&self) {
        let paths = {
            let mut breakpoints = self.breakpoints.lock().await;
            breakpoints.sources.clear();
            std::mem::take(&mut breakpoints.remote_paths)
        };
        if self.configured() {
            for path in paths {
                let cleared = self
                    .request(
                        DebuggerCommand::SetBreakpoints,
                        json!({"path":path,"breakpoints":[]}),
                    )
                    .await;
                if cleared.is_err() {
                    break;
                }
            }
            let _ = self
                .notify(json!({"type":"stopOnException","stopOnException":false}))
                .await;
        }
        *self.maps.lock().unwrap() = Default::default();
        self.inbox.flow.send_modify(|flow| flow.debugged = false);
        self.inbox.events.lock().unwrap().clear();
    }

    /// End waiting requests and polls, such as before the debugger leaves.
    pub(super) fn interrupt(&self) {
        for (_, reply) in self.inbox.pending.lock().unwrap().drain() {
            let _ = reply.send(Err(invalid("Debugger detached")));
        }
        self.inbox.ready.notify_waiters();
    }
    pub(super) fn disconnect(&self) {
        self.inbox.flow.send_modify(|flow| flow.connected = false);
        self.reader.abort();
        self.interrupt();
    }
    pub(super) async fn shutdown(&self) -> Result<(), HostError> {
        match self.writer.lock().await.as_mut() {
            Some(writer) => writer.shutdown().await.map_err(internal),
            None => Ok(()),
        }
    }

    /// Wait up to `wait` for events, then take them. Also returns whether
    /// Minecraft is still connected.
    pub(super) async fn poll(&self, wait: Duration) -> (Vec<Value>, bool) {
        if !wait.is_zero() {
            let ready = self.inbox.ready.notified();
            tokio::pin!(ready);
            // Register before checking so an event queued in between still wakes us.
            ready.as_mut().enable();
            if self.inbox.events.lock().unwrap().is_empty() && self.connected() {
                let _ = tokio::time::timeout(wait, ready).await;
            }
        }
        // Read first: what arrives before the connection ends is never lost.
        let connected = self.connected();
        let events = self.inbox.events.lock().unwrap().drain(..).collect();
        (events, connected)
    }

    /// Whether the connection ended so that the packs load again.
    pub(crate) fn rejoins(&self) -> bool {
        let flow = self.flow();
        !flow.leaving && flow.reloading.is_some()
    }
    /// Whether Minecraft loads its packs again only once the user returns to it.
    pub(crate) fn waits(&self) -> bool {
        self.flow().waits
    }
    /// Whether reloads wait for a debugger to continue.
    pub(crate) fn paused(&self) -> bool {
        let flow = self.flow();
        flow.debugged && matches!(flow.phase, Phase::Paused | Phase::Stepping(_))
    }
    /// What builds since the connection opened still need loaded again.
    pub(crate) fn stale(&self) -> Option<PackReload> {
        self.flow().stale
    }
    /// The reload that was asked for and still waits.
    pub(crate) fn pending(&self) -> Option<PackReload> {
        self.flow().pending
    }
    /// A build needs `need` loaded again; `run` is what the project's policy
    /// makes of that.
    pub(crate) fn built(&self, need: PackReload, run: Option<PackReload>) {
        let mut covered = false;
        self.inbox.flow.send_modify(|flow| {
            covered = flow.reloading.is_some();
            if !covered {
                flow.stale = flow.stale.max(Some(need));
            }
        });
        match run {
            // Asking on each build would reload the world as often once the user is back.
            Some(PackReload::Packs) if covered => {}
            Some(run) => self.queue(run),
            None if covered => {}
            None => self.tell_reload(need, "needed"),
        }
    }
    /// Reload as soon as scripts run, also where Minecraft was asked already
    /// and waits: the user may have missed that, or it got lost.
    pub(crate) fn ask_reload(&self, mut reload: PackReload) {
        if reload == PackReload::Packs && self.is_server() {
            reload = PackReload::Scripts;
            self.inbox.tell(json!({"type":"event","event":{
                "type":"NotificationEvent",
                "message":"The Dedicated Server only reloads scripts and functions this way. Restart it to load everything.",
            }}));
        }
        if reload == PackReload::Packs {
            let mut asked = false;
            self.inbox.flow.send_modify(|flow| {
                if std::mem::take(&mut flow.waits) {
                    flow.reloading = None;
                }
                asked = flow.reloading.is_some();
            });
            if asked {
                return;
            }
        }
        self.queue(reload);
    }
    /// While scripts are paused, the strongest reload asked for waits until
    /// they continue.
    fn queue(&self, reload: PackReload) {
        let mut held = false;
        self.inbox.flow.send_modify(|flow| {
            flow.pending = flow.pending.max(Some(reload));
            held = matches!(flow.phase, Phase::Paused | Phase::Stepping(_));
        });
        if held {
            self.tell_reload(reload, "held");
        }
    }
    /// Minecraft never says whether that worked.
    async fn reload(&self, reload: PackReload) -> Result<(), HostError> {
        let packs = reload == PackReload::Packs;
        self.inbox.flow.send_modify(|flow| {
            flow.pending = flow.pending.filter(|pending| *pending > reload);
            flow.stale = flow.stale.filter(|stale| *stale > reload);
            if packs {
                flow.reloading = Some(Instant::now());
                flow.waits = false;
            }
        });
        self.send_command(if packs { RELOAD_PACKS } else { "reload" })
            .await?;
        self.tell_reload(reload, "sent");
        Ok(())
    }
    pub(crate) fn is_server(&self) -> bool {
        self.server.load(Ordering::Acquire)
    }
    pub(crate) fn mark_server(&self) {
        self.server.store(true, Ordering::Release);
    }
    /// Whether Minecraft can be asked to leave its world for good.
    pub(crate) fn can_leave(&self) -> bool {
        let flow = self.flow();
        let busy = flow.leaving || (flow.reloading.is_some() && !flow.waits);
        flow.connected && flow.phase == Phase::Running && !busy
    }
    /// Take Minecraft back to its menu. Returns whether it left the world.
    pub(crate) async fn leave(&self) -> bool {
        if !self.can_leave() {
            return false;
        }
        self.inbox.flow.send_modify(|flow| flow.leaving = true);
        // A world that is still loading doesn't close.
        tokio::time::sleep_until(self.opened + LOAD_TIME).await;
        let mut flow = self.inbox.flow.subscribe();
        let left = self.close_world().await
            && tokio::time::timeout(LEAVE_LIMIT, flow.wait_for(|flow| !flow.connected))
                .await
                .is_ok();
        if !left {
            self.inbox.flow.send_modify(|flow| flow.leaving = false);
        }
        left
    }
    async fn close_world(&self) -> bool {
        let Some(close) = self.close_world.get().cloned() else {
            return false;
        };
        // Files and another program, so not on this thread.
        tokio::task::spawn_blocking(move || close())
            .await
            .unwrap_or(false)
    }
    /// Minecraft still has its packs to load.
    fn wait_for_minecraft(&self) {
        self.inbox.flow.send_modify(|flow| {
            flow.waits = true;
            flow.stale = Some(PackReload::Packs);
        });
        self.tell_reload(PackReload::Packs, "waiting");
    }
    /// Scripts were loaded again, however that happened.
    pub(crate) fn tell_reload(&self, reload: PackReload, state: &str) {
        self.inbox.tell(
            json!({"type":"event","event":{"type":"ReloadEvent","reload":reload,"state":state}}),
        );
    }

    pub(super) async fn command(
        &self,
        command: DebuggerCommand,
        args: Value,
    ) -> Result<Value, HostError> {
        let moving = match command {
            DebuggerCommand::SetBreakpoints => return self.set_breakpoints(args).await,
            DebuggerCommand::Resume => return self.start().await.map(|()| Value::Null),
            DebuggerCommand::Continue => Phase::Continuing,
            DebuggerCommand::Next | DebuggerCommand::StepIn | DebuggerCommand::StepOut => {
                Phase::Stepping(Instant::now())
            }
            DebuggerCommand::StackTrace => {
                let mut frames = self.request(command, args).await?;
                self.maps.lock().unwrap().frames(&mut frames);
                return Ok(frames);
            }
            _ => return self.request(command, args).await,
        };
        // Before asking: Minecraft may pause again before its answer is handled.
        self.set_phase(Phase::Paused, moving);
        let result = self.request(command, args).await;
        match (&result, moving) {
            (Ok(_), Phase::Continuing) => self.set_phase(moving, Phase::Running),
            (Ok(_), _) => {}
            (Err(_), _) => self.set_phase(moving, Phase::Paused),
        }
        result
    }

    /// Minecraft takes the complete line set per generated file, so merge every
    /// authored file that maps into it and report results for the requested one.
    async fn set_breakpoints(&self, args: Value) -> Result<Value, HostError> {
        let path = args["path"]
            .as_str()
            .ok_or_else(|| invalid("Breakpoint source is required"))?
            .to_owned();
        let lines: Vec<u32> =
            serde_json::from_value(args["breakpoints"].clone()).map_err(invalid)?;
        let mut state = self.breakpoints.lock().await;
        state.sources.insert(path.clone(), lines.clone());
        let mut generated: BTreeMap<String, BTreeSet<u32>> = BTreeMap::new();
        let mut bound: BTreeMap<(String, u32), (u32, Vec<sources::Position>)> = BTreeMap::new();
        {
            let maps = self.maps.lock().unwrap();
            for (source, lines) in &state.sources {
                for line in lines {
                    if let Some((line_bound, positions)) = maps.bind(source, *line) {
                        for pos in &positions {
                            generated
                                .entry(pos.path.clone())
                                .or_default()
                                .insert(pos.line);
                        }
                        bound.insert((source.clone(), *line), (line_bound, positions));
                    }
                }
            }
        }
        for remote in &state.remote_paths {
            generated.entry(remote.clone()).or_default();
        }
        // A partial failure may still install some remote breakpoints. Retain
        // every attempted path so the next update can clear them too.
        state.remote_paths.extend(generated.keys().cloned());
        let mut verified: BTreeMap<(String, u32), bool> = BTreeMap::new();
        for (remote, lines) in &generated {
            let lines: Vec<_> = lines.iter().copied().collect();
            let response = self
                .request(
                    DebuggerCommand::SetBreakpoints,
                    json!({"path":remote,"breakpoints":lines}),
                )
                .await?;
            for (i, line) in lines.iter().enumerate() {
                verified.insert(
                    (remote.clone(), *line),
                    response["breakpoints"][i]["verified"] == true,
                );
            }
        }
        state.remote_paths = generated
            .into_iter()
            .filter(|(_, lines)| !lines.is_empty())
            .map(|(path, _)| path)
            .collect();
        let breakpoints: Vec<_> = lines
            .into_iter()
            .map(|line| match bound.get(&(path.clone(), line)) {
                None => json!({
                    "line": line,
                    "verified": false,
                    "message": "No code on or after this line maps to the compiled script",
                }),
                Some((line_bound, positions)) => {
                    let accepted = positions.iter().all(|p| {
                        verified.get(&(p.path.clone(), p.line)).copied().unwrap_or(false)
                    });
                    json!({
                        "line": line,
                        "boundLine": line_bound,
                        "verified": accepted,
                        "message": if accepted { None } else { Some("Minecraft rejected this breakpoint. Rebuild, reload the world and reconnect.") },
                    })
                }
            })
            .collect();
        Ok(json!({"breakpoints":breakpoints}))
    }
    fn require_ready(&self) -> Result<(), HostError> {
        if !self.connected() {
            return Err(invalid("Debugger is disconnected"));
        }
        if !self.configured() {
            return Err(invalid(
                "Choose a script pack and enter its required passcode first",
            ));
        }
        Ok(())
    }
    /// Sends a message Minecraft does not answer.
    pub(super) async fn notify(&self, message: Value) -> Result<(), HostError> {
        self.require_ready()?;
        tokio::time::timeout(TIMEOUT, async {
            self.write(&mut *self.writer.lock().await, &message).await
        })
        .await
        .map_err(|_| invalid("Debugger request timed out"))?
    }
    pub(super) async fn run_command(&self, command: &str) -> Result<(), HostError> {
        let command = command.trim().trim_start_matches('/');
        if command.is_empty() {
            return Err(invalid("Enter a Minecraft command"));
        }
        // The debugger must learn about reloads, whoever asks for them.
        let mut words = command.split_whitespace();
        let reload = match (words.next(), words.next(), words.next()) {
            (Some("reload"), None, _) => PackReload::Scripts,
            (Some("reload"), Some("all"), None) => PackReload::Packs,
            _ => return self.send_command(command).await,
        };
        self.require_ready()?;
        self.ask_reload(reload);
        Ok(())
    }
    async fn send_command(&self, command: &str) -> Result<(), HostError> {
        // Protocol 8 flattened the command envelope (Mojang's "Cereal" serialization).
        let message = if self.version >= 8 {
            json!({"type":"minecraftCommand","command":command,"dimension_type":"overworld"})
        } else {
            json!({"type":"minecraftCommand","command":{"command":command,"dimension_type":"overworld"}})
        };
        self.notify(message).await
    }
    /// Write all of `message`, or hang up.
    async fn write(
        &self,
        writer: &mut Option<OwnedWriteHalf>,
        message: &Value,
    ) -> Result<(), HostError> {
        let mut sending = Sending {
            session: self,
            writer,
            frame: encode_frame(message)?,
            sent: 0,
        };
        while sending.sent < sending.frame.len() {
            let writer = sending
                .writer
                .as_mut()
                .ok_or_else(|| invalid("Debugger is disconnected"))?;
            match writer.write(&sending.frame[sending.sent..]).await {
                Ok(0) => return Err(invalid("Debugger is disconnected")),
                Ok(sent) => sending.sent += sent,
                Err(error) => return Err(internal(error)),
            }
        }
        Ok(())
    }
    /// Wait for the answer to request `sequence`.
    fn register(&self, sequence: u32) -> Result<(PendingRequest<'_>, Answer), HostError> {
        let (tx, rx) = oneshot::channel();
        self.inbox.pending.lock().unwrap().insert(sequence, tx);
        let pending = PendingRequest {
            pending: &self.inbox.pending,
            sequence,
        };
        // Whoever ends the connection says so before it ends waiting requests,
        // so only one registered before that is sure to hear of it.
        if !self.connected() {
            return Err(invalid("Debugger is disconnected"));
        }
        Ok((pending, rx))
    }
    async fn request(&self, command: DebuggerCommand, args: Value) -> Result<Value, HostError> {
        self.require_ready()?;
        let sequence = self.sequence.fetch_add(1, Ordering::Relaxed);
        let (_pending, rx) = self.register(sequence)?;
        let message = json!({"type":"request","request":{"request_seq":sequence,"command":command.wire_name(),"args":args}});
        tokio::time::timeout(TIMEOUT, async {
            self.write(&mut *self.writer.lock().await, &message).await?;
            rx.await.map_err(internal)?
        })
        .await
        .map_err(|_| invalid("Debugger request timed out"))
        .and_then(|result| result)
    }
}

/// Runs held reloads once scripts run, and ends pauses nobody follows.
async fn supervise(session: Weak<Session>, mut changes: watch::Receiver<Flow>) {
    let loaded = Instant::now() + LOAD_TIME;
    loop {
        let flow = *changes.borrow_and_update();
        if !flow.connected {
            return;
        }
        let pending = flow.pending.filter(|_| !flow.leaving);
        let mut until = flow
            .reloading
            .filter(|_| !flow.waits)
            .map(|at| at + RELOAD_WAIT);
        if until.is_some_and(|limit| limit <= Instant::now()) {
            let Some(session) = session.upgrade() else {
                return;
            };
            session.wait_for_minecraft();
            continue;
        }
        match (flow.phase, pending) {
            // Until then the world is about to close; what it still needs runs in the next one.
            (Phase::Running, Some(PackReload::Packs))
                if until.is_none() && Instant::now() < loaded =>
            {
                until = Some(loaded);
            }
            (Phase::Running, Some(reload)) if until.is_none() => {
                let Some(session) = session.upgrade() else {
                    return;
                };
                if session.reload(reload).await.is_ok() {
                    continue;
                }
            }
            (Phase::Paused, _) if !flow.debugged => {
                let Some(session) = session.upgrade() else {
                    return;
                };
                let args = json!({"threadId":flow.thread.unwrap_or_default()});
                if session
                    .command(DebuggerCommand::Continue, args)
                    .await
                    .is_ok()
                {
                    continue;
                }
                until = Some(Instant::now() + STEP_LIMIT);
            }
            (Phase::Stepping(at), _) => {
                let limit = at + STEP_LIMIT;
                if limit <= Instant::now() {
                    let Some(session) = session.upgrade() else {
                        return;
                    };
                    session.set_phase(flow.phase, Phase::Running);
                    continue;
                }
                until = Some(limit);
            }
            _ => {}
        }
        let changed = match until {
            Some(until) => tokio::time::timeout_at(until, changes.changed()).await,
            None => Ok(changes.changed().await),
        };
        if matches!(changed, Ok(Err(_))) {
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{within, PATIENCE};

    #[test]
    fn console_flood_preserves_the_latest_pause_and_stays_bounded() {
        let queue = Mutex::new(VecDeque::new());
        enqueue(
            &queue,
            json!({"type":"event","event":{"type":"StoppedEvent","thread":1}}),
        );
        for i in 0..2048 {
            enqueue(
                &queue,
                json!({"type":"event","event":{"type":"PrintEvent","message":i}}),
            );
        }
        assert_eq!(queue.lock().unwrap().len(), 512);
        assert!(
            queue
                .lock()
                .unwrap()
                .iter()
                .any(|event| event["event"]["type"] == "StoppedEvent"
                    && event["event"]["thread"] == 1)
        );
        enqueue(
            &queue,
            json!({"type":"event","event":{"type":"StoppedEvent","thread":2}}),
        );
        for i in 0..2048 {
            enqueue(
                &queue,
                json!({"type":"event","event":{"type":"PrintEvent","message":i}}),
            );
        }
        let queue = queue.lock().unwrap();
        let stops: Vec<_> = queue
            .iter()
            .filter(|event| event["event"]["type"] == "StoppedEvent")
            .collect();
        assert_eq!(stops.len(), 1);
        assert_eq!(stops[0]["event"]["thread"], 2);
        assert_eq!(queue.len(), 512);
    }
    #[tokio::test]
    async fn codec_handles_fragmentation_unicode_and_multiple_frames() {
        let (mut tx, mut rx) = tokio::io::duplex(32);
        let task = tokio::spawn(async move {
            write_frame(&mut tx, &json!({"message":"🐟"}))
                .await
                .unwrap();
            write_frame(&mut tx, &json!({"type":"response"}))
                .await
                .unwrap();
        });
        assert_eq!(read_frame(&mut rx).await.unwrap()["message"], "🐟");
        assert_eq!(read_frame(&mut rx).await.unwrap()["type"], "response");
        task.await.unwrap();
    }
    #[tokio::test]
    async fn rejects_malformed_and_oversized_frames() {
        for header in [b"ffffffff\n", b"00000000\n", b"0000000z\n", b"00000001x"] {
            assert!(read_frame(&mut &header[..]).await.is_err());
        }
    }
    #[test]
    fn remote_peers_must_be_confirmed_before_receiving_a_passcode() {
        let peer = "192.0.2.1:19144";
        assert!(passcode_needs_confirmation(
            true,
            Some("secret"),
            None,
            peer
        ));
        assert!(passcode_needs_confirmation(
            true,
            Some("secret"),
            Some("192.0.2.9:1"),
            peer
        ));
        assert!(!passcode_needs_confirmation(
            true,
            Some("secret"),
            Some(peer),
            peer
        ));
        assert!(!passcode_needs_confirmation(true, None, None, peer));
        assert!(!passcode_needs_confirmation(
            false,
            Some("secret"),
            None,
            peer
        ));
    }

    /// A session with a game that said hello and then does nothing.
    async fn silent_game() -> (Arc<Session>, TcpStream) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut game = TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        let hello = json!({"type":"event","event":{"type":"ProtocolEvent","version":11}});
        write_frame(&mut game, &hello).await.unwrap();
        let (socket, _) = listener.accept().await.unwrap();
        let session = Session::open(socket, true).await.unwrap();
        session.configure(None, None).await.unwrap();
        (session, game)
    }

    #[tokio::test]
    #[cfg_attr(
        windows,
        ignore = "takes a message of any size at once, or nothing of it"
    )]
    async fn a_message_cut_off_halfway_ends_the_connection() {
        let (session, mut game) = silent_game().await;
        // More than the system buffers for a game that reads nothing.
        let long = json!({"type":"filler","text":"x".repeat(MAX_FRAME - 64)});
        let sending = tokio::time::timeout(Duration::from_millis(200), session.notify(long));
        assert!(sending.await.is_err());
        assert!(!session.connected());
        let next = session.request(DebuggerCommand::Continue, Value::Null);
        within(100, next).await.expect("fails at once").unwrap_err();
        // The game notices too.
        let mut rest = Vec::new();
        within(PATIENCE, game.read_to_end(&mut rest))
            .await
            .expect("the connection closed")
            .unwrap();
        assert!(rest.len() < MAX_FRAME);
    }

    #[tokio::test]
    async fn a_request_the_ended_reader_missed_fails_at_once() {
        let (session, _game) = silent_game().await;
        // The connection ends between the check and the registration.
        session.require_ready().unwrap();
        session.inbox.close("gone");
        assert!(session.register(1).is_err());
        assert!(session.inbox.pending.lock().unwrap().is_empty());
    }
}
