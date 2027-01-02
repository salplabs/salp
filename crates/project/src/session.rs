//! Host-facing project session shared by builds, linting, language services,
//! and browser frontends.
//!
//! [`ProjectBuildHost`] wraps a [`BuildHost`]. Its
//! [`crate::queries::SourceCapture`] contains the workspace snapshot and the
//! file states derived from it. Language services have their own indexes.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use camino::{Utf8Path, Utf8PathBuf};
use salp_cache::ProjectFileState;
use salp_fs::{FsMetadata, PathKey, ProjectFs};
use salp_pipeline::BuildPipeline;
use salp_protocol::CommitPermit;
use salp_workspace::{SourceContent, SourceSnapshot, WorkspaceSources};

use crate::build::{BuildHost, OutputCommitPermit, Publication};
use crate::{BuildError, BuildOptions, BuildStats, RebuildResult};
use salp_project_config::{BuildMode, ProjectConfig};

/// A source change for [`ProjectBuildHost::apply_changes`].
///
/// A change on disk only names the path, and an overlay also contains the
/// unsaved source.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BuildChange {
    Upsert(Utf8PathBuf),
    Remove(Utf8PathBuf),
    Directory(Utf8PathBuf),
    EditorOverlay {
        path: Utf8PathBuf,
        source: String,
    },
    /// Like `EditorOverlay`, for text or binary contents that are already in
    /// memory.
    SharedOverlay {
        path: Utf8PathBuf,
        source: SourceContent,
    },
    EditorOverlayRemoval(Utf8PathBuf),
}

/// The result of a batch of changes for one file. A save discards earlier
/// overlays, so an `overlay` here is always newer than the `disk` change.
#[derive(Default)]
pub struct FileChange {
    pub disk: Option<DiskChange>,
    pub overlay: Option<SourceContent>,
}

impl From<DiskChange> for FileChange {
    fn from(disk: DiskChange) -> Self {
        Self {
            disk: Some(disk),
            overlay: None,
        }
    }
}

/// A batch of changes with one [`FileChange`] per file.
#[derive(Default)]
pub struct PlannedChanges {
    pub files: BTreeMap<PathKey, FileChange>,
    /// The paths that turned out to be folders. Their files were scanned.
    pub folders: Vec<PathKey>,
}

/// Plan a change of the saved file at `path` and keep its unsaved edit.
fn change_disk(
    files: &mut BTreeMap<PathKey, FileChange>,
    sources: &SourceSnapshot,
    path: &PathKey,
    disk: DiskChange,
) {
    let file = files.entry(path.clone()).or_insert_with(|| FileChange {
        overlay: sources.overlay(path).cloned(),
        disk: None,
    });
    file.disk = Some(disk);
}

pub enum DiskChange {
    Save,
    /// The contents of a saved file that was already read.
    Observed(SourceContent, FsMetadata),
    Remove,
    /// A folder scan no longer found this file.
    Gone,
    /// A folder changed. Scripts that read from it have to be resolved again,
    /// even if no pack file changed.
    Directory,
}

impl BuildChange {
    pub fn path(&self) -> &Utf8Path {
        match self {
            Self::Upsert(path)
            | Self::Remove(path)
            | Self::Directory(path)
            | Self::EditorOverlay { path, .. }
            | Self::SharedOverlay { path, .. }
            | Self::EditorOverlayRemoval(path) => path,
        }
    }
}

impl TryFrom<salp_protocol::SessionChange> for BuildChange {
    type Error = &'static str;

    fn try_from(change: salp_protocol::SessionChange) -> Result<Self, Self::Error> {
        use salp_protocol::{ChangeKind, SessionChange};
        Ok(match change {
            SessionChange::Path(path) => Self::Upsert(path.into()),
            SessionChange::Entry {
                path,
                kind,
                source,
                bytes,
            } => match kind.unwrap_or(ChangeKind::Upsert) {
                ChangeKind::Upsert => Self::Upsert(path.into()),
                ChangeKind::Remove => Self::Remove(path.into()),
                ChangeKind::Directory | ChangeKind::Rescan => Self::Directory(path.into()),
                ChangeKind::Overlay => Self::EditorOverlay {
                    path: path.into(),
                    source: source.ok_or("Text overlay requires source")?,
                },
                ChangeKind::BinaryOverlay => Self::SharedOverlay {
                    path: path.into(),
                    source: bytes
                        .ok_or("Binary overlay requires bytes")?
                        .into_vec()
                        .into(),
                },
                ChangeKind::OverlayRemove => Self::EditorOverlayRemoval(path.into()),
            },
        })
    }
}

#[derive(Debug)]
pub struct BuildDelta {
    pub changed: Vec<Utf8PathBuf>,
    pub revision: u64,
}

impl From<BuildDelta> for salp_protocol::SourceDelta {
    fn from(delta: BuildDelta) -> Self {
        Self {
            revision: delta.revision,
            changed: delta.changed.into_iter().map(String::from).collect(),
        }
    }
}

/// A run starts before the host reads configuration. Its permit also
/// identifies the revision discovered during evaluation.
#[derive(Debug)]
pub struct BuildRun(u64);

impl BuildRun {
    pub(crate) fn new() -> Self {
        use std::sync::atomic::{AtomicU64, Ordering};
        static NEXT: AtomicU64 = AtomicU64::new(1);
        Self(NEXT.fetch_add(1, Ordering::Relaxed))
    }

    pub(crate) fn permit(self, owner: &str, revision: u64) -> CommitPermit {
        CommitPermit {
            session: format!("{owner}:{:x}", self.0),
            revision,
        }
    }
}

/// The editor can read these results while the host decides whether to write.
#[derive(Debug)]
pub struct PreparedBuild {
    stats: BuildStats,
    permit: CommitPermit,
}

impl PreparedBuild {
    /// An edit or a second preparation may have replaced the graph.
    pub fn editor_outputs(
        &self,
        host: &mut ProjectBuildHost,
        project_global: bool,
    ) -> Result<salp_source::OutputList, BuildError> {
        host.inner.record.prepared_for(&self.permit)?;
        Ok(host.effective_outputs(project_global))
    }

    pub fn report(&self) -> salp_protocol::BuildStats {
        (&self.stats).into()
    }

    pub fn into_permit(self) -> CommitPermit {
        self.permit
    }
}

/// A successful publication. Only these destinations can trigger a reload.
#[derive(Debug)]
pub struct CommittedBuild {
    stats: BuildStats,
}

impl CommittedBuild {
    pub fn published(&self) -> &[crate::PublishedDestination] {
        &self.stats.published
    }

    pub fn report(&self) -> salp_protocol::BuildStats {
        (&self.stats).into()
    }
}

enum Evaluation {
    Verified,
    Incremental,
    Full,
    #[cfg(not(target_arch = "wasm32"))]
    Cold,
}

/// Host-facing project session.
///
/// Collects source changes for the next build. The inner [`BuildHost`] stores
/// the snapshot, runs the builds and commits their output.
pub struct ProjectBuildHost {
    pub(crate) inner: BuildHost,
    refreshing: Option<u64>,
    pending_changes: BTreeSet<PathKey>,
    /// A successful full saved-source read certifies this revision once.
    verified_saved_revision: Option<u64>,
    warning_free: bool,
    /// What [`Self::effective_outputs`] last listed, and for which argument.
    outputs: (bool, salp_source::OutputList),
    /// Whether a fresh session's first build may be skipped by metadata. A
    /// skipped build leaves no dependency graph or effective outputs, which
    /// editor sessions serve.
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    reuse_unread: bool,
}

impl ProjectBuildHost {
    /// Open a project for editing without running the initial full build.
    ///
    /// IDE hosts use this so the UI can activate before pack discovery. The
    /// first [`Self::build`] performs the full pipeline; overlay-only
    /// [`Self::apply_changes`] calls are buffered until then.
    pub async fn open(
        source_fs: Arc<dyn ProjectFs>,
        output_fs: Arc<dyn ProjectFs>,
        config: &ProjectConfig,
        options: BuildOptions,
    ) -> Result<Self, BuildError> {
        let inner = BuildHost::open(source_fs, output_fs, config, options).await?;
        Ok(Self {
            inner,
            refreshing: None,
            pending_changes: BTreeSet::new(),
            verified_saved_revision: None,
            warning_free: false,
            outputs: Default::default(),
            reuse_unread: true,
        })
    }

    pub async fn start(
        source_fs: Arc<dyn ProjectFs>,
        output_fs: Arc<dyn ProjectFs>,
        config: &ProjectConfig,
        options: BuildOptions,
        pipeline: &dyn BuildPipeline,
    ) -> Result<(BuildStats, Self), BuildError> {
        let (stats, inner) =
            BuildHost::start(source_fs, output_fs, config, options, pipeline).await?;
        Ok((
            stats.clone(),
            Self {
                inner,
                refreshing: None,
                pending_changes: BTreeSet::new(),
                verified_saved_revision: None,
                warning_free: stats.warnings.is_empty(),
                outputs: Default::default(),
                reuse_unread: true,
            },
        ))
    }

    /// Update effective sources and invalidate graph dependents without executing
    /// loaders, scripts, or writing outputs/cache files. Failed reads leave the
    /// entire batch unapplied. A subsequent build consumes pending changes.
    ///
    /// Operations for the same path are resolved in batch order before the
    /// atomic workspace apply (e.g. `Remove` then `Upsert` restores disk;
    /// `EditorOverlay` then disk `Upsert` clears the overlay). A changed folder
    /// only updates the saved contents of its files. Their unsaved edits stay.
    pub async fn apply_changes(
        &mut self,
        changes: &[BuildChange],
    ) -> Result<BuildDelta, BuildError> {
        let planned = self.plan_changes(changes, None, false, |_| false).await?;
        self.apply_files(planned.files).await
    }

    /// Read all saved pack files again, even if their size and modification
    /// time are the same. Builds of saved files can't rely on watcher events or
    /// precise timestamps. Files with equal contents keep their revision.
    pub async fn refresh_saved_sources(&mut self) -> Result<BuildDelta, BuildError> {
        let root = BuildChange::Directory(Utf8PathBuf::new());
        let planned = self.plan_changes(&[root], None, true, |_| false).await?;
        let delta = self.apply_files(planned.files).await?;
        if delta.changed.is_empty() && self.pending_changes.is_empty() {
            self.verified_saved_revision = Some(self.revision());
        }
        Ok(delta)
    }

    /// Every saved change so far was applied to this session, so without a
    /// pending one the next build may reuse the verified graph.
    pub fn trust_applied_changes(&mut self) {
        if self.pending_changes.is_empty() {
            self.verified_saved_revision = Some(self.revision());
        }
    }

    /// Combine `changes` into one [`FileChange`] per file and expand folders.
    /// With `fresh`, files in folders are read even if their metadata is
    /// unchanged. Folders for which `staged` returns `true` are left to the
    /// compiler of that pack. Changed files are also invalidated in
    /// `workspace`.
    pub async fn plan_changes(
        &mut self,
        changes: &[BuildChange],
        workspace: Option<&WorkspaceSources>,
        fresh: bool,
        staged: impl Fn(&Utf8Path) -> bool,
    ) -> Result<PlannedChanges, BuildError> {
        use DiskChange::*;
        // Reset this first, so that it stays reset if a folder scan fails.
        self.verified_saved_revision = None;
        let PlannedChanges {
            mut files,
            mut folders,
        } = PlannedChanges::default();
        // A new folder is often reported together with the folders in it.
        let mut scanned = Vec::<&Utf8Path>::new();
        for change in changes {
            let path = change.path();
            let inputs = self.inner.record.inputs();
            let compiled = staged(path);
            // If there are known files below a saved or removed path, it was a
            // folder. For compiled packs, only their compiler knows that.
            let was_folder = !compiled
                && matches!(change, BuildChange::Upsert(_) | BuildChange::Remove(_))
                && inputs.any_source_below(&salp_fs::canonical_path_str(path.as_str()));
            let is_folder = match change {
                BuildChange::Directory(_) => true,
                BuildChange::Upsert(_) => was_folder && self.inner.source_fs.is_dir(path).await?,
                _ => false,
            };
            if is_folder {
                if let Some(root) = workspace {
                    root.invalidate(path);
                }
                folders.push(path.into());
                // A scan only finds changes, so it doesn't tell that a removed
                // file is back.
                let within = files.range_mut(PathKey::from(path)..);
                for (_, file) in within.take_while(|(file, _)| file.starts_with(path)) {
                    if matches!(file.disk, Some(Remove)) {
                        file.disk = Some(Save);
                    }
                }
                // For compiled packs, their compiler finds out what changed.
                if !compiled && !scanned.iter().any(|folder| path.starts_with(folder)) {
                    for (file, disk) in self.inner.scan_directory(path, fresh).await? {
                        change_disk(&mut files, &inputs.view, &file, disk);
                    }
                    scanned.push(path);
                }
                if inputs.path_affects_script(path) {
                    files.entry(path.into()).or_insert(Directory.into());
                }
                continue;
            }

            if was_folder {
                // The files in it are gone.
                for child in self.inner.sources_within(path) {
                    change_disk(&mut files, &inputs.view, child, Remove);
                }
            }

            let file = files.entry(PathKey::from(path)).or_default();
            if matches!(file.disk, Some(Directory)) {
                file.disk = None;
            }
            file.overlay = match change {
                BuildChange::Upsert(_) => {
                    file.disk = Some(Save);
                    None
                }
                BuildChange::Remove(_) => {
                    file.disk = Some(Remove);
                    None
                }
                BuildChange::EditorOverlayRemoval(_) => None,
                BuildChange::EditorOverlay { source, .. } => Some(SourceContent::Text(
                    workspace
                        .and_then(|root| root.equal_text(path, source))
                        .unwrap_or_else(|| source.as_str().into()),
                )),
                BuildChange::SharedOverlay { source, .. } => Some(source.clone()),
                BuildChange::Directory(_) => unreachable!(),
            };
        }
        let opened = files
            .iter()
            .filter(|(path, file)| matches!(file.disk, Some(Save | Observed(..))) && !staged(path))
            .map(|(path, _)| path);
        for path in self.inner.respelled_sources(opened).await? {
            // `path` is the old spelling of a file that was only renamed in
            // case. The editor still uses it.
            change_disk(&mut files, &self.inner.record.inputs().view, &path, Remove);
        }
        if let Some(root) = workspace {
            for (path, file) in &files {
                match file.disk {
                    Some(Save) => root.invalidate(path),
                    Some(Remove) => root.forget(path),
                    _ => {}
                }
            }
        }
        Ok(PlannedChanges { files, folders })
    }

    /// Apply planned changes. All saves are read first, so that a failed read
    /// leaves the session unchanged. Each file is hashed once, even if it has
    /// both a save and an overlay.
    pub async fn apply_files(
        &mut self,
        mut files: BTreeMap<PathKey, FileChange>,
    ) -> Result<BuildDelta, BuildError> {
        use DiskChange::*;
        if files.is_empty() {
            return Ok(BuildDelta {
                changed: Vec::new(),
                revision: self.revision(),
            });
        }
        let fs = self.inner.source_fs.as_ref();
        for (path, file) in &mut files {
            if !matches!(file.disk, Some(Save)) {
                continue;
            }
            let read = match fs.read_shared_source(path).await {
                Ok(Some(shared)) => Ok(shared),
                Ok(None) => fs
                    .read_with_metadata(path)
                    .await
                    .map(|(bytes, metadata)| (bytes.into(), metadata)),
                Err(error) => Err(error),
            };
            file.disk = Some(match read {
                Ok((source, meta)) => Observed(source, meta),
                Err(salp_fs::FsError::NotFound { .. }) => Remove,
                Err(error) => return Err(error.into()),
            });
        }

        let inputs = self.inner.record.change_inputs();
        let mut changed = Vec::with_capacity(files.len());
        for (path, file) in files {
            self.pending_changes.insert(path.clone());
            if !matches!(file.disk, Some(Directory)) {
                let metadata = match file.disk {
                    Some(Observed(source, metadata)) => {
                        inputs.view.set_saved(&path, Some(source));
                        file.overlay.is_none().then_some(metadata)
                    }
                    Some(Remove | Gone) => {
                        inputs.view.set_saved(&path, None);
                        None
                    }
                    None => None,
                    _ => unreachable!("all saves were read"),
                };
                inputs.view.set_overlay(&path, file.overlay);
                inputs.refresh_state(&path, metadata.as_ref());
            }
            changed.push(path.into_path_buf());
        }
        inputs.view.revision += 1;
        changed.sort_unstable();
        Ok(BuildDelta {
            changed,
            revision: self.revision(),
        })
    }

    pub fn revision(&self) -> u64 {
        self.inner.record.inputs().revision()
    }

    /// Bind the host session id used by output commit permits.
    pub fn set_output_session_id(&mut self, session_id: impl Into<String>) {
        self.refreshing = None;
        self.inner.set_output_session_id(session_id);
    }

    /// Keep the first build from being skipped when its inputs are unchanged,
    /// for sessions whose consumers read the build graph.
    pub fn keep_first_build(&mut self) {
        self.reuse_unread = false;
    }

    /// Leave the bundles of scripts empty, for a host that only reads
    /// [`Self::effective_outputs`] and never commits. Files that scripts import
    /// still count as bundled. Errors of joining modules, such as a missing
    /// export, go unnoticed. Call it again after [`Self::reopen_saved_sources`].
    pub fn skip_script_output(&mut self, pipeline: &dyn BuildPipeline) {
        self.inner.skip_script_output(pipeline);
    }

    /// The JSON outputs of the retained graph as the index reads them. Generated functions and translations keep their
    /// text. Other generated outputs, such as textures, are
    /// listed with empty text so the index knows they exist. Omitted modules
    /// and script-only dependencies are not outputs. An unwritten document keeps its own text; an edited
    /// or `serde_json` value is written once.
    /// `project_global` marks every output as reading the whole project.
    /// Only what was rebuilt since the last call is looked at again.
    pub fn effective_outputs(&mut self, project_global: bool) -> salp_source::OutputList {
        let changed = self.inner.graph.take_changed_outputs();
        let (listed_global, mut outputs) = std::mem::take(&mut self.outputs);
        match changed {
            Some(changed) if listed_global == project_global => {
                for id in changed {
                    outputs.set(id.index(), self.effective_output(id, project_global));
                }
            }
            _ => {
                outputs = Default::default();
                for id in self.inner.graph.live_ids() {
                    outputs.set(id.index(), self.effective_output(id, project_global));
                }
            }
        }
        self.outputs = (project_global, outputs.clone());
        outputs
    }

    /// What the index reads of the module `id`, if it has an output for it.
    fn effective_output(
        &self,
        id: salp_fs::FileId,
        project_global: bool,
    ) -> Option<salp_source::EffectiveOutput> {
        use salp_pipeline::ModuleContent;
        let graph = self.inner.graph();
        let node = graph.node_at(id)?;
        // The authored text the build read for a source: one allocation with
        // the workspace owner's, so a consumer compares it by pointer.
        let read = |path: &Utf8Path| {
            self.inner
                .record
                .inputs()
                .view
                .content(path)?
                .revision()
                .cloned()
        };
        let generated = node.generated_by.is_some() || node.finalized_by.is_some();
        let json = node.output_path.extension() == Some("json");
        // A generated asset, such as a texture a loader unpacked, is
        // indexed by its presence so references to it resolve.
        if node.omitted || node.dependency_only || !(json || generated) {
            return None;
        }
        // Generated outputs and outputs of non-JSON sources (YAML) are
        // indexed where they land; transformed JSON where it is authored.
        let at_output = generated || node.source_path.extension() != Some("json");
        let inputs = graph
            .inputs_of(id)
            .into_iter()
            .chain(
                node.generated_by
                    .as_deref()
                    .and_then(|generator| graph.file_id(generator)),
            )
            // A converted source is an input of the output it lands at.
            .chain((at_output && !generated).then_some(id))
            .filter_map(|input| {
                let path = graph.path_of(input);
                Some((path.to_string(), read(path)?))
            })
            .collect::<Vec<_>>();
        let text: salp_revision::Revision = match &node.content {
            ModuleContent::Source { text, .. } => text.clone(),
            ModuleContent::Document { document, .. } => document.revision().clone(),
            ModuleContent::Edited(value) => value
                .to_json_string(salp_json::JsonWriteOptions::default())
                .into(),
            ModuleContent::Lang(value)
                if node.output_path.extension() == Some("lang") && value.segments().len() == 1 =>
            {
                value.segments()[0].clone()
            }
            _ if !json => match node.output_path.extension() {
                // Commands and translations define names as JSON does.
                Some("mcfunction" | "lang") => String::from_utf8_lossy(&node.content.raw_bytes())
                    .as_ref()
                    .into(),
                _ => "".into(),
            },
            _ => return None,
        };
        // Only an output indexed at its source path has authored text there.
        let authored = (!at_output)
            .then(|| node.source_content.json_text().cloned())
            .flatten();
        Some(salp_source::EffectiveOutput {
            path: if at_output {
                node.output_path.to_string()
            } else {
                node.source_path.to_string()
            },
            text,
            authored,
            inputs,
            // Finalizers read the pack's file list.
            global: project_global || node.finalized_by.is_some(),
        })
    }

    pub fn output_session_id(&self) -> &str {
        self.inner.output_session_id()
    }

    /// Rebind a build after its on-disk configuration changes, restoring the
    /// overlays of the session.
    /// Keep the session identity and advance its revision so permits issued for
    /// the previous configuration cannot authorize the next build's outputs.
    pub async fn reopen_saved_sources(
        &mut self,
        source_fs: Arc<dyn ProjectFs>,
        output_fs: Arc<dyn ProjectFs>,
        config: &ProjectConfig,
        options: BuildOptions,
        overlays: BTreeMap<PathKey, SourceContent>,
    ) -> Result<(), BuildError> {
        let mut inner = BuildHost::open(source_fs, output_fs, config, options).await?;
        // A full refresh can precede the publication the user authorized.
        // Keep only unconsumed permission for the same project and destinations.
        // The last build can predate a target change. Compare the plan
        // carrying the permission with the new plan before pack discovery.
        if !self.inner.options.overwrite.is_empty()
            && inner.options.overwrite.is_empty()
            && self.config() == config
            && self.inner.options.targets.resolve(config, |_| None)
                == inner.options.targets.resolve(config, |_| None)
        {
            inner.options.overwrite = std::mem::take(&mut self.inner.options.overwrite);
        }
        inner.set_output_session_id(self.output_session_id().to_owned());
        inner.cache = self.inner.cache.reopened(inner.options.mode);
        inner.record.inherit_disk(self.inner.record.disk_revision());
        let inputs = inner.record.change_inputs();
        inputs.continue_revision(self.revision());
        for (path, source) in overlays {
            inputs.view.set_overlay(&path, Some(source));
            inputs.refresh_state(&path, None);
        }
        self.pending_changes.clear();
        self.verified_saved_revision = None;
        self.warning_free = false;
        self.inner = inner;
        Ok(())
    }

    /// Full or incremental evaluation that publishes outputs immediately.
    ///
    /// Reuses a verified saved graph when possible; otherwise consumes pending
    /// [`Self::apply_changes`] paths for a partial rebuild or runs a full build.
    pub async fn build(&mut self, pipeline: &dyn BuildPipeline) -> Result<BuildStats, BuildError> {
        self.evaluate(pipeline, Publication::Commit).await
    }

    fn can_reuse_verified_graph(&self, pipeline: &dyn BuildPipeline) -> bool {
        self.verified_saved_revision == Some(self.revision())
            && self.pending_changes.is_empty()
            && self.warning_free
            && self.inner.can_reuse_verified_graph(pipeline)
    }

    fn evaluation(&self, pipeline: &dyn BuildPipeline) -> Evaluation {
        if self.can_reuse_verified_graph(pipeline) {
            return Evaluation::Verified;
        }
        #[cfg(not(target_arch = "wasm32"))]
        if self.may_build_partially() {
            return Evaluation::Cold;
        }
        if self.inner.record.has_full_graph() && !self.pending_changes.is_empty() {
            Evaluation::Incremental
        } else {
            Evaluation::Full
        }
    }

    /// Prepare outputs without publishing. Pair with [`Self::commit_build`].
    ///
    /// Prefer [`Self::build`] at host call sites that publish immediately. This
    /// remains public for the browser permit protocol and service publication.
    pub async fn prepare_build(
        &mut self,
        pipeline: &dyn BuildPipeline,
    ) -> Result<PreparedBuild, BuildError> {
        let run = self.begin_run();
        self.prepare_run(run, pipeline, false).await
    }

    /// Supersede any earlier refresh or preparation, retaining unwritten bytes.
    pub fn begin_run(&mut self) -> BuildRun {
        self.checking_sources();
        self.inner.record.revoke_permit();
        let run = BuildRun::new();
        self.refreshing = Some(run.0);
        run
    }

    /// Discard an outstanding refresh when a host-managed input changes.
    pub fn invalidate_refresh(&mut self) {
        self.refreshing = None;
    }

    /// Check before installing inputs read outside the session.
    pub fn check_run(&self, run: &BuildRun) -> Result<(), BuildError> {
        if self.refreshing != Some(run.0) {
            return Err(BuildError::StaleRevision {
                session: self.output_session_id().to_owned(),
                revision: self.revision(),
            });
        }
        Ok(())
    }

    /// A full refresh also rewrites unchanged outputs once.
    pub async fn prepare_run(
        &mut self,
        run: BuildRun,
        pipeline: &dyn BuildPipeline,
        uncached: bool,
    ) -> Result<PreparedBuild, BuildError> {
        self.check_run(&run)?;
        let no_cache = self.inner.options.no_cache;
        self.inner.options.no_cache |= uncached;
        let result = self.evaluate(pipeline, Publication::Prepare).await;
        // A full build hands its options on to the host that replaces this one.
        self.inner.options.no_cache = no_cache;
        let stats = result?;
        let permit = self
            .inner
            .record
            .issue(run, &self.inner.output_session_id, uncached)?;
        Ok(PreparedBuild { stats, permit })
    }

    /// Immediate builds publish during evaluation unless the result needs
    /// ownership checks against a verified graph or a cold build stamp.
    async fn evaluate(
        &mut self,
        pipeline: &dyn BuildPipeline,
        requested: Publication,
    ) -> Result<BuildStats, BuildError> {
        self.refreshing = None;
        let plan = self.evaluation(pipeline);
        self.verified_saved_revision = None;
        let was_clean = std::mem::take(&mut self.warning_free);
        let (stats, untouched_clean) = match plan {
            Evaluation::Verified => (self.inner.prepare_verified_outputs(pipeline).await?, true),
            Evaluation::Incremental => (
                self.evaluate_changes(pipeline, requested).await?.stats,
                was_clean,
            ),
            Evaluation::Full => (self.evaluate_full(pipeline, requested).await?, true),
            #[cfg(not(target_arch = "wasm32"))]
            Evaluation::Cold => {
                use crate::build::stamp::StampCheck;
                let scoped = match self.reuse_unread(pipeline).await? {
                    StampCheck::Reused(mut stats) => {
                        self.inner.record.discard();
                        self.inner.record.change_inputs();
                        if requested == Publication::Prepare {
                            // Browser commits recheck ownership even without writes.
                            self.inner.ensure_pending_output(&mut stats);
                        }
                        return Ok(*stats);
                    }
                    StampCheck::Changed { recorded, changed } => {
                        self.prepare_partial(pipeline, recorded, changed).await?
                    }
                    StampCheck::Full => None,
                };
                match scoped {
                    Some(stats) => (stats, false),
                    None => (
                        self.evaluate_full(pipeline, Publication::Prepare).await?,
                        true,
                    ),
                }
            }
        };
        self.complete(&stats, untouched_clean);
        if requested == Publication::Commit
            && !matches!(plan, Evaluation::Full | Evaluation::Incremental)
        {
            let permit =
                self.inner
                    .record
                    .issue(BuildRun::new(), &self.inner.output_session_id, false)?;
            return Ok(self.commit_build(permit, pipeline).await?.stats);
        }
        Ok(stats)
    }

    async fn evaluate_full(
        &mut self,
        pipeline: &dyn BuildPipeline,
        publication: Publication,
    ) -> Result<BuildStats, BuildError> {
        #[cfg(not(target_arch = "wasm32"))]
        self.clear_stamp(pipeline).await;
        let stats = self.inner.full_rebuild(pipeline, publication, None).await?;
        #[cfg(not(target_arch = "wasm32"))]
        if publication == Publication::Commit {
            crate::build::stamp::record_session(&self.inner, pipeline, &stats).await;
        }
        Ok(stats)
    }

    async fn evaluate_changes(
        &mut self,
        pipeline: &dyn BuildPipeline,
        publication: Publication,
    ) -> Result<RebuildResult, BuildError> {
        let changed = self
            .pending_changes
            .iter()
            .map(|path| path.to_path_buf())
            .collect::<Vec<_>>();
        self.inner.rebuild(&changed, pipeline, publication).await
    }

    fn complete(&mut self, stats: &BuildStats, untouched_clean: bool) {
        self.pending_changes.clear();
        // A clean incremental slice cannot erase warnings from untouched modules.
        self.warning_free = untouched_clean && stats.warnings.is_empty();
    }

    /// Whether the last preparation can still be committed.
    pub fn awaits_commit(&self) -> bool {
        self.inner.record.permit().is_some()
    }

    /// Refuse this publication and retain the encoded changes for the next run.
    pub fn abandon_permit(&mut self, permit: &CommitPermit) {
        if self.inner.record.permit() == Some(permit) {
            self.inner.record.revoke_permit();
        }
    }

    /// Drop a prepare's unpublished outputs (their encoded bytes), for a host
    /// that reads only the prepared graph and never commits, such as
    /// speculative evaluation. A permit for the dropped prepare no longer
    /// commits.
    pub fn discard_prepared_build(&mut self) {
        self.inner.record.discard();
    }

    /// Authorize then publish a pending prepare. `permit` must match the prepare
    /// identity, and stands for the sources as they were then: after an edit,
    /// prepare again.
    ///
    /// Prefer [`Self::build`] when the permit decision can run in-process.
    /// Remains public for browser/service Publication.
    pub async fn commit_build(
        &mut self,
        permit: CommitPermit,
        pipeline: &dyn BuildPipeline,
    ) -> Result<CommittedBuild, BuildError> {
        self.commit_build_if(permit, pipeline, || true).await
    }

    /// Check host inputs again at the first write. A failed attempt retires
    /// only its own permit and keeps the staged bytes for the next evaluation.
    pub async fn commit_build_if(
        &mut self,
        permit: CommitPermit,
        pipeline: &dyn BuildPipeline,
        current: impl Fn() -> bool + Sync,
    ) -> Result<CommittedBuild, BuildError> {
        let gate = OutputCommitPermit::for_build(permit, pipeline, current);
        let committed = self
            .inner
            .commit_pending_output(&gate)
            .await
            .inspect_err(|_| {
                self.abandon_permit(gate.identity());
            })?;
        let mut stats = committed.stats;
        self.inner.flush_profiled_cache(&mut stats).await;
        #[cfg(not(target_arch = "wasm32"))]
        if let Some(plan) = committed.partial {
            crate::build::partial::record_partial(&self.inner, pipeline, &stats, plan).await;
        } else if !committed.rewrite && self.inner.record.has_full_graph() {
            crate::build::stamp::record_session(&self.inner, pipeline, &stats).await;
        }
        Ok(CommittedBuild { stats })
    }

    /// Check the last stamped build and retain the input comparison for a
    /// partial build if the set of sources is unchanged.
    #[cfg(not(target_arch = "wasm32"))]
    async fn reuse_unread(
        &self,
        pipeline: &dyn BuildPipeline,
    ) -> Result<crate::build::stamp::StampCheck, BuildError> {
        crate::build::stamp::reuse_unread(
            self.inner.source_fs.as_ref(),
            self.inner.output_fs.as_ref(),
            &self.inner.config,
            &self.inner.options,
            pipeline,
        )
        .await
    }

    /// The session's built packs: every output's latest bytes by logical path
    /// (the project-relative path in the source layout, such as
    /// `BP/entities/pig.json`), before any destination identity. `None` until a
    /// full build has run in this session, since partial and reused builds
    /// don't hold every output, and while edits or a prepared build haven't
    /// been committed yet.
    pub fn built_files(&self) -> Option<BTreeMap<String, salp_fs::SharedSource>> {
        self.inner.built_files().map(|files| {
            files
                .iter()
                .map(|(path, bytes)| (path.as_str().to_owned(), bytes.clone()))
                .collect()
        })
    }

    /// Whether a fresh session's first build may build only what changed
    /// since the last recorded build (see [`crate::build::partial`]).
    #[cfg(not(target_arch = "wasm32"))]
    fn may_build_partially(&self) -> bool {
        self.reuse_unread
            && !self.inner.record.has_full_graph()
            && self.inner.record.pending().is_none()
            && self.pending_changes.is_empty()
            && !self.inner.record.inputs().view.has_overlays()
    }

    /// Prepare a fresh session's first build when only some sources changed
    /// since the last recorded build: those and their dependents, without
    /// reading the rest. `None` when it has to build everything, including
    /// when a rebuilt output would land where a module it didn't rebuild writes,
    /// or when a source changed after the changed ones were found.
    #[cfg(not(target_arch = "wasm32"))]
    async fn prepare_partial(
        &mut self,
        pipeline: &dyn BuildPipeline,
        recorded: crate::build::stamp::TrustedSources,
        changed: Vec<String>,
    ) -> Result<Option<BuildStats>, BuildError> {
        let Some((plan, times)) = crate::build::partial::plan(
            self.inner.source_fs.as_ref(),
            self.inner.output_fs.as_ref(),
            &self.inner.config,
            &self.inner.options,
            pipeline,
            recorded,
            changed,
        )
        .await
        else {
            return Ok(None);
        };
        self.clear_stamp(pipeline).await;
        // Confirm modification times while preparing. Preparation reloads
        // ownership, so only transfer observations for the same records.
        let output_fs = self.inner.output_fs.clone();
        let (stats, observed) = futures_util::future::join(
            self.inner
                .full_rebuild(pipeline, Publication::Prepare, Some(&plan.scope)),
            times.verified(output_fs.as_ref()),
        )
        .await;
        let stats = stats?;
        if !crate::build::stamp::still_owned(&self.inner, &plan.checked_outputs)
            || crate::build::partial::collides(&self.inner, &plan)
            || crate::build::partial::reaches_unloaded(&self.inner, &plan)
            || crate::build::partial::omits(&self.inner, &plan)
            || crate::build::partial::rebundles(&self.inner, &plan)
            || crate::build::partial::outdated(&self.inner, &plan)
        {
            self.inner.record.discard();
            return Ok(None);
        }
        self.inner.cache.observe_matching(observed);
        let pending = self.inner.record.pending_mut().ok_or_else(|| {
            BuildError::Other("Prepare finished without a pending output commit".into())
        })?;
        pending.partial = Some(plan);
        Ok(Some(stats))
    }

    /// The sources that the last build read, to check later whether an export
    /// is still current. `None` unless that build was complete and committed.
    #[cfg(not(target_arch = "wasm32"))]
    pub async fn trusted_sources(
        &self,
        pipeline: &dyn BuildPipeline,
    ) -> Option<crate::TrustedSources> {
        if !self.inner.record.has_full_graph() || self.inner.record.published_files().is_none() {
            return None;
        }
        let files = self.inner.record.inputs().file_states();
        let discovered = |path: &Utf8Path| files.get(path).is_some();
        crate::build::stamp::trusted_sources(&self.inner, pipeline, &discovered).await
    }

    /// Delete the stamp before outputs change, because a failed build may leave
    /// other outputs than the stamp describes.
    #[cfg(not(target_arch = "wasm32"))]
    async fn clear_stamp(&self, pipeline: &dyn BuildPipeline) {
        if crate::build::stamp::applies(&self.inner.options, pipeline) {
            crate::build::stamp::clear(self.inner.source_fs.as_ref(), &self.inner.options).await;
        }
    }

    /// Apply changes and share the overlays of this session with `sources`.
    #[cfg(test)]
    async fn apply_workspace_changes(
        &mut self,
        changes: &[BuildChange],
        sources: &WorkspaceSources,
        owner: &str,
    ) -> Result<BuildDelta, BuildError> {
        let planned = self
            .plan_changes(changes, Some(sources), false, |_| false)
            .await?;
        let delta = self.apply_files(planned.files).await?;
        self.share_overlays(sources, owner);
        Ok(delta)
    }

    pub fn share_overlays(&self, sources: &WorkspaceSources, owner: &str) {
        sources.share_overlays(owner, &self.inner.record.inputs().view);
    }

    pub async fn update_config(
        &mut self,
        config: &ProjectConfig,
        pipeline: &dyn BuildPipeline,
    ) -> Result<BuildStats, BuildError> {
        self.refreshing = None;
        // Stage configuration changes transactionally: on failure restore
        // authored sources while BuildHost restores its prior configuration.
        // Language indexes are owned by language consumers, not build sessions.
        self.verified_saved_revision = None;
        self.warning_free = false;
        let checkpoint = self.inner.record.inputs().checkpoint_sources();
        self.inner.record.change_inputs().reset_saved_sources();
        match self.inner.update_config(config, pipeline).await {
            Ok(stats) => {
                self.complete(&stats, true);
                Ok(stats)
            }
            Err(error) => {
                self.inner
                    .record
                    .change_inputs()
                    .restore_sources(&checkpoint);
                Err(error)
            }
        }
    }

    /// Switch between debug and production builds without reopening the
    /// session. The captured sources are kept, and the next build is a full one
    /// that writes to `output_fs`.
    pub async fn set_mode(&mut self, mode: BuildMode, output_fs: Arc<dyn ProjectFs>) {
        if self.inner.options.mode == mode {
            return;
        }
        self.refreshing = None;
        self.inner.set_mode(mode, output_fs).await;
        self.verified_saved_revision = None;
        self.warning_free = false;
        self.pending_changes.clear();
    }

    pub fn mode(&self) -> BuildMode {
        self.inner.options.mode
    }

    /// Destinations of the last full build.
    pub fn targets(&self) -> &std::sync::Arc<salp_project_config::OutputTargets> {
        self.inner.targets()
    }

    /// Folders the next build may write to.
    pub fn output_roots(&self) -> Vec<Utf8PathBuf> {
        let targets = &self.inner.options.targets;
        targets.resolve(self.inner.config(), |_| None).emit_roots()
    }

    /// Publish to other destinations from the next build, through
    /// `output_fs`, which reaches and guards their folders.
    pub fn set_targets(
        &mut self,
        targets: salp_project_config::TargetPlan,
        output_fs: Arc<dyn ProjectFs>,
    ) {
        self.refreshing = None;
        self.inner.set_targets(targets);
        self.inner.set_output_fs(output_fs);
    }

    /// Fail builds with warnings from the next build, or stop failing them.
    pub fn set_strict(&mut self, strict: bool) {
        if self.inner.options.strict != strict {
            self.refreshing = None;
            self.inner.set_strict(strict);
            self.warning_free = false;
        }
    }

    /// Let the next publication replace these foreign packs.
    pub fn set_overwrite(&mut self, overwrite: Vec<salp_project_config::OverwriteRule>) {
        self.refreshing = None;
        self.inner.options.overwrite = overwrite;
    }

    pub async fn flush_cache(&mut self) {
        self.inner.flush_cache().await;
    }

    pub fn config(&self) -> &ProjectConfig {
        self.inner.config()
    }

    /// The saved files in the folder `path` that changed since they were read.
    pub async fn directory_changes(&self, path: &Utf8Path) -> Result<Vec<Utf8PathBuf>, BuildError> {
        let changes = self.inner.scan_directory(path, false).await?;
        Ok(changes.into_keys().map(PathKey::into_path_buf).collect())
    }

    pub fn inventory(&self) -> &BTreeMap<PathKey, ProjectFileState> {
        self.inner.record.inputs().file_states().as_map()
    }

    /// Editor overlays owned by this build session.
    pub fn overlays(&self) -> BTreeMap<PathKey, SourceContent> {
        self.inner.record.inputs().overlays()
    }

    /// UTF-8 source text for `path`, preferring overlays over disk.
    pub fn source(&self, path: &Utf8Path) -> Option<&str> {
        self.inner.record.inputs().source_text(path)
    }

    /// The saved contents the session holds for `path`, whatever its overlay.
    pub fn saved_source(&self, path: &Utf8Path) -> Option<SourceContent> {
        self.inner.record.inputs().view.saved(path).cloned()
    }

    /// Whether the last build read all files itself, maybe with other contents
    /// than the changes before it.
    #[cfg(not(target_arch = "wasm32"))]
    pub fn read_all_files(&self) -> bool {
        self.inner.record.inputs().read_started_ns.is_some()
    }

    /// Whether `path` currently has an editor overlay.
    pub fn has_overlay(&self, path: &Utf8Path) -> bool {
        self.inner.record.inputs().has_overlay(path)
    }

    /// The sources of this build, with the unsaved edits of this session.
    pub fn source_snapshot(&self) -> SourceSnapshot {
        self.inner.record.inputs().snapshot()
    }

    /// Hide the graph while a host checks external inputs. Verification can
    /// still reuse it if none changed.
    pub fn checking_sources(&mut self) {
        self.inner.record.checking_sources();
    }

    /// Only a published, complete graph describes all the current sources.
    pub fn dependency_graph(&self) -> salp_protocol::BuildDependencyGraph {
        let record = &self.inner.record;
        let current = record.current_graph();
        let mut nodes = if current {
            self.dependency_nodes()
        } else {
            Vec::new()
        };
        nodes.sort_by(|left, right| left.path.cmp(&right.path));
        salp_protocol::BuildDependencyGraph {
            built: record.disk_revision().is_some(),
            current,
            nodes,
        }
    }

    fn dependency_nodes(&self) -> Vec<salp_protocol::BuildDependencyNode> {
        self.inner
            .graph()
            .nodes()
            .map(|node| salp_protocol::BuildDependencyNode {
                path: if node.finalized_by.is_some() {
                    node.output_path.to_string()
                } else {
                    node.source_path.to_string()
                },
                // Without the files a script looked for and didn't find.
                imports: node
                    .imports()
                    .filter(|path| self.inner.graph().contains(path))
                    .map(ToString::to_string)
                    .collect(),
                generated_by: node.generated_by.as_ref().map(ToString::to_string),
                finalized_by: node.finalized_by.as_ref().map(ToString::to_string),
            })
            .collect()
    }

    /// Whether the retained graph currently owns a module at `path`.
    pub fn has_module(&self, path: &Utf8Path) -> bool {
        self.inner.graph().contains(path)
    }

    /// Applies the current contents of `changed`, builds them and returns the
    /// graph changes. Only for tests and benches. Hosts call
    /// [`Self::apply_changes`] and then [`Self::build`].
    pub async fn rebuild(
        &mut self,
        changed: &[Utf8PathBuf],
        pipeline: &dyn BuildPipeline,
    ) -> Result<RebuildResult, BuildError> {
        self.refreshing = None;
        let mut changes = Vec::with_capacity(changed.len());
        for path in changed {
            if self.has_overlay(path) {
                self.pending_changes.insert(path.into());
            } else if self.inner.source_fs.is_dir(path).await? {
                changes.push(BuildChange::Directory(path.clone()));
            } else {
                changes.push(BuildChange::Upsert(path.clone()));
            }
        }
        self.apply_changes(&changes).await?;
        let was_clean = std::mem::take(&mut self.warning_free);
        let result = self.evaluate_changes(pipeline, Publication::Commit).await?;
        self.complete(&result.stats, was_clean);
        Ok(result)
    }
}

#[cfg(test)]
mod startup_tests {
    use super::*;
    use camino::Utf8Path;
    use salp_fs::{FsFuture, MemFs};
    use std::sync::Mutex;

    pub(super) struct ReadTrackingFs {
        inner: MemFs,
        reads: Mutex<Vec<Utf8PathBuf>>,
    }

    impl ReadTrackingFs {
        pub(super) fn with_files(files: &[(&str, &str)]) -> Arc<Self> {
            Arc::new(Self {
                inner: MemFs::with_files(files.iter().copied()),
                reads: Mutex::default(),
            })
        }

        pub(super) fn take_reads(&self) -> Vec<Utf8PathBuf> {
            std::mem::take(&mut *self.reads.lock().unwrap())
        }
    }

    impl ProjectFs for ReadTrackingFs {
        salp_fs::delegate_project_fs!(inner; write, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir, metadata);

        fn read<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<u8>> {
            self.reads.lock().unwrap().push(path.to_owned());
            self.inner.read(path)
        }
    }

    /// Listing only what a rebuild touched must add up to the whole list.
    #[tokio::test]
    async fn listed_outputs_follow_edits_additions_and_removals() {
        let child = "/** @extend(./base.json) */\n{\"own\":1}";
        let source = Arc::new(MemFs::with_files([
            ("BP/base.json", r#"{"value":1}"#),
            ("BP/child.json", child),
            ("BP/other.json", r#"{"other":1}"#),
        ]));
        let config = salp_project_config::parse_project_config(
            r#"{"name":"listed","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":["json"]}}}"#,
        )
        .unwrap();
        let pipeline = salp_std::BuiltinPipeline::new();
        let start = || async {
            let options = BuildOptions {
                targets: salp_project_config::TargetPlan::folder("out"),
                ..Default::default()
            };
            let output = Arc::new(MemFs::new());
            ProjectBuildHost::start(source.clone(), output, &config, options, &pipeline)
                .await
                .unwrap()
                .1
        };
        fn listed(session: &mut ProjectBuildHost) -> BTreeMap<String, String> {
            let outputs = session.effective_outputs(false);
            outputs
                .iter()
                .map(|output| {
                    let read = (&output.text, &output.authored, &output.inputs);
                    (output.path.clone(), format!("{read:?}"))
                })
                .collect()
        }
        let mut session = start().await;
        listed(&mut session);
        let edits = [
            ("BP/base.json", Some(r#"{"value":2}"#)),
            ("BP/new.json", Some(r#"{"new":1}"#)),
            ("BP/other.json", None),
            ("BP/child.json", Some(r#"{"own":2}"#)),
            ("BP/base.json", Some(r#"{"value":3}"#)),
        ];
        for (path, text) in edits {
            let changed = Utf8Path::new(path);
            match text {
                Some(text) => source.write(changed, text.as_bytes()).await.unwrap(),
                None => source.remove_file(changed).await.unwrap(),
            }
            let change = BuildChange::Upsert(path.into());
            session.apply_changes(&[change]).await.unwrap();
            session.build(&pipeline).await.unwrap();
            assert_eq!(listed(&mut session), listed(&mut start().await), "{path}");
        }
    }

    #[tokio::test]
    async fn a_build_reads_no_applied_change_again() {
        let source = ReadTrackingFs::with_files(&[
            ("BP/a.json", "{}"),
            (
                "BP/b.gen.js",
                "import { Collection } from '@salplabs/build'; import { value } from '../shared/value.js'; const files = new Collection(); files.add('BP/b.json', { value }); export default files;",
            ),
            ("shared/value.js", "export const value = 1;"),
        ]);
        let output = Arc::new(MemFs::new());
        let config = salp_project_config::parse_project_config(
            r#"{"name":"applied","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"generator","include":["**/*.gen.js"]},"json"]}}}"#,
        )
        .unwrap();
        let options = BuildOptions {
            targets: salp_project_config::TargetPlan::folder("out"),
            ..Default::default()
        };
        let pipeline = salp_std::BuiltinPipeline::new();
        let (_, mut session) =
            ProjectBuildHost::start(source.clone(), output.clone(), &config, options, &pipeline)
                .await
                .unwrap();
        for (path, text) in [
            ("BP/a.json", r#"{"saved":1}"#),
            ("shared/value.js", "export const value = 2;"),
        ] {
            source.write(path.into(), text.as_bytes()).await.unwrap();
        }
        source.take_reads();
        let changes = [
            BuildChange::Upsert("BP/a.json".into()),
            BuildChange::Directory("shared".into()),
        ];
        session.apply_changes(&changes).await.unwrap();
        let mut reads = source.take_reads();
        reads.sort();
        assert_eq!(reads, ["BP/a.json", "shared/value.js"]);
        session.build(&pipeline).await.unwrap();
        let mut reads = source.take_reads();
        reads.retain(|path| path.starts_with("BP") || path.starts_with("shared"));
        assert!(reads.is_empty(), "{reads:?}");
        for (path, text) in [
            ("out/BP/a.json", "\"saved\": 1"),
            ("out/BP/b.json", "\"value\": 2"),
        ] {
            let built = output.read(path.into()).await.unwrap();
            let built = String::from_utf8(built).unwrap();
            assert!(
                built.contains(text) || built.contains(&text.replace(' ', "")),
                "{built}"
            );
        }
    }

    #[tokio::test]
    async fn a_folder_that_is_gone_takes_its_files_along_except_unsaved_ones() {
        for replaced in [false, true] {
            let source = Arc::new(MemFs::with_files([
                ("BP/folder/item.json", "{}"),
                ("BP/folder/open.json", "{}"),
                ("BP/folder-2/item.json", "{}"),
            ]));
            let output = Arc::new(MemFs::new());
            let config = salp_project_config::parse_project_config(
                r#"{"name":"folders","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":["json"]}}}"#,
            )
            .unwrap();
            let options = BuildOptions {
                targets: salp_project_config::TargetPlan::folder("out"),
                ..Default::default()
            };
            let pipeline = salp_std::BuiltinPipeline::new();
            let (_, mut session) = ProjectBuildHost::start(
                source.clone(),
                output.clone(),
                &config,
                options,
                &pipeline,
            )
            .await
            .unwrap();
            let folder = Utf8PathBuf::from("BP/folder");
            source.remove_dir_all(&folder).await.unwrap();
            let change = if replaced {
                source.write(&folder, b"text").await.unwrap();
                BuildChange::Upsert(folder)
            } else {
                let open = BuildChange::EditorOverlay {
                    path: "BP/folder/open.json".into(),
                    source: r#"{"unsaved":1}"#.into(),
                };
                session.apply_changes(&[open]).await.unwrap();
                BuildChange::Remove(folder)
            };
            session.apply_changes(&[change]).await.unwrap();
            session.build(&pipeline).await.unwrap();
            let built = output.walk_files(Utf8Path::new("out")).await.unwrap();
            let expected: &[&str] = if replaced {
                &["out/BP/folder", "out/BP/folder-2/item.json"]
            } else {
                &["out/BP/folder/open.json", "out/BP/folder-2/item.json"]
            };
            assert_eq!(built, expected);
        }
    }

    #[cfg(feature = "native")]
    #[tokio::test]
    async fn scanning_a_folder_outside_the_packs_keeps_unsaved_imports() {
        check_outside_scan("shared").await;
    }

    #[cfg(feature = "native")]
    #[tokio::test]
    async fn scanning_the_project_covers_imports_outside_the_packs() {
        check_outside_scan("").await;
    }

    #[cfg(feature = "native")]
    async fn check_outside_scan(folder: &str) {
        let project = tempfile::tempdir().unwrap();
        let source = Arc::new(salp_fs::NativeFs::new(project.path()));
        let helper = Utf8Path::new("shared/value.js");
        let generator = "import { Collection } from '@salplabs/build'; import { value } from '../shared/value.js'; const files = new Collection(); files.add('BP/b.json', { value }); export default files;";
        for (path, text) in [
            (Utf8Path::new("BP/b.gen.js"), generator),
            (helper, "export const value = 1;"),
        ] {
            source.write(path, text.as_bytes()).await.unwrap();
        }
        let config = salp_project_config::parse_project_config(
            r#"{"name":"scanned","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"generator","include":["**/*.gen.js"]},"json"]}}}"#,
        )
        .unwrap();
        let pipeline = salp_std::BuiltinPipeline::new();
        let (_, mut session) = ProjectBuildHost::start(
            source.clone(),
            Arc::new(MemFs::new()),
            &config,
            BuildOptions::default(),
            &pipeline,
        )
        .await
        .unwrap();
        let scan = [BuildChange::Directory(folder.into())];
        let delta = session.apply_changes(&scan).await.unwrap();
        assert!(delta.changed.is_empty(), "{delta:?}");
        let unsaved = "export const value = 2;";
        let edit = BuildChange::EditorOverlay {
            path: helper.into(),
            source: unsaved.into(),
        };
        session.apply_changes(&[edit]).await.unwrap();
        session.build(&pipeline).await.unwrap();
        let delta = session.apply_changes(&scan).await.unwrap();
        assert!(delta.changed.is_empty(), "{delta:?}");
        let saved = "export const value = 3;";
        source.write(helper, saved.as_bytes()).await.unwrap();
        session.apply_changes(&scan).await.unwrap();
        assert_eq!(session.source(helper), Some(unsaved));
        // Without the unsaved text, the build uses what the scan found.
        let close = BuildChange::EditorOverlayRemoval(helper.into());
        session.apply_changes(&[close]).await.unwrap();
        assert_eq!(session.source(helper), Some(saved));
        // A folder can take the name of the file.
        source.remove_file(helper).await.unwrap();
        source.write(&helper.join("x"), b"{}").await.unwrap();
        session.apply_changes(&scan).await.unwrap();
        assert_eq!(session.source(helper), None);
    }

    #[tokio::test]
    async fn scanning_covers_saved_files_that_nothing_imports_yet() {
        let source = Arc::new(MemFs::with_files([("BP/a.json", "{}")]));
        let config = salp_project_config::parse_project_config(
            r#"{"name":"scanned","packs":{"behaviorPack":"BP"}}"#,
        )
        .unwrap();
        let output = Arc::new(MemFs::new());
        let mut session =
            ProjectBuildHost::open(source.clone(), output, &config, BuildOptions::default())
                .await
                .unwrap();
        let helper = Utf8Path::new("shared/value.js");
        for (text, change) in [
            (
                "export const value = 1;",
                BuildChange::Upsert(helper.into()),
            ),
            ("export const value = 2;", BuildChange::Directory("".into())),
        ] {
            source.write(helper, text.as_bytes()).await.unwrap();
            session.apply_changes(&[change]).await.unwrap();
            assert_eq!(session.source(helper), Some(text));
        }
    }

    #[tokio::test]
    async fn scanning_a_folder_finds_a_removed_file_that_is_back() {
        let file = Utf8Path::new("BP/sub/a.json");
        let source = Arc::new(MemFs::with_files([(file, "{}")]));
        let config = salp_project_config::parse_project_config(
            r#"{"name":"scanned","packs":{"behaviorPack":"BP"}}"#,
        )
        .unwrap();
        let (_, mut session) = ProjectBuildHost::start(
            source.clone(),
            Arc::new(MemFs::new()),
            &config,
            BuildOptions::default(),
            &salp_std::BuiltinPipeline::new(),
        )
        .await
        .unwrap();
        let scan = |folder: &str| BuildChange::Directory(folder.into());
        let remove = || BuildChange::Remove(file.into());
        // The file is there again when the folder is read.
        let changes = [remove(), scan("BP")];
        session.apply_changes(&changes).await.unwrap();
        assert_eq!(session.source(file), Some("{}"));
        source.write(file, b"[]").await.unwrap();
        let changes = [scan("BP"), remove(), scan("BP/sub")];
        session.apply_changes(&changes).await.unwrap();
        assert_eq!(session.source(file), Some("[]"));
        source.remove_file(file).await.unwrap();
        session.apply_changes(&changes).await.unwrap();
        assert_eq!(session.source(file), None);
    }

    #[tokio::test]
    async fn scanning_a_pack_reads_saves_behind_unsaved_edits() {
        let [edited, deleted] = ["BP/sub/a.json", "BP/b.json"].map(Utf8Path::new);
        let source = ReadTrackingFs::with_files(&[
            (edited.as_str(), r#"{"value":1}"#),
            (deleted.as_str(), r#"{"value":1}"#),
        ]);
        let config = salp_project_config::parse_project_config(
            r#"{"name":"scanned","packs":{"behaviorPack":"BP"}}"#,
        )
        .unwrap();
        let pipeline = salp_std::BuiltinPipeline::new();
        let (_, mut session) = ProjectBuildHost::start(
            source.clone(),
            Arc::new(MemFs::new()),
            &config,
            BuildOptions::default(),
            &pipeline,
        )
        .await
        .unwrap();
        let unsaved = r#"{"value":2}"#;
        let edits = [edited, deleted].map(|path| BuildChange::EditorOverlay {
            path: path.into(),
            source: unsaved.into(),
        });
        session.apply_changes(&edits).await.unwrap();
        let scan = ["BP", "BP/sub"].map(|folder| BuildChange::Directory(folder.into()));
        let delta = session.apply_changes(&scan).await.unwrap();
        assert!(delta.changed.is_empty(), "{delta:?}");

        let saved = r#"{"value":3}"#;
        source.write(edited, saved.as_bytes()).await.unwrap();
        source.remove_file(deleted).await.unwrap();
        source.take_reads();
        session.apply_changes(&scan).await.unwrap();
        assert_eq!(source.take_reads(), [edited]);
        for path in [edited, deleted] {
            assert_eq!(session.source(path), Some(unsaved));
            let close = BuildChange::EditorOverlayRemoval(path.into());
            session.apply_changes(&[close]).await.unwrap();
        }
        assert_eq!(session.source(edited), Some(saved));
        assert_eq!(session.source(deleted), None);
    }

    #[tokio::test]
    async fn verified_unchanged_build_reuses_graph_but_repairs_tampered_outputs() {
        let source = ReadTrackingFs::with_files(&[("BP/a.json", r#"{"value":1}"#)]);
        let output = Arc::new(MemFs::new());
        let config = salp_project_config::parse_project_config(
            r#"{"name":"verified","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}}"#,
        ).unwrap();
        let pipeline = salp_std::BuiltinPipeline::new();
        let (_, mut session) = ProjectBuildHost::start(
            source.clone(),
            output.clone(),
            &config,
            BuildOptions {
                targets: salp_project_config::TargetPlan::folder("out"),
                ..Default::default()
            },
            &pipeline,
        )
        .await
        .unwrap();
        source.take_reads();
        let delta = session.refresh_saved_sources().await.unwrap();
        assert!(delta.changed.is_empty());
        assert!(
            source.take_reads().contains(&"BP/a.json".into()),
            "verification must reread sources"
        );
        assert!(session.can_reuse_verified_graph(&pipeline));
        output
            .write(Utf8Path::new("out/BP/a.json"), b"tampered")
            .await
            .unwrap();
        let PreparedBuild {
            stats: prepared,
            permit,
        } = session.prepare_build(&pipeline).await.unwrap();
        assert_eq!(prepared.input_revision, session.revision());
        assert_eq!(permit.revision, session.revision());
        assert_eq!(prepared.files_written, 1);
        assert!(
            !source
                .take_reads()
                .iter()
                .any(|path| path.starts_with("BP")),
            "prepare must use the verified graph"
        );
        assert_eq!(
            output.read(Utf8Path::new("out/BP/a.json")).await.unwrap(),
            b"tampered"
        );
        session.commit_build(permit, &pipeline).await.unwrap();
        assert_eq!(
            output.read(Utf8Path::new("out/BP/a.json")).await.unwrap(),
            br#"{"value":1}"#
        );

        // A missed watcher event with same-size content still invalidates the graph.
        source
            .inner
            .write(Utf8Path::new("BP/a.json"), br#"{"value":2}"#)
            .await
            .unwrap();
        assert_eq!(
            session.refresh_saved_sources().await.unwrap().changed,
            [Utf8PathBuf::from("BP/a.json")]
        );
        assert!(!session.can_reuse_verified_graph(&pipeline));
        session.build(&pipeline).await.unwrap();
        assert_eq!(
            output.read(Utf8Path::new("out/BP/a.json")).await.unwrap(),
            br#"{"value":2}"#
        );

        // Refresh is a one-use certificate and any overlay mutation revokes it.
        session.refresh_saved_sources().await.unwrap();
        session
            .apply_changes(&[BuildChange::EditorOverlay {
                path: "BP/a.json".into(),
                source: "{}".into(),
            }])
            .await
            .unwrap();
        assert!(!session.can_reuse_verified_graph(&pipeline));
    }

    /// A mode switch keeps the session's sources, overlays included, and the
    /// next build writes to the new mode's folder. A prepare from the old mode
    /// no longer commits.
    #[tokio::test]
    async fn switching_mode_keeps_sources_and_builds_into_the_new_folder() {
        let source = Arc::new(MemFs::with_files([("BP/a.json", r#"{"value":1}"#)]));
        let development = Arc::new(MemFs::new());
        let release = Arc::new(MemFs::new());
        let config = salp_project_config::parse_project_config(
            r#"{"name":"modes","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}}"#,
        ).unwrap();
        let pipeline = salp_std::BuiltinPipeline::new();
        let (_, mut session) = ProjectBuildHost::start(
            source.clone(),
            development.clone(),
            &config,
            BuildOptions {
                mode: BuildMode::Debug,
                targets: salp_project_config::TargetPlan::folder("out"),
                memory_outputs: Some(Arc::default()),
                ..Default::default()
            },
            &pipeline,
        )
        .await
        .unwrap();
        session
            .apply_changes(&[BuildChange::EditorOverlay {
                path: "BP/a.json".into(),
                source: r#"{"value":2}"#.into(),
            }])
            .await
            .unwrap();
        let stale_permit = session
            .prepare_build(&pipeline)
            .await
            .unwrap()
            .into_permit();

        session
            .set_mode(BuildMode::Production, release.clone())
            .await;
        assert_eq!(session.mode(), BuildMode::Production);
        assert!(session.commit_build(stale_permit, &pipeline).await.is_err());
        session.build(&pipeline).await.unwrap();
        assert_eq!(
            release.read(Utf8Path::new("out/BP/a.json")).await.unwrap(),
            br#"{"value":2}"#
        );
        assert_eq!(
            development
                .read(Utf8Path::new("out/BP/a.json"))
                .await
                .unwrap(),
            br#"{"value":1}"#
        );

        // Writes recorded for the release folder do not skip the development one.
        session
            .set_mode(BuildMode::Debug, development.clone())
            .await;
        session.build(&pipeline).await.unwrap();
        assert_eq!(
            development
                .read(Utf8Path::new("out/BP/a.json"))
                .await
                .unwrap(),
            br#"{"value":2}"#
        );
    }

    /// A discarded prepare keeps no encoded outputs and commits nothing; the
    /// next prepare still evaluates the edit.
    #[tokio::test]
    async fn a_discarded_prepare_keeps_no_outputs_and_cannot_commit() {
        let fs = Arc::new(MemFs::with_files([("BP/a.json", r#"{"a":1}"#)]));
        let output = Arc::new(MemFs::new());
        let config = salp_project_config::parse_project_config(
            r#"{"name":"discard","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}}"#,
        )
        .unwrap();
        let pipeline = salp_std::BuiltinPipeline::new();
        let mut session = ProjectBuildHost::open(
            fs.clone(),
            output.clone(),
            &config,
            BuildOptions {
                targets: salp_project_config::TargetPlan::folder("out"),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let permit = session
            .prepare_build(&pipeline)
            .await
            .unwrap()
            .into_permit();
        assert!(session.inner.record.pending().is_some());
        session.discard_prepared_build();
        assert!(session.inner.record.pending().is_none());
        assert!(session.commit_build(permit, &pipeline).await.is_err());
        assert!(!output.exists(Utf8Path::new("out/BP/a.json")).await.unwrap());

        session
            .apply_changes(&[BuildChange::EditorOverlay {
                path: "BP/a.json".into(),
                source: r#"{"a":2}"#.into(),
            }])
            .await
            .unwrap();
        session.prepare_build(&pipeline).await.unwrap();
        let outputs = session.effective_outputs(false);
        assert!(outputs.iter().any(|output| output.text.contains("2")));
    }

    #[tokio::test]
    async fn verified_reuse_rejects_plugin_overrides_and_uncached_builds() {
        let fs = Arc::new(MemFs::with_files([("BP/a.json", "{}")]));
        let config = salp_project_config::parse_project_config(
            r#"{"name":"verified","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}}"#,
        ).unwrap();
        let pipeline = salp_std::BuiltinPipeline::new();
        let (_, mut session) = ProjectBuildHost::start(
            fs.clone(),
            Arc::new(MemFs::new()),
            &config,
            BuildOptions {
                targets: salp_project_config::TargetPlan::folder("out"),
                ..Default::default()
            },
            &pipeline,
        )
        .await
        .unwrap();
        session.refresh_saved_sources().await.unwrap();
        assert!(session.can_reuse_verified_graph(&pipeline));
        session.inner.options.no_cache = true;
        assert!(!session.can_reuse_verified_graph(&pipeline));
        session.inner.options.no_cache = false;
        struct OtherPipeline(salp_pipeline::PluginRegistry);
        impl BuildPipeline for OtherPipeline {
            fn registry(&self) -> &salp_pipeline::PluginRegistry {
                &self.0
            }
        }
        let different = OtherPipeline(pipeline.registry().clone().set_cache_key("other"));
        assert!(!session.can_reuse_verified_graph(&different));
        let global = OtherPipeline(pipeline.registry().clone().set_project_global_hooks(true));
        assert!(!session.can_reuse_verified_graph(&global));
        struct CustomEncoder;
        impl salp_pipeline::Encoder for CustomEncoder {
            fn encode(
                &self,
                _: &salp_pipeline::EncodeCx,
                _: &salp_pipeline::ModuleContent,
            ) -> Result<Option<Vec<u8>>, salp_pipeline::PipelineError> {
                Ok(Some(b"custom".to_vec()))
            }
        }
        let mut overridden = OtherPipeline(pipeline.registry().clone());
        overridden
            .0
            .register_encoder("json", Arc::new(CustomEncoder));
        assert!(!session.can_reuse_verified_graph(&overridden));
        #[cfg(not(target_arch = "wasm32"))]
        {
            assert!(session.trusted_sources(&pipeline).await.is_some());
            assert!(session.trusted_sources(&different).await.is_none());
            assert!(session.trusted_sources(&global).await.is_none());
            assert!(session.trusted_sources(&overridden).await.is_none());
        }
        session.warning_free = false;
        assert!(!session.can_reuse_verified_graph(&pipeline));
        session
            .rebuild(&["BP/a.json".into()], &pipeline)
            .await
            .unwrap();
        session.refresh_saved_sources().await.unwrap();
        assert!(
            !session.can_reuse_verified_graph(&pipeline),
            "incremental success must retain the prior-warning guard"
        );
    }

    #[tokio::test]
    async fn failed_full_evaluation_cannot_certify_an_old_graph() {
        let fs = Arc::new(MemFs::with_files([("BP/a.json", "{}")]));
        let config = salp_project_config::parse_project_config(
            r#"{"name":"verified","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}}"#,
        ).unwrap();
        let pipeline = salp_std::BuiltinPipeline::new();
        let (_, mut session) = ProjectBuildHost::start(
            fs.clone(),
            Arc::new(MemFs::new()),
            &config,
            BuildOptions {
                targets: salp_project_config::TargetPlan::folder("out"),
                ..Default::default()
            },
            &pipeline,
        )
        .await
        .unwrap();
        fs.write(Utf8Path::new("BP/a.json"), b"invalid JSON")
            .await
            .unwrap();
        assert!(session.build(&pipeline).await.is_err());
        session.refresh_saved_sources().await.unwrap();
        assert!(!session.can_reuse_verified_graph(&pipeline));
        assert!(session.prepare_build(&pipeline).await.is_err());
    }

    #[tokio::test]
    async fn cold_open_defers_cache_reads_until_build_and_preserves_output_ownership() {
        let source = ReadTrackingFs::with_files(&[
            ("BP/a.json", r#"{"value":1}"#),
            ("BP/stale.json", r#"{"stale":true}"#),
        ]);
        let output = Arc::new(MemFs::new());
        let config = salp_project_config::parse_project_config(
            r#"{"name":"startup","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}}"#,
        )
        .unwrap();
        let options = BuildOptions {
            targets: salp_project_config::TargetPlan::folder("out"),
            ..Default::default()
        };
        let pipeline = salp_std::BuiltinPipeline::new();
        let (initial, _) = ProjectBuildHost::start(
            source.clone(),
            output.clone(),
            &config,
            options.clone(),
            &pipeline,
        )
        .await
        .unwrap();
        assert_eq!(initial.files_written, 2);
        source
            .inner
            .remove_file(Utf8Path::new("BP/stale.json"))
            .await
            .unwrap();
        source.take_reads();

        let mut session = ProjectBuildHost::open(source.clone(), output.clone(), &config, options)
            .await
            .unwrap();
        session.flush_cache().await;
        assert!(
            source.take_reads().is_empty(),
            "opening must not read sources or caches"
        );

        let first = session.build(&pipeline).await.unwrap();
        assert_eq!(
            first.files_cached, 1,
            "first build reuses the published output"
        );
        assert_eq!(
            first.files_pruned, 1,
            "first build restores cached ownership"
        );
        assert!(!output
            .exists(Utf8Path::new("out/BP/stale.json"))
            .await
            .unwrap());
        assert!(source
            .take_reads()
            .iter()
            .any(|path| path.starts_with("salp/.local/cache")));

        source
            .inner
            .write(Utf8Path::new("BP/a.json"), br#"{"value":2}"#)
            .await
            .unwrap();
        let update = session
            .rebuild(&["BP/a.json".into()], &pipeline)
            .await
            .unwrap();
        assert!(update.delta.incremental);
        assert_eq!(update.stats.files_written, 1);
        assert_eq!(
            output.read(Utf8Path::new("out/BP/a.json")).await.unwrap(),
            br#"{"value":2}"#
        );
        assert!(!source
            .take_reads()
            .iter()
            .any(|path| path.starts_with("salp/.local/cache")));
    }
}

#[cfg(test)]
mod mutation_order_tests {
    use super::startup_tests::ReadTrackingFs;
    use super::*;
    use camino::Utf8Path;
    use salp_fs::MemFs;

    fn test_config() -> ProjectConfig {
        salp_project_config::parse_project_config(
            r#"{
            "name":"order", "packs":{"behaviorPack":"BP"},
            "salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}
        }"#,
        )
        .unwrap()
    }

    #[tokio::test]
    async fn production_replaces_the_last_good_json_after_a_failed_edit_is_fixed() {
        let path = Utf8Path::new("BP/a.json");
        let target = Utf8Path::new("out/BP/a.json");
        let disk = Arc::new(MemFs::with_files([(path.as_str(), r#"{"value":1}"#)]));
        let output = Arc::new(MemFs::new());
        let pipeline = salp_std::BuiltinPipeline::new();
        let (_, mut session) = ProjectBuildHost::start(
            disk.clone(),
            output.clone(),
            &test_config(),
            BuildOptions {
                mode: BuildMode::Production,
                targets: salp_project_config::TargetPlan::folder("out"),
                ..Default::default()
            },
            &pipeline,
        )
        .await
        .unwrap();
        let saved = [BuildChange::Upsert(path.into())];
        disk.write(path, b"{").await.unwrap();
        session.apply_changes(&saved).await.unwrap();
        assert!(session.build(&pipeline).await.is_err());
        assert_eq!(output.read(target).await.unwrap(), br#"{"value":1}"#);

        disk.write(path, br#"{ "$schema": "example", "value": 2 }"#)
            .await
            .unwrap();
        session.apply_changes(&saved).await.unwrap();
        session.build(&pipeline).await.unwrap();
        assert_eq!(output.read(target).await.unwrap(), br#"{"value":2}"#);
        session.refresh_saved_sources().await.unwrap();
        session.build(&pipeline).await.unwrap();
        assert_eq!(
            session.built_files().unwrap()[path.as_str()].bytes(),
            br#"{"value":2}"#
        );
    }

    #[tokio::test]
    async fn verified_production_json_repairs_the_destination_from_built_bytes() {
        let output = Arc::new(MemFs::new());
        let pipeline = salp_std::BuiltinPipeline::new();
        let (_, mut session) = ProjectBuildHost::start(
            Arc::new(MemFs::with_files([(
                "BP/a.json",
                r#"{ "$schema": "example", "value": 1 }"#,
            )])),
            output.clone(),
            &test_config(),
            BuildOptions {
                mode: BuildMode::Production,
                targets: salp_project_config::TargetPlan::folder("out"),
                ..Default::default()
            },
            &pipeline,
        )
        .await
        .unwrap();
        let built = session.built_files().unwrap();
        let original = &built["BP/a.json"];
        assert_eq!(original.bytes(), br#"{"value":1}"#);

        let target = Utf8Path::new("out/BP/a.json");
        output.write(target, b"tampered").await.unwrap();
        session.refresh_saved_sources().await.unwrap();
        assert!(session.can_reuse_verified_graph(&pipeline));
        session.build(&pipeline).await.unwrap();
        assert_eq!(output.read(target).await.unwrap(), original.bytes());
        assert!(session.built_files().unwrap()["BP/a.json"].same(original));
    }

    #[tokio::test]
    async fn rejected_prepare_preserves_writes_and_removals_until_publication() {
        let source = std::sync::Arc::new(MemFs::with_files([
            ("BP/a.json", r#"{"value":0}"#),
            ("BP/b.json", r#"{"value":0}"#),
        ]));
        let output = std::sync::Arc::new(MemFs::new());
        let pipeline = salp_std::BuiltinPipeline::new();
        let (_, mut session) = ProjectBuildHost::start(
            source.clone(),
            output.clone(),
            &test_config(),
            BuildOptions {
                no_cache: true,
                memory_outputs: Some(std::sync::Arc::new(crate::MemoryOutputState::default())),
                ..BuildOptions::default()
            },
            &pipeline,
        )
        .await
        .unwrap();
        session
            .apply_changes(&[BuildChange::EditorOverlay {
                path: "BP/a.json".into(),
                source: r#"{"value":1}"#.into(),
            }])
            .await
            .unwrap();
        session.prepare_build(&pipeline).await.unwrap(); // denied by host
        let a_path = session
            .inner
            .record
            .pending()
            .unwrap()
            .writes
            .iter()
            .find(|(path, _)| path.ends_with("a.json"))
            .unwrap()
            .0
            .clone();
        session
            .apply_changes(&[BuildChange::EditorOverlay {
                path: "BP/b.json".into(),
                source: r#"{"value":2}"#.into(),
            }])
            .await
            .unwrap();
        let permit = session
            .prepare_build(&pipeline)
            .await
            .unwrap()
            .into_permit();
        session.commit_build(permit, &pipeline).await.unwrap();
        let a: serde_json::Value =
            serde_json::from_slice(&output.read(&a_path).await.unwrap()).unwrap();
        assert_eq!(a["value"], 1);

        // A cache hit for reverted contents must supersede an unpublished write.
        session
            .apply_changes(&[BuildChange::EditorOverlay {
                path: "BP/a.json".into(),
                source: r#"{"value":99}"#.into(),
            }])
            .await
            .unwrap();
        session.prepare_build(&pipeline).await.unwrap();
        session
            .apply_changes(&[BuildChange::EditorOverlay {
                path: "BP/a.json".into(),
                source: r#"{"value":1}"#.into(),
            }])
            .await
            .unwrap();
        let permit = session
            .prepare_build(&pipeline)
            .await
            .unwrap()
            .into_permit();
        session.commit_build(permit, &pipeline).await.unwrap();
        let a: serde_json::Value =
            serde_json::from_slice(&output.read(&a_path).await.unwrap()).unwrap();
        assert_eq!(a["value"], 1);

        source
            .remove_file(Utf8Path::new("BP/a.json"))
            .await
            .unwrap();
        session
            .apply_changes(&[BuildChange::Remove("BP/a.json".into())])
            .await
            .unwrap();
        session.prepare_build(&pipeline).await.unwrap(); // deletion not yet published
        session
            .apply_changes(&[BuildChange::EditorOverlay {
                path: "BP/b.json".into(),
                source: r#"{"value":3}"#.into(),
            }])
            .await
            .unwrap();
        session.prepare_build(&pipeline).await.unwrap(); // incremental successor
        let permit = session
            .prepare_build(&pipeline)
            .await
            .unwrap()
            .into_permit(); // full successor
        session.commit_build(permit, &pipeline).await.unwrap();
        assert!(output.read(&a_path).await.is_err());
    }

    #[tokio::test]
    async fn a_build_sees_only_its_edits_and_reveals_the_last_save_on_close() {
        let path = Utf8Path::new("BP/a.json");
        let disk = Arc::new(MemFs::with_files([(path.as_str(), "[1]")]));
        let root = Arc::new(WorkspaceSources::default());
        let first = SourceContent::from("[2]");
        root.set_overlays("editor", [(PathKey::from(path), first.clone())].into());
        let pipeline = salp_std::BuiltinPipeline::new();
        let (_, mut session) = ProjectBuildHost::start(
            root.filesystem(disk.clone()),
            Arc::new(MemFs::new()),
            &test_config(),
            BuildOptions::default(),
            &pipeline,
        )
        .await
        .unwrap();
        let id = session.inner.graph().file_id(path).unwrap();
        let initial = session.source_snapshot();
        assert_eq!(initial.source(path), Some("[1]"));
        let edit = BuildChange::EditorOverlay {
            path: path.into(),
            source: "[2]".into(),
        };
        session
            .apply_workspace_changes(&[edit], &root, "build")
            .await
            .unwrap();
        session.build(&pipeline).await.unwrap();
        let edited = session.source_snapshot();
        assert!(edited.content(path).unwrap().same(&first));
        let module = session.inner.graph().get(path).unwrap();
        let loaded = module.source_content.json_text().unwrap();
        assert!(loaded.same(first.revision().unwrap()));
        assert_eq!(session.inner.graph().file_id(path), Some(id));
        assert_eq!(session.inner.graph().path_of(id), path);
        let published = root.snapshot(Some("build"));
        assert_eq!(published.source(path), Some("[2]"));
        assert!(std::ptr::eq(
            published.overlay(path).unwrap(),
            edited.overlay(path).unwrap()
        ));
        assert_eq!(root.snapshot(None).source(path), Some("[1]"));

        disk.write(path, b"[3]").await.unwrap();
        let next = BuildChange::EditorOverlay {
            path: path.into(),
            source: "[4]".into(),
        };
        session
            .apply_workspace_changes(&[BuildChange::Upsert(path.into()), next], &root, "build")
            .await
            .unwrap();
        assert_eq!(session.source(path), Some("[4]"));
        assert_eq!(published.source(path), Some("[2]"));
        assert_eq!(root.snapshot(Some("build")).source(path), Some("[4]"));
        assert_eq!(root.snapshot(Some("editor")).source(path), Some("[2]"));
        let saved = root.snapshot(None);
        assert!(session
            .saved_source(path)
            .unwrap()
            .same(saved.content(path).unwrap()));
        session
            .apply_workspace_changes(
                &[BuildChange::EditorOverlayRemoval(path.into())],
                &root,
                "build",
            )
            .await
            .unwrap();
        assert!(!root.has_overlays("build"));
        assert_eq!(root.snapshot(Some("build")).source(path), Some("[3]"));
        assert_eq!(session.source(path), Some("[3]"));
        assert_eq!(initial.source(path), Some("[1]"));
        assert_eq!(edited.source(path), Some("[2]"));
    }

    #[tokio::test]
    async fn discovery_and_rebuild_share_the_observed_file_with_the_workspace() {
        let path = Utf8Path::new("BP/a.json");
        let disk = Arc::new(MemFs::with_files([(path.as_str(), "[1]")]));
        let root = Arc::new(WorkspaceSources::default());
        let mut session = ProjectBuildHost::open(
            root.filesystem(disk.clone()),
            Arc::new(MemFs::new()),
            &test_config(),
            BuildOptions::default(),
        )
        .await
        .unwrap();
        let pipeline = salp_std::BuiltinPipeline::new();
        session
            .apply_changes(&[BuildChange::EditorOverlay {
                path: path.into(),
                source: "[2]".into(),
            }])
            .await
            .unwrap();
        session.build(&pipeline).await.unwrap();
        let first = root.snapshot(None);
        assert!(session
            .saved_source(path)
            .unwrap()
            .same(first.content(path).unwrap()));
        session
            .apply_changes(&[BuildChange::EditorOverlayRemoval(path.into())])
            .await
            .unwrap();
        disk.write(path, b"[3]").await.unwrap();
        root.invalidate(path);
        let rebuilt = session.rebuild(&[path.into()], &pipeline).await.unwrap();
        assert!(rebuilt.delta.incremental);
        let saved = root.saved_revision(path).unwrap();
        let module = session.inner.graph().get(path).unwrap();
        assert!(module.source_content.json_text().unwrap().same(&saved));
        assert_eq!(saved.as_ref(), "[3]");
        assert_eq!(first.source(path), Some("[1]"));
    }

    #[tokio::test]
    async fn dropping_the_last_script_import_only_rechecks_the_helper() {
        let config = salp_project_config::parse_project_config(
            r#"{"name":"test","packs":{"behaviorPack":"BP","resourcePack":"RP"},"salp":{"build":{"loaders":["json","script"],"finalizers":[]}}}"#,
        ).unwrap();
        let entry = "BP/scripts/main.ts";
        let disk = ReadTrackingFs::with_files(&[
            (
                "BP/manifest.json",
                r#"{"modules":[{"type":"script","entry":"scripts/main.js"}]}"#,
            ),
            ("RP/manifest.json", r#"{"modules":[{"type":"resources"}]}"#),
            ("RP/shared.ts", "console.log('shared');"),
            (entry, "import '../../RP/shared.ts';"),
            ("BP/other.json", "{}"),
        ]);
        let pipeline = salp_std::BuiltinPipeline::new();
        let (_, mut session) = ProjectBuildHost::start(
            disk.clone(),
            Arc::new(MemFs::new()),
            &config,
            BuildOptions::default(),
            &pipeline,
        )
        .await
        .unwrap();
        disk.take_reads();
        disk.write(entry.into(), b"console.log('entry');")
            .await
            .unwrap();
        let result = session.rebuild(&[entry.into()], &pipeline).await.unwrap();
        assert!(result
            .stats
            .warnings
            .iter()
            .any(|w| w.contains("RP/shared.ts")));
        assert!(result.delta.incremental);
        assert!(!disk.take_reads().iter().any(|p| p == "BP/other.json"));
    }

    #[tokio::test]
    async fn an_import_outside_the_pack_shares_its_bundled_revision() {
        let config = salp_project_config::parse_project_config(
            r#"{"name":"test","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[
                {"name":"script","include":["BP/*.ts"],"options":{"entry":true}}
            ]}}}"#,
        )
        .unwrap();
        let entry = Utf8Path::new("BP/main.ts");
        let helper = Utf8Path::new("shared/helper.ts");
        for shared in [false, true] {
            let disk = ReadTrackingFs::with_files(&[
                (
                    entry.as_str(),
                    "export { value } from '../shared/helper.js';",
                ),
                (helper.as_str(), "export const value = 42;"),
            ]);
            let root = Arc::new(WorkspaceSources::default());
            let fs: Arc<dyn ProjectFs> = if shared {
                root.filesystem(disk.clone())
            } else {
                disk.clone()
            };
            let (_, session) = ProjectBuildHost::start(
                fs,
                Arc::new(MemFs::new()),
                &config,
                BuildOptions::default(),
                &salp_std::BuiltinPipeline::new(),
            )
            .await
            .unwrap();
            let reads = disk.take_reads();
            assert_eq!(reads.iter().filter(|p| p.as_path() == helper).count(), 1);
            let saved = session.saved_source(helper).unwrap();
            assert!(session.built_files().is_some());
            let graph = session.inner.record.inputs().script_graph(entry).unwrap();
            let bundled = graph.found(helper).unwrap().read.unwrap();
            assert!(std::ptr::eq(bundled, saved.bytes()));
            let node = session.inner.graph().get(helper).unwrap();
            assert!(std::ptr::eq(node.content.raw_bytes().as_ref(), bundled));
            if shared {
                let held = root.saved_revision(helper).unwrap();
                assert!(held.same(saved.revision().unwrap()));
            }
        }
    }

    #[tokio::test]
    async fn a_batched_save_and_overlay_removal_reads_the_saved_file() {
        let source = Arc::new(MemFs::with_files([("BP/a.json", "[1]")]));
        let path = Utf8Path::new("BP/a.json");
        let (_, mut session) = ProjectBuildHost::start(
            source.clone(),
            Arc::new(MemFs::new()),
            &test_config(),
            BuildOptions::default(),
            &salp_std::BuiltinPipeline::new(),
        )
        .await
        .unwrap();
        session
            .apply_changes(&[BuildChange::EditorOverlay {
                path: path.into(),
                source: "[2]".into(),
            }])
            .await
            .unwrap();
        source.write(path, b"[3]").await.unwrap();
        session
            .apply_changes(&[
                BuildChange::Upsert(path.into()),
                BuildChange::EditorOverlayRemoval(path.into()),
            ])
            .await
            .unwrap();
        assert_eq!(session.source(path), Some("[3]"));
        assert!(!session.has_overlay(path));
    }

    #[tokio::test]
    async fn a_batched_case_rename_keeps_the_old_spelling_overlay() {
        let source = Arc::new(MemFs::with_files([("BP/cow.json", "[1]")]));
        let old = Utf8Path::new("BP/cow.json");
        let new = Utf8Path::new("BP/Cow.json");
        let (_, mut session) = ProjectBuildHost::start(
            source.clone(),
            Arc::new(MemFs::new()),
            &test_config(),
            BuildOptions::default(),
            &salp_std::BuiltinPipeline::new(),
        )
        .await
        .unwrap();
        source.rename(old, new).await.unwrap();
        session
            .apply_changes(&[
                BuildChange::Upsert(new.into()),
                BuildChange::EditorOverlay {
                    path: old.into(),
                    source: "[2]".into(),
                },
            ])
            .await
            .unwrap();
        assert!(session.has_overlay(old));
        assert_eq!(session.source(old), Some("[2]"));
        assert_eq!(session.source(new), Some("[1]"));
        session
            .apply_changes(&[BuildChange::EditorOverlayRemoval(old.into())])
            .await
            .unwrap();
        assert_eq!(session.source(old), None);
    }

    #[tokio::test]
    async fn profile_does_not_count_source_reads_as_discovery() {
        struct DelayedRead(MemFs);
        impl ProjectFs for DelayedRead {
            salp_fs::delegate_project_fs!(0; write, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir, metadata);
            fn read<'a>(&'a self, path: &'a Utf8Path) -> salp_fs::FsFuture<'a, Vec<u8>> {
                Box::pin(async move {
                    if path == "BP/a.json" {
                        std::thread::sleep(std::time::Duration::from_millis(100));
                    }
                    self.0.read(path).await
                })
            }
        }
        let source = Arc::new(DelayedRead(MemFs::with_files([("BP/a.json", "[1]")])));
        let pipeline = salp_std::BuiltinPipeline::new();
        let start = std::time::Instant::now();
        let (stats, _) = ProjectBuildHost::start(
            source,
            Arc::new(MemFs::new()),
            &test_config(),
            BuildOptions {
                profile: true,
                ..BuildOptions::default()
            },
            &pipeline,
        )
        .await
        .unwrap();
        let elapsed = start.elapsed().as_millis();
        let profile = stats.profile.unwrap();
        assert!(profile.read_ms >= 100);
        assert!(
            profile.discovery_ms + profile.read_ms + profile.load_ms <= elapsed,
            "{profile:?} in {elapsed}ms"
        );
    }

    #[tokio::test]
    async fn remove_then_upsert_restores_disk_contents() {
        let fs = std::sync::Arc::new(MemFs::with_files([(
            "BP/a.json",
            br#"{"disk":true}"#.as_slice(),
        )]));
        let path = Utf8Path::new("BP/a.json");
        let mut session = ProjectBuildHost::open(
            fs.clone(),
            fs.clone(),
            &test_config(),
            BuildOptions::default(),
        )
        .await
        .unwrap();
        session
            .apply_changes(&[BuildChange::EditorOverlay {
                path: path.into(),
                source: "{\"overlay\":true}".into(),
            }])
            .await
            .unwrap();
        session
            .apply_changes(&[
                BuildChange::Remove(path.into()),
                BuildChange::Upsert(path.into()),
            ])
            .await
            .unwrap();
        assert_eq!(session.source(path), Some("{\"disk\":true}"));
        assert!(!session.has_overlay(path));
    }

    #[tokio::test]
    async fn the_shared_sources_keep_a_file_that_is_removed_and_written_again() {
        let disk = Arc::new(MemFs::with_files([("BP/a.json", "[1]")]));
        let sources = Arc::new(WorkspaceSources::default());
        let path = Utf8Path::new("BP/a.json");
        let (_, mut session) = ProjectBuildHost::start(
            sources.filesystem(disk.clone()),
            Arc::new(MemFs::new()),
            &test_config(),
            BuildOptions::default(),
            &salp_std::BuiltinPipeline::new(),
        )
        .await
        .unwrap();
        let (remove, upsert) = (
            BuildChange::Remove(path.into()),
            BuildChange::Upsert(path.into()),
        );
        disk.write(path, b"[2]").await.unwrap();
        session
            .apply_workspace_changes(&[remove.clone(), upsert.clone()], &sources, "build")
            .await
            .unwrap();
        assert_eq!(session.source(path), Some("[2]"));
        assert_eq!(sources.saved_text(path).as_deref(), Some("[2]"));

        disk.remove_file(path).await.unwrap();
        session
            .apply_workspace_changes(&[upsert, remove], &sources, "build")
            .await
            .unwrap();
        assert_eq!(session.source(path), None);
        assert_eq!(sources.saved_text(path), None);
    }

    #[tokio::test]
    async fn a_folder_refresh_keeps_the_edits_of_its_batch() {
        let a = Utf8Path::new("BP/a.json");
        let b = Utf8Path::new("BP/b.json");
        let disk = Arc::new(MemFs::with_files([
            (a.as_str(), "[0]"),
            (b.as_str(), "[0]"),
        ]));
        let root = Arc::new(WorkspaceSources::default());
        let pipeline = salp_std::BuiltinPipeline::new();
        let (_, mut session) = ProjectBuildHost::start(
            root.filesystem(disk.clone()),
            Arc::new(MemFs::new()),
            &test_config(),
            BuildOptions::default(),
            &pipeline,
        )
        .await
        .unwrap();
        disk.write(a, b"[11]").await.unwrap();
        disk.write(b, b"[22]").await.unwrap();
        let edit = |path: &Utf8Path| BuildChange::EditorOverlay {
            path: path.into(),
            source: "[3]".into(),
        };
        let changes = [
            edit(a),
            BuildChange::Directory("BP".into()),
            edit(b),
            BuildChange::Upsert(b.into()),
            edit(b),
        ];
        let delta = session
            .apply_workspace_changes(&changes, &root, "build")
            .await
            .unwrap();
        assert_eq!(delta.changed, [a, b]);
        for (path, saved) in [(a, "[11]"), (b, "[22]")] {
            assert_eq!(session.source(path), Some("[3]"));
            assert_eq!(root.snapshot(None).source(path), Some(saved));
            assert_eq!(root.snapshot(Some("build")).source(path), Some("[3]"));
            session
                .apply_changes(&[BuildChange::EditorOverlayRemoval(path.into())])
                .await
                .unwrap();
            assert_eq!(session.source(path), Some(saved));
        }
    }

    #[tokio::test]
    async fn a_batch_reads_only_the_last_save_and_keeps_a_later_edit() {
        let disk = ReadTrackingFs::with_files(&[("BP/a.json", "[2]")]);
        let root = WorkspaceSources::default();
        let mut session = ProjectBuildHost::open(
            disk.clone(),
            Arc::new(MemFs::new()),
            &test_config(),
            BuildOptions::default(),
        )
        .await
        .unwrap();
        let path = Utf8Path::new("BP/a.json");
        let save = BuildChange::Upsert(path.into());
        let remove = BuildChange::Remove(path.into());
        let edit = BuildChange::EditorOverlay {
            path: path.into(),
            source: "[3]".into(),
        };
        let _ = disk.take_reads();
        let delta = session
            .apply_workspace_changes(
                &[save.clone(), remove.clone(), save.clone(), edit.clone()],
                &root,
                "build",
            )
            .await
            .unwrap();
        assert_eq!(delta.changed, [path]);
        assert_eq!(disk.take_reads(), [path]);
        assert_eq!(session.saved_source(path).unwrap().text(), Some("[2]"));
        assert_eq!(root.snapshot(Some("build")).source(path), Some("[3]"));
        session
            .apply_workspace_changes(&[edit, save, remove], &root, "build")
            .await
            .unwrap();
        assert!(disk.take_reads().is_empty());
        assert_eq!(session.source(path), None);
        assert_eq!(root.snapshot(Some("build")).source(path), None);
    }

    #[tokio::test]
    async fn removing_writers_reveals_the_previous_writer_then_the_authored_file() {
        let config = salp_project_config::parse_project_config(
            r#"{"name":"writers","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":["generator","json"]}}}"#,
        ).unwrap();
        let source = Arc::new(MemFs::with_files([
            ("BP/item.json", r#"{"value":0}"#),
            (
                "BP/a.gen.js",
                r#"import { Collection } from '@salplabs/build'; const c = new Collection(); c.add("BP/item.json", {value:1}); export default c;"#,
            ),
            (
                "BP/b.gen.js",
                r#"import { Collection } from '@salplabs/build'; const c = new Collection(); c.add("BP/item.json", {value:2}); export default c;"#,
            ),
        ]));
        let output = Arc::new(MemFs::new());
        let pipeline = salp_std::BuiltinPipeline::new();
        let (_, mut session) = ProjectBuildHost::start(
            source.clone(),
            output.clone(),
            &config,
            BuildOptions {
                targets: salp_project_config::TargetPlan::folder("out"),
                ..Default::default()
            },
            &pipeline,
        )
        .await
        .unwrap();
        let target = Utf8Path::new("out/BP/item.json");
        for (writer, before, after) in [("BP/b.gen.js", 2, 1), ("BP/a.gen.js", 1, 0)] {
            let previous = output.read(target).await.unwrap();
            assert!(previous.contains(&(b'0' + before)));
            source.remove_file(writer.into()).await.unwrap();
            session
                .apply_changes(&[BuildChange::Upsert(writer.into())])
                .await
                .unwrap();
            let permit = session
                .prepare_build(&pipeline)
                .await
                .unwrap()
                .into_permit();
            assert_eq!(output.read(target).await.unwrap(), previous);
            assert!(session.built_files().is_none());
            session.commit_build(permit, &pipeline).await.unwrap();
            let published = output.read(target).await.unwrap();
            assert!(published.contains(&(b'0' + after)));
            assert_eq!(
                session.built_files().unwrap()["BP/item.json"].bytes(),
                published
            );
        }
    }

    #[tokio::test]
    async fn an_immediate_build_supersedes_an_outstanding_refresh() {
        let pipeline = salp_std::BuiltinPipeline::new();
        let mut session = ProjectBuildHost::open(
            Arc::new(MemFs::with_files([("BP/a.json", "[1]")])),
            Arc::new(MemFs::new()),
            &test_config(),
            BuildOptions::default(),
        )
        .await
        .unwrap();
        let earlier = session.begin_run();
        session.build(&pipeline).await.unwrap();
        assert!(matches!(
            session.prepare_run(earlier, &pipeline, false).await,
            Err(BuildError::StaleRevision { .. })
        ));
        assert!(session.built_files().is_some());
    }

    #[tokio::test]
    async fn a_permit_names_one_prepare_even_without_an_edit() {
        let pipeline = salp_std::BuiltinPipeline::new();
        let mut session = ProjectBuildHost::open(
            Arc::new(MemFs::with_files([("BP/a.json", "[1]")])),
            Arc::new(MemFs::new()),
            &test_config(),
            BuildOptions::default(),
        )
        .await
        .unwrap();
        let first = session.prepare_build(&pipeline).await.unwrap();
        let second = session.prepare_build(&pipeline).await.unwrap();
        assert!(matches!(
            first.editor_outputs(&mut session, false),
            Err(BuildError::StaleRevision { .. })
        ));
        second.editor_outputs(&mut session, false).unwrap();
        let first = first.into_permit();
        let second = second.into_permit();
        assert_eq!(first.revision, second.revision);
        assert_ne!(first, second);
        assert!(matches!(
            session.commit_build(first, &pipeline).await,
            Err(BuildError::StaleRevision { .. })
        ));
        session.commit_build(second, &pipeline).await.unwrap();
        assert!(session.built_files().is_some());
    }

    #[tokio::test]
    async fn a_permit_from_before_an_edit_does_not_commit() {
        let pipeline = salp_std::BuiltinPipeline::new();
        let mut session = ProjectBuildHost::open(
            Arc::new(MemFs::with_files([("BP/a.json", "[1]")])),
            Arc::new(MemFs::new()),
            &test_config(),
            BuildOptions::default(),
        )
        .await
        .unwrap();
        let old = session
            .prepare_build(&pipeline)
            .await
            .unwrap()
            .into_permit();
        session
            .apply_changes(&[BuildChange::EditorOverlay {
                path: "BP/a.json".into(),
                source: "[2]".into(),
            }])
            .await
            .unwrap();
        let error = session.commit_build(old, &pipeline).await.unwrap_err();
        assert!(matches!(error, BuildError::StaleRevision { .. }), "{error}");

        let new = session
            .prepare_build(&pipeline)
            .await
            .unwrap()
            .into_permit();
        session.commit_build(new, &pipeline).await.unwrap();
        let built = session.built_files().unwrap();
        assert!(built["BP/a.json"].bytes().contains(&b'2'));
    }

    #[tokio::test]
    async fn overlay_then_upsert_clears_the_overlay() {
        let fs = std::sync::Arc::new(MemFs::with_files([(
            "BP/a.json",
            br#"{"disk":true}"#.as_slice(),
        )]));
        let path = Utf8Path::new("BP/a.json");
        let mut session = ProjectBuildHost::open(
            fs.clone(),
            fs.clone(),
            &test_config(),
            BuildOptions::default(),
        )
        .await
        .unwrap();
        session
            .apply_changes(&[
                BuildChange::EditorOverlay {
                    path: path.into(),
                    source: "{\"overlay\":true}".into(),
                },
                BuildChange::Upsert(path.into()),
            ])
            .await
            .unwrap();
        assert_eq!(session.source(path), Some("{\"disk\":true}"));
        assert!(!session.has_overlay(path));
    }
}

#[cfg(test)]
mod transport_tests {
    use super::*;
    use salp_protocol::{ChangeKind, SessionChange};

    #[test]
    fn source_delta_preserves_revision_and_case_sensitive_paths() {
        let delta = salp_protocol::SourceDelta::from(BuildDelta {
            revision: 42,
            changed: vec!["textures/Foo.png".into(), "textures/foo.png".into()],
        });
        assert_eq!(delta.revision, 42);
        assert_eq!(delta.changed, ["textures/Foo.png", "textures/foo.png"]);
    }

    #[test]
    fn overlay_payloads_are_required_but_may_be_empty() {
        for kind in [ChangeKind::Overlay, ChangeKind::BinaryOverlay] {
            assert!(BuildChange::try_from(SessionChange::Entry {
                path: "a".into(),
                kind: Some(kind),
                source: None,
                bytes: None,
            })
            .is_err());
        }
        assert_eq!(
            BuildChange::try_from(SessionChange::Entry {
                path: "a".into(),
                kind: Some(ChangeKind::BinaryOverlay),
                source: None,
                bytes: Some(vec![].into()),
            })
            .unwrap(),
            BuildChange::SharedOverlay {
                path: "a".into(),
                source: Vec::<u8>::new().into()
            }
        );
    }
}
