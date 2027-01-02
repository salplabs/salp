//! Incremental development build session and rollback transaction.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use web_time::Instant;

use camino::{Utf8Path, Utf8PathBuf};
use futures_util::stream::{self, StreamExt};
use salp_cache::ProjectFileState;
use salp_fs::{PathKey, PathMapExt, PathSetExt, ProjectFs};

use super::transaction::RebuildTransaction;
use crate::cache::BuildCache;
use crate::graph::{ModuleContent, ModuleGraph, ModuleNode};
use crate::output_registry::OutputRegistry;
use salp_project_config::builtins::{BuiltinLoader, BuiltinTransformer};
use salp_project_config::{BuildMode, OutputTargets, ProjectConfig, TargetPlan};

pub(super) mod record;
#[cfg(test)]
use crate::queries::SourceCapture;
use crate::session::DiskChange;
use record::BuildRecord;

use super::encode::{commit_outputs, OutputCommitPermit};
use super::fingerprint::{metadata_unchanged, source_state_from_bytes, source_state_from_source};
use super::load::{
    is_builtin_loader, is_builtin_transformer, match_loader, prepare_loaders,
    prepare_with_config_state, GeneratedFiles, LoadGraph, LoadQueue, LoadedModule, Origin,
    PreparedLoader,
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
/// [`BuildRecord`] contains the workspace snapshot and the file states derived
/// from it. Hosts use all of this through [`crate::ProjectBuildHost`].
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
    pub(super) generated: GeneratedFiles,
    /// Incremental emit ownership + pack membership for dirty rebuilds.
    pub(crate) output_registry: OutputRegistry,
    pub(crate) finalizer_runs: BTreeMap<(usize, String), Arc<finalizers::FinalizerRun>>,
    /// Host session identity threaded into [`OutputCommitPermit`].
    pub(crate) output_session_id: String,
    /// The workspace snapshot, its file states and data to reuse in the next
    /// build.
    pub(crate) record: BuildRecord,
    /// Source exclusions loaded with `config`. Incremental builds and full
    /// discovery have to use the same ones.
    pub(crate) exclusions: salp_workspace::SourceExclusions,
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
            generated: GeneratedFiles::default(),
            output_registry: OutputRegistry::default(),
            finalizer_runs: BTreeMap::new(),
            output_session_id: "local".into(),
            record: BuildRecord::default(),
            exclusions,
        })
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
            self.record.change_inputs().skip_script_output();
        }
    }

    pub fn output_session_id(&self) -> &str {
        &self.output_session_id
    }

    /// Only graph-pure builtins may reuse evaluation after a complete fresh read.
    /// Script preparation and plugin hooks can observe inputs outside the packs.
    pub(crate) fn can_reuse_verified_graph(&self, pipeline: &dyn BuildPipeline) -> bool {
        self.record.has_full_graph() && self.is_published(pipeline) && self.graph_is_pure(pipeline)
    }

    /// A partial build can publish and stamp all changes while holding
    /// only the graph of the files it loaded.
    pub(crate) fn is_published(&self, pipeline: &dyn BuildPipeline) -> bool {
        !self.options.no_cache
            && self.record.published()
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
        pipeline: &dyn BuildPipeline,
    ) -> Result<BuildStats, BuildError> {
        pipeline.registry().check_cancelled()?;
        self.record.change_inputs();
        let dirty = self.graph.live_ids().collect();
        self.prepare_dirty(
            emit::OutputChanges {
                dirty: &dirty,
                changed_resolved: &BTreeSet::new(),
                verified: true,
                warnings: Vec::new(),
            },
            pipeline,
        )
        .await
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

    /// The contents of every built file. `None` unless the last build was
    /// complete and committed, and no source changed since.
    pub(crate) fn built_files(&self) -> Option<&BTreeMap<PathKey, salp_fs::SharedSource>> {
        let files = self.record.published_files()?;
        self.output_registry.all_outputs_in(files).then_some(files)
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
        self.record.reset_graph();
    }

    /// Fail builds with warnings, or stop failing them, from the next build,
    /// which takes the full path so every warning is counted again.
    pub fn set_strict(&mut self, strict: bool) {
        if self.options.strict != strict {
            self.options.strict = strict;
            self.record.reset_graph();
        }
    }

    /// Publish through `output_fs` from the next build, after targets in other
    /// folders were chosen; what was written to the old folders no longer counts.
    pub(crate) fn set_output_fs(&mut self, output_fs: Arc<dyn ProjectFs>) {
        if self.options.memory_outputs.is_some() {
            self.options.memory_outputs = Some(Arc::default());
        }
        self.output_fs = output_fs;
        self.record.reset_graph();
    }

    /// Switch to another mode and keep the captured sources. The next full
    /// build loads the graph and output cache of that mode.
    pub async fn set_mode(&mut self, mode: BuildMode, output_fs: Arc<dyn ProjectFs>) {
        // The next full build loads the new mode's cache; keep the old one's edits.
        self.flush_cache().await;
        self.cache = self.cache.reopened(mode);
        self.options.mode = mode;
        // Built packs belong to the old mode's compilation.
        self.record.built = None;
        // Writes recorded for the old folder must not skip the new one's.
        if self.options.memory_outputs.is_some() {
            self.options.memory_outputs = Some(Arc::default());
        }
        self.output_fs = output_fs;
        // Unpublished outputs belong to the old folder; their permit no longer commits.
        self.record.reset_graph();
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

    /// Rebuild the sources affected by `changed`. If the retained graph
    /// cannot describe the affected sources, discover the packs again.
    ///
    /// The caller must have applied `changed` to the record, with folders
    /// expanded to files. This doesn't read them again: a save without an event
    /// would be built, and its event would then look like no change.
    pub(crate) async fn rebuild(
        &mut self,
        changed: &[Utf8PathBuf],
        pipeline: &dyn BuildPipeline,
    ) -> Result<RebuildResult, BuildError> {
        self.rebuild_with_publication(changed, pipeline, Publication::Commit)
            .await
    }

    /// Like [`Self::rebuild`], but doesn't write the output.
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
        use rebuild::Reload;

        let started = Instant::now();
        let mut additional = BTreeSet::new();
        while self.record.has_full_graph() {
            pipeline.registry().check_cancelled()?;
            let Some(plan) = self.plan_rebuild(changed, pipeline, &additional).await? else {
                break;
            };
            let mut txn = RebuildTransaction::default();
            self.graph.begin_rebuild();
            let scripts = self.record.inputs().script_checkpoint();
            let pending = self.record.pending.clone();
            let finalizers = self.finalizer_runs.clone();
            let attempt = self
                .load_rebuild(plan, pipeline, &mut txn, &additional)
                .await;
            let outcome = match attempt {
                Ok(Reload::Ready(loaded)) => {
                    let result = self
                        .finish_incremental(loaded, pipeline, started, publication)
                        .await;
                    match result {
                        Ok(result) => {
                            self.graph.finish_rebuild(false);
                            let registry = &self.output_registry;
                            self.graph.reclaim(|id| registry.holds(id));
                            return Ok(result);
                        }
                        Err(error) => Err(error),
                    }
                }
                Ok(Reload::Retry(writers)) => Ok(Some(writers)),
                Ok(Reload::Full) => Ok(None),
                Err(error) => Err(error),
            };
            self.record.pending = pending;
            self.finalizer_runs = finalizers;
            txn.rollback(self);
            self.record.change_inputs().rollback_scripts(scripts);
            let Some(writers) = outcome? else { break };
            // A writer covered by another generated module may have no
            // independently loadable node in the retained graph.
            if !additional.is_disjoint(&writers) {
                break;
            }
            additional.extend(writers);
        }
        pipeline.registry().check_cancelled()?;
        let stats = self.full_rebuild(pipeline, publication, None).await?;
        Ok(RebuildResult {
            stats,
            delta: RebuildGraphDelta::default(),
        })
    }

    async fn finish_incremental(
        &mut self,
        loaded: rebuild::Loaded,
        pipeline: &dyn BuildPipeline,
        started: Instant,
        publication: Publication,
    ) -> Result<RebuildResult, BuildError> {
        let mut result = self
            .evaluate_rebuild(loaded, pipeline, started.elapsed().as_millis())
            .await?;
        self.ensure_pending_output(&mut result.stats);
        if publication == Publication::Commit {
            result.stats = self.publish_prepared(pipeline).await?;
        }
        Ok(result)
    }

    async fn full_rebuild(
        &mut self,
        pipeline: &dyn BuildPipeline,
        publication: Publication,
        scope: Option<&crate::build::partial::ColdScope>,
    ) -> Result<BuildStats, BuildError> {
        let disk = self.record.disk_revision();
        let capture = self.record.change_inputs();
        let script_checkpoint = capture.script_checkpoint();
        capture.clear_script_ownership();
        let prepared = prepare_with_config_state(
            self.source_fs.clone(),
            self.output_fs.clone(),
            &self.config,
            self.options.clone(),
            pipeline,
            capture,
            self.output_session_id.clone(),
            &self.cache,
            scope,
        )
        .await;
        let (mut stats, mut replacement) = match prepared {
            Ok(value) => value,
            Err(error) => {
                capture.rollback_scripts(script_checkpoint);
                return Err(error);
            }
        };
        replacement.record.inherit_disk(disk);
        // A full build already computes removals from the published cache.
        // An abandoned prepare never acquired ownership of its write paths.
        if publication == Publication::Commit {
            match replacement.publish_prepared(pipeline).await {
                Ok(committed) => stats = committed,
                Err(error) => {
                    *capture = std::mem::take(replacement.record.change_inputs());
                    capture.rollback_scripts(script_checkpoint);
                    return Err(error);
                }
            }
            replacement.flush_profiled_cache(&mut stats).await;
        }
        *self = replacement;
        Ok(stats)
    }

    fn is_pack_path(&self, path: &Utf8Path) -> bool {
        self.exclusions.ignore().is_pack_source_path(path)
    }

    /// The known files at or below `path`.
    pub(crate) fn sources_within<'a>(
        &'a self,
        path: &'a Utf8Path,
    ) -> impl Iterator<Item = &'a PathKey> {
        let files = self.record.inputs().file_states().as_map();
        files
            .range(PathKey::from(path)..)
            .map(|(file, _)| file)
            .take_while(move |file| file.starts_with(path))
    }

    /// The saved files in `directory` that changed since this session read
    /// them. Outside the packs, these are only files that it has read before.
    /// With `fresh`, files are read even if their metadata is unchanged.
    pub(crate) async fn scan_directory(
        &self,
        directory: &Utf8Path,
        fresh: bool,
    ) -> Result<BTreeMap<PathKey, DiskChange>, BuildError> {
        let sources = self.record.inputs();
        let rules = self.exclusions.ignore();
        let pruned = rules.prune_rules();
        let packs = rules.pack_sources();
        let mut files = Vec::new();
        if (packs.contains(directory) || packs.has_root_under(directory))
            && !salp_fs::is_pruned_directory(directory, &pruned)
        {
            let walk = self
                .source_fs
                .walk_files_with_identity(directory, &pruned)
                .await?;
            files = walk
                .files
                .into_iter()
                .filter(|file| {
                    !self.exclusions.contains_file(file) && self.is_pack_path(&file.path)
                })
                .map(|file| file.path)
                .collect();
        }
        let walked: BTreeSet<PathKey> = files.iter().map(PathKey::from).collect();
        // A file with an unsaved edit stays known after it was removed.
        let was_saved =
            |path: &Utf8Path| !sources.has_overlay(path) || sources.view.saved(path).is_some();
        let mut changes = BTreeMap::new();
        for path in self.sources_within(directory) {
            if !self.is_pack_path(path) {
                files.push(path.to_path_buf());
            } else if !walked.contains(path) && was_saved(path) {
                changes.insert(path.clone(), DiskChange::Gone);
            }
        }
        // Each check is a stat and maybe a read; browser handles pay a round
        // trip per call, so keep a bounded window of them in flight.
        let mut checks = stream::iter(files)
            .map(|path| async move {
                let change = match self.saved_change(&path, fresh).await {
                    Ok(change) => change,
                    Err(error) if error.means_no_file(self.source_fs.as_ref(), &path).await => {
                        was_saved(&path).then_some(DiskChange::Gone)
                    }
                    Err(error) => return Err(error),
                };
                Ok(change.map(|change| (PathKey::from(path), change)))
            })
            .buffer_unordered(SCAN_CONCURRENCY);
        while let Some(change) = checks.next().await {
            changes.extend(change?);
        }
        Ok(changes)
    }

    /// Reads the file at `path` and returns its contents if they changed.
    async fn saved_change(
        &self,
        path: &Utf8Path,
        fresh: bool,
    ) -> Result<Option<DiskChange>, salp_fs::FsError> {
        let fs = self.source_fs.as_ref();
        let sources = self.record.inputs();
        // The state of a file with an unsaved edit describes that text.
        let unsaved = sources.has_overlay(path);
        let known = sources.file_states().get(path).filter(|_| !unsaved);
        let meta = fs.metadata(path).await?;
        if !fresh && known.is_some_and(|known| metadata_unchanged(known, &meta)) {
            return Ok(None);
        }
        let changed = |new: &ProjectFileState| {
            let saved = sources.view.saved(path).filter(|_| unsaved);
            let saved = saved.map(|saved| source_state_from_source(saved, None));
            saved.as_ref().or(known).is_none_or(|old| {
                // Imports have no time.
                (old.length, &old.fingerprint) != (new.length, &new.fingerprint)
                    || old.version.is_some() && old.version != new.version
            })
        };
        // A shared revision is hashed in chunks, without joining them.
        if let Some((source, meta)) = fs.read_shared_source(path).await? {
            let new = source_state_from_source(&source, Some(&meta));
            return Ok(changed(&new).then(|| DiskChange::Observed(source, meta)));
        }
        // Only changed bytes become a revision.
        let bytes = fs.read(path).await?;
        let new = source_state_from_bytes(&bytes, Some(&meta));
        Ok(changed(&new).then(|| DiskChange::Observed(bytes.into(), meta)))
    }

    /// Names of files that are now spelled in another case. A disk that ignores
    /// case still opens them, though each file has one name. `changed` are the
    /// paths that opened; only one the session doesn't know yet can be the new
    /// or the old name of another.
    pub(crate) async fn respelled_sources<'a>(
        &'a self,
        changed: impl Iterator<Item = &'a PathKey> + Clone,
    ) -> Result<BTreeSet<PathKey>, BuildError> {
        let known = self.record.inputs().file_states().as_map();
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
#[cfg(test)]
mod pending_tests {
    use super::emit::OutputChanges;
    use super::*;
    use crate::ProjectBuildHost;
    use salp_fs::MemFs;
    use std::sync::Arc;

    use salp_pipeline::{
        LoadOutput, PipelineError, PrepareContext, PreparedLoad, VirtualFileInput,
    };
    struct ReadingLoader(salp_std::BuiltinPipeline);
    impl BuildPipeline for ReadingLoader {
        fn registry(&self) -> &salp_pipeline::PluginRegistry {
            self.0.registry()
        }

        fn prepare_load<'a>(
            &'a self,
            fs: &'a dyn ProjectFs,
            _: &'a str,
            path: &'a Utf8Path,
            bytes: &'a [u8],
            _: &'a PrepareContext<'a>,
        ) -> std::pin::Pin<
            Box<dyn std::future::Future<Output = Result<PreparedLoad, PipelineError>> + 'a>,
        > {
            Box::pin(async move {
                let mut prepared = PreparedLoad::default();
                let mut loaded = LoadOutput::plain(
                    ModuleContent::bytes(b"root".to_vec()),
                    vec![],
                    path.to_owned(),
                    true,
                );
                if path.starts_with("BP/conflict") {
                    prepared
                        .imports
                        .insert("shared.js".into(), Some(bytes.to_vec().into()));
                    prepared.loaded = Some(loaded);
                    return Ok(prepared);
                }
                let generated = match path.as_str() {
                    "BP/root.read" => Some("BP/child.read"),
                    "BP/first.read" => Some("BP/middle.read"),
                    "BP/middle.read" | "BP/last.read" => Some("BP/item.txt"),
                    "BP/cover.read" => Some("BP/z.read"),
                    "BP/z.read" if bytes == b"authored" => Some("BP/item.txt"),
                    _ => None,
                };
                if let Some(child) = generated {
                    loaded.virtual_files.push(VirtualFileInput {
                        path: child.into(),
                        bytes: path.as_str().into(),
                    });
                }
                let input = Utf8PathBuf::from(match path.as_str() {
                    "BP/a.read" => "BP/z.json",
                    "BP/item.read" => "BP/item.txt",
                    _ => path.file_stem().unwrap(),
                });
                match fs.read(&input).await {
                    Ok(bytes) => {
                        loaded.content = ModuleContent::bytes(bytes.clone());
                        prepared.imports.insert(input, Some(bytes.into()));
                    }
                    Err(salp_fs::FsError::NotFound { .. }) => {
                        prepared.absent.insert(input);
                    }
                    Err(error) => panic!("{error}"),
                }
                prepared.loaded = Some(loaded);
                Ok(prepared)
            })
        }
    }

    #[tokio::test]
    async fn conflicting_imports_cannot_publish_outputs_from_different_sources() {
        let config = salp_project_config::parse_project_config(
            r#"{"name":"test","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"read","include":["**/*.read"]}]}}}"#,
        ).unwrap();
        let files = MemFs::with_files([
            ("BP/conflict/a.read", "first"),
            ("BP/conflict/b.read", "second"),
        ]);
        let output = Arc::new(MemFs::new());
        let result = ProjectBuildHost::start(
            Arc::new(files),
            output.clone(),
            &config,
            BuildOptions {
                targets: TargetPlan::folder("out"),
                ..Default::default()
            },
            &ReadingLoader(salp_std::BuiltinPipeline::new()),
        )
        .await;
        let error = result.err().expect("two versions of one import");
        assert!(error.to_string().contains("shared.js"), "{error}");
        assert!(!output
            .exists("out/BP/conflict/a.read".into())
            .await
            .unwrap());
    }

    /// Returns whether the rebuild was incremental.
    async fn rebuild_like_fresh(
        source: Arc<MemFs>,
        pipeline: &dyn BuildPipeline,
        path: &str,
        value: Option<&str>,
    ) -> bool {
        let config = salp_project_config::parse_project_config(
            r#"{"name":"test","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"read","include":["**/*.read"]},"generator","json"]}}}"#,
        ).unwrap();
        let options = BuildOptions {
            targets: TargetPlan::folder("out"),
            ..Default::default()
        };
        let output = Arc::new(MemFs::new());
        let (_, mut session) = ProjectBuildHost::start(
            source.clone(),
            output.clone(),
            &config,
            options.clone(),
            pipeline,
        )
        .await
        .unwrap();
        match value {
            Some(value) => source.write(path.into(), value.as_bytes()).await,
            None => source.remove_file(path.into()).await,
        }
        .unwrap();
        let result = session.rebuild(&[path.into()], pipeline).await.unwrap();
        let fresh = Arc::new(MemFs::new());
        let (_, cold) = ProjectBuildHost::start(source, fresh.clone(), &config, options, pipeline)
            .await
            .unwrap();
        assert_eq!(read_tree(&output).await, read_tree(&fresh).await);
        for (path, node) in cold.inner.graph.iter() {
            assert_eq!(
                session.inner.graph.get(path).unwrap().transformers,
                node.transformers,
                "{path}"
            );
        }
        result.delta.incremental
    }

    #[tokio::test]
    async fn rebuild_like_fresh_when_a_missing_read_becomes_a_pack_source() {
        let source = Arc::new(MemFs::with_files([("BP/a.read", "")]));
        let pipeline = ReadingLoader(salp_std::BuiltinPipeline::new());
        assert!(rebuild_like_fresh(source, &pipeline, "BP/z.json", Some("{}")).await);
    }

    #[tokio::test]
    async fn rebuild_like_fresh_when_a_covered_source_changes() {
        let pipeline = ReadingLoader(salp_std::BuiltinPipeline::new());
        let generated = [
            ("BP/cover.read", ""),
            ("BP/last.read", ""),
            ("BP/z.read", "authored"),
            ("last", ""),
        ];
        // The covered generator wrote the shared file last.
        let source = Arc::new(MemFs::with_files(generated));
        rebuild_like_fresh(source, &pipeline, "last", Some("edited")).await;
        let source = Arc::new(MemFs::with_files(generated));
        rebuild_like_fresh(source, &pipeline, "BP/z.read", None).await;
        // Another loader read the covered file.
        let source = Arc::new(MemFs::with_files([
            ("BP/item.read", ""),
            ("BP/item.txt", "original"),
            ("BP/last.read", ""),
        ]));
        assert!(rebuild_like_fresh(source, &pipeline, "BP/item.txt", None).await);
    }

    #[tokio::test]
    async fn rebuild_like_fresh_when_a_generated_transformer_gains_an_input() {
        let source = Arc::new(MemFs::with_files([
            ("salp/extensions/typed/manifest.json",r#"{"id":"typed","name":"Typed","version":"1","contributes":{"transformers":[{"name":"list","path":"list.js","formats":["json"],"reads":["**/*.item.json"]}]}}"#),
            ("salp/extensions/typed/list.js","export function apply(path, content, args, options, inputs) { return { inputs }; }"),
            ("BP/a.gen.js",r#"const c = new Collection(); c.add("BP/list.json", {}, ["@list"]); export default c;"#),
        ]));
        let pipeline = salp_std::BuiltinPipeline::with_plugins(
            salp_std::PluginRegistry::load(source.as_ref())
                .await
                .unwrap(),
        );
        assert!(rebuild_like_fresh(source, &pipeline, "BP/new.item.json", Some("{}")).await);
    }

    #[tokio::test]
    async fn rebuild_like_fresh_when_a_generator_starts_sharing_an_output() {
        let source = Arc::new(MemFs::with_files([
            (
                "BP/a.gen.js",
                r#"const c = new Collection(); c.add("BP/old.json", {value:1}); export default c;"#,
            ),
            (
                "BP/b.gen.js",
                r#"const c = new Collection(); c.add("BP/item.json", {value:2}); export default c;"#,
            ),
        ]));
        let pipeline = salp_std::BuiltinPipeline::new();
        let text =
            r#"const c = new Collection(); c.add("BP/item.json", {value:1}); export default c;"#;
        assert!(rebuild_like_fresh(source, &pipeline, "BP/a.gen.js", Some(text)).await);
    }

    #[tokio::test]
    async fn removing_a_nested_writer_before_a_hidden_writer_restores_the_authored_file() {
        let config = salp_project_config::parse_project_config(
            r#"{"name":"reads","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"read","include":["**/*.read"]}]}}}"#,
        ).unwrap();
        // The first root writes through a generated child, so it wins the
        // second round of writes even though it retires first.
        let source = Arc::new(MemFs::with_files([
            ("BP/first.read", ""),
            ("BP/last.read", ""),
            ("BP/item.txt", "original"),
        ]));
        let output = Arc::new(MemFs::new());
        let pipeline = ReadingLoader(salp_std::BuiltinPipeline::new());
        let (_, mut session) = ProjectBuildHost::start(
            source.clone(),
            output.clone(),
            &config,
            BuildOptions {
                targets: TargetPlan::folder("out"),
                ..Default::default()
            },
            &pipeline,
        )
        .await
        .unwrap();
        let target = Utf8Path::new("out/BP/item.txt");
        assert_eq!(output.read(target).await.unwrap(), b"BP/middle.read");
        let roots = ["BP/first.read", "BP/last.read"].map(Utf8PathBuf::from);
        for path in &roots {
            source.remove_file(path).await.unwrap();
        }
        session.rebuild(&roots, &pipeline).await.unwrap();
        assert_eq!(output.read(target).await.unwrap(), b"original");
    }

    #[tokio::test]
    async fn loader_reads_follow_authored_and_generated_modules() {
        let config = salp_project_config::parse_project_config(
            r#"{"name":"reads","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"read","include":["**/*.read"]}]}}}"#,
        ).unwrap();
        let source = Arc::new(MemFs::with_files([("BP/root.read", ""), ("root", "first")]));
        let output = Arc::new(MemFs::new());
        let pipeline = ReadingLoader(salp_std::BuiltinPipeline::new());
        let (_, mut session) = ProjectBuildHost::start(
            source.clone(),
            output.clone(),
            &config,
            BuildOptions {
                targets: TargetPlan::folder("out"),
                ..Default::default()
            },
            &pipeline,
        )
        .await
        .unwrap();
        for (input, value) in [
            ("root", "second"),
            ("child", "appeared"),
            ("child", "edited"),
        ] {
            source.write(input.into(), value.as_bytes()).await.unwrap();
            let rebuilt = session.rebuild(&[input.into()], &pipeline).await.unwrap();
            assert!(rebuilt.delta.incremental);
            let target = Utf8PathBuf::from(format!("out/BP/{input}.read"));
            assert_eq!(output.read(&target).await.unwrap(), value.as_bytes());
        }
    }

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

    async fn prepared_session() -> BuildHost {
        let config = salp_project_config::parse_project_config(
            r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":["json"]}}}"#,
        )
        .unwrap();
        let mut session = BuildHost::open(
            Arc::new(MemFs::with_files([("BP/a.json", "{}")])),
            Arc::new(MemFs::new()),
            &config,
            BuildOptions {
                targets: TargetPlan::folder("out"),
                no_cache: true,
                ..BuildOptions::default()
            },
        )
        .await
        .unwrap();
        session
            .prepare(&salp_std::BuiltinPipeline::new())
            .await
            .unwrap();
        session
    }

    #[tokio::test]
    async fn stale_permit_leaves_pending_output_retryable() {
        let mut session = prepared_session().await;
        let mut stale = session.record.permit().unwrap().clone();
        let revision = stale.revision;
        stale.revision += 1;
        let bad = OutputCommitPermit::new(stale, || Ok(()));
        let err = session.commit_pending_output(&bad).await.unwrap_err();
        assert!(matches!(err, BuildError::StaleRevision { revision: r, .. } if r == revision + 1));
        assert_eq!(
            session.record.pending().unwrap().stats.input_revision,
            revision
        );
    }

    #[tokio::test]
    async fn cancelled_permit_leaves_pending_output_retryable() {
        let mut session = prepared_session().await;
        let identity = session.record.permit().unwrap().clone();
        let cancelled = OutputCommitPermit::new(identity, || Err(BuildError::Cancelled));
        let err = session.commit_pending_output(&cancelled).await.unwrap_err();
        assert!(matches!(err, BuildError::Cancelled));
        assert!(session.record.pending().is_some());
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
            host.record
                .change_inputs()
                .save("BP/a.json", r#"{"value":2}"#);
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
            assert_eq!(committed.input_revision, host.record.inputs().revision());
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
                            verified: false,
                            warnings: Vec::new(),
                        },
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
        let (_, mut engine) = ProjectBuildHost::start(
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
        let interned = engine.inner.graph.interned_paths();
        for index in 1..50 {
            let old = Utf8PathBuf::from(format!("BP/name-{}.json", index - 1));
            let new = Utf8PathBuf::from(format!("BP/name-{index}.json"));
            source.remove_file(&old).await.unwrap();
            source.write(&new, br#"{"value":0}"#).await.unwrap();
            let result = engine.rebuild(&[old, new], &pipeline).await.unwrap();
            assert!(result.delta.incremental);
        }
        assert!(engine
            .inner
            .graph
            .contains(Utf8Path::new("BP/name-49.json")));
        assert!(!engine
            .inner
            .graph
            .contains(Utf8Path::new("BP/name-48.json")));
        assert_eq!(engine.inner.graph.interned_paths(), interned);
    }

    #[test]
    fn rollback_restores_prior_disk_sources() {
        let mut capture = SourceCapture::new();
        let path = Utf8PathBuf::from("BP/a.json");
        capture.save(path.as_str(), "{\"old\":true}");
        let original_inventory = capture.file_states().get(&path).cloned();
        let before = capture.snapshot();
        let mut txn = RebuildTransaction::default();
        txn.record_source(&capture, &path);
        capture.save(path.as_str(), "{\"hydrated\":true}");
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
            generated: GeneratedFiles::default(),
            output_registry: OutputRegistry::default(),
            finalizer_runs: BTreeMap::new(),
            output_session_id: "s1".into(),
            record: BuildRecord::new(capture, true),
            exclusions: Default::default(),
        };
        let added = Utf8PathBuf::from("BP/new.json");
        txn.record_source(engine.record.inputs(), &path);
        txn.record_source(engine.record.inputs(), &added);
        engine.record.change_inputs().remove(path.as_str());
        engine.record.change_inputs().save(added.as_str(), "{}");
        let virtual_path = Utf8PathBuf::from("BP/virtual.json");
        let graph = &mut engine.graph;
        let root = Utf8Path::new("BP/generator.js");
        let output = graph.register_write(root, &virtual_path);
        let writer = graph.file_id(root).unwrap();
        graph.begin_rebuild();
        graph.retire_writes(writer);
        graph.register_write(root, &virtual_path);
        graph.retire_writes(writer);
        let other = Utf8Path::new("BP/other.js");
        graph.register_write(other, &virtual_path);
        let new_output = graph.register_write(other, &added);
        let new_writer = graph.file_id(other).unwrap();
        txn.rollback(&mut engine);
        let sources = engine.record.inputs();
        assert_eq!(
            sources.source_text(Utf8Path::new("BP/a.json")),
            Some("{\"old\":true}")
        );
        let restored = sources.snapshot();
        assert!(restored
            .content(&path)
            .unwrap()
            .same(before.content(&path).unwrap()));
        assert_eq!(
            sources.file_states().get(&path),
            original_inventory.as_ref()
        );
        assert!(sources.view.saved(&added).is_none());
        assert!(sources.snapshot().content(&added).is_none());
        assert!(sources.file_states().get(&added).is_none());
        let graph = &engine.graph;
        assert!(graph.writers_of(output).eq([writer]));
        assert!(graph.written_by(writer).eq([output]));
        assert!(graph.writers_of(new_output).next().is_none());
        assert!(graph.written_by(new_writer).next().is_none());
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
        let (_, mut host) = ProjectBuildHost::start(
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
        assert!(host.inner.graph.get(alias).is_none());
        // Retarget an existing input. A directory event must retire its module
        // even though the same logical file still exists.
        let original = Utf8Path::new("BP/old.json");
        fs.write(original, b"{}").await.unwrap();
        host.rebuild(&[original.to_owned()], &pipeline)
            .await
            .unwrap();
        assert!(host.inner.graph.get(original).is_some());
        fs.remove_file(original).await.unwrap();
        std::os::unix::fs::symlink("../target/BP/a.json", project.path().join(original)).unwrap();
        host.rebuild(&["BP".into()], &pipeline).await.unwrap();
        assert!(host.inner.graph.get(original).is_none());
        assert!(!fs
            .exists("target/BP/compiled/BP/a.json".into())
            .await
            .unwrap());
    }

    #[cfg(feature = "native")]
    #[tokio::test]
    async fn a_scan_notices_a_folder_that_replaces_a_file() {
        let project = tempfile::tempdir().unwrap();
        let fs = Arc::new(salp_fs::NativeFs::new(project.path()));
        let file = Utf8Path::new("BP/a");
        let inside = Utf8Path::new("BP/a/x");
        fs.write(file, b"file").await.unwrap();
        let config = salp_project_config::parse_project_config(
            r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#,
        )
        .unwrap();
        let options = BuildOptions {
            targets: salp_project_config::TargetPlan::folder("target"),
            ..Default::default()
        };
        let pipeline = salp_std::BuiltinPipeline::new();
        let (_, mut host) =
            ProjectBuildHost::start(fs.clone(), fs.clone(), &config, options, &pipeline)
                .await
                .unwrap();
        for (gone, added) in [(file, inside), (inside, file)] {
            if gone == file {
                fs.remove_file(file).await.unwrap();
            } else {
                fs.remove_dir_all(file).await.unwrap();
            }
            fs.write(added, added.as_str().as_bytes()).await.unwrap();
            host.rebuild(&["BP".into()], &pipeline).await.unwrap();
            let target = Utf8Path::new("target");
            let built = fs.read(&target.join(added)).await.unwrap();
            assert_eq!(built, added.as_str().as_bytes());
            assert!(fs.read(&target.join(gone)).await.is_err());
        }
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
            ProjectBuildHost::start(fs.clone(), fs.clone(), &config, options, &pipeline)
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
        let (stats, mut host) = ProjectBuildHost::start(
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
        let (_, mut host) = ProjectBuildHost::start(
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
                .record
                .built
                .as_ref()
                .unwrap()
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
                    .record
                    .built
                    .as_ref()
                    .unwrap()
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
        assert_parity(&host.inner, output.clone(), source.clone()).await;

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
        assert_parity(&host.inner, output.clone(), source.clone()).await;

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
            .inner
            .record
            .built
            .as_ref()
            .unwrap()
            .contains_key(&PathKey::from("BP/entities/c.json")));
        assert_parity(&host.inner, output.clone(), source.clone()).await;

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
            .inner
            .record
            .built
            .as_ref()
            .unwrap()
            .contains_key(&PathKey::from("BP/entities/v2.json")));
        assert_parity(&host.inner, output.clone(), source.clone()).await;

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
            .inner
            .record
            .built
            .as_ref()
            .unwrap()
            .contains_key(&PathKey::from("BP/entities/v1.json")));
        assert_parity(&host.inner, output.clone(), source.clone()).await;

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
        let collide_id = host.inner.graph.insert(colliding.clone());
        let mut changed_resolved = BTreeSet::new();
        host.inner.output_registry.upsert_node(
            collide_id,
            &colliding,
            &host.inner.config,
            &host.inner.targets,
            &mut changed_resolved,
        );
        let err = host
            .inner
            .prepare_dirty(
                OutputChanges {
                    dirty: &BTreeSet::from([collide_id]),
                    changed_resolved: &changed_resolved,
                    verified: false,
                    warnings: Vec::new(),
                },
                &pipeline,
            )
            .await
            .unwrap_err();
        assert!(matches!(err, BuildError::OutputCollision { .. }), "{err:?}");
        host.inner.graph.remove_at(collide_id);
        host.inner
            .output_registry
            .remove_source(collide_id, &mut changed_resolved);

        // 6. Strict-mode warnings fail incremental emit without mutating outputs.
        host.inner.options.strict = true;
        let a_id = host
            .inner
            .graph
            .file_id(Utf8Path::new("BP/entities/a.json"))
            .unwrap();
        let err = host
            .inner
            .prepare_dirty(
                OutputChanges {
                    dirty: &BTreeSet::from([a_id]),
                    changed_resolved: &BTreeSet::new(),
                    verified: false,
                    warnings: vec!["incremental load warning".into()],
                },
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
