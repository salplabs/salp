//! Host-facing project session shared by builds, linting, language services,
//! and browser frontends.
//!
//! [`ProjectBuildHost`] drives an inner [`BuildHost`], whose
//! [`crate::queries::SourceCapture`] is the build's one source store: saved
//! and overlay lanes, file states and revision, and the database the build
//! queries read. Language indexes remain owned by language consumers.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use camino::{Utf8Path, Utf8PathBuf};
use salp_cache::ProjectFileState;
use salp_fs::{PathKey, ProjectFs};
use salp_pipeline::BuildPipeline;
use salp_workspace::{ProjectChange as SharedProjectChange, SourceContent, WorkspaceSources};

use crate::build::{BuildHost, OutputCommitPermit};
use crate::{BuildError, BuildOptions, BuildStats, RebuildResult};
use salp_project_config::{BuildMode, ProjectConfig};

/// A pending filesystem-facing mutation for [`ProjectBuildHost::apply_changes`].
///
/// This is intentionally *not* an alias of [`salp_workspace::ProjectChange`]:
/// `ProjectChange::Upsert` already carries the file's immutable contents (the
/// cache-backed session only ever describes state that has been read),
/// while `BuildChange::Upsert` names a path whose bytes the build session
/// still needs to read from `source_fs` (and may not even be UTF-8). Once a
/// changed path's bytes are read, [`ProjectBuildHost`] derives the corresponding
/// workspace `ProjectChange` (disk Upsert/Remove vs editor overlay mutation).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BuildChange {
    Upsert(Utf8PathBuf),
    Remove(Utf8PathBuf),
    Directory(Utf8PathBuf),
    EditorOverlay {
        path: Utf8PathBuf,
        source: String,
    },
    /// An editor overlay whose text another consumer of the root already holds.
    SharedOverlay {
        path: Utf8PathBuf,
        source: salp_revision::Revision,
    },
    BinaryOverlay {
        path: Utf8PathBuf,
        bytes: Vec<u8>,
    },
    EditorOverlayRemoval(Utf8PathBuf),
}

impl BuildChange {
    pub fn path(&self) -> &Utf8Path {
        match self {
            Self::Upsert(path)
            | Self::Remove(path)
            | Self::Directory(path)
            | Self::EditorOverlay { path, .. }
            | Self::SharedOverlay { path, .. }
            | Self::BinaryOverlay { path, .. }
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
                ChangeKind::BinaryOverlay => Self::BinaryOverlay {
                    path: path.into(),
                    bytes: bytes.ok_or("Binary overlay requires bytes")?,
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

/// Host-facing project session.
///
/// Stages source changes for the next build. The inner [`BuildHost`] keeps
/// the source store, discovery, loader prep, permits and output commits.
pub struct ProjectBuildHost {
    inner: BuildHost,
    pending_changes: BTreeSet<PathKey>,
    /// A successful full saved-source read certifies this revision once.
    verified_saved_revision: Option<u64>,
    warning_free: bool,
    /// What [`Self::effective_outputs`] last listed, and for which argument.
    outputs: (bool, salp_source::OutputList),
    /// When the full build being prepared began reading sources; its commit stamps it.
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    stamp_read_started: Option<u128>,
    /// Whether a fresh session's first build may be skipped by metadata. A
    /// skipped build leaves no dependency graph or effective outputs, which
    /// editor sessions serve.
    #[cfg_attr(target_arch = "wasm32", allow(dead_code))]
    reuse_unread: bool,
    /// The partial build being prepared, and when it began reading sources;
    /// its commit records it.
    #[cfg(not(target_arch = "wasm32"))]
    pending_partial: Option<(crate::build::partial::PartialPlan, Option<u128>)>,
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
            pending_changes: BTreeSet::new(),
            verified_saved_revision: None,
            warning_free: false,
            outputs: Default::default(),
            stamp_read_started: None,
            #[cfg(not(target_arch = "wasm32"))]
            pending_partial: None,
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
                pending_changes: BTreeSet::new(),
                verified_saved_revision: None,
                warning_free: stats.warnings.is_empty(),
                outputs: Default::default(),
                stamp_read_started: None,
                #[cfg(not(target_arch = "wasm32"))]
                pending_partial: None,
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
    /// `EditorOverlay` then disk `Upsert` clears the overlay).
    pub async fn apply_changes(
        &mut self,
        changes: &[BuildChange],
    ) -> Result<BuildDelta, BuildError> {
        self.apply_changes_inner(changes, false).await
    }

    /// Refresh saved pack contents even when size and modification time match.
    /// Explicit saved builds cannot rely on filesystem timestamp precision or a
    /// watcher event. Identical contents retain their source and query identity.
    pub async fn refresh_saved_sources(&mut self) -> Result<BuildDelta, BuildError> {
        let delta = self
            .apply_changes_inner(&[BuildChange::Directory(Utf8PathBuf::new())], true)
            .await?;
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

    async fn apply_changes_inner(
        &mut self,
        changes: &[BuildChange],
        reread_sources: bool,
    ) -> Result<BuildDelta, BuildError> {
        self.verified_saved_revision = None;
        enum PathOp {
            Overlay(SourceContent),
            OverlayRemoval,
            Remove,
            DiskUpsert,
        }

        let mut changed = BTreeSet::new();
        let mut ordered: Vec<(Utf8PathBuf, PathOp)> = Vec::new();

        for change in changes {
            match change {
                BuildChange::Directory(path) => {
                    let packs = self.inner.exclusions.ignore().pack_sources();
                    let expanded = if packs.contains(path) || packs.has_root_under(path) {
                        if reread_sources {
                            self.inner.directory_changes_with_fresh_reads(path).await?
                        } else {
                            self.inner.directory_changes(path).await?
                        }
                    } else {
                        // Watchers report a vanished file as a directory too.
                        // Outside the packs only revisit imports we captured.
                        for (file, _) in self
                            .inventory()
                            .range(PathKey::from(path)..)
                            .take_while(|(file, _)| file.starts_with(path))
                        {
                            if self.inner.graph.imported_by(file).next().is_some() {
                                changed.insert(file.clone().into_path_buf());
                            }
                        }
                        Vec::new()
                    };
                    // Keep the directory event even when pack discovery finds no
                    // changed files: script resolution observes npm directories,
                    // missing candidates and deleted trees outside pack roots.
                    if !self
                        .inner
                        .capture()
                        .script_affected_entries(std::slice::from_ref(path))
                        .is_empty()
                    {
                        changed.insert(path.clone());
                    }
                    for entry in expanded {
                        ordered.push((entry.clone(), PathOp::DiskUpsert));
                        changed.insert(entry);
                    }
                }
                BuildChange::EditorOverlay { path, source } => {
                    ordered.push((
                        path.clone(),
                        PathOp::Overlay(SourceContent::from(source.as_str())),
                    ));
                    changed.insert(path.clone());
                }
                BuildChange::SharedOverlay { path, source } => {
                    ordered.push((
                        path.clone(),
                        PathOp::Overlay(SourceContent::Text(source.clone())),
                    ));
                    changed.insert(path.clone());
                }
                BuildChange::BinaryOverlay { path, bytes } => {
                    ordered.push((
                        path.clone(),
                        PathOp::Overlay(SourceContent::from(bytes.clone())),
                    ));
                    changed.insert(path.clone());
                }
                BuildChange::EditorOverlayRemoval(path) => {
                    ordered.push((path.clone(), PathOp::OverlayRemoval));
                    changed.insert(path.clone());
                }
                BuildChange::Remove(path) => {
                    ordered.push((path.clone(), PathOp::Remove));
                    changed.insert(path.clone());
                }
                BuildChange::Upsert(path) => {
                    ordered.push((path.clone(), PathOp::DiskUpsert));
                    changed.insert(path.clone());
                }
            }
        }

        // A save replaces both the disk source and any earlier overlay.
        // Editor changes after it affect only the overlay.
        #[derive(Default)]
        struct Pending {
            disk: Option<PathOp>,
            editor: Option<PathOp>,
        }
        let mut final_ops = BTreeMap::<PathKey, Pending>::new();
        for (path, op) in ordered {
            let pending = final_ops.entry(PathKey::from(path)).or_default();
            match op {
                PathOp::DiskUpsert | PathOp::Remove => {
                    pending.disk = Some(op);
                    pending.editor = None;
                }
                PathOp::OverlayRemoval if pending.disk.is_some() => pending.editor = None,
                PathOp::Overlay(_) | PathOp::OverlayRemoval => pending.editor = Some(op),
            }
        }

        // A case-only rename drops the old saved spelling even if the
        // editor still has an unsaved buffer under that name.
        let observed = final_ops
            .iter()
            .filter(|(_, pending)| matches!(pending.disk, Some(PathOp::DiskUpsert)))
            .map(|(path, _)| path);
        for path in self.inner.respelled_sources(observed).await? {
            changed.insert(path.clone().into_path_buf());
            let pending = final_ops.entry(path.clone()).or_default();
            if pending.editor.is_none()
                && pending.disk.is_none()
                && self.inner.capture.has_overlay(&path)
            {
                pending.editor = self
                    .inner
                    .capture
                    .effective_source(&path)
                    .map(PathOp::Overlay);
            }
            pending.disk = Some(PathOp::Remove);
        }

        let mut workspace_changes = Vec::new();
        let mut disk_states = Vec::new();

        for (path, pending) in final_ops {
            for op in pending.disk.into_iter().chain(pending.editor) {
                let path = path.clone();
                match op {
                    PathOp::Overlay(source) => {
                        workspace_changes.push(SharedProjectChange::EditorOverlay {
                            path: path.into_path_buf(),
                            source,
                        });
                    }
                    PathOp::OverlayRemoval => {
                        workspace_changes.push(SharedProjectChange::EditorOverlayRemoval(
                            path.into_path_buf(),
                        ));
                    }
                    PathOp::Remove => {
                        workspace_changes.push(SharedProjectChange::Remove(path.into_path_buf()));
                    }
                    PathOp::DiskUpsert => {
                        // Disk observation is authoritative over any earlier overlay
                        // in this batch or a retained editor buffer.
                        workspace_changes.push(SharedProjectChange::EditorOverlayRemoval(
                            path.clone().into_path_buf(),
                        ));
                        match self.inner.source_fs.read(&path).await {
                            Ok(bytes) => {
                                let file_state = ProjectFileState {
                                    length: bytes.len() as u64,
                                    fingerprint: salp_cache::fingerprint([&bytes]),
                                    modified_ns: self
                                        .inner
                                        .source_fs
                                        .metadata(&path)
                                        .await
                                        .ok()
                                        .and_then(|meta| meta.modified_ns),
                                };
                                workspace_changes.push(SharedProjectChange::Upsert {
                                    path: path.clone().into_path_buf(),
                                    source: SourceContent::from(bytes),
                                });
                                disk_states.push((path, Some(file_state)));
                            }
                            Err(salp_fs::FsError::NotFound { .. }) => {
                                workspace_changes.push(SharedProjectChange::Remove(
                                    path.clone().into_path_buf(),
                                ));
                                disk_states.push((path, None));
                            }
                            Err(error) => return Err(error.into()),
                        }
                    }
                }
            }
        }
        let sources = &mut self.inner.capture;
        sources.apply_source_changes(workspace_changes);
        for (path, file_state) in disk_states {
            if sources.has_overlay(&path) {
                continue;
            }
            match file_state {
                Some(file_state) => sources.set_file_state(path.into_path_buf(), file_state),
                None => sources.remove_file_state(&path),
            }
        }
        if !changed.is_empty() {
            self.pending_changes
                .extend(changed.iter().map(PathKey::from));
        }
        Ok(BuildDelta {
            changed: changed.into_iter().collect(),
            revision: self.revision(),
        })
    }

    pub fn revision(&self) -> u64 {
        self.inner.capture.revision()
    }

    /// Bind the host session id used by output commit permits.
    pub fn set_output_session_id(&mut self, session_id: impl Into<String>) {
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
                .capture
                .effective_source(path)?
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
    /// overlay lane supplied by the session.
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
        inner.capture.continue_revision(self.revision());
        inner
            .capture
            .apply_source_changes(overlays.into_iter().map(|(path, source)| {
                SharedProjectChange::EditorOverlay {
                    path: path.into_path_buf(),
                    source,
                }
            }));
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
        if self.can_reuse_verified_graph(pipeline) {
            return self
                .publish(pipeline, |permit| async move { Ok(permit) })
                .await;
        }
        self.verified_saved_revision = None;
        // A partial cold build prepares first, so outputs that collide with
        // ones it didn't rebuild are caught before anything is written.
        #[cfg(not(target_arch = "wasm32"))]
        if self.may_build_partially() {
            return self
                .publish(pipeline, |permit| async move { Ok(permit) })
                .await;
        }
        let partial = self.inner.is_warmed() && !self.pending_changes.is_empty();
        let previous_warning_free = self.warning_free;
        self.warning_free = false;
        let stats = if self.inner.is_warmed() && !self.pending_changes.is_empty() {
            let changed = self
                .pending_changes
                .iter()
                .map(|path| path.to_path_buf())
                .collect::<Vec<_>>();
            self.rebuild(&changed, pipeline).await?.stats
        } else {
            #[cfg(not(target_arch = "wasm32"))]
            let started = self.begin_stamped_build(pipeline).await;
            let stats = self.inner.build(pipeline).await?;
            #[cfg(not(target_arch = "wasm32"))]
            if let Some(started) = started {
                crate::build::stamp::record_session(&self.inner, pipeline, &stats, started).await;
            }
            stats
        };
        self.pending_changes.clear();
        self.warning_free = (!partial || previous_warning_free) && stats.warnings.is_empty();
        Ok(stats)
    }

    /// Prepare outputs, run `permit_gate`, then publish.
    ///
    /// Only called from [`Self::build`] with an identity-passthrough gate.
    /// Browser and service hosts use [`Self::prepare_build`] /
    /// [`Self::commit_build`] for the external permit protocol.
    async fn publish<G, Fut>(
        &mut self,
        pipeline: &dyn BuildPipeline,
        permit_gate: G,
    ) -> Result<BuildStats, BuildError>
    where
        G: FnOnce(salp_protocol::CommitPermit) -> Fut,
        Fut: std::future::Future<Output = Result<salp_protocol::CommitPermit, BuildError>>,
    {
        let (stats, permit) = self.prepare_build_checked(pipeline).await?;
        let Some(permit) = permit else {
            return Ok(stats);
        };
        let permit = permit_gate(permit).await?;
        self.commit_build(permit, pipeline).await
    }

    fn can_reuse_verified_graph(&self, pipeline: &dyn BuildPipeline) -> bool {
        self.verified_saved_revision == Some(self.revision())
            && self.pending_changes.is_empty()
            && self.warning_free
            && self.inner.can_reuse_verified_graph(pipeline)
    }

    /// Prepare outputs without publishing. Pair with [`Self::commit_build`].
    ///
    /// Prefer [`Self::build`] at host call sites that publish immediately. This
    /// remains public for the browser permit protocol and service publication.
    pub async fn prepare_build(
        &mut self,
        pipeline: &dyn BuildPipeline,
    ) -> Result<(BuildStats, salp_protocol::CommitPermit), BuildError> {
        let (mut stats, permit) = self.prepare_build_checked(pipeline).await?;
        // A caller asking for a permit commits even a reused build, to
        // re-check ownership without writing anything.
        let permit = match permit {
            Some(permit) => permit,
            None => self.pending_permit(&mut stats)?,
        };
        Ok((stats, permit))
    }

    /// [`Self::prepare_build`] as one `no_cache` build that also writes outputs
    /// whose files are identical. Start it from [`Self::reopen_saved_sources`],
    /// which drops everything earlier builds retained.
    pub async fn prepare_uncached_build(
        &mut self,
        pipeline: &dyn BuildPipeline,
    ) -> Result<(BuildStats, salp_protocol::CommitPermit), BuildError> {
        let no_cache = std::mem::replace(&mut self.inner.options.no_cache, true);
        let prepared = self.prepare_build(pipeline).await;
        // A full build hands its options on to the host that replaces this one.
        self.inner.options.no_cache = no_cache;
        if let (Ok(_), Some(pending)) = (&prepared, &mut self.inner.pending_output) {
            pending.rewrite = true;
        }
        prepared
    }

    /// Reused builds have no writes and need no permit for immediate publication.
    async fn prepare_build_checked(
        &mut self,
        pipeline: &dyn BuildPipeline,
    ) -> Result<(BuildStats, Option<salp_protocol::CommitPermit>), BuildError> {
        #[cfg(not(target_arch = "wasm32"))]
        {
            use crate::build::stamp::StampCheck;
            let check = if self.may_build_partially() {
                self.reuse_unread(pipeline).await?
            } else {
                StampCheck::Full
            };
            self.drop_pending_partial();
            match check {
                StampCheck::Reused(stats) => return Ok((*stats, None)),
                StampCheck::Changed { recorded, changed } => {
                    if let Some(mut stats) =
                        self.prepare_partial(pipeline, recorded, changed).await?
                    {
                        self.pending_changes.clear();
                        self.warning_free = false;
                        self.verified_saved_revision = None;
                        let permit = self.pending_permit(&mut stats)?;
                        return Ok((stats, Some(permit)));
                    }
                }
                StampCheck::Full => {}
            }
        }
        let reuse_verified = self.can_reuse_verified_graph(pipeline);
        let partial =
            reuse_verified || (self.inner.is_warmed() && !self.pending_changes.is_empty());
        let previous_warning_free = self.warning_free;
        self.warning_free = false;
        self.verified_saved_revision = None;
        let mut stats = if reuse_verified {
            self.inner
                .prepare_verified_outputs(self.revision(), pipeline)
                .await?
        } else if self.inner.is_warmed() && !self.pending_changes.is_empty() {
            let changed = self
                .pending_changes
                .iter()
                .map(|path| path.to_path_buf())
                .collect::<Vec<_>>();
            self.inner.prepare_rebuild(&changed, pipeline).await?.stats
        } else {
            #[cfg(not(target_arch = "wasm32"))]
            {
                self.stamp_read_started = self.begin_stamped_build(pipeline).await;
            }
            self.inner.prepare(pipeline).await?
        };
        self.pending_changes.clear();
        self.warning_free = (!partial || previous_warning_free) && stats.warnings.is_empty();
        let permit = self.pending_permit(&mut stats)?;
        Ok((stats, Some(permit)))
    }

    fn pending_permit(
        &mut self,
        stats: &mut BuildStats,
    ) -> Result<salp_protocol::CommitPermit, BuildError> {
        self.inner.ensure_pending_output(stats);
        self.inner.take_pending_output_identity().ok_or_else(|| {
            BuildError::Other("Prepare finished without a pending output commit".into())
        })
    }

    /// Drop a prepare's unpublished outputs (their encoded bytes), for a host
    /// that reads only the prepared graph and never commits, such as
    /// speculative evaluation. A permit for the dropped prepare no longer
    /// commits.
    pub fn discard_prepared_build(&mut self) {
        #[cfg(not(target_arch = "wasm32"))]
        self.drop_pending_partial();
        self.inner.discard_pending_output();
    }

    /// Forget a partial prepare that won't commit. Its graph holds only what
    /// it loaded, so the next build starts over.
    #[cfg(not(target_arch = "wasm32"))]
    fn drop_pending_partial(&mut self) {
        if self.pending_partial.take().is_some() {
            self.inner.mark_cold();
        }
    }

    /// Authorize then publish a pending prepare. `permit` must match the prepare
    /// identity, and stands for the sources as they were then: after an edit,
    /// prepare again.
    ///
    /// Prefer [`Self::build`] when the permit decision can run in-process.
    /// Remains public for browser/service Publication.
    pub async fn commit_build(
        &mut self,
        permit: salp_protocol::CommitPermit,
        pipeline: &dyn BuildPipeline,
    ) -> Result<BuildStats, BuildError> {
        if !self.pending_changes.is_empty() {
            return Err(BuildError::StaleRevision {
                session: permit.session,
                revision: permit.revision,
            });
        }
        let gate = OutputCommitPermit::new(permit, || {
            pipeline
                .registry()
                .check_cancelled()
                .map_err(BuildError::from)
        });
        let mut stats = self.inner.commit_pending_output(&gate).await?;
        self.inner.flush_profiled_cache(&mut stats).await;
        #[cfg(not(target_arch = "wasm32"))]
        if let Some((plan, started)) = self.pending_partial.take() {
            if let Some(started) = started {
                crate::build::partial::record_partial(&self.inner, pipeline, &stats, plan, started)
                    .await;
            }
            // The graph holds only what this build loaded: the next build starts over.
            self.inner.mark_cold();
            self.warning_free = false;
        } else if let Some(started) = self.stamp_read_started.take() {
            crate::build::stamp::record_session(&self.inner, pipeline, &stats, started).await;
        }
        Ok(stats)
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
        if !self.pending_changes.is_empty() {
            return None;
        }
        self.inner.built_files(self.revision()).map(|files| {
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
            && !self.inner.is_warmed()
            && self.pending_changes.is_empty()
            && self.inner.capture.overlays().is_empty()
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
        let started = self.begin_stamped_build(pipeline).await;
        // Confirm modification times while preparing. Preparation reloads
        // ownership, so only transfer observations for the same records.
        let output_fs = self.inner.output_fs.clone();
        let (stats, observed) = futures_util::future::join(
            self.inner.prepare_scoped(pipeline, &plan.scope),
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
            self.inner.discard_pending_output();
            self.inner.mark_cold();
            return Ok(None);
        }
        self.inner.cache.observe_matching(observed);
        self.pending_partial = Some((plan, started));
        Ok(Some(stats))
    }

    /// The sources the last full build read. Those modified within the
    /// timestamp margin before `read_started_ns` are recorded as unverified, so
    /// they count as changed next time. `None` with unsaved edits, or when what
    /// a loader or a script found outside the packs can't be checked again.
    #[cfg(not(target_arch = "wasm32"))]
    pub async fn trusted_sources(
        &self,
        pipeline: &dyn BuildPipeline,
        read_started_ns: u128,
    ) -> Option<crate::TrustedSources> {
        crate::build::stamp::trusted_sources(&self.inner, pipeline, read_started_ns).await
    }

    /// Before a full build: drop the old stamp, which must not describe outputs
    /// a failed build may have changed, and note when reading began.
    #[cfg(not(target_arch = "wasm32"))]
    async fn begin_stamped_build(&self, pipeline: &dyn BuildPipeline) -> Option<u128> {
        if !crate::build::stamp::applies(&self.inner.options, pipeline) {
            return None;
        }
        crate::build::stamp::clear(self.inner.source_fs.as_ref(), &self.inner.options).await;
        Some(crate::build::stamp::now_ns())
    }

    /// Apply build changes and sync the shared workspace owner in one step.
    ///
    /// Disk upserts/removes/directories invalidate retained reads; removals forget
    /// saved entries; overlays are republished under `owner`.
    pub async fn apply_workspace_changes(
        &mut self,
        changes: &[BuildChange],
        sources: &WorkspaceSources,
        owner: &str,
    ) -> Result<BuildDelta, BuildError> {
        if changes.is_empty() {
            return Ok(BuildDelta {
                changed: Vec::new(),
                revision: self.revision(),
            });
        }
        for change in changes {
            match change {
                BuildChange::Upsert(path) | BuildChange::Directory(path) => {
                    sources.invalidate(path)
                }
                // Reading a file that is there again brings it back.
                BuildChange::Remove(path) => sources.forget(path),
                _ => {}
            }
        }
        // An overlay the editor already published for this root shares its
        // allocation (and so its parse) instead of a copy of the wire text.
        let shared = changes
            .iter()
            .map(|change| match change {
                BuildChange::EditorOverlay { path, source } => sources
                    .equal_text(path, source)
                    .map(|source| BuildChange::SharedOverlay {
                        path: path.clone(),
                        source,
                    })
                    .unwrap_or_else(|| change.clone()),
                change => change.clone(),
            })
            .collect::<Vec<_>>();
        let delta = self.apply_changes(&shared).await?;
        let edited = delta.changed.iter().map(|path| {
            let path = PathKey::from(path);
            let overlay = self.inner.capture.overlay(&path);
            (path, overlay)
        });
        sources.update_overlays(owner, edited);
        Ok(delta)
    }

    pub async fn update_config(
        &mut self,
        config: &ProjectConfig,
        pipeline: &dyn BuildPipeline,
    ) -> Result<BuildStats, BuildError> {
        // Stage configuration changes transactionally: on failure restore
        // authored sources while BuildHost restores its prior configuration.
        // Language indexes are owned by language consumers, not build sessions.
        self.verified_saved_revision = None;
        self.warning_free = false;
        let checkpoint = self.inner.capture.checkpoint_sources();
        self.inner.capture.reset_saved_sources();
        match self.inner.update_config(config, pipeline).await {
            Ok(stats) => {
                self.pending_changes.clear();
                self.warning_free = stats.warnings.is_empty();
                Ok(stats)
            }
            Err(error) => {
                self.inner.capture.restore_sources(&checkpoint);
                Err(error)
            }
        }
    }

    /// Switch development/release without reopening the session. Sources,
    /// overlays and the build database stay; the next build or prepare runs
    /// in full against `output_fs`, the new mode's output folder.
    pub async fn set_mode(&mut self, mode: BuildMode, output_fs: Arc<dyn ProjectFs>) {
        if self.inner.options.mode == mode {
            return;
        }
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
        self.inner.set_targets(targets);
        self.inner.set_output_fs(output_fs);
    }

    /// Fail builds with warnings from the next build, or stop failing them.
    pub fn set_strict(&mut self, strict: bool) {
        if self.inner.options.strict != strict {
            self.inner.set_strict(strict);
            self.warning_free = false;
        }
    }

    /// Let the next publication replace these foreign packs.
    pub fn set_overwrite(&mut self, overwrite: Vec<salp_project_config::OverwriteRule>) {
        self.inner.options.overwrite = overwrite;
    }

    pub async fn flush_cache(&mut self) {
        self.inner.flush_cache().await;
    }

    pub fn config(&self) -> &ProjectConfig {
        self.inner.config()
    }

    /// Expand a directory watch event into concrete pack-relative source paths.
    pub async fn directory_changes(&self, path: &Utf8Path) -> Result<Vec<Utf8PathBuf>, BuildError> {
        self.inner.directory_changes(path).await
    }

    pub fn inventory(&self) -> &BTreeMap<PathKey, ProjectFileState> {
        self.inner.capture.file_states().as_map()
    }

    /// Editor overlays owned by this build session.
    pub fn overlays(&self) -> BTreeMap<PathKey, SourceContent> {
        self.inner.capture.overlays()
    }

    /// UTF-8 source text for `path`, preferring overlays over disk.
    pub fn source(&self, path: &Utf8Path) -> Option<&str> {
        self.inner.capture.source_text(path)
    }

    /// The saved contents the session holds for `path`, whatever its overlay.
    pub fn saved_source(&self, path: &Utf8Path) -> Option<SourceContent> {
        self.inner.capture.disk_source(path)
    }

    /// Whether `path` currently has an editor overlay.
    pub fn has_overlay(&self, path: &Utf8Path) -> bool {
        self.inner.capture.has_overlay(path)
    }

    /// Capture the authoritative effective sources for language/search hosts.
    pub fn source_snapshot(&self) -> salp_workspace::SourceSnapshot {
        self.inner.capture.snapshot()
    }

    /// Wire dependency nodes for the retained module graph (unordered).
    pub fn dependency_nodes(&self) -> Vec<salp_protocol::BuildDependencyNode> {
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
                    .imports
                    .iter()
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

    /// Incremental rebuild for a concrete dirty set.
    ///
    /// Prefer staging via [`Self::apply_changes`] then [`Self::build`]. Kept
    /// public for incremental fixtures that inject dirty paths without FS events.
    pub async fn rebuild(
        &mut self,
        changed: &[Utf8PathBuf],
        pipeline: &dyn BuildPipeline,
    ) -> Result<RebuildResult, BuildError> {
        self.verified_saved_revision = None;
        let previous_warning_free = self.warning_free;
        self.warning_free = false;
        let result = self.inner.rebuild(changed, pipeline).await?;
        // A clean incremental slice cannot erase warnings from untouched modules.
        self.warning_free = previous_warning_free && result.stats.warnings.is_empty();
        Ok(result)
    }
}

#[cfg(test)]
mod startup_tests {
    use super::*;
    use camino::Utf8Path;
    use salp_fs::{FsFuture, MemFs};
    use std::sync::Mutex;

    struct ReadTrackingFs {
        inner: MemFs,
        reads: Mutex<Vec<Utf8PathBuf>>,
    }

    impl ReadTrackingFs {
        fn take_reads(&self) -> Vec<Utf8PathBuf> {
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
    async fn verified_unchanged_build_reuses_graph_but_repairs_tampered_outputs() {
        let source = Arc::new(ReadTrackingFs {
            inner: MemFs::with_files([("BP/a.json", r#"{"value":1}"#)]),
            reads: Mutex::new(Vec::new()),
        });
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
        let (prepared, permit) = session.prepare_build(&pipeline).await.unwrap();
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
        let (_, stale_permit) = session.prepare_build(&pipeline).await.unwrap();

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
        let (_, permit) = session.prepare_build(&pipeline).await.unwrap();
        assert!(session.inner.pending_output.is_some());
        session.discard_prepared_build();
        assert!(session.inner.pending_output.is_none());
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
        let source = Arc::new(ReadTrackingFs {
            inner: MemFs::with_files([
                ("BP/a.json", r#"{"value":1}"#),
                ("BP/stale.json", r#"{"stale":true}"#),
            ]),
            reads: Mutex::new(Vec::new()),
        });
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
            .pending_output
            .as_ref()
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
        let (_, permit) = session.prepare_build(&pipeline).await.unwrap();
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
        let (_, permit) = session.prepare_build(&pipeline).await.unwrap();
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
        let (_, permit) = session.prepare_build(&pipeline).await.unwrap(); // full successor
        session.commit_build(permit, &pipeline).await.unwrap();
        assert!(output.read(&a_path).await.is_err());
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
        let (_, old) = session.prepare_build(&pipeline).await.unwrap();
        session
            .apply_changes(&[BuildChange::EditorOverlay {
                path: "BP/a.json".into(),
                source: "[2]".into(),
            }])
            .await
            .unwrap();
        let error = session.commit_build(old, &pipeline).await.unwrap_err();
        assert!(matches!(error, BuildError::StaleRevision { .. }), "{error}");

        let (_, new) = session.prepare_build(&pipeline).await.unwrap();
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
                bytes: Some(vec![]),
            })
            .unwrap(),
            BuildChange::BinaryOverlay {
                path: "a".into(),
                bytes: vec![]
            }
        );
    }
}
