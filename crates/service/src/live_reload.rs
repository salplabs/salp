//! Live reload: every build that publishes into Minecraft on this computer runs
//! `/reload` or `/reload all` there, over the [`MinecraftLink`]. Hosts only start it; builds
//! reach it as they commit, like the Dedicated Server.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use salp_protocol::{
    AskedReload, HostError, LiveReloadSettings, LiveReloadStatus, MinecraftSetup, PackReload,
    ReloadPolicy,
};

use crate::device::lock;
use crate::minecraft_link::{MinecraftLink, OnLinkChange, Wanted};

/// How often to look whether Minecraft quit, so its settings can change.
const QUIT_POLL: Duration = Duration::from_secs(3);

/// A build that published into Minecraft on this computer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MinecraftBuild {
    /// What it needs loaded again; once handled, what connected clients ran.
    pub reload: Option<PackReload>,
}

/// Live reload for every project this process builds.
pub struct LiveReload {
    data_root: PathBuf,
    link: Arc<MinecraftLink>,
    /// Policies for this run only, by project; others come from disk.
    overrides: Mutex<HashMap<String, ReloadPolicy>>,
    last: Mutex<Option<MinecraftBuild>>,
    /// Minecraft's settings change once it quits.
    setup_waits: Arc<AtomicBool>,
    /// This host shows when builds wait for the user.
    asks: AtomicBool,
}

impl LiveReload {
    fn new(data_root: PathBuf, link: Arc<MinecraftLink>) -> Self {
        Self {
            data_root,
            link,
            overrides: Mutex::default(),
            last: Mutex::default(),
            setup_waits: Arc::default(),
            asks: AtomicBool::default(),
        }
    }

    /// The user sees here when builds wait for a reload, and can run it. Without
    /// that, [`ReloadPolicy::Ask`] doesn't wait.
    pub fn can_ask(&self) {
        self.asks.store(true, Ordering::Relaxed);
    }
    /// This host shows performance, so keep the last minutes of connected games.
    pub fn record_performance(&self) {
        self.link.record_performance();
    }
    fn asked(&self, policy: ReloadPolicy) -> ReloadPolicy {
        match policy {
            ReloadPolicy::Ask if !self.asks.load(Ordering::Relaxed) => ReloadPolicy::Smart,
            policy => policy,
        }
    }

    /// The one this process's builds reach.
    pub fn process() -> &'static Self {
        static PROCESS: OnceLock<LiveReload> = OnceLock::new();
        PROCESS.get_or_init(|| Self::new(salp_host::data_root(), MinecraftLink::process()))
    }

    /// Call `on_change` when the connection changes, also one that only a
    /// debugger or Performance waits for.
    pub fn on_change(&self, on_change: OnLinkChange) {
        self.link.on_change(on_change);
    }

    /// Wait for Minecraft on this computer, whatever the project's policy, so a
    /// reload the user asks for reaches it. Call it on a Tokio runtime.
    pub fn start(&self, project: &Path, on_change: OnLinkChange) -> LiveReloadStatus {
        self.on_change(on_change);
        self.link.start();
        self.status(project)
    }

    /// No project here builds into Minecraft any more. Connected games stay,
    /// but other apps can have the port.
    pub fn stop(&self) {
        self.link.stop();
    }

    pub fn status(&self, project: &Path) -> LiveReloadStatus {
        let status = self.link.status(&self.wanted(project));
        let policy = self.policy(project);
        LiveReloadStatus {
            policy,
            link: status.map(|status| status.state),
            minecraft: status.map_or(0, |status| status.games),
            reload_waits: status.is_some_and(|status| status.waits),
            needs_reload: policy == ReloadPolicy::Ask
                && status.is_some_and(|status| status.stale == Some(PackReload::Packs)),
            // Elsewhere nothing makes Minecraft leave a world.
            can_leave: cfg!(windows) && status.is_some_and(|status| status.can_leave),
        }
    }

    /// What tells the world `project` is tested in from others. A policy given
    /// for this run says to reload whatever is open.
    fn wanted(&self, project: &Path) -> Wanted {
        let manifests = match self.overridden(project) {
            Some(_) => None,
            None => Some(manifests(project)),
        };
        let mut wanted = Wanted {
            project: salp_host::project_key(project),
            modules: manifests.as_deref().map(script_modules),
            open_worlds: 0,
        };
        if let Some(manifests) = manifests.filter(|_| self.link.asks(&wanted)) {
            wanted.open_worlds = salp_world::open_worlds_with_packs(&pack_ids(&manifests));
        }
        wanted
    }

    /// Whether Minecraft connects its worlds to Salp by itself.
    pub fn minecraft_setup(&self) -> MinecraftSetup {
        if self.setup_waits.load(Ordering::Acquire) {
            return MinecraftSetup::Running;
        }
        salp_world::minecraft_setup()
    }

    /// Change Minecraft's settings so that it does. While Minecraft runs that
    /// waits until it quits, then calls `finished`.
    pub fn set_up_minecraft(
        &self,
        finished: impl FnOnce(Result<MinecraftSetup, HostError>) + Send + 'static,
    ) -> Result<MinecraftSetup, HostError> {
        self.set_up_with(
            QUIT_POLL,
            || salp_world::set_up_minecraft().map_err(crate::error::internal),
            finished,
        )
    }

    fn set_up_with(
        &self,
        poll: Duration,
        set_up: impl Fn() -> Result<MinecraftSetup, HostError> + Send + 'static,
        finished: impl FnOnce(Result<MinecraftSetup, HostError>) + Send + 'static,
    ) -> Result<MinecraftSetup, HostError> {
        let setup = set_up()?;
        if setup == MinecraftSetup::Running && !self.setup_waits.swap(true, Ordering::AcqRel) {
            let waits = self.setup_waits.clone();
            std::thread::spawn(move || {
                let outcome = loop {
                    std::thread::sleep(poll);
                    match set_up() {
                        Ok(MinecraftSetup::Running) => {}
                        outcome => break outcome,
                    }
                };
                waits.store(false, Ordering::Release);
                finished(outcome);
            });
        }
        Ok(setup)
    }

    /// Use `passcode` for Minecraft on this computer. It lasts for this run.
    pub async fn unlock(&self, passcode: String) {
        self.link.unlock(passcode).await;
    }

    /// Reload connected Minecraft because the user asked for it: what builds
    /// changed since its last reload, or its scripts. `policy` replaces the
    /// project's for this reload. Builds of `project` reload that world from
    /// then on. `None` when no game is connected.
    pub fn reload_now(&self, project: &Path, policy: Option<ReloadPolicy>) -> Option<AskedReload> {
        let policy = policy.unwrap_or_else(|| self.policy(project));
        self.link
            .reload(self.wanted(project), policy)
            .map(|(reload, held)| AskedReload { reload, held })
    }

    /// Take Minecraft out of its world, back to the menu. Returns whether it left.
    pub async fn leave_world(&self) -> bool {
        self.link.leave_world().await
    }

    /// What builds of `project` do to connected Minecraft.
    pub fn policy(&self, project: &Path) -> ReloadPolicy {
        let policy = self.overridden(project);
        self.asked(policy.unwrap_or_else(|| self.saved_policy(project)))
    }

    /// What builds do to the project's Dedicated Server: as in Minecraft, unless
    /// its settings say otherwise. It only asks first if they say so. A policy given for this run applies to both.
    #[cfg(feature = "bds")]
    pub(crate) fn server_policy(
        &self,
        project: &Path,
        server: Option<ReloadPolicy>,
    ) -> ReloadPolicy {
        let policy = self.overridden(project).or(server);
        self.asked(policy.unwrap_or_else(|| match self.saved_policy(project) {
            ReloadPolicy::Ask => ReloadPolicy::Smart,
            policy => policy,
        }))
    }

    fn overridden(&self, project: &Path) -> Option<ReloadPolicy> {
        lock(&self.overrides)
            .get(&salp_host::project_key(project))
            .copied()
    }

    fn saved_policy(&self, project: &Path) -> ReloadPolicy {
        std::fs::read(self.settings_file(project))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<LiveReloadSettings>(&bytes).ok())
            .unwrap_or_default()
            .policy
    }

    /// Remember `policy` for `project` on this computer; hosts share it.
    pub fn set_policy(
        &self,
        project: &Path,
        policy: ReloadPolicy,
    ) -> std::io::Result<LiveReloadStatus> {
        let file = self.settings_file(project);
        if let Some(folder) = file.parent() {
            std::fs::create_dir_all(folder)?;
        }
        std::fs::write(&file, serde_json::to_vec(&LiveReloadSettings { policy })?)?;
        lock(&self.overrides).remove(&salp_host::project_key(project));
        Ok(self.status(project))
    }

    /// Use `policy` for `project` until this process ends.
    pub fn override_policy(&self, project: &Path, policy: ReloadPolicy) {
        lock(&self.overrides).insert(salp_host::project_key(project), policy);
    }

    /// The last build, if it reached Minecraft; asking forgets it.
    pub fn take_build(&self) -> Option<MinecraftBuild> {
        lock(&self.last).take()
    }

    /// A build of `project` committed; `build` when it reached Minecraft.
    pub(crate) fn after_build(&self, project: &Path, build: Option<MinecraftBuild>) {
        *lock(&self.last) = build.map(|build| MinecraftBuild {
            reload: build.reload.and_then(|need| {
                self.link
                    .built(self.wanted(project), need, self.policy(project))
            }),
        });
    }

    fn settings_file(&self, project: &Path) -> PathBuf {
        self.data_root
            .join(salp_protocol::StorageArea::LiveReload.path())
            .join(salp_host::project_key(project))
            .with_extension("json")
    }
}

/// Take Minecraft on this computer out of its open world.
pub(crate) fn close_world() -> bool {
    salp_world::open_world().is_some_and(|world| world.leave().is_ok())
}

/// The manifests of the packs of `project`. None for an unreadable project.
fn manifests(project: &Path) -> Vec<String> {
    let read = |path: PathBuf| std::fs::read_to_string(path).ok();
    let Some(config) = read(project.join("config.json"))
        .and_then(|config| salp_project_config::parse_project_config(&config).ok())
    else {
        return Vec::new();
    };
    config
        .packs
        .values()
        .filter_map(|pack| read(project.join(pack).join("manifest.json")))
        .collect()
}

/// Their script modules, which a game names when it connects.
fn script_modules(manifests: &[String]) -> Vec<String> {
    manifests
        .iter()
        .filter_map(|manifest| crate::debugger::sources::script_modules(manifest).ok())
        .flat_map(|(_, modules)| modules)
        .collect()
}

/// Their header UUIDs in lower case, by which worlds list their packs. Builds
/// into Minecraft keep them.
fn pack_ids(manifests: &[String]) -> Vec<String> {
    manifests
        .iter()
        .filter_map(|manifest| salp_export::parse_manifest_value(manifest.as_bytes()).ok())
        .filter_map(|manifest| {
            let id = manifest.pointer("/header/uuid")?.as_str()?;
            uuid::Uuid::parse_str(id).ok()
        })
        .map(|id| id.to_string())
        .collect()
}

/// What a build that published `destinations` means for Minecraft, if it got there.
#[cfg(feature = "build")]
pub(crate) fn minecraft_build(
    destinations: &[salp_project::PublishedDestination],
) -> Option<MinecraftBuild> {
    let reached = destinations
        .iter()
        .filter(|destination| {
            matches!(destination.id.as_str(), "minecraft" | "minecraftPreview")
                && !destination.fallback
        })
        .map(|destination| destination.reload);
    reached.max().map(|reload| MinecraftBuild { reload })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn live_reload(data: &Path) -> LiveReload {
        LiveReload::new(data.to_path_buf(), MinecraftLink::new(0, None))
    }

    #[test]
    fn setup_finishes_once_minecraft_quits() {
        let dir = tempfile::tempdir().unwrap();
        let live = live_reload(dir.path());
        let running = Arc::new(AtomicBool::new(true));
        let (sender, finished) = std::sync::mpsc::channel();
        let set_up = || {
            let (running, sender) = (running.clone(), sender.clone());
            live.set_up_with(
                Duration::from_millis(5),
                move || {
                    Ok(match running.load(Ordering::Acquire) {
                        true => MinecraftSetup::Running,
                        false => MinecraftSetup::Done,
                    })
                },
                move |setup| sender.send(setup.unwrap()).unwrap(),
            )
            .unwrap()
        };
        // Asking twice still waits once.
        assert_eq!(set_up(), MinecraftSetup::Running);
        assert_eq!(set_up(), MinecraftSetup::Running);
        assert!(finished.recv_timeout(Duration::from_millis(50)).is_err());
        running.store(false, Ordering::Release);
        let wait = Duration::from_secs(5);
        assert_eq!(finished.recv_timeout(wait), Ok(MinecraftSetup::Done));
        assert!(finished.recv_timeout(Duration::from_millis(50)).is_err());
        assert!(!live.setup_waits.load(Ordering::Acquire));
        assert_eq!(set_up(), MinecraftSetup::Done);
    }

    #[test]
    fn each_project_keeps_its_policy() {
        let dir = tempfile::tempdir().unwrap();
        let (first, second) = (dir.path().join("first"), dir.path().join("second"));
        let live = live_reload(dir.path());
        live.set_policy(&first, ReloadPolicy::Manual).unwrap();
        assert_eq!(live.policy(&second), ReloadPolicy::Smart);
        live.override_policy(&second, ReloadPolicy::Restart);
        assert_eq!(live.policy(&second), ReloadPolicy::Restart);
        let next = live_reload(dir.path());
        assert_eq!(next.policy(&first), ReloadPolicy::Manual);
        assert_eq!(next.policy(&second), ReloadPolicy::Smart);
        // Only an app that shows the question waits for the answer.
        next.can_ask();
        assert_eq!(next.policy(&second), ReloadPolicy::Ask);
        assert_eq!(next.policy(&first), ReloadPolicy::Manual);
    }

    #[cfg(feature = "bds")]
    #[test]
    fn the_server_follows_the_project_unless_it_has_its_own_policy() {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("project");
        let live = live_reload(dir.path());
        live.set_policy(&project, ReloadPolicy::Reload).unwrap();
        let server = |own| live.server_policy(&project, own);
        assert_eq!(server(None), ReloadPolicy::Reload);
        // Asking before a world reopens doesn't mean asking for the server too.
        live.can_ask();
        live.set_policy(&project, ReloadPolicy::Ask).unwrap();
        assert_eq!(live.policy(&project), ReloadPolicy::Ask);
        assert_eq!(server(None), ReloadPolicy::Smart);
        assert_eq!(server(Some(ReloadPolicy::Ask)), ReloadPolicy::Ask);
        live.set_policy(&project, ReloadPolicy::Reload).unwrap();
        assert_eq!(server(Some(ReloadPolicy::Manual)), ReloadPolicy::Manual);
        assert_eq!(live.policy(&project), ReloadPolicy::Reload);
        // `salp dev --reload` decides about both.
        live.override_policy(&project, ReloadPolicy::Restart);
        assert_eq!(live.policy(&project), ReloadPolicy::Restart);
        assert_eq!(
            live.server_policy(&project, Some(ReloadPolicy::Manual)),
            ReloadPolicy::Restart
        );
    }

    fn build(reload: Option<PackReload>) -> Option<MinecraftBuild> {
        Some(MinecraftBuild { reload })
    }

    #[cfg(feature = "build")]
    #[test]
    fn minecraft_needs_what_builds_changed_there() {
        let destination = |id: &str, reload| salp_project::PublishedDestination {
            id: id.into(),
            reload,
            ..Default::default()
        };
        let scripts = destination("minecraft", Some(PackReload::Scripts));
        let packs = destination("minecraftPreview", Some(PackReload::Packs));
        assert_eq!(
            minecraft_build(std::slice::from_ref(&scripts)),
            build(Some(PackReload::Scripts))
        );
        assert_eq!(
            minecraft_build(&[scripts, packs]),
            build(Some(PackReload::Packs))
        );
        // The server reloads itself; project folders reload nothing.
        assert_eq!(
            minecraft_build(&[destination("server", Some(PackReload::Scripts))]),
            None
        );
        assert_eq!(
            minecraft_build(&[destination("minecraft", None)]),
            build(None)
        );
    }
}
