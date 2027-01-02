//! One managed server per process, shared by the CLI and the desktop service.
//!
//! Long operations (downloads, guest boot) run without holding the state lock,
//! so status and log polling stay responsive. A small owner file lets other
//! Salp processes see and stop a server this process runs.

use std::collections::VecDeque;
use std::net::SocketAddr;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, Weak};
use std::time::{Duration, SystemTime};

use salp_protocol::{
    BdsDeployAction, BdsDeployResult, BdsLogLine, BdsLogs, BdsRuntimeKind, BdsServerState,
    BdsSettings, BdsStatus, BdsVersions, BdsWorldKind, BdsWorlds, MinecraftEdition, PackReload,
    ReloadPolicy,
};

use crate::install::{
    ensure_version, installed_versions, latest_version, ServerDownload, ServerPlatform,
};
use crate::runtime::{self, host_runtime, lan_addresses, Launch, ServerProcess, Sink};
use crate::settings::{self, write_atomic, EULA_URL};
use crate::{deploy, paths, worlds, BdsError, Instance, Result};

/// Receives every server and progress line as it is logged.
pub type LogSink = Arc<dyn Fn(&BdsLogLine) + Send + Sync>;

const LOG_CAPACITY: usize = 5_000;
const DEFAULT_WORLD: &str = "Salp Test World";
const OWNER_FILE: &str = "owner";
const OWNER_LOCK: &str = "owner.lock";
const CONTROL_FILE: &str = "control";
const OWNER_FRESH: Duration = Duration::from_secs(6);
const STOP_TIMEOUT: Duration = Duration::from_secs(45);

#[derive(Clone)]
pub struct BdsManager {
    root: PathBuf,
    shared: Arc<Shared>,
}

struct Shared {
    inner: Mutex<Inner>,
    /// Builds apply one at a time, and never while the server starts or
    /// restarts, since both edit the world's pack references and level.dat.
    applying: Mutex<()>,
    /// Notified when [`Server::Stopping`] ends.
    stopped: Condvar,
    logs: Mutex<LogBuffer>,
    listeners: Mutex<Arc<Vec<LogSink>>>,
}

#[derive(Default)]
enum Server {
    #[default]
    Stopped,
    Exited(String),
    Failed(String),
    Queued,
    Preparing(String),
    // A native child can outlive Salp. Stop waits for its launch, but a guest
    // dies with Salp and may take minutes to boot.
    Launching {
        native: bool,
        message: String,
    },
    Running {
        process: Box<dyn ServerProcess>,
        restart_error: Option<String>,
    },
    Restarting,
    // A new start can already show while the old world finishes saving.
    Stopping {
        queued: bool,
    },
}

impl Server {
    fn status(&self) -> (BdsServerState, Option<&str>) {
        use BdsServerState as State;
        match self {
            Self::Stopped => (State::Stopped, None),
            Self::Exited(reason) => (State::Stopped, Some(reason)),
            Self::Failed(error)
            | Self::Running {
                restart_error: Some(error),
                ..
            } => (State::Failed, Some(error)),
            Self::Queued | Self::Stopping { queued: true } => {
                (State::Installing, Some("Preparing the server…"))
            }
            Self::Preparing(message) => (State::Installing, Some(message)),
            Self::Launching { message, .. } => (State::Starting, Some(message)),
            Self::Running { .. } => (State::Running, None),
            Self::Restarting => (State::Starting, Some("Restarting the server…")),
            Self::Stopping { queued: false } => {
                (State::Stopping, Some("Saving the world and stopping…"))
            }
        }
    }

    fn busy(&self) -> bool {
        !matches!(self, Self::Stopped | Self::Exited(_) | Self::Failed(_))
    }

    fn is_up(&self) -> bool {
        self.busy() && !matches!(self, Self::Stopping { queued: false })
    }

    fn running(&self) -> bool {
        matches!(self, Self::Running { .. } | Self::Restarting)
    }

    fn process(&self) -> Option<&dyn ServerProcess> {
        match self {
            Self::Running { process, .. } => Some(process.as_ref()),
            _ => None,
        }
    }
}

type Command = Box<dyn FnOnce(&BdsManager) + Send>;

#[derive(Clone, Copy)]
enum Request {
    Start,
    Restart,
    Repin,
    HostSettings,
    Properties,
}

#[derive(Default)]
struct Inner {
    commands: Option<VecDeque<Command>>,
    project: Option<PathBuf>,
    server: Server,
    /// The owner file belongs to this instance until its last write finishes,
    /// even if a different project has already queued a start.
    owned: Option<OwnedServer>,
    /// Bumped by stop requests so an in-flight start can notice cancellation.
    generation: u64,
    /// The build profile whose `server` section pins a project's server; `dev`
    /// for other projects.
    pin: Option<ServerPin>,
    monitor: bool,
}

/// Details of one instance, kept until the process finishes its last write.
struct OwnedServer {
    instance: Instance,
    world: Option<String>,
    port: Option<u16>,
    version: Option<String>,
    edition: Option<MinecraftEdition>,
    /// None when the profile requested the latest build.
    pinned: Option<String>,
    /// The first build may have raced a user start and must restart it.
    first_build: bool,
    needs_restart: bool,
}

/// The profile a project's server starts with.
struct ServerPin {
    project: PathBuf,
    profile: String,
    /// Whether builds play on Minecraft Preview, when targets given on the
    /// command line decide that instead of the profile.
    preview: Option<bool>,
}

#[derive(Default)]
struct LogBuffer {
    next: u64,
    lines: VecDeque<BdsLogLine>,
}

impl Inner {
    fn is_for(&self, project: &Path) -> bool {
        self.project
            .as_deref()
            .is_some_and(|current| same_project(current, project))
    }

    fn runs(&self, project: &Path) -> bool {
        self.server.running() && self.is_for(project)
    }

    fn prepare(&mut self, project: &Path, instance: &Instance) -> Result<()> {
        claim_owner(instance)?;
        self.project = Some(project.to_owned());
        self.owned = Some(OwnedServer {
            instance: instance.clone(),
            world: None,
            port: None,
            version: None,
            edition: None,
            pinned: None,
            first_build: false,
            needs_restart: false,
        });
        self.server = Server::Preparing("Preparing the server…".into());
        Ok(())
    }

    fn release(&mut self) {
        if let Some(server) = self.owned.take() {
            release_owner(&server.instance);
        }
    }

    /// A queued project can be visible during the previous server's final save.
    fn current(&self) -> Option<&OwnedServer> {
        match self.server {
            Server::Preparing(_)
            | Server::Launching { .. }
            | Server::Running { .. }
            | Server::Restarting
            | Server::Stopping { queued: false } => self.owned.as_ref(),
            _ => None,
        }
    }

    fn active_version(&self) -> Option<&str> {
        self.owned
            .as_ref()?
            .version
            .as_deref()
            .filter(|_| self.server.busy())
    }

    fn set_running(&mut self, process: Box<dyn ServerProcess>, world: &str) {
        self.server = Server::Running {
            process,
            restart_error: None,
        };
        let owned = self
            .owned
            .as_mut()
            .expect("a running server owns its instance");
        owned.needs_restart = false;
        owned.world = Some(world.to_owned());
    }

    /// Show that `project` starts next. A live process stays associated with
    /// its actual project, also while it starts or restarts: start() stops it
    /// before claiming the next project.
    fn queue_start(&mut self, project: &Path) {
        if let Server::Stopping { queued } = &mut self.server {
            *queued = true;
            self.project = Some(project.to_path_buf());
        } else if !self.server.busy() || matches!(self.server, Server::Queued) {
            self.project = Some(project.to_path_buf());
            self.server = Server::Queued;
        }
    }
}

/// Whether two paths lead to the same project, as for their server instance.
fn same_project(a: &Path, b: &Path) -> bool {
    a == b || salp_host::project_key(a) == salp_host::project_key(b)
}

static PROCESS: std::sync::OnceLock<BdsManager> = std::sync::OnceLock::new();

impl BdsManager {
    /// Process-owned manager for the host data root.
    ///
    /// CLI (`salp server` / `salp dev --server`) and the service protocol path must
    /// share this instance so status, logs, and stop see one server.
    pub fn process() -> Self {
        PROCESS
            .get_or_init(|| Self::new(paths::data_root()))
            .clone()
    }

    /// Process manager only if something already started it.
    pub fn process_started() -> Option<Self> {
        PROCESS.get().cloned()
    }

    /// Isolated manager for tests or a custom shared Salp data root.
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self {
            root: root.into(),
            shared: Arc::new(Shared {
                inner: Mutex::new(Inner::default()),
                applying: Mutex::new(()),
                stopped: Condvar::new(),
                logs: Mutex::new(LogBuffer::default()),
                listeners: Mutex::default(),
            }),
        }
    }

    pub fn data_root(&self) -> &Path {
        &self.root
    }

    pub fn add_listener(&self, listener: LogSink) {
        Arc::make_mut(&mut self.shared.listeners.lock().unwrap()).push(listener);
    }

    pub fn instance(&self, project: &Path) -> Instance {
        Instance::new(paths::instance_root_for_project(&self.root, project))
    }

    fn inner(&self) -> MutexGuard<'_, Inner> {
        self.shared.inner.lock().unwrap()
    }

    pub(crate) fn log(&self, text: impl Into<String>) {
        log_to(&self.shared, text.into());
    }

    fn sink(&self) -> Sink {
        let shared = Arc::downgrade(&self.shared);
        Arc::new(move |line: String| {
            if let Some(shared) = shared.upgrade() {
                log_to(&shared, line);
            }
        })
    }

    pub fn settings(&self, project: &Path) -> BdsSettings {
        settings::load(&self.instance(project).root)
    }

    fn save_settings(&self, instance: &Instance, settings: &BdsSettings) -> Result<()> {
        if let Some(kept) = settings::save(&instance.root, settings)? {
            self.log(format!(
                "The server settings in {} are damaged, so the defaults were used. The damaged file is now {}.",
                instance.root.join(settings::SETTINGS_FILE).display(),
                kept.display()
            ));
        }
        Ok(())
    }

    /// Persist new settings and apply them to a running server: property
    /// changes restart the server process, host changes restart the runtime.
    pub fn update_settings(&self, project: &Path, next: BdsSettings) -> Result<BdsSettings> {
        self.require_local_owner(project)?;
        let instance = self.instance(project);
        let previous = settings::load(&instance.root);
        self.save_settings(&instance, &next)?;
        let Some(restart) = settings::restart_for(&previous, &next) else {
            return Ok(next);
        };
        let (request, message) = match restart {
            settings::Restart::Host => (
                Request::HostSettings,
                "Server settings changed; restarting the server…",
            ),
            settings::Restart::Process => (
                Request::Properties,
                "Server settings changed; restarting the server process…",
            ),
        };
        let (request, generation) = {
            let mut inner = self.inner();
            if !inner.is_for(project) || !inner.server.is_up() {
                return Ok(next);
            }
            // A start that isn't done can have read the old settings. Replace
            // it, so the server doesn't start twice.
            let starting = !inner.server.running();
            if starting && matches!(request, Request::HostSettings) {
                Self::cancel(&mut inner);
                inner.queue_start(project);
                (Request::Start, inner.generation)
            } else {
                (request, inner.generation)
            }
        };
        self.log(message);
        self.schedule(project, request, generation);
        Ok(next)
    }

    pub fn eula_accepted(&self) -> bool {
        settings::eula_accepted(&self.root)
    }

    pub fn accept_eula(&self) -> Result<()> {
        settings::record_eula_acceptance(&self.root)
    }

    pub fn versions(&self, edition: MinecraftEdition) -> BdsVersions {
        let platform = ServerPlatform::host();
        let (latest, error) = match latest_version(platform, edition) {
            Ok((version, _)) => (Some(version), None),
            Err(error) => (None, Some(error.to_string())),
        };
        BdsVersions {
            edition,
            latest,
            installed: installed_versions(&self.root, platform, edition),
            error,
        }
    }

    /// Downloaded server versions, flagged when a preparing or running server uses one.
    pub fn downloads(&self) -> Vec<(ServerDownload, bool)> {
        let busy = self.inner().active_version().map(str::to_owned);
        crate::install::downloads(&self.root)
            .into_iter()
            .map(|download| {
                let in_use = busy.as_deref() == Some(download.version.as_str());
                (download, in_use)
            })
            .collect()
    }

    /// Remove a downloaded server version unless a server is preparing or running it.
    pub fn remove_download(&self, id: &str) -> Result<()> {
        let removed = {
            let inner = self.inner();
            let busy = inner.active_version();
            if let (Some((_, _, version)), Some(busy)) =
                (crate::install::parse_download_id(id), busy)
            {
                if version == busy {
                    return Err(BdsError::InvalidInput(format!(
                        "Bedrock Dedicated Server {version} is in use; stop the server before removing it"
                    )));
                }
            }
            crate::install::take_download(&self.root, id)?
        };
        match removed {
            Some(removed) => crate::instance::remove_path(&removed),
            None => Ok(()),
        }
    }

    pub fn status(&self, project: &Path) -> BdsStatus {
        let instance = self.instance(project);
        let settings = settings::load(&instance.root);
        let (runtime, runtime_note) = host_runtime();
        let inner = self.inner();
        let ours = inner.is_for(project);
        // Another process may have started it since it stopped or failed here.
        let (state, message) = inner.server.status();
        let down = matches!(state, BdsServerState::Stopped | BdsServerState::Failed);
        let external = (!ours || down).then(|| external_owner(&instance)).flatten();
        let current = inner.current().filter(|_| ours && external.is_none());
        let active = current.filter(|_| !down);
        let (state, message) = if let Some(pid) = external {
            (
                BdsServerState::Running,
                Some(format!("Running in another Salp process ({pid})")),
            )
        } else if ours {
            (state, message.map(str::to_owned))
        } else {
            let running = inner.server.process().is_some();
            let message = inner
                .project
                .as_ref()
                .filter(|_| inner.server.is_up())
                .map(|other| {
                    let does = if running { "running" } else { "starting" };
                    format!("The server is {does} for {}", other.display())
                });
            (BdsServerState::Stopped, message)
        };
        let cursor = self.shared.logs.lock().unwrap().next;
        let installed_version = instance.installed_version();
        BdsStatus {
            state,
            runtime,
            runtime_note,
            eula_accepted: self.eula_accepted(),
            local_network_blocked: ours
                && inner
                    .server
                    .process()
                    .is_some_and(|process| process.local_network_blocked()),
            needs_restart: active.is_some_and(|server| server.needs_restart),
            project_path: inner
                .project
                .as_ref()
                .map(|path| path.to_string_lossy().into_owned()),
            instance_path: Some(instance.root.to_string_lossy().into_owned()),
            version: active
                .and_then(|server| server.version.clone())
                .or_else(|| installed_version.clone()),
            installed_version,
            // A profile may have started another edition than the settings name.
            edition: active
                .and_then(|server| server.edition)
                .unwrap_or(settings.edition),
            moving: false,
            world: current
                .and_then(|server| server.world.clone())
                .or(settings.world),
            addresses: if state == BdsServerState::Running {
                lan_addresses(
                    active
                        .and_then(|server| server.port)
                        .unwrap_or(settings.port),
                )
            } else {
                Vec::new()
            },
            message,
            log_cursor: cursor,
        }
    }

    pub fn logs(&self, cursor: u64) -> BdsLogs {
        let logs = self.shared.logs.lock().unwrap();
        let first = logs.next.saturating_sub(logs.lines.len() as u64);
        let skip = usize::try_from(cursor.saturating_sub(first))
            .unwrap_or(logs.lines.len())
            .min(logs.lines.len());
        BdsLogs {
            lines: logs.lines.range(skip..).cloned().collect(),
            cursor: logs.next,
        }
    }

    /// Use `profile`'s `server` section to pin the edition and version of the
    /// server of the project at `project`, from its next start. `preview` says
    /// whether builds play on Minecraft Preview when the targets in use differ
    /// from the profile's.
    pub fn use_profile(&self, project: &Path, profile: impl Into<String>, preview: Option<bool>) {
        self.inner().pin = Some(ServerPin {
            project: project.to_path_buf(),
            profile: profile.into(),
            preview,
        });
    }

    /// The edition and version a start uses: the profile's `server` pin, else
    /// Preview for a profile that plays on Minecraft Preview, else Stable for
    /// a pinned version, else the instance's settings.
    fn server_version(
        &self,
        project: &Path,
        settings: &BdsSettings,
    ) -> (MinecraftEdition, Option<String>) {
        self.resolve_server_version(project, settings, true)
    }

    /// [`Self::server_version`], logging an override only when `log` is set.
    fn resolve_server_version(
        &self,
        project: &Path,
        settings: &BdsSettings,
        log: bool,
    ) -> (MinecraftEdition, Option<String>) {
        let (name, preview) = self
            .inner()
            .pin
            .as_ref()
            .filter(|pin| same_project(&pin.project, project))
            .map(|pin| (pin.profile.clone(), pin.preview))
            .unwrap_or_else(|| (salp_project_config::DEV_PROFILE.to_owned(), None));
        let profile = salp_project_config::find_project_config(project)
            .and_then(|path| std::fs::read_to_string(path).ok())
            .and_then(|source| salp_project_config::parse_project_config(&source).ok())
            .and_then(|config| config.profile(&name).ok());
        let Some(profile) = profile else {
            return (settings.edition, settings.version.clone());
        };
        let preview = preview.unwrap_or_else(|| profile.is_preview());
        let edition = profile
            .server
            .edition
            .or(preview.then_some(MinecraftEdition::Preview))
            // A version pin names a build on one edition for the whole team.
            .or(profile
                .server
                .version
                .as_ref()
                .map(|_| MinecraftEdition::Stable))
            .unwrap_or(settings.edition);
        // The instance's pinned version belongs to its own edition.
        let version = profile.server.version.clone().or_else(|| {
            (edition == settings.edition)
                .then(|| settings.version.clone())
                .flatten()
        });
        if log && (edition != settings.edition || profile.server.version.is_some()) {
            self.log(format!(
                "Profile `{name}` runs Bedrock Dedicated Server {} ({}) instead of the server settings.",
                version.as_deref().unwrap_or("latest"),
                edition.as_str()
            ));
        }
        (edition, version)
    }

    /// Whether the running server differs from the edition or version its
    /// profile asks for now.
    fn pin_changed(&self, project: &Path, settings: &BdsSettings) -> bool {
        let (edition, version) = self.resolve_server_version(project, settings, false);
        let inner = self.inner();
        // A start without a pinned version runs the newest build; moving to or
        // from a pin, or between pins, is a change too.
        inner.current().is_some_and(|server| {
            server.edition.is_some_and(|running| running != edition) || server.pinned != version
        })
    }

    /// Exactly one worker drains background commands. Stop interrupts the
    /// active command directly, even while a download or guest boot is blocked.
    fn enqueue(&self, command: Command) {
        let mut inner = self.inner();
        if let Some(queue) = &mut inner.commands {
            queue.push_back(command);
            return;
        }
        inner.commands = Some(VecDeque::from([command]));
        let manager = self.clone();
        std::thread::spawn(move || loop {
            let command = {
                let mut inner = manager.inner();
                let Some(command) = inner.commands.as_mut().and_then(VecDeque::pop_front) else {
                    inner.commands = None;
                    return;
                };
                command
            };
            // Callers pass callbacks. Later commands run even if one panics.
            let _ = catch_unwind(AssertUnwindSafe(|| command(&manager)));
        });
    }

    fn schedule(&self, project: &Path, request: Request, generation: u64) {
        let project = project.to_owned();
        self.enqueue(Box::new(move |manager| {
            if let Err(error) = manager.execute(&project, request, generation) {
                manager.fail(&project, &error);
            }
        }));
    }

    /// Start in the background; progress and failures surface through status and logs.
    pub fn start_background(&self, project: &Path) -> BdsStatus {
        {
            let mut inner = self.inner();
            let busy = inner.is_for(project)
                && matches!(
                    inner.server.status().0,
                    BdsServerState::Installing | BdsServerState::Starting | BdsServerState::Running
                );
            if busy {
                // Another profile may pin another build; start doesn't restart
                // a server that already runs it.
                let generation = inner.generation;
                drop(inner);
                let settings = settings::load(&self.instance(project).root);
                let moving = self.pin_changed(project, &settings);
                self.schedule(project, Request::Repin, generation);
                return BdsStatus {
                    moving,
                    ..self.status(project)
                };
            }
            inner.queue_start(project);
            let generation = inner.generation;
            drop(inner);
            self.schedule(project, Request::Start, generation);
        }
        self.status(project)
    }

    fn applying(&self) -> std::sync::MutexGuard<'_, ()> {
        self.shared
            .applying
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn fail(&self, project: &Path, error: &BdsError) {
        self.log(format!("Error: {error}"));
        let mut inner = self.inner();
        if inner.is_for(project) && (!inner.server.busy() || matches!(inner.server, Server::Queued))
        {
            inner.server = match error {
                BdsError::OwnedElsewhere(_) => Server::Stopped,
                _ => Server::Failed(error.to_string()),
            };
        }
    }

    /// Install, deploy and launch the server for `project`; returns once it runs.
    pub fn start(&self, project: &Path) -> Result<BdsStatus> {
        let generation = self.inner().generation;
        self.execute(project, Request::Start, generation)
    }

    /// Check the target after waiting for earlier writes. A settings change
    /// during startup still applies if that start failed.
    fn execute(&self, project: &Path, request: Request, generation: u64) -> Result<BdsStatus> {
        let _applying = self.applying();
        let inner = self.wait_stopped();
        let current = inner.is_for(project);
        let running = current && inner.server.running();
        let cancelled = inner.generation != generation;
        drop(inner);
        if cancelled || !current && !matches!(request, Request::Start | Request::Restart) {
            return Ok(self.status(project));
        }
        let may_have_missed_build = match request {
            Request::Start => self.start_applying(project, generation)? && !running,
            Request::HostSettings => self.start_again(project, generation)?,
            Request::Repin if running => {
                if self.pin_changed(project, &self.settings(project)) {
                    self.log("The profile pins another server build; moving the server to it…");
                    self.start_again(project, generation)?;
                }
                false
            }
            Request::Restart | Request::Properties if running => {
                self.restart_world(project, generation)?;
                false
            }
            Request::Restart => {
                self.start_applying(project, generation)?;
                false
            }
            Request::Properties | Request::Repin => false,
        };
        if may_have_missed_build {
            if let Some(server) = self.inner().owned.as_mut() {
                server.first_build = true;
            }
        }
        Ok(self.status(project))
    }

    /// [`Self::start`] for a caller that holds [`Shared::applying`]. Returns
    /// whether the server runs; it doesn't if a stop since `generation`
    /// cancelled the start.
    fn start_applying(&self, project: &Path, generation: u64) -> Result<bool> {
        let (kind, note) = host_runtime();
        if kind == BdsRuntimeKind::Unsupported {
            return Err(BdsError::Unsupported(note.unwrap_or_default()));
        }
        if !self.eula_accepted() {
            return Err(BdsError::EulaRequired { url: EULA_URL });
        }
        let instance = self.instance(project);
        if let Some(pid) = external_owner(&instance) {
            return Err(BdsError::OwnedElsewhere(pid));
        }
        if self.runs(project) {
            return Ok(true);
        }
        if self.inner().server.process().is_some() {
            self.log("Stopping the server of the previously opened project…");
            self.stop_now(Some(generation))?;
        }
        {
            let mut inner = self.wait_stopped();
            if inner.generation != generation {
                drop(inner);
                self.log_cancelled("start", None);
                return Ok(false);
            }
            // Before anything is written, as another process may start it too.
            inner.prepare(project, &instance)?;
        }
        self.ensure_monitor();
        let error = match self.launch(project, &instance, generation) {
            Ok(true) => return Ok(true),
            Ok(false) => None,
            Err(error) => Some(error),
        };
        let mut inner = self.inner();
        inner.release();
        if inner.generation == generation {
            if let Some(error) = error {
                inner.server = Server::Failed(error.to_string());
                return Err(error);
            }
        } else {
            // The stop has set the state, and another start may have since.
            drop(inner);
            self.log_cancelled("start", error);
        }
        Ok(false)
    }

    /// Say that a stop cancelled a start or restart. An `error` it ended with
    /// needs no attention any more.
    fn log_cancelled(&self, action: &str, error: Option<BdsError>) {
        if let Some(error) = error {
            self.log(error.to_string());
        }
        self.log(format!("Server {action} cancelled."));
    }

    /// Install, deploy and launch what a start at `generation` asked for.
    /// Returns `false` once a stop cancelled it.
    fn launch(&self, project: &Path, instance: &Instance, generation: u64) -> Result<bool> {
        let progress = self.sink();
        let mut settings = settings::load(&instance.root);
        let (edition, pinned) = self.server_version(project, &settings);
        if let Some(server) = self.inner().owned.as_mut() {
            server.pinned = pinned.clone();
        }
        let (version, directory) = ensure_version(
            &self.root,
            ServerPlatform::host(),
            edition,
            pinned.as_deref(),
            &|version| {
                let mut inner = self.inner();
                if inner.is_for(project) && inner.generation == generation {
                    let server = inner.owned.as_mut().expect("preparing server");
                    server.version = Some(version.to_owned());
                    server.edition = Some(edition);
                    inner.server =
                        Server::Preparing(format!("Preparing {version} ({})…", edition.as_str()));
                }
            },
            // Download progress also becomes the status message while preparing.
            &|message| {
                {
                    let mut inner = self.inner();
                    if inner.is_for(project) && inner.generation == generation {
                        inner.server = Server::Preparing(message.clone());
                    }
                }
                progress(message)
            },
        )?;
        if instance.install_version(&version, &directory)? {
            self.log(format!(
                "Installed Bedrock Dedicated Server {version} into {}",
                instance.root.display()
            ));
        }
        let world = self.ensure_world(instance, &mut settings)?;
        self.activate_world(project, instance, &world)?;
        let advertised = cfg!(target_os = "macos")
            .then(runtime::primary_lan_address)
            .flatten()
            .map(|address| address.to_string());
        instance.write_properties(&settings, &world, advertised.as_deref())?;
        {
            let mut inner = self.inner();
            if inner.generation != generation {
                return Ok(false);
            }
            inner.server = Server::Launching {
                native: host_runtime().0 == BdsRuntimeKind::Native,
                message: format!("Starting {version} with world `{world}`…"),
            };
            let server = inner.owned.as_mut().expect("launching server");
            server.world = Some(world.clone());
            server.port = Some(settings.port);
        }
        let launched = runtime::launch(Launch {
            data_root: &self.root,
            instance,
            settings: &settings,
            output: self.sink(),
            progress: self.sink(),
        });
        if !self.adopt(launched, &world, generation)? {
            return Ok(false);
        }
        self.persist_identity(project, instance);
        for address in lan_addresses(settings.port) {
            self.log(format!(
                "Server is running. Join from this network at {address}"
            ));
        }
        Ok(true)
    }

    /// Make what a start launched the server of this process, or stop it and
    /// return `false` if the start at `generation` was cancelled.
    fn adopt(
        &self,
        launched: Result<Box<dyn ServerProcess>>,
        world: &str,
        generation: u64,
    ) -> Result<bool> {
        let mut inner = self.inner();
        if inner.generation != generation {
            drop(inner);
            let (process, error) = match launched {
                Ok(process) => (Some(process), None),
                Err(error) => (None, Some(error)),
            };
            // Whoever cancelled it may wait for this.
            let _ = self.finish_stop(process);
            return error.map_or(Ok(false), Err);
        }
        match launched {
            Ok(process) => inner.set_running(process, world),
            Err(error) => {
                inner.server = Server::Failed(error.to_string());
                return Err(error);
            }
        }
        Ok(true)
    }

    /// Without a saved key BDS invents a new identity on every start, and
    /// clients that pinned the previous one refuse to join by address. Ask the
    /// running server to save its key once; later starts load it.
    fn persist_identity(&self, project: &Path, instance: &Instance) {
        if instance.identity_key().is_file() {
            return;
        }
        match self.command(project, "serveridentity save") {
            Ok(()) => self.log(
                "Saving the server identity so devices keep trusting this server across restarts.",
            ),
            Err(error) => self.log(format!(
                "WARNING: Could not save the server identity: {error}"
            )),
        }
    }

    /// Stop, and cancel what was requested so far.
    fn cancel(inner: &mut Inner) -> Option<Box<dyn ServerProcess>> {
        inner.generation = inner.generation.wrapping_add(1);
        Self::begin_stop_transition(inner)
    }

    /// A launch or restart that has the handle finishes the stop itself.
    fn begin_stop_transition(inner: &mut Inner) -> Option<Box<dyn ServerProcess>> {
        match std::mem::replace(&mut inner.server, Server::Stopping { queued: false }) {
            Server::Running { process, .. } => Some(process),
            Server::Restarting
            | Server::Launching { native: true, .. }
            | Server::Stopping { .. } => None,
            _ => {
                inner.server = Server::Stopped;
                None
            }
        }
    }

    /// Stop `process`, if there is one, and let go of its instance.
    fn finish_stop(&self, process: Option<Box<dyn ServerProcess>>) -> Result<()> {
        // Dropping it ends whatever is left, before others may use its files.
        let stopped = process.map_or(Ok(()), |mut process| process.stop(STOP_TIMEOUT));
        let mut inner = self.inner();
        inner.release();
        if let Server::Stopping { queued } = inner.server {
            inner.server = match (queued, &stopped) {
                (true, _) => Server::Queued,
                (false, Ok(())) => Server::Stopped,
                (false, Err(error)) => Server::Failed(error.to_string()),
            };
        }
        drop(inner);
        self.shared.stopped.notify_all();
        stopped
    }

    /// The state once no server is stopping any more.
    fn wait_stopped(&self) -> MutexGuard<'_, Inner> {
        self.shared
            .stopped
            .wait_while(self.inner(), |inner| {
                matches!(inner.server, Server::Stopping { .. })
            })
            .unwrap()
    }

    /// Stop this process's server; returns once it has.
    pub fn stop(&self) -> Result<()> {
        self.stop_now(None).map(drop)
    }

    /// Stop `project`'s server, which ran at `generation`, and start it again,
    /// for a caller that holds [`Shared::applying`]. Returns whether it runs; it
    /// doesn't if a stop cancelled this.
    fn start_again(&self, project: &Path, generation: u64) -> Result<bool> {
        if self.stop_now(Some(generation))? {
            self.start_applying(project, generation)
        } else {
            self.log_cancelled("restart", None);
            Ok(false)
        }
    }

    /// A restart must yield to any user stop since it was requested.
    fn stop_now(&self, seen: Option<u64>) -> Result<bool> {
        let process = {
            let mut inner = self.inner();
            if seen.is_some_and(|seen| seen != inner.generation) {
                return Ok(false);
            }
            // Only an explicit stop cancels later commands in the queue.
            if seen.is_none() {
                Self::cancel(&mut inner)
            } else {
                Self::begin_stop_transition(&mut inner)
            }
        };
        if process.is_some() {
            self.log("Stopping the server…");
            self.finish_stop(process)?;
            self.log("Server stopped.");
        } else {
            drop(self.wait_stopped());
        }
        Ok(true)
    }

    /// Ask whichever Salp process runs `project`'s server to stop it.
    pub fn stop_project(&self, project: &Path) -> Result<()> {
        let ours = self.inner().is_for(project);
        if ours {
            self.stop()?;
        }
        // Also after a start here failed because of that other process.
        let instance = self.instance(project);
        if external_owner(&instance).is_some() {
            write_atomic(&instance.state_dir().join(CONTROL_FILE), b"stop\n")?;
            self.log("Asked the other Salp process to stop its server.");
        }
        Ok(())
    }

    pub fn restart(&self, project: &Path) -> Result<BdsStatus> {
        let generation = self.inner().generation;
        self.execute(project, Request::Restart, generation)
            .inspect_err(|error| self.fail(project, error))
    }

    fn restart_world(&self, project: &Path, generation: u64) -> Result<()> {
        let instance = self.instance(project);
        let mut settings = settings::load(&instance.root);
        if self.pin_changed(project, &settings) {
            // Another profile pins another server build, which may download
            // first: move to it in the background, as a start does.
            self.schedule(project, Request::Repin, generation);
            return Ok(());
        }
        let world = self.ensure_world(&instance, &mut settings)?;
        let (_, experiments_changed) = self.activate_world(project, &instance, &world)?;
        if experiments_changed {
            // BDS saves level.dat on exit; edit it only after that save.
            self.start_again(project, generation)?;
            return Ok(());
        }
        let advertised = cfg!(target_os = "macos")
            .then(runtime::primary_lan_address)
            .flatten()
            .map(|address| address.to_string());
        instance.write_properties(&settings, &world, advertised.as_deref())?;
        if let Some(server) = self.inner().owned.as_mut() {
            server.port = Some(settings.port);
        }
        self.restart_process(&world)?;
        Ok(())
    }

    /// Returns whether the server runs; it doesn't if a stop cancelled this.
    fn restart_process(&self, world: &str) -> Result<bool> {
        let (mut process, generation) = {
            let mut inner = self.inner();
            let previous = std::mem::replace(&mut inner.server, Server::Restarting);
            let Server::Running { process, .. } = previous else {
                inner.server = previous;
                return Ok(false);
            };
            (process, inner.generation)
        };
        self.log("Restarting the server…");
        let restarted = process.restart();
        let mut inner = self.inner();
        if inner.generation != generation {
            drop(inner);
            let stopped = self.finish_stop(Some(process));
            self.log_cancelled("restart", restarted.and(stopped).err());
            return Ok(false);
        }
        match restarted {
            Ok(()) => {
                inner.set_running(process, world);
                Ok(true)
            }
            Err(error) => {
                if process.exited().is_none() {
                    inner.server = Server::Running {
                        process,
                        restart_error: Some(error.to_string()),
                    };
                } else {
                    inner.server = Server::Failed(error.to_string());
                    // Nothing is left to watch, which would hide the reason.
                    inner.release();
                }
                Err(error)
            }
        }
    }

    /// Block until the server stops (used by the CLI's foreground commands).
    pub fn wait(&self) {
        loop {
            let inner = self.inner();
            if !inner.server.busy() {
                return;
            }
            drop(inner);
            std::thread::sleep(Duration::from_millis(250));
        }
    }

    pub fn command(&self, project: &Path, command: &str) -> Result<()> {
        let command = command.trim();
        if command.is_empty() || command.contains(['\n', '\r']) {
            return Err(BdsError::InvalidInput(
                "Server commands must be a single line".into(),
            ));
        }
        let mut inner = self.inner();
        if !inner.is_for(project) {
            return Err(BdsError::Runtime(
                "The server is not running for this project".into(),
            ));
        }
        let Server::Running { process, .. } = &mut inner.server else {
            return Err(BdsError::Runtime("The server is not running".into()));
        };
        process.send_command(command.trim_start_matches('/'))
    }

    /// Reference the packs builds published into `instance` from `world`, and
    /// apply the project's experiments while the server is stopped. Returns
    /// whether the world's pack references and its experiments changed.
    fn activate_world(
        &self,
        project: &Path,
        instance: &Instance,
        world: &str,
    ) -> Result<(bool, bool)> {
        let (experiments, authored) = deploy::project_settings(project)?;
        let installed = deploy::installed_packs(instance, &authored);
        for error in &installed.unreadable {
            self.log(format!("Left out a pack the server can't read: {error}"));
        }
        if installed.packs.is_empty() {
            self.log(
                "No development build has reached the server yet; build with the `server` target to test the project's packs.",
            );
        }
        let world_dir = instance.worlds_dir().join(world);
        let references_changed =
            deploy::activate(instance, &world_dir, &authored, |warning| self.log(warning))?;
        let experiments_changed = worlds::experiments_need_update(&world_dir, &experiments)?;
        // A running server owns level.dat. Defer changes until it has stopped,
        // including under manual/reload-only policies.
        if !self.runs(project) && worlds::apply_experiments(&world_dir, &experiments)? {
            self.log(format!(
                "Enabled experiments in `{world}`: {}",
                experiments.join(", ")
            ));
        }
        Ok((references_changed, experiments_changed))
    }

    /// [`Self::apply`] on a worker thread, so a build's commit doesn't wait for
    /// the server to reload or restart. `done` gets what happened; failures go
    /// to the server log.
    pub fn apply_in_background(
        &self,
        project: PathBuf,
        written: Vec<PathBuf>,
        removed: Vec<PathBuf>,
        policy: impl FnOnce(Option<ReloadPolicy>) -> ReloadPolicy + Send + 'static,
        done: impl FnOnce(BdsDeployAction) + Send + 'static,
    ) {
        self.enqueue(Box::new(move |manager| {
            match manager.apply(&project, &written, &removed, policy) {
                Ok(result) => done(result.action),
                Err(error) => manager.log(format!("Could not update the server: {error}")),
            }
        }));
    }

    /// Whether the server this process runs opened the TCP connection from `peer`.
    pub fn opened(&self, peer: SocketAddr) -> bool {
        let origin = self
            .inner()
            .server
            .process()
            .and_then(|process| process.origin());
        origin.is_some_and(|origin| origin.opened(peer))
    }

    /// Whether this process runs the server of the project at `project`.
    pub fn runs(&self, project: &Path) -> bool {
        self.inner().runs(project)
    }

    /// Apply a build that wrote `written` and removed `removed` in this
    /// project's instance: activate its packs, then reload or restart a running
    /// server as `policy` says. It gets the server's own choice, and is asked only
    /// once earlier builds are done, so a change made meanwhile counts.
    pub fn apply(
        &self,
        project: &Path,
        written: &[PathBuf],
        removed: &[PathBuf],
        policy: impl FnOnce(Option<ReloadPolicy>) -> ReloadPolicy,
    ) -> Result<BdsDeployResult> {
        let _applying = self.applying();
        self.require_local_owner(project)?;
        let instance = self.instance(project);
        let settings = settings::load(&instance.root);
        let (running, generation, world) = {
            let inner = self.inner();
            let running = inner.runs(project);
            let world = inner
                .owned
                .as_ref()
                .filter(|_| running)
                .and_then(|server| server.world.clone());
            (running, inner.generation, world)
        };
        let world = world
            .or(settings.world)
            .unwrap_or_else(|| DEFAULT_WORLD.to_owned());
        let mut outcome = deploy::outcome(&instance, written, removed);
        let (references_changed, experiments_changed) =
            self.activate_world(project, &instance, &world)?;
        outcome.needs_restart |= references_changed || experiments_changed;
        // `reload` doesn't load packs the server started without.
        let first_build = running
            && self
                .inner()
                .owned
                .as_mut()
                .is_some_and(|server| std::mem::take(&mut server.first_build));
        let fresh = first_build && outcome.files_changed > 0;
        outcome.needs_restart |= fresh;
        let action = if outcome.files_changed == 0 && !outcome.needs_restart {
            BdsDeployAction::Unchanged
        } else if !running {
            BdsDeployAction::Staged
        } else {
            let need = if outcome.needs_restart {
                PackReload::Packs
            } else {
                PackReload::Scripts
            };
            let policy = match policy(settings.reload_override) {
                // Nobody could join yet to play with the project's packs.
                ReloadPolicy::Ask if fresh => ReloadPolicy::Smart,
                policy => policy,
            };
            match policy.reload(need) {
                None => {
                    if let Some(server) = self.inner().owned.as_mut() {
                        server.needs_restart |= policy == ReloadPolicy::Ask;
                    }
                    BdsDeployAction::Copied
                }
                // `reload all` only runs `reload` on a server, so packs need a restart.
                Some(reload) if fresh || reload == PackReload::Packs => {
                    let runs = if experiments_changed {
                        self.start_again(project, generation)?
                    } else {
                        self.restart_process(&world)?
                    };
                    if runs {
                        BdsDeployAction::Restarted
                    } else {
                        BdsDeployAction::Staged
                    }
                }
                Some(_) => {
                    self.command(project, "reload")?;
                    BdsDeployAction::Reloaded
                }
            }
        };
        if action != BdsDeployAction::Unchanged {
            self.log(format!(
                "Updated {} file(s) in {} ({}).",
                outcome.files_changed,
                outcome.packs.join(", "),
                match action {
                    BdsDeployAction::Reloaded => "reloaded",
                    BdsDeployAction::Restarted => "restarted",
                    BdsDeployAction::Copied if outcome.needs_restart => {
                        "restart the server to pick them up"
                    }
                    BdsDeployAction::Copied => "reload the server to pick them up",
                    _ => "staged for the next start",
                }
            ));
        }
        Ok(BdsDeployResult {
            packs: outcome.packs,
            files_changed: outcome.files_changed,
            action,
        })
    }

    fn require_local_owner(&self, project: &Path) -> Result<()> {
        if let Some(pid) = external_owner(&self.instance(project)) {
            return Err(BdsError::Runtime(format!(
                "Another Salp process ({pid}) is running this project's server; stop it before changing its files"
            )));
        }
        Ok(())
    }

    /// The configured world, falling back to the first existing world or a new flat one.
    fn ensure_world(&self, instance: &Instance, settings: &mut BdsSettings) -> Result<String> {
        let existing = worlds::list(instance, None);
        let chosen = settings
            .world
            .clone()
            .filter(|name| existing.iter().any(|world| &world.name == name))
            .or_else(|| existing.first().map(|world| world.name.clone()));
        let world = match chosen {
            Some(world) => world,
            None => {
                let name = settings
                    .world
                    .clone()
                    .unwrap_or_else(|| DEFAULT_WORLD.to_owned());
                worlds::create(instance, &name, BdsWorldKind::Flat)?;
                self.log(format!("Created the flat test world `{name}`."));
                name
            }
        };
        if settings.world.as_deref() != Some(world.as_str()) {
            // The settings can have changed while the server was downloaded.
            let mut saved = settings::load(&instance.root);
            if saved.world == settings.world {
                saved.world = Some(world.clone());
                self.save_settings(instance, &saved)?;
            }
            settings.world = Some(world.clone());
        }
        Ok(world)
    }

    pub fn worlds(&self, project: &Path) -> BdsWorlds {
        let instance = self.instance(project);
        let active = settings::load(&instance.root).world;
        BdsWorlds {
            worlds: worlds::list(&instance, active.as_deref()),
            sources: worlds::list_world_sources(project),
        }
    }

    pub fn push_world(
        &self,
        project: &Path,
        source: &Path,
        name: Option<&str>,
        replace: bool,
    ) -> Result<BdsWorlds> {
        self.require_local_owner(project)?;
        let instance = self.instance(project);
        let name = match name {
            Some(name) => name.to_owned(),
            None => source
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .ok_or_else(|| {
                    BdsError::InvalidInput("The world path has no folder name".into())
                })?,
        };
        // A world that can't be copied leaves the server running.
        worlds::check_push(&instance, source, &name, replace)?;
        let mut settings = settings::load(&instance.root);
        // Folder names may differ in case only, which some disks don't tell apart.
        let respelled = settings
            .world
            .as_deref()
            .is_some_and(|world| world != name && worlds::same(&instance, world, &name));
        let active = self.uses_world(&instance, &name);
        if active {
            self.stop()?;
        }
        let pushed = {
            // A start it cancelled may still write to the instance.
            let _applying = active.then(|| self.applying());
            worlds::push(&instance, source, &name, replace).and_then(|()| {
                if respelled {
                    settings.world = Some(name.clone());
                    self.save_settings(&instance, &settings)?;
                }
                Ok(())
            })
        };
        if active {
            self.start_background(project);
        }
        pushed?;
        self.log(format!(
            "Copied {} to the server as `{name}`.",
            source.display()
        ));
        Ok(self.worlds(project))
    }

    pub fn create_world(
        &self,
        project: &Path,
        name: &str,
        kind: BdsWorldKind,
    ) -> Result<BdsWorlds> {
        self.require_local_owner(project)?;
        worlds::create(&self.instance(project), name, kind)?;
        self.log(format!("Created the server world `{name}`."));
        Ok(self.worlds(project))
    }

    /// Delete a server world. The world a running server has loaded cannot be
    /// deleted; a deleted selection falls back to another world on next start.
    pub fn delete_world(&self, project: &Path, name: &str) -> Result<BdsWorlds> {
        self.require_local_owner(project)?;
        let instance = self.instance(project);
        if self.uses_world(&instance, name) {
            return Err(BdsError::InvalidInput(format!(
                "`{name}` is the running server's world; switch worlds or stop the server first"
            )));
        }
        let mut settings = settings::load(&instance.root);
        let selected = settings
            .world
            .as_deref()
            .is_some_and(|world| worlds::same(&instance, world, name));
        worlds::delete(&instance, name)?;
        if selected {
            settings.world = None;
            self.save_settings(&instance, &settings)?;
        }
        self.log(format!("Deleted the server world `{name}`."));
        Ok(self.worlds(project))
    }

    /// Whether a server of this process has the world `name` open, or will.
    fn uses_world(&self, instance: &Instance, name: &str) -> bool {
        let world = {
            let inner = self.inner();
            let Some(server) = inner
                .owned
                .as_ref()
                .filter(|server| server.instance.root == instance.root)
            else {
                return false;
            };
            server.world.clone()
        };
        // While it restarts onto another world, both are in use.
        [world, settings::load(&instance.root).world]
            .into_iter()
            .flatten()
            .any(|world| worlds::same(instance, &world, name))
    }

    /// Make `name` the server world, restarting the server onto it when running.
    pub fn select_world(&self, project: &Path, name: &str) -> Result<BdsWorlds> {
        worlds::validate_world_name(name)?;
        let instance = self.instance(project);
        if !instance.worlds_dir().join(name).is_dir() {
            return Err(BdsError::WorldMissing(name.to_owned()));
        }
        let mut settings = settings::load(&instance.root);
        settings.world = Some(name.to_owned());
        self.update_settings(project, settings)?;
        Ok(self.worlds(project))
    }

    fn ensure_monitor(&self) {
        let mut inner = self.inner();
        if inner.monitor {
            return;
        }
        inner.monitor = true;
        drop(inner);
        let shared = Arc::downgrade(&self.shared);
        let root = self.root.clone();
        std::thread::Builder::new()
            .name("salp-bds-monitor".into())
            .spawn(move || monitor(shared, root))
            .expect("spawn BDS monitor");
    }
}

fn log_to(shared: &Shared, text: String) {
    let line = {
        let mut logs = shared.logs.lock().unwrap();
        let line = BdsLogLine {
            seq: logs.next,
            text,
        };
        logs.next += 1;
        logs.lines.push_back(line.clone());
        while logs.lines.len() > LOG_CAPACITY {
            logs.lines.pop_front();
        }
        line
    };
    let listeners = Arc::clone(&shared.listeners.lock().unwrap());
    for listener in listeners.iter() {
        listener(&line);
    }
}

/// Watches for server exits, cross-process stop requests, and keeps the
/// owner heartbeat fresh while this process uses an instance.
fn monitor(shared: Weak<Shared>, root: PathBuf) {
    let mut ticks = 0u64;
    loop {
        std::thread::sleep(Duration::from_millis(500));
        ticks += 1;
        let Some(shared) = shared.upgrade() else {
            return;
        };
        let manager = BdsManager {
            root: root.clone(),
            shared,
        };
        let mut inner = manager.inner();
        let Inner { server, owned, .. } = &mut *inner;
        let Some(owned) = owned else {
            continue;
        };
        let instance = &owned.instance;
        let exit = match server {
            Server::Running { process, .. } => process.exited(),
            _ => None,
        };
        if let Some(reason) = exit {
            inner.server = Server::Exited(format!("The server stopped: {reason}"));
            inner.release();
            drop(inner);
            manager.log(format!("The server stopped: {reason}"));
            continue;
        }
        let control = instance.state_dir().join(CONTROL_FILE);
        if control.is_file() {
            let _ = std::fs::remove_file(&control);
            let process = BdsManager::cancel(&mut inner);
            drop(inner);
            manager.log("Another Salp process asked this server to stop.");
            if process.is_some() {
                // Meanwhile the heartbeat says that the server isn't gone yet.
                std::thread::spawn(move || {
                    if let Err(error) = manager.finish_stop(process) {
                        manager.log(format!("Error: {error}"));
                    }
                });
            }
            continue;
        }
        if ticks.is_multiple_of(4) {
            let _ = write_owner(instance);
        }
    }
}

/// Say that this process uses `instance`, unless another one does.
fn claim_owner(instance: &Instance) -> Result<()> {
    let state = instance.state_dir();
    std::fs::create_dir_all(&state).map_err(BdsError::io("Could not create the server state"))?;
    // Two processes can look at the same time, so only one does until it wrote.
    let lock = std::fs::File::create(state.join(OWNER_LOCK))
        .and_then(|lock| lock.lock().map(|()| lock))
        .map_err(BdsError::io("Could not reserve the server"))?;
    if let Some(pid) = external_owner(instance) {
        return Err(BdsError::OwnedElsewhere(pid));
    }
    // Others only ask an owner to stop, so this was meant for the last one.
    let _ = std::fs::remove_file(state.join(CONTROL_FILE));
    write_owner(instance)?;
    drop(lock);
    Ok(())
}

fn write_owner(instance: &Instance) -> Result<()> {
    write_atomic(
        &instance.state_dir().join(OWNER_FILE),
        std::process::id().to_string().as_bytes(),
    )
}

/// Say that this process no longer runs the server; another one may.
fn release_owner(instance: &Instance) {
    if external_owner(instance).is_none() {
        let _ = std::fs::remove_file(instance.state_dir().join(OWNER_FILE));
    }
}

/// The pid of another live Salp process running this instance's server.
pub(crate) fn external_owner(instance: &Instance) -> Option<u32> {
    let path = instance.state_dir().join(OWNER_FILE);
    let modified = std::fs::metadata(&path)
        .and_then(|metadata| metadata.modified())
        .ok()?;
    let fresh = SystemTime::now()
        .duration_since(modified)
        .is_ok_and(|age| age < OWNER_FRESH);
    let pid: u32 = std::fs::read_to_string(&path).ok()?.trim().parse().ok()?;
    (fresh && pid != std::process::id()).then_some(pid)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project(dir: &Path) -> PathBuf {
        let project = dir.join("project");
        std::fs::create_dir_all(project.join("BP")).unwrap();
        std::fs::write(
            project.join("config.json"),
            r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{}}"#,
        )
        .unwrap();
        let manifest = r#"{"format_version":2,"header":{"uuid":"aaaaaaaa-0000-0000-0000-000000000001","version":[1,0,0]},"modules":[{"type":"data","uuid":"bbbbbbbb-0000-0000-0000-000000000001","version":[1,0,0]}]}"#;
        std::fs::write(project.join("BP/manifest.json"), manifest).unwrap();
        project
    }

    struct RestartProcess {
        entered: std::sync::mpsc::Sender<()>,
        resume: std::sync::mpsc::Receiver<()>,
        stopped: Arc<std::sync::atomic::AtomicBool>,
        fail: bool,
        guest: bool,
    }

    impl ServerProcess for RestartProcess {
        fn send_command(&mut self, _: &str) -> Result<()> {
            Ok(())
        }
        fn restart(&mut self) -> Result<()> {
            self.entered.send(()).unwrap();
            self.resume.recv().unwrap();
            if self.fail {
                Err(BdsError::Runtime("restart failed".into()))
            } else {
                Ok(())
            }
        }
        fn stop(&mut self, _: Duration) -> Result<()> {
            self.stopped
                .store(true, std::sync::atomic::Ordering::SeqCst);
            Ok(())
        }
        fn exited(&mut self) -> Option<String> {
            // As a native server that could not be spawned again.
            (self.fail && !self.guest).then(|| "stopped".into())
        }
    }

    struct StopProbe {
        stopped: std::sync::mpsc::Sender<()>,
        world: Option<(PathBuf, Vec<u8>)>,
    }

    impl ServerProcess for StopProbe {
        fn send_command(&mut self, _: &str) -> Result<()> {
            Ok(())
        }
        fn restart(&mut self) -> Result<()> {
            panic!("must stop before updating world metadata")
        }
        fn stop(&mut self, _: Duration) -> Result<()> {
            if let Some((path, original)) = &self.world {
                assert_eq!(std::fs::read(path).unwrap(), *original);
                // Simulate the running server's final save.
                std::fs::write(path, original).unwrap();
            }
            self.stopped.send(()).unwrap();
            // Prevent the test from downloading or launching a real server.
            Err(BdsError::Runtime("test stop".into()))
        }
        fn exited(&mut self) -> Option<String> {
            None
        }
    }

    #[test]
    fn listener_can_register_another_listener() {
        let dir = tempfile::tempdir().unwrap();
        let manager = BdsManager::new(dir.path());
        let shared = Arc::downgrade(&manager.shared);
        let (sent, received) = std::sync::mpsc::channel();
        manager.add_listener(Arc::new(move |line| {
            if line.seq == 0 {
                let shared = shared.upgrade().unwrap();
                drop(shared.listeners.try_lock().expect("listener lock released"));
                let sent = sent.clone();
                let manager = BdsManager {
                    root: PathBuf::new(),
                    shared,
                };
                manager.add_listener(Arc::new(move |line| sent.send(line.seq).unwrap()));
            }
        }));
        manager.log("first");
        manager.log("second");
        assert_eq!(received.try_recv().unwrap(), 1);
    }

    #[test]
    fn settings_restart_leaves_a_new_project_running() {
        let dir = tempfile::tempdir().unwrap();
        let manager = BdsManager::new(dir.path().join("data"));
        let first = project(dir.path());
        let next = dir.path().join("next");
        let (stopped, received) = std::sync::mpsc::channel();
        {
            let mut inner = manager.inner();
            inner.prepare(&first, &manager.instance(&first)).unwrap();
            inner.set_running(
                Box::new(StopProbe {
                    stopped,
                    world: None,
                }),
                DEFAULT_WORLD,
            );
        }
        let shared = Arc::downgrade(&manager.shared);
        let other = next.clone();
        manager.add_listener(Arc::new(move |line| {
            if line.text.starts_with("Server settings changed") {
                shared.upgrade().unwrap().inner.lock().unwrap().project = Some(other.clone());
            }
        }));
        let settings = BdsSettings {
            port: 19999,
            ..manager.settings(&first)
        };
        manager.update_settings(&first, settings).unwrap();
        wait_until(|| manager.inner().commands.is_none());
        assert!(received.try_recv().is_err());
        assert!(manager.runs(&next));
    }

    #[test]
    fn background_project_switch_stops_the_previous_projects_process() {
        let dir = tempfile::tempdir().unwrap();
        let manager = BdsManager::new(dir.path().join("data"));
        manager.accept_eula().unwrap();
        let first = project(dir.path());
        let next = dir.path().join("next");
        std::fs::create_dir_all(&next).unwrap();
        let (stopped, received) = std::sync::mpsc::channel();
        {
            let mut inner = manager.inner();
            inner.prepare(&first, &manager.instance(&first)).unwrap();
            inner.set_running(
                Box::new(StopProbe {
                    stopped,
                    world: None,
                }),
                DEFAULT_WORLD,
            );
        }
        manager.start_background(&next);
        received
            .recv_timeout(Duration::from_secs(5))
            .expect("previous server must be stopped");
        assert_eq!(manager.inner().project.as_deref(), Some(first.as_path()));
        assert!(manager.command(&next, "say hi").is_err());
    }

    #[test]
    fn experiment_only_deploy_waits_for_the_servers_final_save() {
        let dir = tempfile::tempdir().unwrap();
        let manager = BdsManager::new(dir.path().join("data"));
        let project = project(dir.path());
        manager
            .create_world(&project, DEFAULT_WORLD, BdsWorldKind::Flat)
            .unwrap();
        manager
            .apply(&project, &[], &[], |_| ReloadPolicy::Smart)
            .unwrap();
        let level = manager
            .instance(&project)
            .worlds_dir()
            .join(DEFAULT_WORLD)
            .join("level.dat");
        let original = std::fs::read(&level).unwrap();
        let config = project.join("config.json");
        let mut value: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&config).unwrap()).unwrap();
        value["experimentalGameplay"] = serde_json::json!({"upcomingCreatorFeatures": true});
        std::fs::write(&config, serde_json::to_vec(&value).unwrap()).unwrap();
        let (stopped, received) = std::sync::mpsc::channel();
        {
            let mut inner = manager.inner();
            inner
                .prepare(&project, &manager.instance(&project))
                .unwrap();
            inner.set_running(
                Box::new(StopProbe {
                    stopped,
                    world: Some((level.clone(), original.clone())),
                }),
                DEFAULT_WORLD,
            );
        }
        for (policy, action, asks) in [
            (ReloadPolicy::Manual, BdsDeployAction::Copied, false),
            (ReloadPolicy::Reload, BdsDeployAction::Reloaded, false),
            (ReloadPolicy::Ask, BdsDeployAction::Copied, true),
        ] {
            assert_eq!(
                manager
                    .apply(&project, &[], &[], |_| {
                        // Asked once it's this build's turn, not when it was queued.
                        assert!(manager.shared.applying.try_lock().is_err());
                        policy
                    })
                    .unwrap()
                    .action,
                action
            );
            assert_eq!(manager.status(&project).needs_restart, asks);
            assert_eq!(std::fs::read(&level).unwrap(), original);
            assert!(received.try_recv().is_err());
        }
        // A metadata-only change must trigger a full stop, rather than report
        // Unchanged or use an in-process restart that overwrites level.dat.
        assert!(manager
            .apply(&project, &[], &[], |_| ReloadPolicy::Smart)
            .is_err());
        received.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(std::fs::read(&level).unwrap(), original);
        assert_eq!(
            manager
                .apply(&project, &[], &[], |_| ReloadPolicy::Smart)
                .unwrap()
                .action,
            BdsDeployAction::Staged
        );
        assert_ne!(std::fs::read(&level).unwrap(), original);
    }

    /// A running server whose world needs a stop to get the project's experiments.
    /// It has no EULA, so a start after that fails instead of launching a server.
    fn run_server_without_experiments(dir: &Path) -> (BdsManager, PathBuf) {
        let manager = BdsManager::new(dir.join("data"));
        let project = project(dir);
        manager
            .create_world(&project, DEFAULT_WORLD, BdsWorldKind::Flat)
            .unwrap();
        std::fs::write(
            project.join("config.json"),
            r#"{"name":"t","packs":{"behaviorPack":"BP"},"experimentalGameplay":{"upcomingCreatorFeatures":true},"salp":{}}"#,
        )
        .unwrap();
        let (_, resume) = run_slow_server(&manager, &project);
        resume.send(()).unwrap();
        (manager, project)
    }

    #[test]
    fn a_build_does_not_undo_a_stop_while_it_is_applied() {
        let dir = tempfile::tempdir().unwrap();
        let (manager, project) = run_server_without_experiments(dir.path());
        let applied = manager.apply(&project, &[], &[], |_| {
            manager.stop().unwrap();
            ReloadPolicy::Smart
        });
        assert_eq!(applied.unwrap().action, BdsDeployAction::Staged);
        assert_eq!(manager.status(&project).state, BdsServerState::Stopped);
        assert!(logged(&manager, "Server restart cancelled."));
    }

    #[test]
    fn a_restart_does_not_undo_a_stop_that_came_after_it() {
        let dir = tempfile::tempdir().unwrap();
        let (manager, project) = run_server_without_experiments(dir.path());
        let stopping = manager.clone();
        manager.add_listener(Arc::new(move |line| {
            // Said while the restart prepares the world.
            if line.text.starts_with("No development build") {
                let stop = stopping.clone();
                std::thread::spawn(move || stop.stop().unwrap());
                wait_until(|| stopping.inner().server.process().is_none());
            }
        }));
        manager.restart(&project).unwrap();
        wait_until(|| manager.status(&project).state == BdsServerState::Stopped);
        assert!(logged(&manager, "Server restart cancelled."));
    }

    #[test]
    fn a_start_of_another_project_leaves_a_restarting_server_to_its_own() {
        let dir = tempfile::tempdir().unwrap();
        let manager = BdsManager::new(dir.path().join("data"));
        let first = project(dir.path());
        let next = dir.path().join("next");
        std::fs::create_dir_all(&next).unwrap();
        let (entered, resume) = run_slow_server(&manager, &first);
        // The restart belongs to a build, which the next start waits for.
        let applying = manager.applying();
        let restarting = manager.clone();
        let restart = std::thread::spawn(move || restarting.restart_process("World"));
        entered.recv_timeout(Duration::from_secs(5)).unwrap();
        manager.start_background(&next);
        // The build service uses runs() to decide whether to apply changed
        // experiments even when the build wrote no pack files.
        assert!(manager.runs(&first) && !manager.runs(&next));
        resume.send(()).unwrap();
        assert!(restart.join().unwrap().unwrap());
        assert!(manager.runs(&first) && !manager.runs(&next));
        assert_eq!(manager.status(&first).state, BdsServerState::Running);
        assert_eq!(manager.status(&next).state, BdsServerState::Stopped);
        assert!(manager.command(&next, "say hi").is_err());
        drop(applying);
    }

    #[test]
    fn a_start_shows_while_the_cancelled_one_of_another_project_ends() {
        let dir = tempfile::tempdir().unwrap();
        let manager = BdsManager::new(dir.path().join("data"));
        let first = project(dir.path());
        let next = dir.path().join("next");
        std::fs::create_dir_all(&next).unwrap();
        // The first start holds this until it ends, such as after a download.
        let applying = manager.applying();
        {
            let mut inner = manager.inner();
            inner.prepare(&first, &manager.instance(&first)).unwrap();
        }
        let status = manager.start_background(&next);
        assert_eq!(status.state, BdsServerState::Stopped);
        let message = format!("The server is starting for {}", first.display());
        assert_eq!(status.message, Some(message));
        manager.stop_project(&first).unwrap();
        let status = manager.start_background(&next);
        assert_eq!(status.state, BdsServerState::Installing);
        // And it can be stopped.
        manager.stop_project(&next).unwrap();
        assert_eq!(manager.status(&next).state, BdsServerState::Stopped);
        drop(applying);
    }

    #[test]
    fn cancelling_a_launch_waits_only_for_a_native_child() {
        for (native, fails) in [(true, false), (true, true), (false, false), (false, true)] {
            let dir = tempfile::tempdir().unwrap();
            let manager = BdsManager::new(dir.path().join("data"));
            let project = project(dir.path());
            let generation = {
                let mut inner = manager.inner();
                inner
                    .prepare(&project, &manager.instance(&project))
                    .unwrap();
                inner.server = Server::Launching {
                    native,
                    message: String::new(),
                };
                inner.generation
            };
            let stopping = manager.clone();
            let stop = std::thread::spawn(move || stopping.stop());
            wait_until(|| manager.inner().generation != generation);
            if native {
                std::thread::sleep(Duration::from_millis(100));
                assert!(!stop.is_finished());
                assert_eq!(manager.status(&project).state, BdsServerState::Stopping);
            } else {
                wait_until(|| stop.is_finished());
                assert_eq!(manager.status(&project).state, BdsServerState::Stopped);
            }
            let (entered, stopped) = std::sync::mpsc::channel();
            let (resuming, resume) = std::sync::mpsc::channel();
            resuming.send(()).unwrap();
            let launched: Result<Box<dyn ServerProcess>> = if fails {
                Err(BdsError::Runtime("no such server".into()))
            } else {
                Ok(Box::new(SlowProcess { entered, resume }))
            };
            let adopted = manager.adopt(launched, "World", generation);
            assert_eq!(adopted.is_err(), fails);
            assert!(!adopted.unwrap_or_default());
            assert_eq!(stopped.try_recv().is_ok(), !fails);
            stop.join().unwrap().unwrap();
            assert_eq!(manager.status(&project).state, BdsServerState::Stopped);
            let owner = manager.instance(&project).state_dir().join(OWNER_FILE);
            assert!(!owner.exists());
        }
    }

    #[test]
    fn stop_during_restart_does_not_resurrect_the_server() {
        let dir = tempfile::tempdir().unwrap();
        let manager = BdsManager::new(dir.path());
        let project = project(dir.path());
        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let (resume_tx, resume_rx) = std::sync::mpsc::channel();
        let stopped = Arc::new(std::sync::atomic::AtomicBool::new(false));
        {
            let mut inner = manager.inner();
            inner
                .prepare(&project, &manager.instance(&project))
                .unwrap();
            inner.set_running(
                Box::new(RestartProcess {
                    entered: entered_tx,
                    resume: resume_rx,
                    stopped: stopped.clone(),
                    fail: false,
                    guest: false,
                }),
                DEFAULT_WORLD,
            );
        }
        let restarting = manager.clone();
        let worker = std::thread::spawn(move || restarting.restart_process("World"));
        entered_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let stopping = manager.clone();
        let stop = std::thread::spawn(move || stopping.stop());
        wait_until(|| manager.status(&project).state == BdsServerState::Stopping);
        // Whoever waits to exit does until the server is gone.
        let waiting = manager.clone();
        let wait = std::thread::spawn(move || waiting.wait());
        std::thread::sleep(Duration::from_millis(400));
        assert!(!stop.is_finished() && !wait.is_finished());
        resume_tx.send(()).unwrap();
        assert!(!worker.join().unwrap().unwrap());
        stop.join().unwrap().unwrap();
        wait.join().unwrap();
        assert!(logged(&manager, "Server restart cancelled."));
        assert!(!logged(&manager, "Error"));
        assert!(stopped.load(std::sync::atomic::Ordering::SeqCst));
        assert_eq!(manager.status(&project).state, BdsServerState::Stopped);
        assert!(manager.inner().server.process().is_none());
    }

    #[test]
    fn failed_restart_keeps_a_live_guests_download_in_use() {
        let dir = tempfile::tempdir().unwrap();
        let project = project(dir.path());
        let manager = manager_with_version(dir.path(), &project);
        let (entered, _entered) = std::sync::mpsc::channel();
        let (resume_tx, resume) = std::sync::mpsc::channel();
        resume_tx.send(()).unwrap();
        {
            let mut inner = manager.inner();
            inner
                .prepare(&project, &manager.instance(&project))
                .unwrap();
            inner.owned.as_mut().unwrap().version = Some(VERSION.into());
            inner.set_running(
                Box::new(RestartProcess {
                    entered,
                    resume,
                    stopped: Arc::default(),
                    fail: true,
                    guest: true,
                }),
                DEFAULT_WORLD,
            );
        }
        assert!(manager.restart_process("World").is_err());
        let status = manager.status(&project);
        assert_eq!(status.state, BdsServerState::Failed);
        assert_eq!(status.message.as_deref(), Some("restart failed"));
        assert!(manager.runs(&project));
        assert!(manager.remove_download(&download_id()).is_err());
        assert!(manager.downloads()[0].1);
        manager.stop().unwrap();
        assert!(!manager.downloads()[0].1);
        manager.remove_download(&download_id()).unwrap();
    }

    #[test]
    fn failed_restart_is_not_reported_as_running() {
        let dir = tempfile::tempdir().unwrap();
        let manager = BdsManager::new(dir.path());
        let project = project(dir.path());
        let (entered_tx, _entered_rx) = std::sync::mpsc::channel();
        let (resume_tx, resume_rx) = std::sync::mpsc::channel();
        resume_tx.send(()).unwrap();
        {
            let mut inner = manager.inner();
            inner
                .prepare(&project, &manager.instance(&project))
                .unwrap();
            inner.set_running(
                Box::new(RestartProcess {
                    entered: entered_tx,
                    resume: resume_rx,
                    stopped: Arc::new(std::sync::atomic::AtomicBool::new(false)),
                    fail: true,
                    guest: false,
                }),
                DEFAULT_WORLD,
            );
        }
        assert!(manager.restart_process("World").is_err());
        // The monitor looks at the server since.
        manager.ensure_monitor();
        std::thread::sleep(Duration::from_millis(1200));
        let status = manager.status(&project);
        assert_eq!(status.state, BdsServerState::Failed);
        assert_eq!(status.message.as_deref(), Some("restart failed"));
    }

    /// A running server whose stop and restart take until `resume` says so.
    struct SlowProcess {
        entered: std::sync::mpsc::Sender<()>,
        resume: std::sync::mpsc::Receiver<()>,
    }

    impl ServerProcess for SlowProcess {
        fn send_command(&mut self, _: &str) -> Result<()> {
            Ok(())
        }
        fn restart(&mut self) -> Result<()> {
            self.stop(Duration::ZERO)
        }
        fn stop(&mut self, _: Duration) -> Result<()> {
            let _ = self.entered.send(());
            let _ = self.resume.recv_timeout(Duration::from_secs(20));
            Ok(())
        }
        fn exited(&mut self) -> Option<String> {
            None
        }
    }

    /// Lets `manager` run a [`SlowProcess`] for `project`. What it returns says
    /// when the process stops or restarts, and lets it.
    fn run_slow_server(
        manager: &BdsManager,
        project: &Path,
    ) -> (std::sync::mpsc::Receiver<()>, std::sync::mpsc::Sender<()>) {
        let (entered, entering) = std::sync::mpsc::channel();
        let (resuming, resume) = std::sync::mpsc::channel();
        {
            let mut inner = manager.inner();
            inner.prepare(project, &manager.instance(project)).unwrap();
        }
        manager.ensure_monitor();
        let generation = manager.inner().generation;
        let process = Box::new(SlowProcess { entered, resume });
        assert!(manager
            .adopt(Ok(process), DEFAULT_WORLD, generation)
            .unwrap());
        (entering, resuming)
    }

    fn wait_until(done: impl Fn() -> bool) {
        for _ in 0..1000 {
            if done() {
                return;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        panic!("did not happen in 10 seconds");
    }

    /// Age the owner file, as if this process no longer cared for it.
    fn let_owner_age(instance: &Instance) {
        let owner = std::fs::File::options()
            .write(true)
            .open(instance.state_dir().join(OWNER_FILE))
            .unwrap();
        owner
            .set_modified(SystemTime::now() - OWNER_FRESH * 2)
            .unwrap();
    }

    fn owner_is_fresh(instance: &Instance) -> bool {
        std::fs::metadata(instance.state_dir().join(OWNER_FILE))
            .and_then(|metadata| metadata.modified())
            .is_ok_and(|modified| modified.elapsed().is_ok_and(|age| age < OWNER_FRESH))
    }

    #[test]
    fn another_process_sees_the_server_until_it_has_stopped() {
        let dir = tempfile::tempdir().unwrap();
        let manager = BdsManager::new(dir.path().join("data"));
        let project = project(dir.path());
        let instance = manager.instance(&project);

        let (entered, resume) = run_slow_server(&manager, &project);
        let restarting = manager.clone();
        let restart = std::thread::spawn(move || restarting.restart_process("World"));
        entered.recv_timeout(Duration::from_secs(5)).unwrap();
        let_owner_age(&instance);
        wait_until(|| owner_is_fresh(&instance));
        resume.send(()).unwrap();
        assert!(restart.join().unwrap().unwrap());

        // Also when that other process asked for it.
        std::fs::write(instance.state_dir().join(CONTROL_FILE), "stop\n").unwrap();
        entered.recv_timeout(Duration::from_secs(5)).unwrap();
        let_owner_age(&instance);
        wait_until(|| owner_is_fresh(&instance));
        // Nor does this process touch the world yet.
        std::fs::create_dir_all(instance.worlds_dir().join("World")).unwrap();
        assert!(manager.delete_world(&project, "World").is_err());
        let waiting = manager.clone();
        let wait = std::thread::spawn(move || waiting.wait());
        std::thread::sleep(Duration::from_millis(400));
        assert!(!wait.is_finished());
        resume.send(()).unwrap();
        wait.join().unwrap();
        assert!(!instance.state_dir().join(OWNER_FILE).exists());
        assert_eq!(manager.status(&project).state, BdsServerState::Stopped);
    }

    #[cfg(unix)]
    #[test]
    fn queued_project_switch_releases_the_original_instance_after_a_link_changes() {
        let dir = tempfile::tempdir().unwrap();
        let manager = BdsManager::new(dir.path().join("data"));
        let first = project(dir.path());
        let next = dir.path().join("next");
        std::fs::create_dir_all(&next).unwrap();
        let link = dir.path().join("active");
        std::os::unix::fs::symlink(&first, &link).unwrap();
        let (entered, resume) = run_slow_server(&manager, &link);
        let stopping = manager.clone();
        let stop = std::thread::spawn(move || stopping.stop());
        entered.recv_timeout(Duration::from_secs(5)).unwrap();
        std::fs::remove_file(&link).unwrap();
        std::os::unix::fs::symlink(&next, &link).unwrap();
        let applying = manager.applying();
        manager.start_background(&next);
        resume.send(()).unwrap();
        stop.join().unwrap().unwrap();
        manager.stop().unwrap();
        drop(applying);
        assert!(!manager
            .instance(&first)
            .state_dir()
            .join(OWNER_FILE)
            .exists());
        assert!(!manager
            .instance(&next)
            .state_dir()
            .join(OWNER_FILE)
            .exists());
    }

    #[test]
    fn queued_project_does_not_inherit_the_stopping_servers_settings() {
        let dir = tempfile::tempdir().unwrap();
        let manager = BdsManager::new(dir.path().join("data"));
        let first = project(dir.path());
        let next = dir.path().join("next");
        std::fs::create_dir_all(&next).unwrap();
        let (entered, resume) = run_slow_server(&manager, &first);
        {
            let mut inner = manager.inner();
            let server = inner.owned.as_mut().unwrap();
            server.edition = Some(MinecraftEdition::Preview);
            server.version = Some(VERSION.into());
            server.needs_restart = true;
        }
        let stopping = manager.clone();
        let stop = std::thread::spawn(move || stopping.stop());
        entered.recv_timeout(Duration::from_secs(5)).unwrap();
        let applying = manager.applying();
        let status = manager.start_background(&next);
        let protected = manager.inner().active_version() == Some(VERSION);
        resume.send(()).unwrap();
        stop.join().unwrap().unwrap();
        manager.stop().unwrap();
        drop(applying);
        assert!(protected);
        assert_eq!(status.state, BdsServerState::Installing);
        assert_eq!(status.world, None);
        assert_eq!(status.version, None);
        assert_eq!(status.edition, MinecraftEdition::Stable);
        assert!(!status.needs_restart);
    }

    #[test]
    fn a_start_waits_for_the_previous_server_to_stop() {
        if host_runtime().0 == BdsRuntimeKind::Unsupported {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let project = project(dir.path());
        let manager = manager_with_version(dir.path(), &project);
        // The new start ends here instead of launching a server.
        std::fs::remove_file(project.join("config.json")).unwrap();
        let instance = manager.instance(&project);
        let (entered, resume) = run_slow_server(&manager, &project);
        std::fs::write(instance.state_dir().join(CONTROL_FILE), "stop\n").unwrap();
        entered.recv_timeout(Duration::from_secs(5)).unwrap();
        manager.start_background(&project);
        std::thread::sleep(Duration::from_millis(300));
        assert!(!logged(&manager, "Installed"));
        assert_eq!(manager.status(&project).state, BdsServerState::Installing);
        resume.send(()).unwrap();
        wait_until(|| manager.status(&project).state == BdsServerState::Failed);
        assert!(logged(&manager, "Installed"));
        assert!(!instance.state_dir().join(OWNER_FILE).exists());
    }

    #[test]
    fn a_start_claims_the_instance_before_it_writes() {
        if host_runtime().0 == BdsRuntimeKind::Unsupported {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let project = project(dir.path());
        let manager = manager_with_version(dir.path(), &project);
        std::fs::remove_file(project.join("config.json")).unwrap();
        let instance = manager.instance(&project);
        let owner = instance.state_dir().join(OWNER_FILE);
        let seen = Arc::new(Mutex::new(None));
        let (saw, path) = (seen.clone(), owner.clone());
        manager.add_listener(Arc::new(move |line| {
            if line.text.starts_with("Installed") {
                *saw.lock().unwrap() = std::fs::read_to_string(&path).ok();
            }
        }));
        assert!(manager.start(&project).is_err());
        let pid = std::process::id().to_string();
        assert_eq!(seen.lock().unwrap().as_deref(), Some(pid.as_str()));
        assert!(!owner.exists());

        // Another process was faster.
        std::fs::write(&owner, "1").unwrap();
        assert!(claim_owner(&instance).is_err());
        assert_eq!(std::fs::read_to_string(&owner).unwrap(), "1");
        let_owner_age(&instance);
        claim_owner(&instance).unwrap();
        assert_eq!(std::fs::read_to_string(&owner).unwrap(), pid);
    }

    #[test]
    fn another_process_can_run_the_server_once_it_stopped_here() {
        let dir = tempfile::tempdir().unwrap();
        let manager = BdsManager::new(dir.path().join("data"));
        let project = project(dir.path());
        let instance = manager.instance(&project);
        let (_entered, resume) = run_slow_server(&manager, &project);
        resume.send(()).unwrap();
        manager.stop().unwrap();
        assert_eq!(manager.status(&project).state, BdsServerState::Stopped);
        std::fs::write(instance.state_dir().join(OWNER_FILE), "1").unwrap();
        let status = manager.status(&project);
        assert_eq!(status.state, BdsServerState::Running);
        assert!(status.message.unwrap().contains("another Salp process (1)"));
        // Nor does a start that fails because of it hide it.
        manager.inner().server = Server::Failed("test".into());
        assert_eq!(manager.status(&project).state, BdsServerState::Running);
    }

    #[cfg(unix)]
    #[test]
    fn two_paths_to_a_project_share_one_server() {
        let dir = tempfile::tempdir().unwrap();
        let manager = BdsManager::new(dir.path().join("data"));
        let project = project(dir.path());
        let link = dir.path().join("link");
        std::os::unix::fs::symlink(&project, &link).unwrap();
        let _server = run_slow_server(&manager, &project);
        assert!(manager.runs(&link));
        assert_eq!(manager.status(&link).state, BdsServerState::Running);
        manager.command(&link, "list").unwrap();
        // A start finds it running instead of launching a second one.
        manager.accept_eula().unwrap();
        assert_eq!(
            manager.start_background(&link).state,
            BdsServerState::Running
        );
        manager.start(&link).unwrap();
        assert_eq!(manager.inner().project.as_deref(), Some(project.as_path()));
    }

    #[test]
    fn a_world_that_cannot_be_copied_leaves_the_server_running() {
        let dir = tempfile::tempdir().unwrap();
        let manager = BdsManager::new(dir.path().join("data"));
        let project = project(dir.path());
        manager
            .create_world(&project, DEFAULT_WORLD, BdsWorldKind::Flat)
            .unwrap();
        let world = manager.instance(&project).worlds_dir().join(DEFAULT_WORLD);
        let source = dir.path().join("source");
        std::fs::create_dir_all(&source).unwrap();
        let _server = run_slow_server(&manager, &project);
        for (source, replace) in [(&source, true), (&world, false)] {
            assert!(manager
                .push_world(&project, source, Some(DEFAULT_WORLD), replace)
                .is_err());
            assert!(manager.runs(&project));
        }
    }

    #[test]
    fn the_running_world_is_known_by_its_folder() {
        let dir = tempfile::tempdir().unwrap();
        let manager = BdsManager::new(dir.path().join("data"));
        let project = project(dir.path());
        manager
            .create_world(&project, DEFAULT_WORLD, BdsWorldKind::Flat)
            .unwrap();
        let worlds = manager.instance(&project).worlds_dir();
        let other_case = DEFAULT_WORLD.to_lowercase();
        if !worlds.join(&other_case).is_dir() {
            return; // This disk tells case apart.
        }
        let (_entered, resume) = run_slow_server(&manager, &project);
        assert!(manager.delete_world(&project, &other_case).is_err());
        assert!(worlds.join(DEFAULT_WORLD).join("level.dat").is_file());
        resume.send(()).unwrap();
        manager.stop().unwrap();
        // Replacing it keeps it the selected world.
        manager.select_world(&project, DEFAULT_WORLD).unwrap();
        let source = dir.path().join("source");
        std::fs::create_dir_all(&source).unwrap();
        std::fs::copy(
            worlds.join(DEFAULT_WORLD).join("level.dat"),
            source.join("level.dat"),
        )
        .unwrap();
        manager
            .push_world(&project, &source, Some(&other_case), true)
            .unwrap();
        assert_eq!(
            manager.settings(&project).world.as_deref(),
            Some(other_case.as_str())
        );
        manager.delete_world(&project, DEFAULT_WORLD).unwrap();
        assert_eq!(manager.settings(&project).world, None);
    }

    #[test]
    fn settings_changed_during_a_start_reach_the_server() {
        if host_runtime().0 == BdsRuntimeKind::Unsupported {
            return;
        }
        for port_changes in [true, false] {
            let dir = tempfile::tempdir().unwrap();
            let project = project(dir.path());
            let manager = manager_with_version(dir.path(), &project);
            std::fs::remove_file(project.join("config.json")).unwrap();
            let next = BdsSettings {
                port: if port_changes { 19999 } else { 19132 },
                allow_cheats: !manager.settings(&project).allow_cheats,
                ..manager.settings(&project)
            };
            let (changing, path) = (manager.clone(), project.clone());
            let changed = std::sync::atomic::AtomicBool::new(false);
            manager.add_listener(Arc::new(move |line| {
                if line.text.starts_with("Installed")
                    && !changed.swap(true, std::sync::atomic::Ordering::SeqCst)
                {
                    let (changing, path, next) = (changing.clone(), path.clone(), next.clone());
                    std::thread::spawn(move || changing.update_settings(&path, next).unwrap());
                    std::thread::sleep(Duration::from_millis(300));
                }
            }));
            let _ = manager.start(&project);
            wait_until(|| logged(&manager, "Server settings changed; restarting"));
            // Another port needs another start, which ends like the first one.
            if port_changes {
                wait_until(|| logged(&manager, "Server start cancelled."));
                wait_until(|| logged(&manager, "Error: "));
            }
        }
    }

    #[test]
    fn a_failed_restart_for_new_settings_is_logged_once() {
        let dir = tempfile::tempdir().unwrap();
        let manager = BdsManager::new(dir.path().join("data"));
        let project = project(dir.path());
        let _server = run_slow_server(&manager, &project);
        // The new settings can't be written there.
        let root = manager.instance(&project).root;
        std::fs::create_dir_all(root.join("server.properties")).unwrap();
        let next = BdsSettings {
            allow_cheats: !manager.settings(&project).allow_cheats,
            ..manager.settings(&project)
        };
        manager.update_settings(&project, next).unwrap();
        wait_until(|| logged(&manager, "Error: "));
        std::thread::sleep(Duration::from_millis(200));
        let errors = manager.logs(0).lines.into_iter();
        let errors = errors.filter(|line| line.text.starts_with("Error: "));
        assert_eq!(errors.count(), 1);
    }

    #[test]
    fn status_names_the_edition_that_runs() {
        let dir = tempfile::tempdir().unwrap();
        let manager = BdsManager::new(dir.path().join("data"));
        let project = project(dir.path());
        let (_entered, resume) = run_slow_server(&manager, &project);
        manager.inner().owned.as_mut().unwrap().edition = Some(MinecraftEdition::Preview);
        assert_eq!(manager.settings(&project).edition, MinecraftEdition::Stable);
        assert_eq!(manager.status(&project).edition, MinecraftEdition::Preview);
        resume.send(()).unwrap();
        manager.stop().unwrap();
        assert_eq!(manager.status(&project).edition, MinecraftEdition::Stable);
    }

    fn logged(manager: &BdsManager, text: &str) -> bool {
        let logs = manager.logs(0);
        logs.lines.iter().any(|line| line.text.contains(text))
    }

    const VERSION: &str = "1.2.3.4";

    /// A manager with a downloaded [`VERSION`] that `project`'s server uses.
    fn manager_with_version(dir: &Path, project: &Path) -> BdsManager {
        let manager = BdsManager::new(dir.join("data"));
        manager.accept_eula().unwrap();
        let download = paths::versions_root(manager.data_root()).join(download_id());
        std::fs::create_dir_all(&download).unwrap();
        std::fs::write(download.join(".salp_complete"), b"").unwrap();
        std::fs::write(download.join(ServerPlatform::host().executable()), b"").unwrap();
        let settings = BdsSettings {
            edition: MinecraftEdition::Stable,
            version: Some(VERSION.into()),
            ..BdsSettings::default()
        };
        settings::save(&manager.instance(project).root, &settings).unwrap();
        manager
    }

    fn download_id() -> String {
        let platform = if cfg!(windows) { "windows" } else { "linux" };
        format!("{platform}_stable_{VERSION}")
    }

    #[test]
    fn a_failed_start_shows_as_failed() {
        if host_runtime().0 == BdsRuntimeKind::Unsupported {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let project = project(dir.path());
        let manager = manager_with_version(dir.path(), &project);
        std::fs::remove_file(project.join("config.json")).unwrap();
        let error = manager.start(&project).unwrap_err().to_string();
        let status = manager.status(&project);
        assert_eq!(status.state, BdsServerState::Failed);
        assert_eq!(status.message, Some(error));
        manager.wait();
        manager.remove_download(&download_id()).unwrap();
    }

    #[test]
    fn a_failed_launch_shows_the_world_of_the_settings() {
        let dir = tempfile::tempdir().unwrap();
        let project = project(dir.path());
        let manager = BdsManager::new(dir.path().join("data"));
        let generation = {
            let mut inner = manager.inner();
            inner
                .prepare(&project, &manager.instance(&project))
                .unwrap();
            inner.owned.as_mut().unwrap().world = Some("old".into());
            inner.generation
        };
        let failed = Err(BdsError::InvalidInput("test".into()));
        manager.adopt(failed, "old", generation).unwrap_err();
        let settings = BdsSettings {
            world: Some("next".into()),
            ..BdsSettings::default()
        };
        settings::save(&manager.instance(&project).root, &settings).unwrap();
        let world = manager.status(&project).world;
        assert_eq!(world.as_deref(), Some("next"));
    }

    #[test]
    fn choosing_the_first_world_keeps_other_settings() {
        let dir = tempfile::tempdir().unwrap();
        let manager = BdsManager::new(dir.path().join("data"));
        let instance = manager.instance(&project(dir.path()));
        // A start has read these, and the port changes during its download.
        let mut read = settings::load(&instance.root);
        let changed = BdsSettings {
            port: 19150,
            ..read.clone()
        };
        settings::save(&instance.root, &changed).unwrap();
        let world = manager.ensure_world(&instance, &mut read).unwrap();
        let saved = settings::load(&instance.root);
        assert_eq!((saved.port, saved.world), (19150, Some(world)));
    }

    #[test]
    fn a_cancelled_start_shows_as_stopped() {
        if host_runtime().0 == BdsRuntimeKind::Unsupported {
            return;
        }
        for fails in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let project = project(dir.path());
            let manager = manager_with_version(dir.path(), &project);
            if fails {
                std::fs::remove_file(project.join("config.json")).unwrap();
            }
            let stopping = manager.clone();
            manager.add_listener(Arc::new(move |line| {
                if line.text.starts_with("Installed") {
                    stopping.stop().unwrap();
                }
            }));
            let status = manager.start(&project).unwrap();
            assert_eq!(status.state, BdsServerState::Stopped);
            assert_eq!(status.message, None);
            assert!(logged(&manager, "Server start cancelled."));
            assert!(!logged(&manager, "Error"));
            assert_eq!(logged(&manager, "no config.json"), fails);
        }
    }

    #[test]
    fn an_old_request_to_stop_does_not_stop_the_next_server() {
        let dir = tempfile::tempdir().unwrap();
        let manager = BdsManager::new(dir.path().join("data"));
        let project = project(dir.path());
        let instance = manager.instance(&project);
        let control = instance.state_dir().join(CONTROL_FILE);
        std::fs::create_dir_all(instance.state_dir()).unwrap();
        std::fs::write(&control, "stop\n").unwrap();
        let (stopping, _resume) = run_slow_server(&manager, &project);
        std::thread::sleep(Duration::from_millis(1200));
        assert_eq!(manager.status(&project).state, BdsServerState::Running);
        std::fs::write(&control, "stop\n").unwrap();
        stopping.recv_timeout(Duration::from_secs(5)).unwrap();
    }

    #[test]
    fn external_server_files_cannot_be_modified() {
        let dir = tempfile::tempdir().unwrap();
        let manager = BdsManager::new(dir.path().join("data"));
        let project = project(dir.path());
        manager
            .create_world(&project, "World", BdsWorldKind::Flat)
            .unwrap();
        let instance = manager.instance(&project);
        std::fs::create_dir_all(instance.state_dir()).unwrap();
        std::fs::write(instance.state_dir().join(OWNER_FILE), "1").unwrap();
        assert!(manager.delete_world(&project, "World").is_err());
        assert!(manager
            .create_world(&project, "Another", BdsWorldKind::Flat)
            .is_err());
        assert!(!instance.worlds_dir().join("Another").exists());
        assert!(manager
            .push_world(
                &project,
                &instance.worlds_dir().join("World"),
                Some("World"),
                true
            )
            .is_err());
        assert!(manager
            .apply(&project, &[], &[], |_| ReloadPolicy::Smart)
            .is_err());
        assert!(manager
            .update_settings(&project, BdsSettings::default())
            .is_err());
        assert!(instance.worlds_dir().join("World/level.dat").is_file());
        assert!(manager.select_world(&project, "../worlds").is_err());
    }

    #[test]
    fn start_requires_the_eula() {
        let dir = tempfile::tempdir().unwrap();
        let manager = BdsManager::new(dir.path().join("data"));
        let project = project(dir.path());
        if host_runtime().0 == BdsRuntimeKind::Unsupported {
            return;
        }
        assert!(matches!(
            manager.start(&project),
            Err(BdsError::EulaRequired { .. })
        ));
        assert!(!manager.status(&project).eula_accepted);
        manager.accept_eula().unwrap();
        assert!(manager.status(&project).eula_accepted);
    }

    #[test]
    fn active_server_downloads_cannot_be_removed() {
        let dir = tempfile::tempdir().unwrap();
        let manager = BdsManager::new(dir.path());
        let id = "linux_stable_1.21.120.4";
        let download = paths::versions_root(dir.path()).join(id);
        std::fs::create_dir_all(&download).unwrap();
        std::fs::write(download.join(".salp_complete"), b"").unwrap();
        std::fs::write(download.join("bedrock_server"), b"server").unwrap();
        for server in [
            Server::Preparing(String::new()),
            Server::Launching {
                native: true,
                message: String::new(),
            },
            Server::Running {
                process: Box::new(StopProbe {
                    stopped: std::sync::mpsc::channel().0,
                    world: None,
                }),
                restart_error: None,
            },
            Server::Restarting,
            Server::Stopping { queued: false },
        ] {
            {
                let mut inner = manager.inner();
                inner
                    .prepare(dir.path(), &manager.instance(dir.path()))
                    .unwrap();
                inner.server = server;
                inner.owned.as_mut().unwrap().version = Some("1.21.120.4".into());
            }
            assert!(manager.downloads()[0].1);
            assert!(manager.remove_download(id).is_err());
            assert!(download.join("bedrock_server").is_file());
        }
        manager.inner().server = Server::Stopped;
        assert!(!manager.downloads()[0].1);
        manager.remove_download(id).unwrap();
        assert!(!download.exists());
    }

    #[test]
    fn a_profile_pins_the_server_edition_and_version() {
        let dir = tempfile::tempdir().unwrap();
        let manager = BdsManager::new(dir.path().join("data"));
        let project = project(dir.path());
        let settings = BdsSettings::default();
        assert_eq!(
            manager.server_version(&project, &settings),
            (settings.edition, None)
        );
        std::fs::write(
            project.join("config.json"),
            r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{"profiles":{
                "preview":{"extends":"dev","target":"minecraftPreview"},
                "pinned":{"extends":"dev","server":{"edition":"stable","version":"1.21.120.4"}},
                "version":{"extends":"dev","server":{"version":"1.21.120.4"}}
            }}}"#,
        )
        .unwrap();
        manager.use_profile(&project, "preview", None);
        assert_eq!(
            manager.server_version(&project, &settings),
            (MinecraftEdition::Preview, None)
        );
        // A version the instance pins on Stable doesn't exist on Preview.
        let stable = BdsSettings {
            edition: MinecraftEdition::Stable,
            version: Some("1.21.120.4".into()),
            ..BdsSettings::default()
        };
        assert_eq!(
            manager.server_version(&project, &stable),
            (MinecraftEdition::Preview, None)
        );
        manager.use_profile(&project, "dev", None);
        assert_eq!(
            manager.server_version(&project, &stable),
            (MinecraftEdition::Stable, Some("1.21.120.4".into()))
        );
        // A version pinned without an edition is a Stable build for everyone.
        let preview_settings = BdsSettings {
            edition: MinecraftEdition::Preview,
            ..BdsSettings::default()
        };
        manager.use_profile(&project, "version", None);
        assert_eq!(
            manager.server_version(&project, &preview_settings),
            (MinecraftEdition::Stable, Some("1.21.120.4".into()))
        );
        // Targets given on the command line decide the edition.
        manager.use_profile(&project, "dev", Some(true));
        assert_eq!(
            manager.server_version(&project, &settings).0,
            MinecraftEdition::Preview
        );
        // Another project's pin doesn't apply here.
        manager.use_profile(Path::new("/elsewhere"), "pinned", None);
        assert_eq!(
            manager.server_version(&project, &preview_settings),
            (MinecraftEdition::Preview, None)
        );
        manager.use_profile(&project, "pinned", None);
        assert_eq!(
            manager.server_version(&project, &settings),
            (MinecraftEdition::Stable, Some("1.21.120.4".into()))
        );
    }

    #[test]
    fn a_start_says_whether_the_running_server_moves() {
        let dir = tempfile::tempdir().unwrap();
        let manager = BdsManager::new(dir.path().join("data"));
        let project = project(dir.path());
        std::fs::write(
            project.join("config.json"),
            r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{"profiles":{
                "stable":{"extends":"dev","server":{"edition":"stable"}},
                "preview":{"extends":"dev","server":{"edition":"preview"}}
            }}}"#,
        )
        .unwrap();
        let (stopped, received) = std::sync::mpsc::channel();
        {
            let mut inner = manager.inner();
            inner
                .prepare(&project, &manager.instance(&project))
                .unwrap();
            inner.owned.as_mut().unwrap().edition = Some(MinecraftEdition::Stable);
            inner.set_running(
                Box::new(StopProbe {
                    stopped,
                    world: None,
                }),
                DEFAULT_WORLD,
            );
        }
        manager.inner().owned.as_mut().unwrap().port = Some(19140);
        let addresses = manager.status(&project).addresses;
        assert!(addresses.iter().all(|address| address.ends_with(":19140")));
        // It already runs the newest Stable build this profile pins.
        manager.use_profile(&project, "stable", None);
        assert!(!manager.start_background(&project).moving);
        // Settings changed since the start don't decide: Stable still runs.
        let instance = manager.instance(&project);
        let settings = BdsSettings {
            edition: MinecraftEdition::Preview,
            ..BdsSettings::default()
        };
        settings::save(&instance.root, &settings).unwrap();
        manager.use_profile(&project, "preview", None);
        assert!(manager.start_background(&project).moving);
        received.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(!manager.status(&project).moving);
    }

    #[test]
    fn background_updates_finish_in_submission_order() {
        let dir = tempfile::tempdir().unwrap();
        let manager = BdsManager::new(dir.path().join("data"));
        let project = project(dir.path());
        manager
            .create_world(&project, DEFAULT_WORLD, BdsWorldKind::Void)
            .unwrap();
        let (entered, waiting) = std::sync::mpsc::channel();
        let (resume, paused) = std::sync::mpsc::channel();
        let (finished, results) = std::sync::mpsc::channel();
        let first = finished.clone();
        manager.apply_in_background(
            project.clone(),
            vec![],
            vec![],
            |_| ReloadPolicy::Smart,
            move |_| {
                entered.send(()).unwrap();
                paused.recv().unwrap();
                first.send(1).unwrap();
            },
        );
        waiting.recv_timeout(Duration::from_secs(5)).unwrap();
        manager.apply_in_background(
            project,
            vec![],
            vec![],
            |_| ReloadPolicy::Smart,
            move |_| {
                finished.send(2).unwrap();
            },
        );
        let early = results.recv_timeout(Duration::from_millis(300));
        resume.send(()).unwrap();
        assert!(early.is_err());
        assert_eq!(results.recv_timeout(Duration::from_secs(5)).unwrap(), 1);
        assert_eq!(results.recv_timeout(Duration::from_secs(5)).unwrap(), 2);
    }

    #[test]
    fn a_panicking_callback_keeps_the_command_queue_running() {
        let dir = tempfile::tempdir().unwrap();
        let manager = BdsManager::new(dir.path().join("data"));
        let (finished, result) = std::sync::mpsc::channel();
        manager.enqueue(Box::new(|_| panic!("callback")));
        manager.enqueue(Box::new(move |_| finished.send(()).unwrap()));
        result.recv_timeout(Duration::from_secs(5)).unwrap();
        wait_until(|| manager.inner().commands.is_none());
    }

    #[test]
    fn a_build_published_without_a_running_server_is_staged() {
        let dir = tempfile::tempdir().unwrap();
        let manager = BdsManager::new(dir.path().join("data"));
        let project = project(dir.path());
        let instance = manager.instance(&project);
        manager
            .create_world(&project, DEFAULT_WORLD, BdsWorldKind::Void)
            .unwrap();
        deploy::tests::publish(&instance, 1);
        let manifest = instance.behavior_packs_dir().join("t_BP/manifest.json");
        let result = manager
            .apply(&project, &[manifest], &[], |_| ReloadPolicy::Smart)
            .unwrap();
        assert_eq!(result.action, BdsDeployAction::Staged);
        assert_eq!(result.packs, ["t_BP"]);
        let references: Vec<serde_json::Value> = serde_json::from_slice(
            &std::fs::read(
                instance
                    .worlds_dir()
                    .join(DEFAULT_WORLD)
                    .join("world_behavior_packs.json"),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(references.len(), 1);
        assert_eq!(
            manager
                .apply(&project, &[], &[], |_| ReloadPolicy::Smart)
                .unwrap()
                .action,
            BdsDeployAction::Unchanged
        );
        let logs = manager.logs(0);
        assert!(logs
            .lines
            .iter()
            .any(|line| line.text.contains("Updated 1 file(s) in t_BP")));
    }

    #[test]
    fn worlds_and_settings_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let manager = BdsManager::new(dir.path().join("data"));
        let project = project(dir.path());
        manager
            .create_world(&project, "Flat", BdsWorldKind::Flat)
            .unwrap();
        manager
            .create_world(&project, "Void", BdsWorldKind::Void)
            .unwrap();
        let worlds = manager.select_world(&project, "Void").unwrap();
        assert!(worlds
            .worlds
            .iter()
            .any(|world| world.name == "Void" && world.active));
        assert_eq!(manager.settings(&project).world.as_deref(), Some("Void"));
        assert!(manager.select_world(&project, "Missing").is_err());
        let status = manager.status(&project);
        assert_eq!(status.state, BdsServerState::Stopped);
        assert_eq!(status.world.as_deref(), Some("Void"));
        let worlds = manager.delete_world(&project, "Void").unwrap();
        assert_eq!(
            worlds
                .worlds
                .iter()
                .map(|w| w.name.as_str())
                .collect::<Vec<_>>(),
            ["Flat"]
        );
        assert_eq!(manager.settings(&project).world, None);
        assert!(matches!(
            manager.delete_world(&project, "Void"),
            Err(BdsError::WorldMissing(_))
        ));
    }

    #[test]
    fn stop_project_signals_external_owners() {
        let dir = tempfile::tempdir().unwrap();
        let manager = BdsManager::new(dir.path().join("data"));
        let project = project(dir.path());
        let instance = manager.instance(&project);
        std::fs::create_dir_all(instance.state_dir()).unwrap();
        std::fs::write(instance.state_dir().join(OWNER_FILE), "1").unwrap();
        assert_eq!(manager.status(&project).state, BdsServerState::Running);
        manager.stop_project(&project).unwrap();
        assert!(instance.state_dir().join(CONTROL_FILE).is_file());
    }

    #[test]
    fn stopping_after_a_failed_start_leaves_the_server_to_its_owner() {
        let dir = tempfile::tempdir().unwrap();
        let manager = BdsManager::new(dir.path().join("data"));
        manager.accept_eula().unwrap();
        let project = project(dir.path());
        let instance = manager.instance(&project);
        std::fs::create_dir_all(instance.state_dir()).unwrap();
        let owner = instance.state_dir().join(OWNER_FILE);
        std::fs::write(&owner, "1").unwrap();
        manager.start_background(&project);
        wait_until(|| logged(&manager, "Error: Another Salp process (1)"));
        assert_eq!(manager.status(&project).state, BdsServerState::Running);
        // Quitting only stops a server of this process.
        manager.stop().unwrap();
        assert!(owner.is_file());
        assert!(!instance.state_dir().join(CONTROL_FILE).exists());
        manager.stop_project(&project).unwrap();
        assert!(owner.is_file());
        assert!(instance.state_dir().join(CONTROL_FILE).is_file());
    }

    #[test]
    fn a_start_refused_for_another_process_leaves_no_failure_behind() {
        let dir = tempfile::tempdir().unwrap();
        let manager = BdsManager::new(dir.path().join("data"));
        manager.accept_eula().unwrap();
        let project = project(dir.path());
        let instance = manager.instance(&project);
        std::fs::create_dir_all(instance.state_dir()).unwrap();
        let owner = instance.state_dir().join(OWNER_FILE);
        std::fs::write(&owner, "1").unwrap();
        manager.start_background(&project);
        wait_until(|| logged(&manager, "Error: Another Salp process (1)"));
        // The log comes just before the state.
        wait_until(|| manager.inner().server.status().0 != BdsServerState::Installing);
        std::fs::remove_file(&owner).unwrap();
        let status = manager.status(&project);
        assert_eq!(status.state, BdsServerState::Stopped);
        assert_eq!(status.message, None);
    }

    #[test]
    fn logs_cursor_slices_ring_buffer_and_notifies_listeners() {
        let dir = tempfile::tempdir().unwrap();
        let manager = BdsManager::new(dir.path().join("data"));
        let total = LOG_CAPACITY + 5;
        for i in 0..total {
            manager.log(format!("line {i}"));
        }
        let all = manager.logs(0);
        assert_eq!(all.cursor, total as u64);
        assert_eq!(all.lines.len(), LOG_CAPACITY);
        assert_eq!(all.lines.first().unwrap().seq, 5);
        assert_eq!(all.lines.last().unwrap().seq, (total - 1) as u64);

        let tail = manager.logs((total - 2) as u64);
        assert_eq!(
            tail.lines.iter().map(|l| l.seq).collect::<Vec<_>>(),
            vec![(total - 2) as u64, (total - 1) as u64]
        );
        assert!(manager.logs(total as u64).lines.is_empty());
        assert!(manager.logs(u64::MAX).lines.is_empty());

        let seen = Arc::new(Mutex::new(Vec::new()));
        let seen_clone = seen.clone();
        manager.add_listener(Arc::new(move |line| {
            seen_clone.lock().unwrap().push(line.text.clone());
        }));
        manager.log("after listener");
        assert_eq!(*seen.lock().unwrap(), vec!["after listener"]);
    }
}
