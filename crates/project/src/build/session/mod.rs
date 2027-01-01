//! Incremental development build session and rollback transaction.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::Arc;
use web_time::Instant;

use camino::{Utf8Path, Utf8PathBuf};
use futures_util::stream::{self, StreamExt};
use salp_fs::{PathKey, PathMapExt, PathSetExt, ProjectFs};

use super::transaction::RebuildTransaction;
use crate::cache::BuildCache;
use crate::graph::{ModuleContent, ModuleGraph, ModuleNode};
use crate::output_registry::OutputRegistry;
use salp_project_config::builtins::{BuiltinLoader, BuiltinTransformer};
use salp_project_config::{BuildMode, OutputTargets, ProjectConfig, TargetPlan};

use crate::queries::SourceCapture;

use super::encode::{commit_outputs, OutputCommitPermit};
use super::fingerprint::{metadata_unchanged, source_state_from_bytes};
use super::load::{
    build_with_config_state, insert_loaded, insert_loaded_owned, is_builtin_loader,
    is_builtin_transformer, match_loader, prepare_loaders, prepare_with_config_state,
    process_virtual_inputs, PreparedLoader, VirtualWork,
};
use super::transform::apply_transform_level;
use super::types::{
    BuildError, BuildOptions, BuildPipeline, BuildProfile, BuildStats, PrepareContext,
    RebuildGraphDelta, RebuildResult,
};

/// Whether this API call prepares a transaction or also publishes it.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Publication {
    Prepare,
    Commit,
}

/// Incremental build graph, caches, and output ownership.
///
/// [`SourceCapture`] is the build's source store and the database its
/// queries read; hosts drive it through [`crate::ProjectBuildHost`].
pub(crate) struct BuildHost {
    pub(crate) source_fs: Arc<dyn ProjectFs>,
    pub(crate) output_fs: Arc<dyn ProjectFs>,
    pub(crate) config: ProjectConfig,
    pub(crate) options: BuildOptions,
    /// `options.targets` resolved with this project's pack kinds.
    pub(crate) targets: Arc<OutputTargets>,
    pub(crate) loaders: Vec<PreparedLoader>,
    pub(crate) graph: ModuleGraph,
    pub(crate) pipeline_key: String,
    pub(crate) cache: BuildCache,
    pub(crate) virtual_backups: BTreeMap<PathKey, ModuleNode>,
    /// Virtual output path → every root producer that wrote it on the last
    /// successful load. Last-writer-wins still uses a single `generated_by`,
    /// but incremental rebuilds need the full set so remaining writers are
    /// reloaded when any co-writer changes or is removed.
    pub(crate) virtual_writers: BTreeMap<PathKey, BTreeSet<PathKey>>,
    /// Incremental emit ownership + pack membership for dirty rebuilds.
    pub(crate) output_registry: OutputRegistry,
    pub(crate) finalizer_runs: BTreeMap<(usize, String), Arc<finalizers::FinalizerRun>>,
    /// The latest bytes of every output, by logical path; complete after a full build.
    pub(crate) built: BuiltOutputs,
    /// False until the first successful full build (`start` / `build`).
    /// IDE hosts open cold so the UI can paint before pack discovery.
    pub(crate) warmed: bool,
    /// Host session identity threaded into [`OutputCommitPermit`].
    pub(crate) output_session_id: String,
    /// Prepared publication transaction, shared by direct and explicit commit APIs.
    pub(crate) pending_output: Option<super::encode::PendingOutputCommit>,
    /// The source store and the long-lived database of the build queries.
    pub(crate) capture: SourceCapture,
    /// Source exclusions loaded with `config`; incremental admission
    /// must match full discovery.
    pub(crate) exclusions: salp_workspace::SourceExclusions,
    /// True after a failed rebuild rolled back `capture`, so the next rebuild
    /// re-hydrates synthetic `affected_entries` from disk.
    pub(crate) rolled_back_sources: bool,
}

/// Stat/read calls a directory rescan or rebuild hydration keeps in flight.
const SCAN_CONCURRENCY: usize = 16;

mod emit;
pub(crate) use emit::validate_pack_ownership;
mod evaluate;
pub(crate) mod finalizers;
mod rebuild;

impl BuildHost {
    /// Bind FS + config without discovering packs or running the pipeline.
    ///
    /// Used by IDE hosts so project open returns before the first full build.
    /// Call [`Self::build`] (or [`BuildHost::start`]) before relying on
    /// inventory/graph; overlay-only mutations are buffered until then.
    pub async fn open(
        source_fs: Arc<dyn ProjectFs>,
        output_fs: Arc<dyn ProjectFs>,
        config: &ProjectConfig,
        options: BuildOptions,
    ) -> Result<Self, BuildError> {
        // The first full build loads persistent caches before replacing this
        // cold host. Reading them here would duplicate I/O on project open.
        let cache = BuildCache::empty(options.mode);
        // `.gitignore` loads with the first full build, which replaces this host.
        let exclusions = salp_workspace::SourceExclusions::from_config(Some(config));
        // Pack kinds come from manifests the first full build reads.
        let targets = Arc::new(
            options
                .targets
                .resolve(config, |_| None)
                .for_output(output_fs.as_ref())
                .await?,
        );
        Ok(Self {
            source_fs,
            output_fs,
            config: config.clone(),
            options,
            targets,
            // The first full build knows what the extensions' loaders read.
            loaders: Vec::new(),
            graph: ModuleGraph::default(),
            pipeline_key: String::new(),
            cache,
            virtual_backups: BTreeMap::new(),
            virtual_writers: BTreeMap::new(),
            output_registry: OutputRegistry::default(),
            finalizer_runs: BTreeMap::new(),
            built: BuiltOutputs::default(),
            warmed: false,
            output_session_id: "local".into(),
            pending_output: None,
            capture: SourceCapture::new(),
            exclusions,
            rolled_back_sources: false,
        })
    }

    pub(crate) fn capture(&self) -> &SourceCapture {
        &self.capture
    }

    /// Bind the host session id used by output commit permits.
    pub fn set_output_session_id(&mut self, session_id: impl Into<String>) {
        self.output_session_id = session_id.into();
    }

    /// Follow the imports of scripts without writing their bundles, unless a
    /// hook of the project could read them. Full rebuilds keep this too.
    pub fn skip_script_output(&mut self, pipeline: &dyn BuildPipeline) {
        let registry = pipeline.registry();
        let mut finalizers = self.config.salp.build.finalizers.iter().flatten();
        // Files can hand any script to a transformer of the project (bundled
        // ones read none). The built-in `packContents` reads names alone.
        if !registry.has_project_global_hooks()
            && !registry.has_project_transformers()
            && finalizers.all(|finalizer| {
                finalizer.name == finalizers::PACK_CONTENTS
                    && registry.is_builtin_finalizer(&finalizer.name)
            })
        {
            self.capture.skip_script_output();
        }
    }

    pub fn output_session_id(&self) -> &str {
        &self.output_session_id
    }

    /// Perform the initial full build and retain its graph for watch rebuilds.
    ///
    /// Discovered sources and their file states are written into the store.
    pub async fn start(
        source_fs: Arc<dyn ProjectFs>,
        output_fs: Arc<dyn ProjectFs>,
        config: &ProjectConfig,
        options: BuildOptions,
        pipeline: &dyn BuildPipeline,
    ) -> Result<(BuildStats, Self), BuildError> {
        let mut capture = SourceCapture::new();
        let (stats, mut session) = build_with_config_state(
            source_fs,
            output_fs,
            config,
            options,
            pipeline,
            &mut capture,
            "local".into(),
        )
        .await?;
        session.warmed = true;
        session.capture = capture;
        Ok((stats, session))
    }

    pub(crate) fn is_warmed(&self) -> bool {
        self.warmed
    }

    /// Only graph-pure builtins may reuse evaluation after a complete fresh read.
    /// Script preparation and plugin hooks can observe inputs outside the packs.
    pub(crate) fn can_reuse_verified_graph(&self, pipeline: &dyn BuildPipeline) -> bool {
        self.is_published(pipeline) && self.graph_is_pure(pipeline)
    }

    /// Whether a complete build with `pipeline` is what the outputs hold.
    pub(crate) fn is_published(&self, pipeline: &dyn BuildPipeline) -> bool {
        self.warmed
            && !self.options.no_cache
            && self.pending_output.is_none()
            && self.pipeline_key == pipeline.registry().cache_key()
    }

    /// Whether every output depends only on what the graph records: builtin
    /// query-owned loaders and transformers and the builtin encoder, with no
    /// project-global hooks.
    pub(crate) fn graph_is_pure(&self, pipeline: &dyn BuildPipeline) -> bool {
        self.all_nodes_pure(pipeline, false)
    }

    /// [`Self::graph_is_pure`], or it has scripts or debug messages too.
    /// Bundles also read what [`super::outside`] records. The others read only
    /// their own file.
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn graph_is_recorded(&self, pipeline: &dyn BuildPipeline) -> bool {
        self.all_nodes_pure(pipeline, true)
    }

    fn all_nodes_pure(&self, pipeline: &dyn BuildPipeline, or_recorded: bool) -> bool {
        let registry = pipeline.registry();
        let loads = |loader: BuiltinLoader| {
            loader.capabilities().query_owned
                || or_recorded
                    && matches!(
                        loader,
                        BuiltinLoader::Script | BuiltinLoader::UnbundledScript
                    )
        };
        let transforms = |transformer: BuiltinTransformer| {
            transformer.query_owned() || or_recorded && transformer == BuiltinTransformer::Debug
        };
        !registry.has_project_global_hooks()
            && self.graph.nodes().all(|node| {
                // A bundled file from outside the packs is no output itself.
                if node.finalized_by.is_some() || or_recorded && node.dependency_only {
                    return true;
                }
                registry.builtin_loader(&node.loader).is_some_and(loads)
                    && registry.uses_builtin_encoder(&node.loader)
                    && node.transformers.iter().all(|transformer| {
                        registry
                            .builtin_transformer(&transformer.name)
                            .is_some_and(transforms)
                    })
            })
    }

    pub(crate) async fn prepare_verified_outputs(
        &mut self,
        revision: u64,
        pipeline: &dyn BuildPipeline,
    ) -> Result<BuildStats, BuildError> {
        pipeline.registry().check_cancelled()?;
        let dirty = self.graph.live_ids().collect();
        let mut stats = self
            .prepare_dirty(
                emit::OutputChanges {
                    dirty: &dirty,
                    changed_resolved: &BTreeSet::new(),
                    warnings: Vec::new(),
                },
                revision,
                pipeline,
            )
            .await?;
        stats.input_revision = revision;
        Ok(stats)
    }

    pub fn config(&self) -> &ProjectConfig {
        &self.config
    }
    pub fn graph(&self) -> &ModuleGraph {
        &self.graph
    }

    pub async fn build(&mut self, pipeline: &dyn BuildPipeline) -> Result<BuildStats, BuildError> {
        self.full_rebuild(pipeline, Publication::Commit, None).await
    }

    /// The latest bytes of every output by logical path, when the session has
    /// built the whole project since it opened. `revision` is the session's input revision: files built from an older
    /// one miss later edits.
    pub(crate) fn built_files(
        &self,
        revision: u64,
    ) -> Option<&BTreeMap<PathKey, salp_fs::SharedSource>> {
        let current =
            self.built.complete && self.built.revision == revision && self.pending_output.is_none();
        // Every output the project builds, also ones no destination took.
        (current && self.output_registry.all_outputs_in(&self.built.files))
            .then_some(&self.built.files)
    }

    /// Forget that the graph is complete, after a partial build loaded only part of it.
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn mark_cold(&mut self) {
        self.warmed = false;
    }

    /// Prepare a cold build of only `scope`'s sources; see [`crate::build::partial`].
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) async fn prepare_scoped(
        &mut self,
        pipeline: &dyn BuildPipeline,
        scope: &crate::build::partial::ColdScope,
    ) -> Result<BuildStats, BuildError> {
        self.full_rebuild(pipeline, Publication::Prepare, Some(scope))
            .await
    }

    pub async fn prepare(
        &mut self,
        pipeline: &dyn BuildPipeline,
    ) -> Result<BuildStats, BuildError> {
        self.full_rebuild(pipeline, Publication::Prepare, None)
            .await
    }

    pub async fn update_config(
        &mut self,
        config: &ProjectConfig,
        pipeline: &dyn BuildPipeline,
    ) -> Result<BuildStats, BuildError> {
        let previous = self.config.clone();
        self.config = config.clone();
        match self.full_rebuild(pipeline, Publication::Commit, None).await {
            Ok(stats) => Ok(stats),
            Err(error) => {
                self.config = previous;
                Err(error)
            }
        }
    }

    /// Destinations of the last full build.
    pub fn targets(&self) -> &Arc<OutputTargets> {
        &self.targets
    }

    /// Publish to other destinations from the next build, which takes the full
    /// path so every output reaches them and their stale outputs are pruned.
    pub fn set_targets(&mut self, targets: TargetPlan) {
        self.options.targets = targets;
        self.discard_pending_output();
        self.warmed = false;
    }

    /// Fail builds with warnings, or stop failing them, from the next build,
    /// which takes the full path so every warning is counted again.
    pub fn set_strict(&mut self, strict: bool) {
        if self.options.strict != strict {
            self.options.strict = strict;
            self.discard_pending_output();
            self.warmed = false;
        }
    }

    /// Publish through `output_fs` from the next build, after targets in other
    /// folders were chosen; what was written to the old folders no longer counts.
    pub(crate) fn set_output_fs(&mut self, output_fs: Arc<dyn ProjectFs>) {
        if self.options.memory_outputs.is_some() {
            self.options.memory_outputs = Some(Arc::default());
        }
        self.output_fs = output_fs;
        self.discard_pending_output();
        self.warmed = false;
    }

    /// Switch the compile mode in place. The source store and build database
    /// stay; the graph and output cache belong to the mode, so the next build
    /// takes the full path and loads the new mode's.
    pub async fn set_mode(&mut self, mode: BuildMode, output_fs: Arc<dyn ProjectFs>) {
        // The next full build loads the new mode's cache; keep the old one's edits.
        self.flush_cache().await;
        self.cache = self.cache.reopened(mode);
        self.options.mode = mode;
        // Built packs belong to the old mode's compilation.
        self.built = BuiltOutputs::default();
        // Writes recorded for the old folder must not skip the new one's.
        if self.options.memory_outputs.is_some() {
            self.options.memory_outputs = Some(Arc::default());
        }
        self.output_fs = output_fs;
        // Unpublished outputs belong to the old folder; their permit no longer commits.
        self.discard_pending_output();
        self.warmed = false;
    }

    /// Persist deferred build-cache mutations to the project filesystem.
    ///
    /// Incremental rebuilds update the in-memory cache without writing the
    /// manifest; watch loops and WASM hosts should call this after a quiet
    /// rebuild batch.
    pub async fn flush_cache(&mut self) {
        // Persist output ownership even when result reuse is disabled.
        self.cache.save(self.source_fs.as_ref()).await;
    }

    pub(crate) async fn flush_profiled_cache(&mut self, stats: &mut BuildStats) {
        let started = Instant::now();
        self.flush_cache().await;
        if let Some(profile) = &mut stats.profile {
            profile.cache_save_ms = started.elapsed().as_millis();
        }
    }

    /// Rebuild a changed pack-file subgraph. Changes with dynamic graph
    /// effects (custom loaders, generators, or dependency omission)
    /// deliberately take the correctness-first full path.
    pub async fn rebuild(
        &mut self,
        changed: &[Utf8PathBuf],
        pipeline: &dyn BuildPipeline,
    ) -> Result<RebuildResult, BuildError> {
        self.rebuild_with_publication(changed, pipeline, Publication::Commit)
            .await
    }

    pub(crate) async fn prepare_rebuild(
        &mut self,
        changed: &[Utf8PathBuf],
        pipeline: &dyn BuildPipeline,
    ) -> Result<RebuildResult, BuildError> {
        self.rebuild_with_publication(changed, pipeline, Publication::Prepare)
            .await
    }

    async fn rebuild_with_publication(
        &mut self,
        changed: &[Utf8PathBuf],
        pipeline: &dyn BuildPipeline,
        publication: Publication,
    ) -> Result<RebuildResult, BuildError> {
        // Incremental rebuilds mutate the retained graph and the store's
        // saved sources and file states in several fallible phases. Snapshot only
        // touched paths so a failed rebuild cannot leave a partially-applied
        // session. The persistent cache is an optimisation-only side effect and
        // is deliberately excluded: a cache entry from a failed attempt is still
        // keyed by the exact content it contains.
        pipeline.registry().check_cancelled()?;
        // Before a first build succeeded, and after settings changed, there is no
        // graph to rebuild: only the changed files would be built.
        if !self.warmed {
            let stats = self.full_rebuild(pipeline, publication, None).await?;
            return Ok(RebuildResult {
                stats,
                delta: RebuildGraphDelta::default(),
            });
        }
        let mut txn = RebuildTransaction::default();
        self.graph.begin_rebuild();
        let script_checkpoint = self.capture.script_checkpoint();
        let previous_pending = self.pending_output.clone();
        let previous_finalizers = self.finalizer_runs.clone();
        let result = async {
            let mut result = self
                .rebuild_inner(changed, pipeline, &mut txn, publication)
                .await?;
            if result.delta.incremental {
                // The transaction carries the completed revision, warnings and profile
                // even when a caller retains it before requesting publication.
                self.ensure_pending_output(&mut result.stats);
                if publication == Publication::Commit {
                    result.stats = self.publish_prepared(pipeline).await?;
                }
            }
            Ok(result)
        }
        .await;
        match &result {
            Ok(_) => {
                self.rolled_back_sources = false;
                self.graph.finish_rebuild(false);
                // Paths no module refers to any more, such as renamed files,
                // free their ids for later ones.
                let registry = &self.output_registry;
                self.graph.reclaim(|id| registry.holds(id));
            }
            Err(_) => {
                self.rolled_back_sources = true;
                self.pending_output = previous_pending;
                self.finalizer_runs = previous_finalizers;
                txn.rollback(self);
                self.capture.rollback_scripts(script_checkpoint);
            }
        }
        result
    }

    async fn full_rebuild(
        &mut self,
        pipeline: &dyn BuildPipeline,
        publication: Publication,
        scope: Option<&crate::build::partial::ColdScope>,
    ) -> Result<BuildStats, BuildError> {
        let mut capture = std::mem::take(&mut self.capture);
        let script_checkpoint = capture.script_checkpoint();
        capture.clear_script_ownership();
        let prepared = prepare_with_config_state(
            self.source_fs.clone(),
            self.output_fs.clone(),
            &self.config,
            self.options.clone(),
            pipeline,
            &mut capture,
            self.output_session_id.clone(),
            &self.cache,
            scope,
        )
        .await;
        let (mut stats, mut replacement) = match prepared {
            Ok(value) => value,
            Err(error) => {
                capture.rollback_scripts(script_checkpoint);
                self.capture = capture;
                return Err(error);
            }
        };
        // A full build already computes removals from the published cache.
        // An abandoned prepare never acquired ownership of its write paths.
        if publication == Publication::Commit {
            match replacement.publish_prepared(pipeline).await {
                Ok(committed) => stats = committed,
                Err(error) => {
                    capture.rollback_scripts(script_checkpoint);
                    self.capture = capture;
                    return Err(error);
                }
            }
            replacement.flush_profiled_cache(&mut stats).await;
        }
        replacement.capture = capture;
        *self = replacement;
        Ok(stats)
    }

    fn is_pack_path(&self, path: &Utf8Path) -> bool {
        self.exclusions.ignore().is_pack_source_path(path)
    }

    pub async fn directory_changes(
        &self,
        directory: &Utf8Path,
    ) -> Result<Vec<Utf8PathBuf>, BuildError> {
        self.scan_directory_changes(directory, true).await
    }

    pub(crate) async fn directory_changes_with_fresh_reads(
        &self,
        directory: &Utf8Path,
    ) -> Result<Vec<Utf8PathBuf>, BuildError> {
        self.scan_directory_changes(directory, false).await
    }

    async fn scan_directory_changes(
        &self,
        directory: &Utf8Path,
        trust_metadata: bool,
    ) -> Result<Vec<Utf8PathBuf>, BuildError> {
        let pruned = self.exclusions.ignore().prune_rules();
        if salp_fs::is_pruned_directory(directory, &pruned) {
            return Ok(Vec::new());
        }
        let paths = self
            .source_fs
            .walk_files_with_identity(directory, &pruned)
            .await?
            .files
            .into_iter()
            .filter(|file| !self.exclusions.contains_file(file))
            .map(|file| file.path)
            .collect::<Vec<_>>();
        let current_paths: BTreeSet<PathKey> = paths.iter().map(PathKey::from).collect();
        let mut changed = BTreeSet::new();
        let state = &self.capture;

        for path in state.file_states().as_map().keys() {
            if path.starts_with(directory)
                && !current_paths.contains(path)
                && !state.has_overlay(path)
            {
                changed.insert(path.clone());
            }
        }

        let mut disk_paths = Vec::new();
        for path in paths {
            if !self.is_pack_path(&path) {
                continue;
            }
            if let Some(overlay) = state.overlay_source(&path) {
                let new_state = super::fingerprint::source_state_from_source(&overlay, None);
                if state.file_states().get(&path) != Some(&new_state) {
                    changed.insert(PathKey::from(path));
                }
                continue;
            }
            disk_paths.push(path);
        }
        // Each check is a stat and maybe a read; browser handles pay a round
        // trip per call, so keep a bounded window of them in flight.
        let mut checks = stream::iter(disk_paths)
            .map(|path| async move {
                let meta = self.source_fs.metadata(&path).await?;
                let previous = state.file_states().get(&path);
                if trust_metadata
                    && previous
                        .is_some_and(|old| metadata_unchanged(old, meta.len, meta.modified_ns))
                {
                    return Ok(None);
                }
                let bytes = self.source_fs.read(&path).await?;
                // A forced saved refresh must bypass both the read shortcut and
                // fingerprint reuse: distinct bytes can share size and timestamp.
                let fingerprint_state = if trust_metadata { previous } else { None };
                let new_state =
                    source_state_from_bytes(&bytes, meta.modified_ns, fingerprint_state);
                Ok::<_, BuildError>((previous != Some(&new_state)).then_some(path))
            })
            .buffer_unordered(SCAN_CONCURRENCY);
        while let Some(path) = checks.next().await {
            if let Some(path) = path? {
                changed.insert(PathKey::from(path));
            }
        }

        Ok(changed.into_iter().map(PathKey::into_path_buf).collect())
    }

    /// Names of files that are now spelled in another case. A disk that ignores
    /// case still opens them, though each file has one name. `changed` are the
    /// paths that opened; only one the session doesn't know yet can be the new
    /// or the old name of another.
    pub(crate) async fn respelled_sources<'a>(
        &'a self,
        changed: impl Iterator<Item = &'a PathKey> + Clone,
    ) -> Result<BTreeSet<PathKey>, BuildError> {
        let known = self.capture.file_states().as_map();
        let added = changed
            .clone()
            .filter(|path| !known.contains_key(*path))
            .map(|path| salp_fs::caseless(path))
            .collect::<BTreeSet<_>>();
        if added.is_empty() {
            return Ok(BTreeSet::new());
        }
        let mut spellings = BTreeMap::<String, BTreeSet<&PathKey>>::new();
        for path in known.keys().chain(changed) {
            if added.contains(&salp_fs::caseless(path)) {
                let name = path.as_str().to_lowercase();
                spellings.entry(name).or_default().insert(path);
            }
        }
        let mut gone = BTreeSet::new();
        for paths in spellings.into_values().filter(|paths| paths.len() > 1) {
            let mut others = Vec::new();
            for &path in &paths {
                if !self.is_spelled(path).await? {
                    others.push(path.clone());
                }
            }
            // On other disks each spelling is a file of its own.
            if others.len() < paths.len() {
                gone.extend(others);
            }
        }
        Ok(gone)
    }

    /// Whether the disk lists `path` in exactly this spelling.
    async fn is_spelled(&self, path: &Utf8Path) -> Result<bool, BuildError> {
        let mut directory = Utf8PathBuf::new();
        for name in path.components() {
            let entries = match self.source_fs.read_dir(&directory).await {
                Ok(entries) => entries,
                Err(salp_fs::FsError::NotFound { .. }) => return Ok(false),
                Err(error) => return Err(error.into()),
            };
            if !entries.iter().any(|entry| entry.name == name.as_str()) {
                return Ok(false);
            }
            directory.push(name);
        }
        Ok(true)
    }

    /// Observe changed pack paths into the source store before
    /// an incremental rebuild captures its input snapshot. Prior disk contents
    /// and inventory are recorded on `txn` so [`RebuildTransaction::rollback`]
    /// can restore them if the rebuild fails after hydration.
    async fn hydrate_rebuild_sources(
        &mut self,
        changed: &BTreeSet<PathKey>,
        txn: &mut RebuildTransaction,
    ) -> Result<(), BuildError> {
        let mut changes = Vec::new();
        let mut inventory_updates = BTreeMap::new();
        let disk = changed
            .iter()
            .filter(|path| !self.capture.has_overlay(path))
            .collect::<Vec<_>>();
        let source_fs = &self.source_fs;
        let mut reads = stream::iter(disk.iter().copied())
            .map(|path| async move {
                match source_fs.metadata(path).await {
                    Ok(meta) => Ok((meta, source_fs.read(path).await)),
                    Err(error) => Err(error),
                }
            })
            .buffered(SCAN_CONCURRENCY)
            .collect::<Vec<_>>()
            .await;
        let respelled = self
            .respelled_sources(
                disk.iter()
                    .zip(&reads)
                    .filter(|(_, read)| read.is_ok())
                    .map(|(path, _)| *path),
            )
            .await?;
        for (path, read) in disk.into_iter().zip(&mut reads) {
            if respelled.contains(path) {
                *read = Err(salp_fs::FsError::NotFound {
                    path: path.clone().into_path_buf(),
                });
            }
        }
        let mut reads = reads.into_iter();
        for path in changed {
            if self.capture.has_overlay(path) {
                inventory_updates.insert(path.clone(), Some(None));
                continue;
            }
            match reads.next().expect("one read per disk path") {
                Ok((meta, bytes)) => {
                    let source = salp_workspace::SourceContent::from(bytes?);
                    changes.push(salp_workspace::ProjectChange::Upsert {
                        path: path.clone().into_path_buf(),
                        source,
                    });
                    inventory_updates.insert(path.clone(), Some(meta.modified_ns));
                }
                Err(salp_fs::FsError::NotFound { .. }) => {
                    if self.capture.disk_source(path).is_some() {
                        changes.push(salp_workspace::ProjectChange::Remove(
                            path.clone().into_path_buf(),
                        ));
                    }
                    inventory_updates.insert(path.clone(), None);
                }
                Err(error) => return Err(error.into()),
            }
        }
        if !changes.is_empty() {
            txn.apply_sources(&mut self.capture, changes);
        }
        for (path, metadata) in inventory_updates {
            match metadata {
                Some(modified_ns) => {
                    // The source owner has already hashed the effective bytes.
                    // Reusing an older hash based on size/mtime here can mask
                    // changed contents on filesystems with coarse timestamps.
                    let mut file_state = self
                        .capture
                        .file_states()
                        .get(&path)
                        .expect("hydrated sources must have inventory entries")
                        .clone();
                    file_state.modified_ns = modified_ns;
                    txn.set_file_state(&mut self.capture, path.into_path_buf(), Some(file_state));
                }
                None => txn.set_file_state(&mut self.capture, path.into_path_buf(), None),
            }
        }
        Ok(())
    }

    fn generated_children(&self, generator: &Utf8Path) -> Vec<Utf8PathBuf> {
        self.graph
            .generated_children(generator)
            .map(PathKey::into_path_buf)
            .collect()
    }

    /// When any root that wrote a virtual path changes, reload every remaining
    /// co-writer so last-writer-wins is recomputed among survivors.
    fn expand_virtual_cowriters(&self, changed: &mut BTreeSet<PathKey>) {
        let mut seen = changed.clone();
        let mut queue = changed.iter().cloned().collect::<VecDeque<_>>();
        while let Some(path) = queue.pop_front() {
            for writers in self.virtual_writers.values() {
                if !writers.contains(&path) {
                    continue;
                }
                for writer in writers {
                    if seen.insert(writer.clone()) {
                        queue.push_back(writer.clone());
                    }
                }
            }
        }
        *changed = seen;
    }

    fn remove_generated_children(&mut self, generator: &Utf8Path, txn: &mut RebuildTransaction) {
        let written = self
            .virtual_writers
            .iter()
            .filter(|(_, writers)| writers.contains_path(generator))
            .map(|(path, _)| path.clone())
            .collect::<Vec<_>>();
        for path in &written {
            let mut entries = RebuildTransaction::writers(Some(txn), &mut self.virtual_writers);
            if let Some(writers) = entries.get_mut(path) {
                writers.remove_path(generator);
                if writers.is_empty() {
                    entries.remove(path);
                }
            }
        }
        for child in self.generated_children(generator) {
            self.graph.remove(&child);
            let has_writers = self
                .virtual_writers
                .get_path(&child)
                .is_some_and(|writers| !writers.is_empty());
            if !has_writers {
                if let Some(original) =
                    RebuildTransaction::backups(Some(txn), &mut self.virtual_backups).remove(&child)
                {
                    self.graph.insert(original);
                }
            }
        }
    }

    fn requires_full_rebuild(
        &self,
        changed: &BTreeSet<PathKey>,
        pipeline: &dyn BuildPipeline,
    ) -> bool {
        pipeline.registry().has_project_global_hooks()
            && changed.iter().any(|path| {
                self.graph.get(path).is_some_and(|node| {
                    node.loader != "passthrough"
                        && !is_builtin_loader(&node.loader, pipeline.registry())
                })
            })
    }
}
/// Every output's latest bytes by logical path, as a build session keeps them.
#[derive(Debug, Clone, Default)]
pub(crate) struct BuiltOutputs {
    pub(crate) files: BTreeMap<PathKey, salp_fs::SharedSource>,
    /// Set by a full build; partial and reused builds leave gaps.
    pub(crate) complete: bool,
    /// The input revision the last committed build read.
    pub(crate) revision: u64,
}

#[cfg(test)]
mod pending_and_hydrate_tests {
    use super::emit::OutputChanges;
    use super::*;
    use salp_fs::MemFs;
    use std::sync::Arc;

    #[tokio::test]
    async fn pack_rules_follow_config_changes_and_rollback() {
        let config = |root: &str, compiler: &str| {
            salp_project_config::parse_project_config(&format!(
                r#"{{"name":"test","packs":{{"behaviorPack":"{root}"}},"compiler":{compiler},"salp":{{"build":{{"loaders":["json"]}}}}}}"#
            )).unwrap()
        };
        let source = Arc::new(MemFs::with_files([
            (".gitignore", "scratch/"),
            ("new/a.json", "{}"),
            ("broken/a.json", "{{"),
        ]));
        let mut host = BuildHost::open(
            source,
            Arc::new(MemFs::new()),
            &config("old", "null"),
            BuildOptions::default(),
        )
        .await
        .unwrap();
        assert!(host.is_pack_path("old/builds/a.json".into()));

        let pipeline = salp_std::BuiltinPipeline::new();
        host.update_config(&config("new/", "{}"), &pipeline)
            .await
            .unwrap();
        let check = |host: &BuildHost| {
            assert!(host.is_pack_path("new/./a.json".into()));
            for path in [
                "old/a.json",
                "newer/a.json",
                "new/builds/a.json",
                "new/scratch/a.json",
                "new/node_modules/a.json",
                "new/._a.json",
            ] {
                assert!(!host.is_pack_path(path.into()), "{path}");
            }
        };
        check(&host);
        assert!(host
            .update_config(&config("broken", "null"), &pipeline)
            .await
            .is_err());
        check(&host);
    }

    #[tokio::test]
    async fn stale_permit_leaves_pending_output_retryable() {
        let fs = Arc::new(MemFs::new());
        let mut session = BuildHost {
            source_fs: fs.clone(),
            output_fs: fs.clone(),
            config: salp_project_config::parse_project_config(
                r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}}"#,
            )
            .unwrap(),
            options: BuildOptions {
                no_cache: true,
                ..BuildOptions::default()
            },
            targets: Arc::default(),
            loaders: Vec::new(),
            graph: ModuleGraph::default(),
            pipeline_key: String::new(),
            cache: BuildCache::empty(salp_project_config::BuildMode::Debug),
            virtual_backups: BTreeMap::new(),
            virtual_writers: BTreeMap::new(),
            output_registry: OutputRegistry::default(),
            finalizer_runs: BTreeMap::new(),
            built: BuiltOutputs::default(),
            warmed: true,
            output_session_id: "s1".into(),
            pending_output: Some(super::super::encode::PendingOutputCommit {
                stats: BuildStats {
                    input_revision: 2,
                    ..BuildStats::default()
                },
                writes: vec![("out/a.json".into(), b"new".to_vec().into())],
                rewrite: false,
                clones: BTreeMap::new(),
                built: BTreeMap::new(),
                complete: false,
                current_outputs: BTreeSet::from(["out/a.json".into()]),
                removals: BTreeSet::new(),
                records: Vec::new(),
                input_revision: 2,
                session: "s1".into(),
            }),
            capture: SourceCapture::new(),
            exclusions: Default::default(),
            rolled_back_sources: false,
        };
        let bad = OutputCommitPermit::for_revision("s1", 1, || Ok(()));
        let err = session.commit_pending_output(&bad).await.unwrap_err();
        assert!(matches!(err, BuildError::StaleRevision { revision: 1, .. }));
        assert_eq!(session.pending_output.as_ref().unwrap().input_revision, 2);
    }

    #[tokio::test]
    async fn cancelled_permit_leaves_pending_output_retryable() {
        let fs = Arc::new(MemFs::new());
        let mut session = BuildHost {
            source_fs: fs.clone(),
            output_fs: fs.clone(),
            config: salp_project_config::parse_project_config(
                r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}}"#,
            )
            .unwrap(),
            options: BuildOptions {
                no_cache: true,
                ..BuildOptions::default()
            },
            targets: Arc::default(),
            loaders: Vec::new(),
            graph: ModuleGraph::default(),
            pipeline_key: String::new(),
            cache: BuildCache::empty(salp_project_config::BuildMode::Debug),
            virtual_backups: BTreeMap::new(),
            virtual_writers: BTreeMap::new(),
            output_registry: OutputRegistry::default(),
            finalizer_runs: BTreeMap::new(),
            built: BuiltOutputs::default(),
            warmed: true,
            output_session_id: "s1".into(),
            pending_output: Some(super::super::encode::PendingOutputCommit {
                stats: BuildStats {
                    input_revision: 2,
                    ..BuildStats::default()
                },
                writes: vec![("out/a.json".into(), b"new".to_vec().into())],
                rewrite: false,
                clones: BTreeMap::new(),
                built: BTreeMap::new(),
                complete: false,
                current_outputs: BTreeSet::from(["out/a.json".into()]),
                removals: BTreeSet::new(),
                records: Vec::new(),
                input_revision: 2,
                session: "s1".into(),
            }),
            capture: SourceCapture::new(),
            exclusions: Default::default(),
            rolled_back_sources: false,
        };
        let cancelled = OutputCommitPermit::for_revision("s1", 2, || Err(BuildError::Cancelled));
        let err = session.commit_pending_output(&cancelled).await.unwrap_err();
        assert!(matches!(err, BuildError::Cancelled));
        assert!(session.pending_output.is_some());
    }

    #[tokio::test]
    async fn prepare_defers_cache_and_memory_records_until_the_same_commit_as_disk_outputs() {
        for memory in [false, true] {
            let source = Arc::new(MemFs::with_files([("BP/a.json", r#"{"value":1}"#)]));
            let output = Arc::new(MemFs::new());
            let config = salp_project_config::parse_project_config(
                r#"{"name":"effects","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}}"#,
            ).unwrap();
            let memory_state = Arc::new(crate::MemoryOutputState::default());
            let mut host = BuildHost::open(
                source.clone(),
                output.clone(),
                &config,
                BuildOptions {
                    targets: salp_project_config::TargetPlan::folder("out"),
                    memory_outputs: memory.then(|| Arc::clone(&memory_state)),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
            let pipeline = salp_std::BuiltinPipeline::new();
            let path = Utf8Path::new("out/BP/a.json");
            host.prepare(&pipeline).await.unwrap();
            assert!(!output.exists(path).await.unwrap());
            assert!(host
                .cache
                .validation_hash(path, br#"{"value":1}"#)
                .is_none());
            assert!(memory_state.needs_write(path, br#"{"value":1}"#));
            host.publish_prepared(&pipeline).await.unwrap();
            assert!(host
                .cache
                .validation_hash(path, br#"{"value":1}"#)
                .is_some());
            assert_eq!(memory_state.needs_write(path, br#"{"value":1}"#), !memory);

            source
                .write(Utf8Path::new("BP/a.json"), br#"{"value":2}"#)
                .await
                .unwrap();
            let prepared = host
                .prepare_rebuild(&["BP/a.json".into()], &pipeline)
                .await
                .unwrap();
            assert_eq!(output.read(path).await.unwrap(), br#"{"value":1}"#);
            assert!(host
                .cache
                .validation_hash(path, br#"{"value":2}"#)
                .is_none());
            assert!(memory_state.needs_write(path, br#"{"value":2}"#));
            let committed = host.publish_prepared(&pipeline).await.unwrap();
            assert_eq!(committed.input_revision, prepared.stats.input_revision);
            assert_eq!(committed.input_revision, host.capture.revision());
            assert_eq!(output.read(path).await.unwrap(), br#"{"value":2}"#);
            assert!(host
                .cache
                .validation_hash(path, br#"{"value":2}"#)
                .is_some());
            assert_eq!(memory_state.needs_write(path, br#"{"value":2}"#), !memory);
        }
    }

    #[tokio::test]
    async fn output_cleanup_respects_visible_coowners() {
        let config = salp_project_config::parse_project_config(
            r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{}}"#,
        )
        .unwrap();
        // Both deletion and omission must prune an orphan, but preserve an
        // unchanged visible co-owner's already published bytes.
        for visible in [false, true] {
            for removal in [false, true] {
                let output = Arc::new(MemFs::with_files([(
                    "out/BP/shared.json",
                    r#"{"published":true}"#,
                )]));
                let mut engine = BuildHost::open(
                    Arc::new(MemFs::new()),
                    output.clone(),
                    &config,
                    BuildOptions {
                        targets: salp_project_config::TargetPlan::folder("out"),
                        no_cache: true,
                        ..Default::default()
                    },
                )
                .await
                .unwrap();
                // A successful publication records ownership even with no_cache.
                engine.cache.record(
                    Utf8Path::new("out/BP/shared.json"),
                    br#"{"published":true}"#,
                );
                let mut sibling = ModuleNode::new(
                    "BP/sibling.json".into(),
                    "BP/shared.json".into(),
                    "json".into(),
                    ModuleContent::json(serde_json::json!({"published":true})),
                    Vec::new(),
                    false,
                );
                sibling.omitted = !visible;
                let mut changing = sibling.clone();
                changing.source_path = "BP/changing.json".into();
                changing.omitted = visible;
                engine.graph.insert(changing.clone());
                engine.graph.insert(sibling);
                engine.output_registry =
                    OutputRegistry::from_graph(&engine.graph, &config, &engine.targets);
                let mut changed_resolved = BTreeSet::new();
                let id = engine.graph.file_id(&changing.source_path).unwrap();
                if removal {
                    engine.graph.remove(&changing.source_path);
                    engine
                        .output_registry
                        .remove_source(id, &mut changed_resolved);
                } else {
                    changing.omitted = true;
                    engine.graph.insert(changing.clone());
                    engine.output_registry.upsert_node(
                        id,
                        &changing,
                        &config,
                        &engine.targets,
                        &mut changed_resolved,
                    );
                }
                engine
                    .prepare_dirty(
                        OutputChanges {
                            dirty: &BTreeSet::new(),
                            changed_resolved: &changed_resolved,
                            warnings: Vec::new(),
                        },
                        0,
                        &salp_std::BuiltinPipeline::new(),
                    )
                    .await
                    .unwrap();
                assert!(
                    output
                        .exists(Utf8Path::new("out/BP/shared.json"))
                        .await
                        .unwrap(),
                    "preparation must leave the prior publication intact"
                );
                let stats = engine
                    .publish_prepared(&salp_std::BuiltinPipeline::new())
                    .await
                    .unwrap();
                assert_eq!(
                    output
                        .exists(Utf8Path::new("out/BP/shared.json"))
                        .await
                        .unwrap(),
                    visible
                );
                assert_eq!(stats.files_pruned, usize::from(!visible));
                if visible {
                    assert_eq!(
                        output
                            .read(Utf8Path::new("out/BP/shared.json"))
                            .await
                            .unwrap(),
                        br#"{"published":true}"#
                    );
                }
            }
        }
    }

    /// Simulates a filesystem whose timestamp granularity hides same-size edits.
    struct CoarseTimestampFs(MemFs);

    impl ProjectFs for CoarseTimestampFs {
        salp_fs::delegate_project_fs!(0; read, write, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir);

        fn metadata<'a>(
            &'a self,
            path: &'a Utf8Path,
        ) -> salp_fs::FsFuture<'a, salp_fs::FsMetadata> {
            Box::pin(async move {
                let mut metadata = self.0.metadata(path).await?;
                metadata.modified_ns = Some(42);
                Ok(metadata)
            })
        }
    }

    #[tokio::test]
    async fn hydration_uses_new_bytes_even_when_metadata_matches_and_rolls_back() {
        let path = Utf8PathBuf::from("BP/a.json");
        let source = Arc::new(CoarseTimestampFs(MemFs::with_files([(
            path.as_str(),
            r#"{"value":1}"#,
        )])));
        let config = salp_project_config::parse_project_config(
            r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}}"#,
        ).unwrap();
        let (_, mut engine) = BuildHost::start(
            source.clone(),
            Arc::new(MemFs::new()),
            &config,
            BuildOptions {
                no_cache: true,
                ..Default::default()
            },
            &salp_std::BuiltinPipeline::new(),
        )
        .await
        .unwrap();
        let before = engine.capture.file_states().get(&path).unwrap().clone();
        let revision = engine.capture.revision();
        source.write(&path, br#"{"value":2}"#).await.unwrap();
        let mut txn = RebuildTransaction::default();
        engine
            .hydrate_rebuild_sources(&BTreeSet::from([PathKey::from(&path)]), &mut txn)
            .await
            .unwrap();
        let after = engine.capture.file_states().get(&path).unwrap();
        assert_eq!(after.modified_ns, before.modified_ns);
        assert_eq!(after.length, before.length);
        assert_ne!(after.fingerprint, before.fingerprint);
        assert_eq!(after.fingerprint, salp_cache::hash(br#"{"value":2}"#));
        assert_eq!(
            engine.capture.snapshot().source(&path),
            Some(r#"{"value":2}"#)
        );
        assert!(engine.capture.revision() > revision);
        txn.rollback(&mut engine);
        assert_eq!(engine.capture.file_states().get(&path), Some(&before));
        assert_eq!(engine.capture.source_text(&path), Some(r#"{"value":1}"#));
        // The query input is the store, so it rolled back too.
        let file = engine.capture.file(path.as_str()).unwrap();
        assert_eq!(
            file.revision(engine.capture.db()).as_ref(),
            r#"{"value":1}"#
        );
    }

    #[tokio::test]
    async fn renames_in_a_long_session_reuse_released_path_ids() {
        let source = Arc::new(MemFs::with_files([
            ("BP/kept.json", r#"{"value":1}"#),
            ("BP/name-0.json", r#"{"value":0}"#),
        ]));
        let config = salp_project_config::parse_project_config(
            r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}}"#,
        ).unwrap();
        let pipeline = salp_std::BuiltinPipeline::new();
        let (_, mut engine) = BuildHost::start(
            source.clone(),
            Arc::new(MemFs::new()),
            &config,
            BuildOptions {
                no_cache: true,
                targets: salp_project_config::TargetPlan::folder("out"),
                ..Default::default()
            },
            &pipeline,
        )
        .await
        .unwrap();
        let interned = engine.graph.interned_paths();
        for index in 1..50 {
            let old = Utf8PathBuf::from(format!("BP/name-{}.json", index - 1));
            let new = Utf8PathBuf::from(format!("BP/name-{index}.json"));
            source.remove_file(&old).await.unwrap();
            source.write(&new, br#"{"value":0}"#).await.unwrap();
            let result = engine.rebuild(&[old, new], &pipeline).await.unwrap();
            assert!(result.delta.incremental);
        }
        assert!(engine.graph.contains(Utf8Path::new("BP/name-49.json")));
        assert!(!engine.graph.contains(Utf8Path::new("BP/name-48.json")));
        assert_eq!(engine.graph.interned_paths(), interned);
    }

    #[test]
    fn rollback_restores_prior_disk_sources() {
        let mut capture = SourceCapture::new();
        let path = Utf8PathBuf::from("BP/a.json");
        capture.apply_source_changes([salp_workspace::ProjectChange::Upsert {
            path: path.clone(),
            source: "{\"old\":true}".into(),
        }]);
        let original_inventory = capture.file_states().get(&path).cloned();
        let mut txn = RebuildTransaction::default();
        txn.apply_sources(
            &mut capture,
            [salp_workspace::ProjectChange::Upsert {
                path: path.clone(),
                source: "{\"hydrated\":true}".into(),
            }],
        );
        assert_eq!(
            capture.source_text(Utf8Path::new("BP/a.json")),
            Some("{\"hydrated\":true}")
        );
        let mut engine = BuildHost {
            source_fs: Arc::new(MemFs::new()),
            output_fs: Arc::new(MemFs::new()),
            config: salp_project_config::parse_project_config(
                r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}}"#,
            )
            .unwrap(),
            options: BuildOptions::default(),
            targets: Arc::default(),
            loaders: Vec::new(),
            graph: ModuleGraph::default(),
            pipeline_key: String::new(),
            cache: BuildCache::empty(salp_project_config::BuildMode::Debug),
            virtual_backups: BTreeMap::new(),
            virtual_writers: BTreeMap::new(),
            output_registry: OutputRegistry::default(),
            finalizer_runs: BTreeMap::new(),
            built: BuiltOutputs::default(),
            warmed: true,
            output_session_id: "s1".into(),
            pending_output: None,
            capture,
            exclusions: Default::default(),
            rolled_back_sources: false,
        };
        let added = Utf8PathBuf::from("BP/new.json");
        txn.apply_sources(
            &mut engine.capture,
            [
                salp_workspace::ProjectChange::Remove(path.clone()),
                salp_workspace::ProjectChange::Upsert {
                    path: added.clone(),
                    source: "{}".into(),
                },
            ],
        );
        let virtual_path = Utf8PathBuf::from("BP/virtual.json");
        let original_writers = BTreeSet::from([PathKey::from("BP/generator.js")]);
        engine.virtual_writers.insert(
            PathKey::from(virtual_path.clone()),
            original_writers.clone(),
        );
        {
            let mut writers =
                RebuildTransaction::writers(Some(&mut txn), &mut engine.virtual_writers);
            writers.get_mut(&virtual_path).unwrap().clear();
            writers.remove(&virtual_path);
            writers
                .entry(virtual_path.clone())
                .or_default()
                .insert("BP/other.js".into());
            writers.entry(added.clone()).or_default();
        }
        txn.rollback(&mut engine);
        let sources = &engine.capture;
        assert_eq!(
            sources.source_text(Utf8Path::new("BP/a.json")),
            Some("{\"old\":true}")
        );
        assert_eq!(
            sources
                .file("BP/a.json")
                .unwrap()
                .revision(sources.db())
                .as_ref(),
            "{\"old\":true}"
        );
        assert_eq!(
            sources.file_states().get(&path),
            original_inventory.as_ref()
        );
        assert!(sources.disk_source(&added).is_none());
        assert!(sources.file(added.as_str()).is_none());
        assert!(sources.file_states().get(&added).is_none());
        assert_eq!(
            engine.virtual_writers.get_path(&virtual_path),
            Some(&original_writers)
        );
        assert!(!engine.virtual_writers.contains_path(&added));
    }

    async fn read_tree(fs: &MemFs) -> BTreeMap<String, Vec<u8>> {
        let mut files = BTreeMap::new();
        for path in fs.walk_files(Utf8Path::new("out")).await.unwrap() {
            files.insert(path.to_string(), fs.read(&path).await.unwrap());
        }
        files
    }

    #[cfg(all(unix, feature = "native"))]
    #[tokio::test]
    async fn generated_aliases_are_excluded_from_directory_and_direct_changes() {
        let project = tempfile::tempdir().unwrap();
        let fs = Arc::new(salp_fs::NativeFs::new(project.path()));
        fs.write("BP/a.json".into(), b"{}").await.unwrap();
        let config = salp_project_config::parse_project_config(
            r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#,
        )
        .unwrap();
        let pipeline = salp_std::BuiltinPipeline::new();
        let (_, mut host) = BuildHost::start(
            fs.clone(),
            fs.clone(),
            &config,
            BuildOptions {
                targets: salp_project_config::TargetPlan::folder("target"),
                ..Default::default()
            },
            &pipeline,
        )
        .await
        .unwrap();
        std::os::unix::fs::symlink("../target", project.path().join("BP/compiled")).unwrap();
        let alias = Utf8Path::new("BP/compiled/BP/a.json");
        assert!(fs.exists(alias).await.unwrap());
        assert!(host
            .directory_changes("BP".into())
            .await
            .unwrap()
            .is_empty());
        host.rebuild(&[alias.to_owned()], &pipeline).await.unwrap();
        assert!(host.graph.get(alias).is_none());
        // Retarget an existing input. A directory event must retire its module
        // even though the same logical file still exists.
        let original = Utf8Path::new("BP/old.json");
        fs.write(original, b"{}").await.unwrap();
        host.rebuild(&[original.to_owned()], &pipeline)
            .await
            .unwrap();
        assert!(host.graph.get(original).is_some());
        fs.remove_file(original).await.unwrap();
        std::os::unix::fs::symlink("../target/BP/a.json", project.path().join(original)).unwrap();
        host.rebuild(&["BP".into()], &pipeline).await.unwrap();
        assert!(host.graph.get(original).is_none());
        assert!(!fs
            .exists("target/BP/compiled/BP/a.json".into())
            .await
            .unwrap());
    }

    #[tokio::test]
    async fn overridden_nested_target_never_becomes_a_source() {
        let config = salp_project_config::parse_project_config(
            r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#,
        )
        .unwrap();
        let pipeline = salp_std::BuiltinPipeline::new();
        let fs = Arc::new(MemFs::with_files([("BP/a.json", "{}")]));
        let options = BuildOptions {
            targets: salp_project_config::TargetPlan::folder("BP/target"),
            ..Default::default()
        };
        let generated = Utf8Path::new("BP/target/BP/a.json");
        for _ in 0..2 {
            let stats = crate::build::load::build_with_config(
                fs.clone(),
                fs.clone(),
                &config,
                options.clone(),
                &pipeline,
            )
            .await
            .unwrap();
            assert_eq!(stats.files_discovered, 1);
            assert!(fs.exists(generated).await.unwrap());
        }
        let (stats, mut host) =
            BuildHost::start(fs.clone(), fs.clone(), &config, options, &pipeline)
                .await
                .unwrap();
        assert_eq!(stats.files_discovered, 1);
        assert!(host
            .directory_changes("BP".into())
            .await
            .unwrap()
            .is_empty());
        host.rebuild(&[generated.to_owned()], &pipeline)
            .await
            .unwrap();
        assert!(!fs
            .exists("BP/target/BP/target/BP/a.json".into())
            .await
            .unwrap());
    }

    #[tokio::test]
    async fn build_and_rescan_keep_nested_tool_names() {
        let config = salp_project_config::parse_project_config(
            r#"{"name":"test","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":["json"]},"profiles":{"release":{"target":"BP/target"}}}}"#,
        ).unwrap();
        let pipeline = salp_std::BuiltinPipeline::new();
        let source = Arc::new(MemFs::with_files([
            ("BP/loot_tables/salp/a.json", "{}"),
            ("BP/loot_tables/other/a.json", "{}"),
            ("BP/target/BP/previous.json", "{}"),
        ]));
        let output = Arc::new(MemFs::new());
        let (stats, mut host) = BuildHost::start(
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
        assert_eq!(stats.files_discovered, 2);
        for namespace in ["salp", "other"] {
            let path = format!("out/BP/loot_tables/{namespace}/a.json");
            assert!(output.exists(Utf8Path::new(&path)).await.unwrap(), "{path}");
        }
        let added = Utf8Path::new("BP/loot_tables/salp/target/b.json");
        source.write(added, b"{}").await.unwrap();
        for path in [
            "BP/loot_tables/salp/.git/a.json",
            "BP/loot_tables/salp/node_modules/a.json",
            "target/BP/a.json",
            "BP/target/BP/a.json",
            "salp/a.json",
        ] {
            source.write(Utf8Path::new(path), b"{}").await.unwrap();
        }
        for root in ["", "BP", "BP/loot_tables/salp"] {
            assert_eq!(
                host.directory_changes(Utf8Path::new(root)).await.unwrap(),
                [added]
            );
        }
        host.rebuild(&[added.to_owned()], &pipeline).await.unwrap();
        assert!(output
            .exists(&Utf8Path::new("out").join(added))
            .await
            .unwrap());
    }

    #[tokio::test]
    async fn incremental_emit_matches_full_build_across_edit_rename_delete_virtual_collision_and_strict(
    ) {
        let config = salp_project_config::parse_project_config(
            r#"{
                "name": "parity",
                "packs": { "behaviorPack": "BP" },
                "salp": { "build": { "loaders": [
                    { "name": "json", "include": ["**/*.json"] },
                    { "name": "generator", "include": ["**/*.gen.js"] }
                ] } }
            }"#,
        )
        .unwrap();
        let pipeline = salp_std::BuiltinPipeline::new();
        let source = Arc::new(MemFs::with_files([
            ("BP/manifest.json", br#"{"format_version":2}"#.as_slice()),
            ("BP/entities/a.json", br#"{"id":"a"}"#.as_slice()),
            ("BP/entities/b.json", br#"{"id":"b"}"#.as_slice()),
            ("BP/entities/c.json", br#"{"id":"c"}"#.as_slice()),
            (
                "BP/gen.gen.js",
                br#"const c = new Collection(); c.add("BP/entities/v1.json", { v: 1 }); export default c;"#
                    .as_slice(),
            ),
        ]));
        let output = Arc::new(MemFs::new());
        let options = BuildOptions {
            targets: salp_project_config::TargetPlan::folder("out"),
            ..Default::default()
        };
        let (_, mut host) = BuildHost::start(
            source.clone(),
            output.clone(),
            &config,
            options.clone(),
            &pipeline,
        )
        .await
        .unwrap();

        let assert_parity = |host: &BuildHost, output: Arc<MemFs>, source: Arc<MemFs>| {
            let config = config.clone();
            let options = options.clone();
            let pipeline = salp_std::BuiltinPipeline::new();
            let built_snapshot: BTreeMap<String, Vec<u8>> = host
                .built
                .files
                .iter()
                .map(|(path, bytes)| (path.to_string(), bytes.bytes().to_vec()))
                .collect();
            async move {
                let fresh_out = Arc::new(MemFs::new());
                let (_, fresh) =
                    BuildHost::start(source, fresh_out.clone(), &config, options, &pipeline)
                        .await
                        .unwrap();
                assert_eq!(read_tree(&output).await, read_tree(&fresh_out).await);
                let fresh_built: BTreeMap<String, Vec<u8>> = fresh
                    .built
                    .files
                    .iter()
                    .map(|(path, bytes)| (path.to_string(), bytes.bytes().to_vec()))
                    .collect();
                assert_eq!(built_snapshot, fresh_built);
            }
        };

        // 1. Single-file edit: rebuilds only the changed module.
        source
            .write(Utf8Path::new("BP/entities/a.json"), br#"{"id":"a-edited"}"#)
            .await
            .unwrap();
        let edited = host
            .rebuild(&[Utf8PathBuf::from("BP/entities/a.json")], &pipeline)
            .await
            .unwrap();
        assert!(edited.delta.incremental);
        assert_eq!(edited.stats.files_rebuilt, 1);
        assert_eq!(edited.stats.files_written, 1);
        assert_parity(&host, output.clone(), source.clone()).await;

        // 2. Output path rename (file rename) removes old output and emits new one.
        source
            .remove_file(Utf8Path::new("BP/entities/b.json"))
            .await
            .unwrap();
        source
            .write(
                Utf8Path::new("BP/entities/b_renamed.json"),
                br#"{"id":"b"}"#,
            )
            .await
            .unwrap();
        let renamed = host
            .rebuild(
                &[
                    Utf8PathBuf::from("BP/entities/b.json"),
                    Utf8PathBuf::from("BP/entities/b_renamed.json"),
                ],
                &pipeline,
            )
            .await
            .unwrap();
        assert!(renamed.delta.incremental);
        assert_eq!(renamed.stats.files_pruned, 1);
        assert_parity(&host, output.clone(), source.clone()).await;

        // 3. Module deletion removes output from both disk and `built.files`.
        source
            .remove_file(Utf8Path::new("BP/entities/c.json"))
            .await
            .unwrap();
        let deleted = host
            .rebuild(&[Utf8PathBuf::from("BP/entities/c.json")], &pipeline)
            .await
            .unwrap();
        assert!(deleted.delta.incremental);
        assert_eq!(deleted.stats.files_pruned, 1);
        assert!(!host
            .built
            .files
            .contains_key(&PathKey::from("BP/entities/c.json")));
        assert_parity(&host, output.clone(), source.clone()).await;

        // 4. New virtual output added, then removed by generator.
        source
            .write(
                Utf8Path::new("BP/gen.gen.js"),
                br#"const c = new Collection(); c.add("BP/entities/v1.json", { v: 1 }); c.add("BP/entities/v2.json", { v: 2 }); export default c;"#,
            )
            .await
            .unwrap();
        let virt = host
            .rebuild(&[Utf8PathBuf::from("BP/gen.gen.js")], &pipeline)
            .await
            .unwrap();
        assert!(virt.delta.incremental);
        assert!(host
            .built
            .files
            .contains_key(&PathKey::from("BP/entities/v2.json")));
        assert_parity(&host, output.clone(), source.clone()).await;

        source
            .write(
                Utf8Path::new("BP/gen.gen.js"),
                br#"const c = new Collection(); c.add("BP/entities/v2.json", { v: 2 }); export default c;"#,
            )
            .await
            .unwrap();
        let virt_removed = host
            .rebuild(&[Utf8PathBuf::from("BP/gen.gen.js")], &pipeline)
            .await
            .unwrap();
        assert!(virt_removed.delta.incremental);
        assert!(!host
            .built
            .files
            .contains_key(&PathKey::from("BP/entities/v1.json")));
        assert_parity(&host, output.clone(), source.clone()).await;

        // 5. Output collision between dirty module and unchanged module fails cleanly.
        let mut colliding = ModuleNode::new(
            "BP/entities/collide.json".into(),
            "BP/entities/a.json".into(),
            "json".into(),
            ModuleContent::json(serde_json::json!({"id": "collide"})),
            Vec::new(),
            false,
        );
        colliding.omitted = false;
        let collide_id = host.graph.insert(colliding.clone());
        let mut changed_resolved = BTreeSet::new();
        host.output_registry.upsert_node(
            collide_id,
            &colliding,
            &host.config,
            &host.targets,
            &mut changed_resolved,
        );
        let err = host
            .prepare_dirty(
                OutputChanges {
                    dirty: &BTreeSet::from([collide_id]),
                    changed_resolved: &changed_resolved,
                    warnings: Vec::new(),
                },
                host.capture.revision(),
                &pipeline,
            )
            .await
            .unwrap_err();
        assert!(matches!(err, BuildError::OutputCollision { .. }), "{err:?}");
        host.graph.remove_at(collide_id);
        host.output_registry
            .remove_source(collide_id, &mut changed_resolved);

        // 6. Strict-mode warnings fail incremental emit without mutating outputs.
        host.options.strict = true;
        let a_id = host
            .graph
            .file_id(Utf8Path::new("BP/entities/a.json"))
            .unwrap();
        let err = host
            .prepare_dirty(
                OutputChanges {
                    dirty: &BTreeSet::from([a_id]),
                    changed_resolved: &BTreeSet::new(),
                    warnings: vec!["incremental load warning".into()],
                },
                host.capture.revision(),
                &pipeline,
            )
            .await
            .unwrap_err();
        assert!(
            matches!(err, BuildError::Strict { ref warnings } if warnings == &["incremental load warning"]),
            "{err:?}"
        );
    }
}
