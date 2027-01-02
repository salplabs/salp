//! Speculative evaluation: the root's pipeline run on the editor's unsaved
//! text, so the index knows what a build would produce before anything is
//! saved or built.
//!
//! Each root gets one speculative build host on its own worker, separate from
//! any build session the IDE drives. It follows the execution contract
//! (docs/architecture.md): a run *executes* a prepare on the
//! editor's overlays (shared by `Arc`, never copied) and writes nothing (its
//! outputs are in memory and never committed); the language engine *accepts*
//! the published outputs at its own commit point; nothing is *published*
//! outside the process. Development outputs carry the captured config and
//! the editor, and share start tickets with regular development builds.
//! Every run starts with fresh script module state.
//!
//! Only the first build covers the whole project. It reads saved files alone,
//! so a half-typed edit cannot fail it. From then on a run rebuilds what the
//! editor and the files reported as saved changed, like a watch build, and a
//! run without news builds nothing. A project whose saved files do not build
//! waits for a saved change instead of failing again on every edit.
//!
//! JSON that is broken while someone types fails a build of every file. Such a
//! text is held back then: the build goes on with what the editor had there
//! when a build last succeeded, or else with the saved file, until the text is
//! whole or closed. The index compares the text each output was built from, so
//! it does not take the older one for current.
//!
//! Runs are coalesced: at most one is in flight per root, and edits during a
//! run queue exactly one more per editor. A saved change queues one for every
//! editor of the root, because each reads only its own outputs. Once the host has built once, a
//! new edit also cancels the running prepare, which is superseded anyway; the
//! cold first build ignores edits so continuous typing cannot starve it.
//! Closing the last editor cancels even that first build.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};

#[cfg(feature = "lint")]
use camino::Utf8Path;
use camino::Utf8PathBuf;
#[cfg(feature = "lint")]
use salp_fs::{DirEntry, FsFuture, FsMetadata, PathMapExt, SharedRead, SharedSource};
use salp_fs::{PathKey, ProjectFs};
use salp_project::{BuildChange, BuildOptions, ProjectBuildHost};
use salp_project_config::extension::{installed::ProjectExtensions, project_extensions};
use salp_project_config::BuildMode;
use salp_protocol::{HostError, WorkspaceFileChange};
use salp_std::BuiltinPipeline;
use salp_workspace::{SourceContent, WorkspaceSources};

#[cfg(feature = "lint")]
use crate::build::dash::DashBuild;
use crate::build::load_pipeline;
use crate::host::Host;
use crate::runtime::Actor;

/// Speculative hosts by root identity; entries live with their consumers.
#[derive(Default)]
pub(crate) struct Speculations(Mutex<BTreeMap<String, Weak<Speculation>>>);

pub(crate) struct Speculation {
    actor: Actor<SpeculativeBuild>,
    cancel: Arc<AtomicBool>,
    queue: Arc<Mutex<Queue>>,
    artifacts: Arc<salp_source::ArtifactStore>,
}

#[derive(Default)]
struct Queue {
    /// The editor whose overlays the run in flight reads.
    running: Option<String>,
    warmed: bool,
    /// The open editors that asked for a run.
    owners: BTreeSet<String>,
    /// Those whose outputs miss something, in the order to run them.
    waiting: VecDeque<String>,
    /// Saved changes no run has taken yet.
    saved: SavedChanges,
}

/// What changed on disk since the host last read it.
#[derive(Default)]
pub(crate) struct SavedChanges {
    /// Each changed path, and whether it was reported as removed.
    paths: BTreeMap<PathKey, bool>,
    /// More than single files: read the whole project again.
    everything: bool,
}

impl SavedChanges {
    pub(crate) fn files(changes: &[WorkspaceFileChange]) -> Self {
        let changes = changes.iter();
        Self::paths(changes.map(|change| (change.path.as_str(), change.source.is_none())))
    }

    /// Changes of each path, and whether it was removed.
    pub(crate) fn paths<'a>(changes: impl Iterator<Item = (&'a str, bool)>) -> Self {
        let paths = changes
            .map(|(path, removed)| {
                let path = salp_fs::normalize_slashes(path.trim_start_matches('/'));
                (PathKey::from(Utf8PathBuf::from(path)), removed)
            })
            .collect::<BTreeMap<_, _>>();
        Self {
            // Ignore rules decide which files the project has, and extensions
            // load with the pipeline.
            everything: paths.keys().any(|path| {
                path.as_str() == ".gitignore"
                    || crate::lsp_sessions::is_extension_path(path.as_str())
            }),
            paths,
        }
    }

    pub(crate) fn everything() -> Self {
        Self {
            everything: true,
            ..Self::default()
        }
    }

    /// Tell `artifacts` that its outputs miss these changes.
    pub(crate) fn note(&self, artifacts: &salp_source::ArtifactStore) {
        if !self.is_empty() {
            let paths = self.paths.keys().map(|path| path.as_str().to_owned());
            artifacts.note_changes(paths, self.everything);
        }
    }

    fn is_empty(&self) -> bool {
        self.paths.is_empty() && !self.everything
    }

    fn merge(&mut self, mut other: Self) {
        self.paths.append(&mut other.paths);
        self.everything |= other.everything;
    }
}

/// How much of the project the session's graph holds.
#[derive(Clone, Copy, PartialEq)]
enum Graph {
    Cold,
    /// The saved files do not build.
    Failed,
    Warm,
}

struct SpeculativeBuild {
    session: ProjectBuildHost,
    pipeline: BuiltinPipeline,
    /// The extensions that `pipeline` has.
    extensions: ProjectExtensions,
    /// The root's filesystem, unwrapped and wrapped by `sources`.
    admitted_fs: Arc<dyn ProjectFs>,
    source_fs: Arc<dyn ProjectFs>,
    /// The saved `config.json` last seen (`None` when unreadable), and
    /// whether the session and pipeline were opened with it.
    config_source: Option<SourceContent>,
    config_ready: bool,
    options: BuildOptions,
    cancel: Arc<AtomicBool>,
    sources: Arc<WorkspaceSources>,
    artifacts: Arc<salp_source::ArtifactStore>,
    graph: Graph,
    /// Overlays applied to the session, so each run applies only changes.
    applied: BTreeMap<PathKey, salp_revision::Revision>,
    /// The editor they are from.
    applied_for: Option<String>,
    /// The overlays of each editor's last build that succeeded.
    good: BTreeMap<String, BTreeMap<PathKey, salp_revision::Revision>>,
    /// Broken overlays the session does not have. `applied` holds what it has
    /// instead, or nothing for the saved file.
    held: BTreeSet<PathKey>,
    /// Files were saved since the last build that succeeded.
    files_changed: bool,
    /// Saved changes the session was not told about yet.
    saved: SavedChanges,
    /// The session was told about changes it has not built.
    unbuilt: bool,
    /// The editor the built outputs were published for.
    published: Option<String>,
    #[cfg(test)]
    full_builds: usize,
    #[cfg(test)]
    builds: usize,
}

impl Speculations {
    /// The speculative host of the root `source_id`, opened on first use.
    /// `None` when the root has no buildable config.
    pub(crate) async fn get<H: Host + ?Sized>(
        &self,
        host: &H,
        path: &str,
        source_id: &str,
        sources: &Arc<WorkspaceSources>,
        artifacts: &Arc<salp_source::ArtifactStore>,
    ) -> Result<Option<Arc<Speculation>>, HostError> {
        if let Some(existing) = self
            .0
            .lock()
            .map_err(crate::error::internal)?
            .get(source_id)
            .and_then(Weak::upgrade)
        {
            return Ok(Some(existing));
        }
        let Some(speculation) = Speculation::open(host, path, sources, artifacts).await? else {
            return Ok(None);
        };
        let speculation = Arc::new(speculation);
        let mut roots = self.0.lock().map_err(crate::error::internal)?;
        roots.retain(|_, entry| entry.strong_count() != 0);
        if let Some(existing) = roots.get(source_id).and_then(Weak::upgrade) {
            return Ok(Some(existing));
        }
        roots.insert(source_id.to_owned(), Arc::downgrade(&speculation));
        Ok(Some(speculation))
    }

    /// Tell the host of the root `source_id`, if one is open, what changed on
    /// disk, for the editor `owner`. A host opened later reads it anyway.
    pub(crate) fn note_saved(&self, source_id: &str, owner: &str, changes: SavedChanges) {
        let speculation = self
            .0
            .lock()
            .ok()
            .and_then(|roots| roots.get(source_id).and_then(Weak::upgrade));
        if let Some(speculation) = speculation {
            let _ = speculation.enqueue(owner, changes);
        }
    }
}

impl Speculation {
    async fn open<H: Host + ?Sized>(
        host: &H,
        path: &str,
        sources: &Arc<WorkspaceSources>,
        artifacts: &Arc<salp_source::ArtifactStore>,
    ) -> Result<Option<Self>, HostError> {
        let admitted = host.admit_project(path)?;
        let config_path = camino::Utf8Path::new("config.json");
        let Ok(config_source) = sources
            .read_shared(admitted.source_fs.as_ref(), config_path)
            .await
        else {
            return Ok(None);
        };
        let Some(config) = config_source
            .text()
            .and_then(|text| salp_project_config::parse_project_config(text).ok())
        else {
            return Ok(None);
        };
        // Dash compiles all packs at once, which is too slow to do while typing.
        if config.runs_dash() {
            return Ok(None);
        }
        let admitted_fs = Arc::clone(&admitted.source_fs);
        let source_fs = sources.filesystem(Arc::clone(&admitted_fs));
        let cancel = Arc::new(AtomicBool::new(false));
        let cancel_for_init = Arc::clone(&cancel);
        let sources = Arc::clone(sources);
        let artifacts = Arc::clone(artifacts);
        let queue_artifacts = Arc::clone(&artifacts);
        let (actor, ()) = Actor::spawn(host, "salp-speculation", move || {
            Box::pin(async move {
                let (pipeline, extensions) =
                    load_pipeline(source_fs.as_ref(), &cancel_for_init).await?;
                let options = memory_options();
                let mut session = ProjectBuildHost::open(
                    Arc::clone(&source_fs),
                    Arc::new(salp_fs::MemFs::new()),
                    &config,
                    options.clone(),
                )
                .await
                .map_err(crate::error::build)?;
                session.skip_script_output(&pipeline);
                Ok((
                    SpeculativeBuild {
                        session,
                        pipeline,
                        extensions,
                        admitted_fs,
                        source_fs,
                        config_source: Some(config_source),
                        config_ready: true,
                        options,
                        cancel: cancel_for_init,
                        sources,
                        artifacts,
                        graph: Graph::Cold,
                        applied: BTreeMap::new(),
                        applied_for: None,
                        good: BTreeMap::new(),
                        held: BTreeSet::new(),
                        files_changed: false,
                        saved: SavedChanges::default(),
                        unbuilt: false,
                        published: None,
                        #[cfg(test)]
                        full_builds: 0,
                        #[cfg(test)]
                        builds: 0,
                    },
                    (),
                ))
            })
        })
        .await?;
        Ok(Some(Self {
            actor,
            cancel,
            queue: Arc::default(),
            artifacts: queue_artifacts,
        }))
    }

    /// Ask for a run on the overlays of the editor `owner`. Returns
    /// immediately; runs are coalesced as the module describes.
    pub(crate) fn request(&self, owner: &str) -> Result<(), HostError> {
        self.enqueue(owner, SavedChanges::default())
    }

    fn enqueue(&self, owner: &str, saved: SavedChanges) -> Result<(), HostError> {
        {
            let mut queue = self.queue.lock().map_err(crate::error::internal)?;
            // Under the lock, so a run either takes these changes or its
            // ticket is older than they are.
            saved.note(&self.artifacts);
            let everyone = !saved.is_empty();
            queue.saved.merge(saved);
            queue.owners.insert(owner.to_owned());
            queue.wait_for(owner);
            if everyone {
                for other in queue.owners.clone() {
                    queue.wait_for(&other);
                }
            }
            if let Some(running) = &queue.running {
                // It runs again only if it waits too.
                if queue.warmed && (everyone || running == owner) {
                    self.cancel.store(true, Ordering::Release);
                }
                return Ok(());
            }
            queue.running = Some(owner.to_owned());
        }
        let (queue, cancel) = (Arc::clone(&self.queue), Arc::clone(&self.cancel));
        let artifacts = Arc::clone(&self.artifacts);
        let expected = artifacts.expect_outputs();
        self.actor.detach(move |build| {
            Box::pin(async move {
                let _expected = expected;
                loop {
                    let (owner, saved, ticket) = {
                        let Ok(mut queue) = queue.lock() else {
                            return;
                        };
                        queue.running = queue.waiting.pop_front();
                        let Some(owner) = queue.running.clone() else {
                            return;
                        };
                        cancel.store(false, Ordering::Release);
                        let saved = std::mem::take(&mut queue.saved);
                        (owner, saved, artifacts.begin_outputs())
                    };
                    build.run(&owner, saved, ticket, &queue).await;
                    let Ok(mut state) = queue.lock() else {
                        return;
                    };
                    state.warmed = build.graph == Graph::Warm;
                }
            })
        })
    }

    /// Stop building for an editor that closed.
    pub(crate) fn forget(&self, owner: &str) {
        if let Ok(mut queue) = self.queue.lock() {
            queue.owners.remove(owner);
            queue.waiting.retain(|waiting| waiting != owner);
            if queue.owners.is_empty() {
                self.cancel.store(true, Ordering::Release);
            }
        }
    }
}

impl Queue {
    fn wait_for(&mut self, owner: &str) {
        if !self.waiting.iter().any(|waiting| waiting == owner) {
            self.waiting.push_back(owner.to_owned());
        }
    }
}

/// A build that keeps its outputs in memory.
fn memory_options() -> BuildOptions {
    BuildOptions {
        mode: BuildMode::Debug,
        targets: salp_project_config::TargetPlan::folder("salp/.local/cache/speculative"),
        strict: false,
        memory_outputs: Some(Arc::new(salp_project::MemoryOutputState::default())),
        profile: false,
        trust_output: false,
        no_cache: true,
        evaluate_only: false,
        overwrite: vec![salp_project_config::OverwriteRule::ANY],
    }
}

/// Whether `path` is JSON that no build can read.
fn is_broken_json(path: &PathKey, text: &salp_revision::Revision) -> bool {
    matches!(path.extension(), Some("json" | "jsonc"))
        && match text.json_syntax() {
            salp_revision::JsonSyntax::Clean => false,
            salp_revision::JsonSyntax::HasIssues => true,
            salp_revision::JsonSyntax::Unknown => {
                !salp_json::JsonDocument::parse(text.clone()).is_strict()
            }
        }
}

impl SpeculativeBuild {
    /// Reopen the session and pipeline after the saved `config.json` changes.
    /// `false` while it does not read, parse or open, so nothing runs on the
    /// old configuration. A change retires the published outputs, which the
    /// old configuration produced.
    async fn follow_config(&mut self, queue: &Mutex<Queue>) -> bool {
        let config_path = camino::Utf8Path::new("config.json");
        let source = self
            .sources
            .read_shared(self.admitted_fs.as_ref(), config_path)
            .await
            .ok();
        if source.as_ref().map(SourceContent::bytes)
            == self.config_source.as_ref().map(SourceContent::bytes)
        {
            return self.config_ready;
        }
        {
            let Ok(_guard) = queue.lock() else {
                return false;
            };
            if self.cancel.load(Ordering::Acquire) {
                return false;
            }
            let previous = std::mem::replace(&mut self.config_source, source);
            self.config_ready = false;
            if let Some(config) = previous.and_then(|source| source.shared_text()) {
                self.artifacts.publish_outputs(
                    self.artifacts.begin_outputs(),
                    salp_source::OutputProvenance::RetiredConfig(config),
                    Vec::new(),
                );
            }
        }
        self.reopen().await
    }

    /// Start over with the current `config.json`, reading everything again.
    async fn reopen(&mut self) -> bool {
        self.config_ready = false;
        self.saved = SavedChanges::default();
        let Some(config) = self
            .config_source
            .as_ref()
            .and_then(SourceContent::text)
            .and_then(|text| salp_project_config::parse_project_config(text).ok())
            .filter(|config| !config.runs_dash())
        else {
            return false;
        };
        let loaded = load_pipeline(self.source_fs.as_ref(), &self.cancel).await;
        let Ok((pipeline, extensions)) = loaded else {
            return false;
        };
        if self
            .session
            .reopen_saved_sources(
                Arc::clone(&self.source_fs),
                Arc::new(salp_fs::MemFs::new()),
                &config,
                self.options.clone(),
                BTreeMap::new(),
            )
            .await
            .is_err()
        {
            return false;
        }
        self.session.skip_script_output(&pipeline);
        self.pipeline = pipeline;
        self.extensions = extensions;
        // The reopened session holds no graph and no overlays.
        self.graph = Graph::Cold;
        self.applied.clear();
        self.held.clear();
        self.unbuilt = false;
        self.published = None;
        self.config_ready = true;
        true
    }

    /// The one build of the whole project, from its saved files. `false` when
    /// they do not build.
    async fn build_saved(&mut self) -> bool {
        #[cfg(test)]
        {
            self.full_builds += 1;
        }
        // It reads every file as it is now.
        self.saved = SavedChanges::default();
        let built = self.session.prepare_build(&self.pipeline).await.is_ok();
        self.graph = match built {
            true => Graph::Warm,
            // A cancelled build says nothing about the files.
            false if self.cancel.load(Ordering::Acquire) => Graph::Cold,
            false => Graph::Failed,
        };
        self.session.discard_prepared_build();
        self.published = None;
        built
    }

    /// Whether a path reported as removed is still there: a rename changed
    /// only its case, which reading single paths cannot tell apart, or it is
    /// back already.
    async fn removed_path_remains(&self) -> bool {
        for (path, removed) in &self.saved.paths {
            if *removed && self.admitted_fs.exists(path).await.unwrap_or(true) {
                return true;
            }
        }
        false
    }

    /// The generation of the outputs the index reads if they are still the
    /// ones of this host for `owner`. A build of the saved files replaces them.
    fn published_generation(&self, owner: &str) -> Option<u64> {
        let outputs = self.artifacts.outputs();
        (self.published.as_deref() == Some(owner)
            && matches!(
                &outputs.provenance,
                Some(salp_source::OutputProvenance::Development { editor: Some(editor), .. })
                    if editor == owner
            ))
        .then_some(outputs.generation)
    }

    /// Tell the session about saved files and the overlays that changed.
    async fn apply(&mut self, owner: &str) -> bool {
        let mut overlays = self
            .sources
            .overlays_of(owner)
            .into_iter()
            .filter_map(|(path, source)| match source {
                SourceContent::Text(text) => Some((path, text)),
                _ => None,
            })
            .collect::<BTreeMap<_, _>>();
        let (closed, open) = std::mem::take(&mut self.held)
            .into_iter()
            .partition::<BTreeSet<_>, _>(|path| !overlays.contains_key(path));
        // The session has the saved file of these without an overlay to
        // remove, and may have missed a change of it.
        let mut changes = closed
            .iter()
            .filter(|path| !self.applied.contains_key(*path))
            .map(|path| BuildChange::Upsert(path.to_path_buf()))
            .collect::<Vec<_>>();
        // Once one is whole, the others may build too: a loader of the project
        // can read more than strict JSON.
        if self.applied_for.as_deref() == Some(owner)
            && closed.is_empty()
            && open
                .iter()
                .all(|path| is_broken_json(path, &overlays[path]))
        {
            for path in &open {
                match self.applied.get(path) {
                    Some(older) => overlays.insert(path.clone(), older.clone()),
                    None => overlays.remove(path),
                };
            }
            self.held = open;
        }
        // An overlay hides its saved file, which is read once it closes. So
        // does one held back for the saved file when that is broken too.
        let broken_too = |path: &PathKey| {
            self.held.contains(path)
                && self
                    .sources
                    .saved_revision(path)
                    .is_some_and(|text| is_broken_json(path, &text))
        };
        changes.extend(
            self.saved
                .paths
                .keys()
                .filter(|path| !overlays.contains_key(*path) && !broken_too(path))
                .map(|path| BuildChange::Upsert(path.to_path_buf())),
        );
        self.files_changed |= !self.saved.paths.is_empty() || !changes.is_empty();
        for (path, text) in &overlays {
            if self
                .applied
                .get(path)
                .is_none_or(|applied| !applied.same(text))
            {
                changes.push(BuildChange::SharedOverlay {
                    path: path.to_path_buf(),
                    source: SourceContent::Text(text.clone()),
                });
            }
        }
        for path in self.applied.keys() {
            if !overlays.contains_key(path) {
                changes.push(BuildChange::Upsert(path.to_path_buf()));
            }
        }
        if !changes.is_empty() {
            if self.session.apply_changes(&changes).await.is_err() {
                return false;
            }
            self.unbuilt = true;
        }
        self.saved = SavedChanges::default();
        self.applied = overlays;
        self.applied_for = Some(owner.to_owned());
        true
    }

    /// Prepare what the session was told. When that fails, once more without
    /// the broken overlays.
    async fn build_changes(&mut self, owner: &str) -> bool {
        if self.prepare().await {
            return true;
        }
        // A cancelled build says nothing about the texts.
        if self.cancel.load(Ordering::Acquire) || !self.hold_broken(owner).await {
            return false;
        }
        let built = self.reads_the_same(owner) || self.prepare().await;
        if !built && !self.cancel.load(Ordering::Acquire) {
            // They are not why, so the next run has them again.
            self.held.clear();
        }
        built
    }

    async fn prepare(&mut self) -> bool {
        #[cfg(test)]
        {
            self.builds += 1;
        }
        if self.session.prepare_build(&self.pipeline).await.is_err() {
            return false;
        }
        // Nothing is committed; the encoded outputs would only be retained
        // (12 MiB for a 2,000-file project).
        self.session.discard_prepared_build();
        self.unbuilt = false;
        self.files_changed = false;
        self.published = None;
        true
    }

    /// Whether a build would read what the published outputs were built from:
    /// only a text that is held back changed since.
    fn reads_the_same(&self, owner: &str) -> bool {
        !self.files_changed
            && self.good.get(owner) == Some(&self.applied)
            && self.published_generation(owner).is_some()
    }

    /// Take the broken overlays of `owner` back from the session. `false` when
    /// there are none, so they are not why it did not build.
    async fn hold_broken(&mut self, owner: &str) -> bool {
        let broken = self
            .applied
            .iter()
            .filter(|(path, text)| is_broken_json(path, text))
            .map(|(path, _)| path.clone())
            .collect::<Vec<_>>();
        if broken.is_empty() {
            return false;
        }
        let mut changes = Vec::with_capacity(broken.len());
        for path in broken {
            let good = self.good.get(owner);
            changes.push(match good.and_then(|good| good.get(&path)).cloned() {
                Some(source) => {
                    self.applied.insert(path.clone(), source.clone());
                    BuildChange::SharedOverlay {
                        path: path.to_path_buf(),
                        source: SourceContent::Text(source),
                    }
                }
                None => {
                    self.applied.remove(&path);
                    BuildChange::Upsert(path.to_path_buf())
                }
            });
            self.held.insert(path);
        }
        if self.session.apply_changes(&changes).await.is_err() {
            // What the session has is unknown now.
            self.reopen().await;
            return false;
        }
        true
    }

    /// One speculative prepare of what changed, or of everything the first
    /// time. `ticket` was reserved before any source it reads.
    async fn run(&mut self, owner: &str, saved: SavedChanges, ticket: u64, queue: &Mutex<Queue>) {
        if !saved.is_empty() && self.graph == Graph::Failed {
            self.graph = Graph::Cold;
        }
        self.saved.merge(saved);
        salp_std::reset_script_hosts();
        let mut ready = self.follow_config(queue).await;
        if self.cancel.load(Ordering::Acquire) {
            return;
        }
        // Another window or process can change the installed extensions.
        let Ok(extensions) = project_extensions(self.source_fs.as_ref()).await else {
            return;
        };
        // A saved file, such as a plugin, can be what kept it from opening.
        if self.saved.everything
            || extensions != self.extensions
            || self.removed_path_remains().await
            || (!ready && !self.saved.is_empty())
        {
            ready = self.reopen().await;
        }
        if !ready {
            return;
        }
        let Some(config) = self
            .config_source
            .as_ref()
            .and_then(SourceContent::shared_text)
        else {
            return;
        };
        let warm = match self.graph {
            Graph::Warm => true,
            Graph::Failed => false,
            Graph::Cold => self.build_saved().await,
        };
        if !warm || self.cancel.load(Ordering::Acquire) {
            return;
        }
        // A saved path that does not read must not block every later run.
        if !self.apply(owner).await
            && !(self.reopen().await && self.build_saved().await && self.apply(owner).await)
        {
            return;
        }
        if self.unbuilt && !self.reads_the_same(owner) && !self.build_changes(owner).await {
            return;
        }
        // Those of editors that closed are not needed any more.
        self.good
            .retain(|editor, _| self.sources.has_overlays(editor));
        self.good.insert(owner.to_owned(), self.applied.clone());
        // An output that may have read any file may have read an older text of
        // one held back, and does not say so.
        let misses_held = |outputs: &salp_source::OutputList| {
            !self.held.is_empty() && outputs.iter().any(|output| output.global)
        };
        // Close and publish in the same order, without holding the queue
        // while the build collects its outputs.
        let publishing = || {
            queue.lock().ok().filter(|state| {
                state.owners.contains(owner) && !self.cancel.load(Ordering::Acquire)
            })
        };
        if let Some(generation) = self.published_generation(owner) {
            if !misses_held(&self.artifacts.outputs().outputs) {
                if let Some(_guard) = publishing() {
                    self.artifacts.confirm_outputs(ticket, generation);
                }
            }
            return;
        }
        let outputs = self.session.effective_outputs(
            salp_std::BuildPipeline::registry(&self.pipeline).has_project_global_hooks(),
        );
        if misses_held(&outputs) {
            return;
        }
        let Some(_guard) = publishing() else {
            return;
        };
        self.artifacts.publish_outputs(
            ticket,
            salp_source::OutputProvenance::Development {
                config,
                editor: Some(owner.to_owned()),
            },
            outputs,
        );
        self.published = Some(owner.to_owned());
    }
}

/// The build behind `salp check`: one run of a project's pipeline in memory,
/// which writes nothing and keeps nothing.
#[cfg(feature = "lint")]
pub(crate) struct CheckBuild<'a, H> {
    host: &'a H,
    source_fs: Arc<dyn ProjectFs>,
}

#[cfg(feature = "lint")]
impl<'a, H: Host> CheckBuild<'a, H> {
    pub(crate) fn new(host: &'a H, path: &str) -> Result<Self, HostError> {
        Ok(Self {
            host,
            source_fs: host.admit_project(path)?.source_fs,
        })
    }

    async fn run(
        &self,
        config_source: Arc<str>,
        inputs: BTreeMap<PathKey, SharedSource>,
    ) -> Result<salp_source::OutputList, HostError> {
        let config = salp_project_config::parse_project_config(&config_source)
            .map_err(salp_project::host_error_from_config)?;
        let held = Arc::new(HeldSources {
            inner: Arc::clone(&self.source_fs),
            inputs,
        });
        let source_fs: Arc<dyn ProjectFs> = Arc::<HeldSources>::clone(&held);
        // Scripts of plugins and generators need a thread of their own.
        let (_, outputs) = Actor::<()>::spawn(self.host, "salp-check-build", move || {
            Box::pin(async move {
                let cancel = Arc::default();
                salp_std::reset_script_hosts();
                let (pipeline, _) = load_pipeline(source_fs.as_ref(), &cancel).await?;
                let options = BuildOptions {
                    evaluate_only: true,
                    ..memory_options()
                };
                let mut dash = DashBuild::new(&source_fs, &config, &config_source, &options);
                if let Some(dash) = &mut dash {
                    dash.compile(BTreeMap::new(), &cancel).await?;
                }
                let mut session = ProjectBuildHost::open(
                    dash.as_ref()
                        .map_or_else(|| Arc::clone(&source_fs), DashBuild::fs),
                    Arc::new(salp_fs::MemFs::new()),
                    &config,
                    options,
                )
                .await
                .map_err(crate::error::build)?;
                session
                    .prepare_build(&pipeline)
                    .await
                    .map_err(crate::error::build)?;
                let outputs = session.effective_outputs(false);
                let outputs = match &dash {
                    Some(dash) => dash
                        .effective_outputs(&outputs, |path| held.text(path))
                        .into(),
                    None => outputs,
                };
                Ok(((), outputs))
            })
        })
        .await?;
        Ok(outputs)
    }
}

#[cfg(feature = "lint")]
impl<H: Host> salp_lint::ProjectBuilder for CheckBuild<'_, H> {
    fn build<'a>(
        &'a self,
        config: &'a str,
        texts: &'a BTreeMap<String, Option<salp_revision::Revision>>,
        binaries: &'a salp_lint::BinaryInputs,
    ) -> salp_lint::BoxFuture<'a, Result<salp_lint::BuildOutputs, HostError>> {
        let inputs = texts
            .iter()
            .filter_map(|(path, text)| {
                Some((
                    PathKey::from(path.as_str()),
                    SharedSource::Text(text.clone()?),
                ))
            })
            .chain(binaries.iter().filter_map(|(path, bytes)| {
                Some((
                    PathKey::from(path.as_str()),
                    SharedSource::Binary(bytes.clone()?),
                ))
            }))
            .collect();
        Box::pin(self.run(config.into(), inputs))
    }
}

/// The project's folder with the contents of files a check already read.
#[cfg(feature = "lint")]
struct HeldSources {
    inner: Arc<dyn ProjectFs>,
    inputs: BTreeMap<PathKey, SharedSource>,
}

#[cfg(feature = "lint")]
impl HeldSources {
    fn text(&self, path: &Utf8Path) -> Option<salp_revision::Revision> {
        self.inputs.get_path(path)?.revision().cloned()
    }

    fn held(&self, path: &Utf8Path) -> Option<(SharedSource, FsMetadata)> {
        let input = self.inputs.get_path(path)?;
        let metadata = FsMetadata {
            len: match input {
                SharedSource::Text(text) => text.len(),
                SharedSource::Binary(bytes) => bytes.len(),
            } as u64,
            ..FsMetadata::default()
        };
        Some((input.clone(), metadata))
    }
}

#[cfg(feature = "lint")]
impl ProjectFs for HeldSources {
    fn installed_extensions(&self) -> Option<&salp_fs::InstalledExtensions> {
        self.inner.installed_extensions()
    }

    fn read<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<u8>> {
        match self.inputs.get_path(path) {
            Some(SharedSource::Binary(bytes)) => Box::pin(async move { Ok(bytes.to_vec()) }),
            Some(SharedSource::Text(text)) => Box::pin(async move {
                let mut bytes = Vec::with_capacity(text.len());
                text.for_each_chunk(|chunk| bytes.extend_from_slice(chunk.as_bytes()));
                Ok(bytes)
            }),
            None => self.inner.read(path),
        }
    }

    fn read_shared_source<'a>(
        &'a self,
        path: &'a Utf8Path,
    ) -> FsFuture<'a, Option<(SharedSource, FsMetadata)>> {
        Box::pin(async move {
            if let Some(held) = self.held(path) {
                return Ok(Some(held));
            }
            let (bytes, metadata) = self.inner.read_with_metadata(path).await?;
            Ok(Some((SourceContent::from(bytes), metadata)))
        })
    }

    fn read_shared_sources<'a>(
        &'a self,
        paths: &'a [Utf8PathBuf],
    ) -> FsFuture<'a, Option<Vec<SharedRead>>> {
        Box::pin(async move {
            let held = paths.iter().map(|path| self.held(path)).collect::<Vec<_>>();
            let rest = paths
                .iter()
                .zip(&held)
                .filter(|(_, held)| held.is_none())
                .map(|(path, _)| path.clone())
                .collect::<Vec<_>>();
            let mut rest = self
                .inner
                .read_batch_with_metadata(&rest)
                .await?
                .into_iter()
                .map(|read| read.map(|(bytes, meta)| (SourceContent::from(bytes), meta)));
            Ok(Some(
                held.into_iter()
                    .map(|held| match held {
                        Some(held) => Ok(held),
                        None => rest.next().expect("one read for each path"),
                    })
                    .collect(),
            ))
        })
    }

    fn case_insensitive(&self) -> FsFuture<'_, bool> {
        self.inner.case_insensitive()
    }

    fn native_root(&self) -> Option<&std::path::Path> {
        self.inner.native_root()
    }

    fn write<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> FsFuture<'a, ()> {
        self.inner.write(path, bytes)
    }

    fn save<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> FsFuture<'a, ()> {
        self.inner.save(path, bytes)
    }

    fn save_batch<'a>(
        &'a self,
        files: &'a [(&'a Utf8Path, &'a [u8])],
    ) -> FsFuture<'a, Vec<Result<(), salp_fs::FsError>>> {
        self.inner.save_batch(files)
    }

    fn remove_file<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        self.inner.remove_file(path)
    }

    fn create_dir_all<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        self.inner.create_dir_all(path)
    }

    fn remove_dir_all<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        self.inner.remove_dir_all(path)
    }

    fn exists<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, bool> {
        self.inner.exists(path)
    }

    fn metadata<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, FsMetadata> {
        self.inner.metadata(path)
    }

    fn metadata_batch<'a>(
        &'a self,
        paths: &'a [Utf8PathBuf],
    ) -> FsFuture<'a, Vec<Option<FsMetadata>>> {
        self.inner.metadata_batch(paths)
    }

    fn is_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, bool> {
        self.inner.is_dir(path)
    }

    fn canonicalize<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Utf8PathBuf> {
        self.inner.canonicalize(path)
    }

    fn canonicalize_batch<'a>(
        &'a self,
        paths: &'a [Utf8PathBuf],
    ) -> FsFuture<'a, Vec<Option<Utf8PathBuf>>> {
        self.inner.canonicalize_batch(paths)
    }

    fn read_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<DirEntry>> {
        self.inner.read_dir(path)
    }

    fn walk_files<'a>(&'a self, root: &'a Utf8Path) -> FsFuture<'a, Vec<Utf8PathBuf>> {
        self.inner.walk_files(root)
    }

    fn walk_files_filtered<'a>(
        &'a self,
        root: &'a Utf8Path,
        ignored: &'a [&'a str],
    ) -> FsFuture<'a, Vec<Utf8PathBuf>> {
        self.inner.walk_files_filtered(root, ignored)
    }

    fn walk_files_with_identity<'a>(
        &'a self,
        root: &'a Utf8Path,
        ignored: &'a [&'a str],
    ) -> FsFuture<'a, salp_fs::Walk> {
        self.inner.walk_files_with_identity(root, ignored)
    }
}

#[cfg(test)]
mod tests {
    #[cfg(not(feature = "lint"))]
    use camino::Utf8Path;

    use super::*;
    use crate::test_support::MemHost;

    #[cfg(feature = "lint")]
    #[tokio::test]
    async fn lint_shares_structure_reads_with_build_finalizers() {
        use std::sync::atomic::AtomicUsize;
        const STRUCTURE: &str = "BP/structures/house.mcstructure";
        struct Reads {
            inner: salp_fs::MemFs,
            structures: AtomicUsize,
        }
        impl ProjectFs for Reads {
            salp_fs::delegate_project_fs!(inner; write, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir, metadata);
            fn read<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<u8>> {
                if path == STRUCTURE {
                    self.structures.fetch_add(1, Ordering::Relaxed);
                }
                self.inner.read(path)
            }
        }
        let fs = Arc::new(Reads {
            inner: salp_fs::MemFs::with_files([
                (
                    "config.json",
                    r#"{"name":"test","packs":{"behaviorPack":"BP"},"salp":{"build":{"finalizers":[{"name":"packContents"}]}}}"#,
                ),
                (STRUCTURE, "structure"),
            ]),
            structures: AtomicUsize::default(),
        });
        let host = crate::BrowserHost::new(|| 0);
        host.register_root("project", fs.clone());
        let service = crate::Service::new(host);
        let mut request = salp_protocol::LintRunRequest::new("project");
        request.categories = vec![salp_protocol::LintCategory::Language];
        let report = service.lint_saved(request).await.unwrap();
        assert_eq!(fs.structures.load(Ordering::Relaxed), 1, "{report:?}");
    }

    const OWNER: &str = "editor";
    const ENTITY: &str = "BP/entities/pig.json";
    const BASE: &str = "BP/entities/base.json";

    struct Project {
        fs: Arc<dyn ProjectFs>,
        sources: Arc<WorkspaceSources>,
        artifacts: Arc<salp_source::ArtifactStore>,
        speculations: Speculations,
        speculation: Arc<Speculation>,
    }

    impl Project {
        async fn open(entity: &str) -> Self {
            let host = MemHost::new(&[
                (
                    "config.json",
                    r#"{"name":"Demo","namespace":"demo","targetVersion":"1.21.0","packs":{"behavior":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}}"#,
                ),
                (ENTITY, entity),
                (BASE, r#"{"base":1}"#),
            ]);
            Self::on(&host, "root").await
        }

        async fn on(host: &impl Host, root: &str) -> Self {
            let fs = host.admit_project(root).unwrap().source_fs;
            let sources = Arc::new(WorkspaceSources::default());
            let artifacts = salp_source::ArtifactStore::new();
            let speculations = Speculations::default();
            let speculation = speculations
                .get(host, root, "root", &sources, &artifacts)
                .await
                .unwrap()
                .unwrap();
            Self {
                fs,
                sources,
                artifacts,
                speculations,
                speculation,
            }
        }

        /// Type `text` into the open entity.
        async fn edit(&self, text: &str) {
            self.edit_all(&[(ENTITY, text)]).await;
        }

        /// Replace the texts of the open files.
        async fn edit_all(&self, texts: &[(&str, &str)]) {
            let overlays = texts
                .iter()
                .map(|(path, text)| (PathKey::from(*path), SourceContent::from(*text)));
            self.sources.set_overlays(OWNER, overlays.collect());
            self.request().await;
        }

        async fn request(&self) {
            self.speculation.request(OWNER).unwrap();
            self.settle().await;
        }

        async fn save(&self, path: &str, text: &str) {
            let path = Utf8Path::new(path);
            self.fs.write(path, text.as_bytes()).await.unwrap();
            self.sources
                .set_saved(path.to_owned(), Some(SourceContent::from(text)));
            self.report(path.as_str(), Some(text)).await;
        }

        /// Report a change on disk, `None` for a removed path.
        async fn report(&self, path: &str, source: Option<&str>) {
            let change = WorkspaceFileChange {
                path: path.to_owned(),
                source: source.map(str::to_owned),
                revision: None,
            };
            self.speculations
                .note_saved("root", OWNER, SavedChanges::files(&[change]));
            self.settle().await;
        }

        /// Wait for the runs asked for so far.
        async fn settle(&self) {
            let actor = &self.speculation.actor;
            actor.call(|_| Box::pin(async {})).await.unwrap();
        }

        async fn full_builds(&self) -> usize {
            let actor = &self.speculation.actor;
            let builds = actor.call(|build| Box::pin(async move { build.full_builds }));
            builds.await.unwrap()
        }

        /// What the build for `editor` made of `path`.
        fn output_of(&self, editor: &str, path: &str) -> String {
            let state = self.artifacts.output_state(Some(editor));
            let mut outputs = state.latest.outputs.iter();
            let output = outputs.find(|output| output.path == path);
            output.unwrap().text.to_string()
        }

        /// How often a run prepared a build of what changed.
        async fn builds(&self) -> usize {
            let actor = &self.speculation.actor;
            let builds = actor.call(|build| Box::pin(async move { build.builds }));
            builds.await.unwrap()
        }

        fn output(&self) -> Option<String> {
            let outputs = self.artifacts.outputs();
            let output = outputs.outputs.iter().find(|output| output.path == ENTITY);
            output.map(|output| output.text.to_string())
        }
    }

    #[tokio::test]
    async fn only_the_first_run_builds_the_whole_project() {
        let project = Project::open(r#"/* @import(./base.json) */ {"own":0}"#).await;
        project
            .edit(r#"/* @import(./base.json) */ {"own":1}"#)
            .await;
        let built = project.output().unwrap();
        assert!(
            built.contains("\"own\":1") && built.contains("\"base\":1"),
            "{built}"
        );

        // A run without news, such as after a save, publishes nothing again.
        let generation = project.artifacts.outputs().generation;
        project.request().await;
        assert_eq!(project.artifacts.outputs().generation, generation);

        project
            .edit(r#"/* @import(./base.json) */ {"own":2}"#)
            .await;
        project.save(BASE, r#"{"base":2}"#).await;
        let built = project.output().unwrap();
        assert!(
            built.contains("\"own\":2") && built.contains("\"base\":2"),
            "{built}"
        );
        assert_eq!(project.full_builds().await, 1);
    }

    #[tokio::test]
    async fn a_half_typed_edit_does_not_fail_the_first_build() {
        let project = Project::open(r#"{"own":0}"#).await;
        for text in [r#"{"own":"#, r#"{"own":1"#] {
            project.edit(text).await;
            assert_eq!(project.output().unwrap(), r#"{"own":0}"#);
        }
        project.edit(r#"{"own":1}"#).await;
        assert_eq!(project.output().unwrap(), r#"{"own":1}"#);
        assert_eq!(project.full_builds().await, 1);
    }

    /// It counts as it was before, until it is whole or closed.
    #[tokio::test]
    async fn a_broken_text_does_not_keep_the_others_from_building() {
        let project = Project::open(r#"/* @import(./base.json) */ {"own":0}"#).await;
        let importing = |own: u8| format!(r#"/* @import(./base.json) */ {{"own":{own}}}"#);
        let edit = |own: String, base: &'static str| {
            let project = &project;
            async move { project.edit_all(&[(ENTITY, &own), (BASE, base)]).await }
        };
        let has = |own: u8, base: u8| {
            let output = project.output().unwrap();
            assert!(
                output.contains(&format!("\"own\":{own}"))
                    && output.contains(&format!("\"base\":{base}")),
                "{output}"
            );
        };
        edit(importing(1), r#"{"base":2}"#).await;
        for own in [2, 3] {
            edit(importing(own), r#"{"base":"#).await;
            has(own, 2);
        }
        // Both are broken, and then only the other one.
        edit(r#"{"own":"#.into(), r#"{"base":"#).await;
        has(3, 2);
        edit(r#"{"own":"#.into(), r#"{"base":3}"#).await;
        has(3, 3);
        edit(importing(4), r#"{"base":3}"#).await;
        edit(importing(5), r#"{"base":"#).await;
        has(5, 3);

        // Closed without saving, what is on the disk counts, also when it was
        // saved in the meantime.
        project.save(BASE, r#"{"base":6}"#).await;
        has(5, 3);
        project.edit(&importing(5)).await;
        has(5, 6);
        // The same for a text that was broken from the start.
        edit(importing(7), "{").await;
        has(7, 6);
        // Nothing but the saved file can stand in for it, so that is current,
        // unless it is broken itself.
        project.save(BASE, r#"{"base":8}"#).await;
        has(7, 8);
        project.save(BASE, "{").await;
        edit(importing(8), "{").await;
        has(8, 8);
        project.save(BASE, r#"{"base":9}"#).await;
        project.edit(&importing(8)).await;
        has(8, 9);
        assert_eq!(project.full_builds().await, 1);
    }

    #[tokio::test]
    async fn a_file_saved_while_it_was_open_is_built_after_an_edit_that_failed() {
        let project = Project::open(r#"{"own":0}"#).await;
        project.edit(r#"{"own":1}"#).await;
        let unknown = r#"/* @unknown */ {"own":1}"#;
        let base = r#"{"base":2}"#;
        project.edit_all(&[(ENTITY, unknown), (BASE, base)]).await;
        project.save(BASE, base).await;
        project.edit(unknown).await;
        project.edit(r#"{"own":1}"#).await;
        assert_eq!(project.output_of(OWNER, BASE), base);
    }

    /// One that was broken when something else kept the build from working is
    /// not held back for good.
    #[tokio::test]
    async fn held_texts_are_tried_again_once_another_is_whole() {
        let project = Project::open(r#"/* @import(./base.json) */ {"own":0}"#).await;
        let whole = r#"/* @import(./base.json) */ {"own":1}"#;
        let edit = |own: &'static str, base: &'static str| {
            let project = &project;
            async move { project.edit_all(&[(ENTITY, own), (BASE, base)]).await }
        };
        edit(whole, r#"{"base":2}"#).await;
        edit("{", "{").await;
        let builds = project.builds().await;
        edit(whole, "{").await;
        // One that fails with the broken text. Without it, all is as before.
        assert_eq!(project.builds().await, builds + 1);
        edit(r#"/* @unknown */ {"own":1}"#, "{").await;
        edit(whole, r#"{"base":3}"#).await;
        assert!(project.output().unwrap().contains("\"base\":3"));
    }

    #[tokio::test]
    async fn typing_on_in_a_broken_text_builds_nothing() {
        let project = Project::open(r#"{"own":0}"#).await;
        project.edit(r#"{"own":1}"#).await;
        assert_eq!(project.builds().await, 1);
        for text in [r#"{"own":"#, r#"{"own":["#, r#"{"own":[2"#] {
            project.edit(text).await;
            assert_eq!(project.output().unwrap(), r#"{"own":1}"#);
        }
        assert_eq!(project.builds().await, 2);
        // Another file is news.
        project.save(BASE, r#"{"base":2}"#).await;
        assert_eq!(project.builds().await, 3);
        project.edit(r#"{"own":[2]}"#).await;
        assert_eq!(project.output().unwrap(), r#"{"own":[2]}"#);
        assert_eq!(project.builds().await, 4);
    }

    #[tokio::test]
    async fn another_editor_does_not_read_what_a_broken_text_was() {
        let project = Project::open(r#"/* @import(./base.json) */ {"own":0}"#).await;
        project.edit_all(&[(BASE, r#"{"base":9}"#)]).await;
        project.edit_all(&[(BASE, r#"{"base":"#)]).await;
        project.speculation.request("other").unwrap();
        project.settle().await;
        assert!(project.output().unwrap().contains("\"base\":1"));

        // Nor when both have it open and broken. Each has its own back.
        let overlay = (PathKey::from(BASE), SourceContent::from("["));
        project.sources.set_overlays("other", [overlay].into());
        project.save("data/gems.json", "[]").await;
        assert_eq!(project.output_of("other", BASE), r#"{"base":1}"#);
        assert_eq!(project.output_of(OWNER, BASE), r#"{"base":9}"#);
    }

    #[tokio::test]
    async fn a_project_that_does_not_build_waits_for_a_saved_change() {
        let project = Project::open(r#"{"own":0}"#).await;
        project
            .fs
            .write(Utf8Path::new(BASE), br#"{"base":"#)
            .await
            .unwrap();
        for text in [r#"{"own":1}"#, r#"{"own":2}"#, r#"{"own":3}"#] {
            project.edit(text).await;
        }
        assert_eq!(project.full_builds().await, 1);
        assert!(project.output().is_none());

        project.save(BASE, r#"{"base":1}"#).await;
        assert_eq!(project.full_builds().await, 2);
        assert_eq!(project.output().unwrap(), r#"{"own":3}"#);
    }

    #[tokio::test]
    async fn outputs_miss_changes_until_a_build_has_read_them() {
        let project = Project::open(r#"{"own":0}"#).await;
        let missed = || {
            let state = project.artifacts.output_state(Some(OWNER));
            let missed = state.changes.since(state.built).map(str::to_owned);
            missed.collect::<Vec<_>>()
        };
        project.edit(r#"{"own":1}"#).await;
        // Unlike JSON that does not parse, a transformer that does not exist
        // keeps the project from building.
        project.edit(r#"/* @unknown */ {"own":1}"#).await;
        // A file no output comes from does not fix the build.
        project.save("data/gems.json", "[]").await;
        assert_eq!(missed(), ["data/gems.json"]);
        project.edit(r#"{"own":2}"#).await;
        assert!(missed().is_empty());

        // An open file hides its saved text: the run has no news.
        let generation = project.artifacts.outputs().generation;
        project.save(ENTITY, r#"{"own":2}"#).await;
        assert_eq!(project.artifacts.outputs().generation, generation);
        assert!(missed().is_empty());
    }

    /// Each editor of a root reads only its own outputs.
    #[tokio::test]
    async fn a_saved_change_builds_for_every_open_editor() {
        const OTHER: &str = "other";
        let project = Project::open(r#"{"own":0}"#).await;
        project.edit(r#"{"own":1}"#).await;
        project.speculation.request(OTHER).unwrap();
        project.settle().await;
        let current = |editor| {
            let state = project.artifacts.output_state(Some(editor));
            let missed = state.changes.since(state.built).count();
            let output = state.latest.outputs.iter().find(|out| out.path == ENTITY);
            (missed == 0).then(|| output.unwrap().text.to_string())
        };
        let own = |text: &str| Some(text.to_owned());
        assert_eq!(current(OWNER), own(r#"{"own":1}"#));
        assert_eq!(current(OTHER), own(r#"{"own":0}"#));

        project.save(BASE, r#"{"base":2}"#).await;
        assert_eq!(current(OWNER), own(r#"{"own":1}"#));
        assert_eq!(current(OTHER), own(r#"{"own":0}"#));

        project.speculation.forget(OTHER);
        project.save(BASE, r#"{"base":3}"#).await;
        assert_eq!(current(OWNER), own(r#"{"own":1}"#));
        assert_eq!(current(OTHER), None);
        assert_eq!(project.full_builds().await, 1);
    }

    #[tokio::test]
    async fn new_ignore_rules_read_the_project_again() {
        let project = Project::open(r#"{"own":0}"#).await;
        project.request().await;
        assert!(project.output().is_some());
        project.save(".gitignore", "BP/entities/pig.json\n").await;
        assert!(project.output().is_none());
        assert_eq!(project.full_builds().await, 2);
    }

    #[tokio::test]
    async fn a_removed_path_that_remains_reads_the_project_again() {
        let project = Project::open(r#"{"own":0}"#).await;
        project.edit(r#"{"own":1}"#).await;
        project.report("BP/entities/gone.json", None).await;
        assert_eq!(project.full_builds().await, 1);

        // What a rename that changes only the case of a folder reports.
        project.report("BP/entities", None).await;
        assert_eq!(project.full_builds().await, 2);
        project.edit(r#"{"own":2}"#).await;
        assert_eq!(project.output().unwrap(), r#"{"own":2}"#);
        assert_eq!(project.full_builds().await, 2);
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[tokio::test]
    async fn a_saved_path_that_does_not_read_does_not_block_later_edits() {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(root.path().join("BP/entities")).unwrap();
        std::fs::create_dir(root.path().join("BP/empty")).unwrap();
        let write = |path: &str, text: &str| std::fs::write(root.path().join(path), text).unwrap();
        write(
            "config.json",
            r#"{"name":"Demo","namespace":"demo","targetVersion":"1.21.0","packs":{"behavior":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}}"#,
        );
        write(ENTITY, r#"{"own":0}"#);
        let host = crate::test_support::NativeHost::new();
        let project = Project::on(&host, root.path().to_str().unwrap()).await;
        project.edit(r#"{"own":1}"#).await;
        // Reading a folder fails, unlike reading a missing file.
        project.report("BP/empty", Some("")).await;
        project.edit(r#"{"own":2}"#).await;
        assert_eq!(project.output().unwrap(), r#"{"own":2}"#);
        assert_eq!(project.full_builds().await, 2);
    }

    #[tokio::test]
    async fn outputs_a_saved_build_replaced_are_published_again() {
        let project = Project::open(r#"{"own":0}"#).await;
        project.edit(r#"{"own":1}"#).await;
        project.artifacts.publish_outputs(
            project.artifacts.begin_outputs(),
            salp_source::OutputProvenance::Development {
                config: "saved".into(),
                editor: None,
            },
            Vec::new(),
        );
        assert!(project.output().is_none());
        project.request().await;
        assert_eq!(project.output().unwrap(), r#"{"own":1}"#);
        assert_eq!(project.full_builds().await, 1);
    }

    #[tokio::test]
    async fn a_saved_change_builds_for_the_editor_that_reports_it() {
        let project = Project::open(r#"{"own":0}"#).await;
        project.speculation.request("other").unwrap();
        project.settle().await;
        project.save(ENTITY, r#"{"own":1}"#).await;
        let state = project.artifacts.output_state(Some(OWNER));
        assert!(matches!(
            &state.latest.provenance,
            Some(salp_source::OutputProvenance::Development { editor: Some(editor), .. })
                if editor == OWNER
        ));
        let mut outputs = state.latest.outputs.iter();
        let output = outputs.find(|output| output.path == ENTITY).unwrap();
        assert_eq!(&*output.text, r#"{"own":1}"#);
    }

    #[tokio::test]
    async fn an_editor_that_closes_during_its_run_leaves_no_outputs() {
        struct CloseOnRead(Arc<dyn ProjectFs>, Weak<Speculation>);
        impl ProjectFs for CloseOnRead {
            salp_fs::delegate_project_fs!(0; read, write, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir);

            fn read_with_metadata<'a>(
                &'a self,
                path: &'a Utf8Path,
            ) -> salp_fs::FsFuture<'a, (Vec<u8>, salp_fs::FsMetadata)> {
                let session = self.1.upgrade().unwrap();
                session.forget(OWNER);
                session.artifacts.forget_editor(OWNER);
                self.0.read_with_metadata(path)
            }
        }

        let project = Project::open(r#"{"own":0}"#).await;
        let session = Arc::downgrade(&project.speculation);
        project
            .speculation
            .actor
            .call(move |build| {
                Box::pin(async move {
                    build.admitted_fs = Arc::new(CloseOnRead(build.admitted_fs.clone(), session));
                })
            })
            .await
            .unwrap();
        let config = Utf8Path::new("config.json");
        let mut bytes = project.fs.read(config).await.unwrap();
        bytes.push(b'\n');
        project.fs.write(config, &bytes).await.unwrap();
        project.sources.invalidate(config);
        let revision = project.artifacts.output_revision();
        project.request().await;
        assert_eq!(project.artifacts.output_revision(), revision);
        assert!(project.speculation.cancel.load(Ordering::Acquire));
        assert_eq!(project.full_builds().await, 0);
        assert!(project.output().is_none());
        project.speculation.request("other").unwrap();
        project.settle().await;
        assert!(matches!(
            &project.artifacts.output_state(Some(OWNER)).latest.provenance,
            Some(salp_source::OutputProvenance::Development { editor: Some(editor), .. })
                if editor == "other"
        ));
    }

    #[tokio::test]
    async fn a_saved_extension_loads_again() {
        let project = Project::open(r#"{"own":0}"#).await;
        project.request().await;
        project
            .save("salp/extensions/x/index.js", "export const x = 1;")
            .await;
        assert_eq!(project.full_builds().await, 2);
    }

    #[tokio::test]
    async fn extensions_that_another_process_adds_are_loaded() {
        let project = Project::open(r#"{"own":0}"#).await;
        project.request().await;
        let manifest = r#"{"id":"xx","name":"X","version":"1.0.0","contributes":{}}"#;
        let path = Utf8Path::new("salp/extensions/xx/manifest.json");
        project.fs.write(path, manifest.as_bytes()).await.unwrap();
        for _ in 0..2 {
            project.request().await;
            assert_eq!(project.full_builds().await, 2);
        }
    }
}
