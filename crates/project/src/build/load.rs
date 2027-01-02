//! Discovery, parallel load, and virtual-file insertion.

use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::sync::Arc;

use camino::{Utf8Path, Utf8PathBuf};
use salp_fs::{normalize_slashes, FileId, FsError, FsMetadata, PathKey, PathMapExt, ProjectFs};

use crate::cache::BuildCache;
use crate::queries::SourceCapture;

use super::fingerprint::source_state_from_bytes;
use super::session::BuildHost;
use super::transaction::RebuildTransaction;
use super::types::{
    BuildError, BuildOptions, BuildPipeline, BuildStats, LoadOutput, PrepareContext,
};
use crate::graph::{resolve_relative, ModuleContent, ModuleGraph, ModuleNode};
use salp_project_config::builtins::BuiltinLoader;
use salp_project_config::{parse_project_config, BuildMode, LoaderConfig, ProjectConfig};
use salp_workspace::{compile_globs, discover_pack_files_with_exclusions, SourceContent};

mod inner;

#[derive(Debug, Clone)]
pub(crate) struct InputFile {
    owned: Vec<u8>,
    /// A source the filesystem shares with other readers; `owned` is then
    /// empty.
    shared: Option<salp_fs::SharedSource>,
    pub(crate) metadata: FsMetadata,
}

impl InputFile {
    pub(crate) fn bytes(&self) -> &[u8] {
        match &self.shared {
            Some(salp_fs::SharedSource::Text(text)) => text.as_bytes(),
            Some(salp_fs::SharedSource::Binary(bytes)) => bytes,
            None => &self.owned,
        }
    }

    pub(crate) fn into_content(self) -> SourceContent {
        match self.shared {
            Some(source) => source,
            None => SourceContent::from(self.owned),
        }
    }
}

#[derive(Debug)]
pub(crate) struct PreparedLoader {
    pub(crate) config: LoaderConfig,
    pub(crate) include: globset::GlobSet,
    pub(crate) exclude: Option<globset::GlobSet>,
}

pub(crate) struct LoadInput<'a> {
    pub(crate) id: FileId,
    pub(crate) path: Utf8PathBuf,
    pub(crate) loader: Option<&'a LoaderConfig>,
    pub(crate) bytes: &'a [u8],
    pub(crate) prepared: salp_pipeline::PreparedLoad,
}

struct VirtualWork {
    producer: Utf8PathBuf,
    root: Utf8PathBuf,
    path: Utf8PathBuf,
    bytes: Vec<u8>,
}

pub(super) async fn build_exclusions(
    fs: &dyn ProjectFs,
    config: &ProjectConfig,
    options: &BuildOptions,
) -> Result<salp_workspace::SourceExclusions, BuildError> {
    let targets = options.targets.resolve(config, |_| None);
    // Before discovery, which would take the project's own files for outputs.
    #[cfg(not(target_arch = "wasm32"))]
    if !options.evaluate_only {
        super::output_guard::check_outputs(fs, config, &targets)?;
    }
    let roots = targets.owned_roots();
    Ok(salp_workspace::SourceExclusions::with_outputs(fs, Some(config), roots).await)
}

pub async fn build_project(
    source_fs: Arc<dyn ProjectFs>,
    output_fs: Arc<dyn ProjectFs>,
    config_source: &str,
    options: BuildOptions,
    pipeline: &dyn BuildPipeline,
) -> Result<BuildStats, BuildError> {
    let config = parse_project_config(config_source)?;
    build_with_config(source_fs, output_fs, &config, options, pipeline).await
}

pub async fn build_with_config(
    source_fs: Arc<dyn ProjectFs>,
    output_fs: Arc<dyn ProjectFs>,
    config: &ProjectConfig,
    options: BuildOptions,
    pipeline: &dyn BuildPipeline,
) -> Result<BuildStats, BuildError> {
    let disk = inner::read_one_shot(source_fs.clone(), config, &options, pipeline).await?;
    let stamped = super::stamp::applies(&options, pipeline);
    let targets = if stamped {
        Some(
            options
                .targets
                .resolve(config, |path| disk.bytes(path))
                .for_output(output_fs.as_ref())
                .await?,
        )
    } else {
        None
    };
    let stamp_key = targets.as_ref().and_then(|targets| {
        super::stamp::key_of(
            config,
            targets,
            &options,
            pipeline,
            disk.files
                .iter()
                .zip(&disk.states)
                .map(|(path, state)| (path.as_str(), state.fingerprint.as_str())),
            disk.exclusions.ignore().rules_key(),
            std::iter::empty(),
        )
    });
    if let (Some(key), Some(targets)) = (&stamp_key, &targets) {
        if let Some(stats) = super::stamp::reuse(
            source_fs.as_ref(),
            output_fs.as_ref(),
            config,
            targets,
            &options,
            key,
            disk.files.len(),
            disk.revision(),
        )
        .await?
        {
            return Ok(stats);
        }
    }
    if stamped {
        // A build that fails partway may have written outputs; the old stamp
        // must not describe them.
        super::stamp::clear(source_fs.as_ref(), &options).await;
    }
    let (mut capture, captured) = disk.materialize();
    let (stats, host) = build_captured(
        source_fs,
        output_fs,
        config,
        options,
        pipeline,
        &mut capture,
        "local".into(),
        captured,
        inner::BuildSession::OneShot,
    )
    .await?;
    if super::stamp::applies(&host.options, pipeline) && host.graph_is_pure(pipeline) {
        super::stamp::record(&host, pipeline, &stats, stamp_key.as_deref()).await;
    }
    Ok(stats)
}

/// Discover authored pack paths, apply disk observations into `sources`, then
/// capture an immutable [`salp_workspace::SourceSnapshot`] for prepare/encode.
///
/// Overlays already in `sources` participate in the snapshot; filesystem reads
/// never bypass the workspace owner.
pub(crate) async fn capture_build_snapshot(
    source_fs: Arc<dyn ProjectFs>,
    config: &ProjectConfig,
    sources: &mut SourceCapture,
    exclusions: &salp_workspace::SourceExclusions,
    scope: Option<&super::partial::ColdScope>,
    unread: &(dyn Fn(&Utf8Path) -> bool + Sync),
) -> Result<
    (
        salp_workspace::SourceSnapshot,
        Vec<Utf8PathBuf>,
        web_time::Instant,
    ),
    BuildError,
> {
    // Admitted overlays join discovery; most builds have none.
    let mut overlay_paths = Vec::new();
    for (key, _) in sources.view.overlays() {
        let path = Utf8Path::new(key.as_str());
        if exclusions.ignore().is_pack_source_path(path)
            && !exclusions.contains_overlay(source_fs.as_ref(), path).await
        {
            overlay_paths.push(PathKey::from(path));
        }
    }
    let mut files =
        discover_pack_files_with_exclusions(source_fs.as_ref(), config, exclusions).await?;
    if let Some(scope) = scope {
        files.retain(|path| salp_fs::PathSetExt::contains_path(&scope.load, path));
    }
    if !overlay_paths.is_empty() {
        add_overlays(&mut files, &overlay_paths);
    }

    // `overlaid` files are not read from disk here; `unread` ones never are.
    // Everything below is aligned with `files` or merges sorted sequences;
    // no per-file map is built and no path is looked up.
    let overlaid = files
        .iter()
        .map(|path| sources.has_overlay(path) || unread(path))
        .collect::<Vec<_>>();
    let disk_files = if !overlaid.contains(&true) {
        std::borrow::Cow::Borrowed(&files)
    } else {
        std::borrow::Cow::Owned(
            files
                .iter()
                .zip(&overlaid)
                .filter(|(_, overlaid)| !**overlaid)
                .map(|(path, _)| path.clone())
                .collect::<Vec<_>>(),
        )
    };
    let read_started = web_time::Instant::now();
    let reads = read_inputs(source_fs.clone(), &disk_files).await?;
    let mut metadata = Vec::with_capacity(files.len());
    let mut disk_sources = Vec::with_capacity(files.len());
    let mut reads = reads.into_iter();
    for (path, &overlaid) in files.iter().zip(&overlaid) {
        if overlaid {
            metadata.push(None);
            continue;
        }
        let input = reads.next().expect("one read per disk file");
        metadata.push(Some(input.metadata.clone()));
        disk_sources.push((PathKey::from(path), input.into_content()));
    }
    // Files with an overlay need their saved contents too, for when the overlay
    // is closed.
    if !overlay_paths.is_empty() {
        let overlay_reads = futures_util::future::try_join_all(overlay_paths.iter().map(|path| {
            let source_fs = source_fs.clone();
            async move {
                match read_source(source_fs.as_ref(), path).await {
                    Ok(source) => Ok::<_, BuildError>(Some((path.clone(), source))),
                    Err(salp_fs::FsError::NotFound { .. }) => Ok(None),
                    Err(error) => Err(error.into()),
                }
            }
        }))
        .await?;
        disk_sources.extend(overlay_reads.into_iter().flatten());
    }
    // Sorted input builds the map in one pass.
    sources.set_disk_sources(disk_sources.into_iter().collect());

    let snapshot = sources.snapshot();
    record_file_states(sources, &snapshot, &files, metadata);
    // Inventory metadata does not change authored contents or source revision.
    Ok((snapshot, files, read_started))
}

fn add_overlays(files: &mut Vec<Utf8PathBuf>, overlays: &[PathKey]) {
    files.extend(overlays.iter().map(|path| path.to_path_buf()));
    files.sort_unstable_by(|left, right| {
        salp_fs::PathStr::new(left.as_str()).cmp(salp_fs::PathStr::new(right.as_str()))
    });
    files.dedup();
}

/// Record the states of the captured `files`, with what the file system says
/// about each of them.
fn record_file_states(
    sources: &mut SourceCapture,
    snapshot: &salp_workspace::SourceSnapshot,
    files: &[Utf8PathBuf],
    metadata: Vec<Option<FsMetadata>>,
) {
    let mut kept = files
        .iter()
        .map(PathKey::from)
        .zip(metadata)
        .collect::<Vec<_>>();
    if !kept.windows(2).all(|pair| pair[0].0 < pair[1].0) {
        kept.sort_by(|left, right| left.0.cmp(&right.0));
        kept.dedup_by(|right, left| left.0 == right.0);
    }
    let inventory = sources.shared_file_states();
    let inventory = inventory.as_map();
    let mut previous = inventory
        .iter()
        .map(|(path, state)| (path.as_path_str(), state))
        .peekable();
    let mut effective = snapshot.entries().peekable();
    let mut states = Vec::with_capacity(kept.len());
    for (path, metadata) in &kept {
        let Some(content) = advance_to(&mut effective, path) else {
            // A discovered path without content keeps whatever state it had.
            if let Some(file_state) = advance_to(&mut previous, path) {
                states.push((path.clone(), file_state.clone()));
            }
            continue;
        };
        // The source owner just fingerprinted every changed effective source.
        // Only attach filesystem metadata here; do not hash the same bytes twice.
        let mut file_state = advance_to(&mut previous, path)
            .cloned()
            .unwrap_or_else(|| super::fingerprint::source_state_from_source(content, None));
        file_state.set_times(metadata.as_ref());
        states.push((path.clone(), file_state));
    }
    drop(effective);
    // Overlay entries outside the build keep their state; other stale
    // entries drop out.
    for (key, _) in snapshot.overlays() {
        if kept
            .binary_search_by(|(path, _)| path.as_path_str().cmp(key))
            .is_err()
        {
            if let Some((path, file_state)) = inventory.get_key_value(key) {
                states.push((path.clone(), file_state.clone()));
            }
        }
    }
    let states = states.into_iter().collect();
    sources.replace_file_states(states);
}

/// Value of `key` in a sorted map iterator advanced in key order.
fn advance_to<'a, V>(
    entries: &mut std::iter::Peekable<impl Iterator<Item = (&'a salp_fs::PathStr, &'a V)>>,
    key: &PathKey,
) -> Option<&'a V> {
    let key = key.as_path_str();
    while entries.next_if(|(entry, _)| *entry < key).is_some() {}
    entries
        .next_if(|(entry, _)| *entry == key)
        .map(|(_, value)| value)
}

pub(crate) use inner::prepare_with_config_state;

impl BuildHost {
    /// Run the first full build and keep its graph for incremental builds.
    pub async fn start(
        source_fs: Arc<dyn ProjectFs>,
        output_fs: Arc<dyn ProjectFs>,
        config: &ProjectConfig,
        options: BuildOptions,
        pipeline: &dyn BuildPipeline,
    ) -> Result<(BuildStats, Self), BuildError> {
        let mut capture = SourceCapture::new();
        let cache_fs = source_fs.clone();
        let mode = options.mode;
        let (captured, cache) = futures_util::future::join(
            inner::capture_sources(
                source_fs.clone(),
                config,
                &options,
                pipeline,
                &mut capture,
                None,
            ),
            BuildCache::load(cache_fs.as_ref(), mode),
        )
        .await;
        let captured = captured?;
        build_captured(
            source_fs,
            output_fs,
            config,
            options,
            pipeline,
            &mut capture,
            "local".into(),
            captured,
            inner::BuildSession::Retained(Box::new(cache)),
        )
        .await
    }
}

/// Load, transform and publish captured sources, then save the cache: the
/// one-shot build shared by CLI builds and session starts.
#[allow(clippy::too_many_arguments)]
async fn build_captured(
    source_fs: Arc<dyn ProjectFs>,
    output_fs: Arc<dyn ProjectFs>,
    config: &ProjectConfig,
    options: BuildOptions,
    pipeline: &dyn BuildPipeline,
    capture: &mut SourceCapture,
    output_session_id: String,
    captured: inner::CapturedSources,
    session: inner::BuildSession,
) -> Result<(BuildStats, BuildHost), BuildError> {
    let (_, mut host) = inner::prepare_captured(
        source_fs,
        output_fs,
        config,
        options,
        pipeline,
        capture,
        output_session_id,
        captured,
        session,
        None,
    )
    .await?;
    let mut stats = host.publish_prepared(pipeline).await?;
    host.flush_profiled_cache(&mut stats).await;
    Ok((stats, host))
}

/// Load and finish each input in parallel; `files` are the project files
/// reading transformers get as arguments.
pub(crate) fn load_inputs_parallel(
    inputs: &[LoadInput<'_>],
    mode: BuildMode,
    pipeline: &dyn BuildPipeline,
    files: &salp_pipeline::TransformerReads<'_>,
) -> Vec<Result<Option<LoadOutput>, BuildError>> {
    #[cfg(feature = "native")]
    use rayon::prelude::*;
    #[cfg(feature = "native")]
    let inputs = inputs.par_iter();
    #[cfg(not(feature = "native"))]
    let inputs = inputs.iter();
    inputs
        .map(|input| {
            input
                .loader
                .as_ref()
                .map(|loader| {
                    let mut loaded = input
                        .prepared
                        .finish(
                            pipeline.registry(),
                            &loader.name,
                            &input.path,
                            input.bytes,
                            mode,
                            &loader.options.clone().unwrap_or_default(),
                        )
                        .map_err(BuildError::from)?;
                    finish_load(
                        pipeline.registry(),
                        loader,
                        &input.path,
                        salp_pipeline::TransformerSource::Bytes(input.bytes),
                        files,
                        &mut loaded,
                    )?;
                    Ok(loaded)
                })
                .transpose()
        })
        .collect()
}

/// The pure builtin that loads files of `loader`, when it is one.
pub(crate) fn query_builtin(
    registry: &salp_pipeline::PluginRegistry,
    loader: Option<&LoaderConfig>,
) -> Option<salp_project_config::builtins::BuiltinLoader> {
    match loader {
        Some(loader) => registry.builtin_loader(&loader.name),
        None => Some(salp_project_config::builtins::BuiltinLoader::Passthrough),
    }
    .filter(|builtin| builtin.capabilities().query_owned)
}

/// Load a file with a builtin loader from its text, authored or generated.
/// Returns `None` for binary files and for builtin loaders that a plugin
/// overrides. The host loads those.
pub(crate) fn query_load(
    capture: &mut SourceCapture,
    registry: &salp_pipeline::PluginRegistry,
    loader: &LoaderConfig,
    path: &Utf8Path,
    revision: Option<&salp_revision::Revision>,
    mode: BuildMode,
    files: &salp_pipeline::TransformerReads<'_>,
) -> Result<Option<LoadOutput>, BuildError> {
    let (Some(revision), Some(builtin)) = (revision, query_builtin(registry, Some(loader))) else {
        return Ok(None);
    };
    let options = capture.loader_options(Some(loader));
    let mut output = crate::queries::load_text(path, revision, builtin, mode, &options)?;
    finish_load(
        registry,
        loader,
        path,
        salp_pipeline::TransformerSource::Text(revision),
        files,
        &mut output,
    )?;
    Ok(Some(output))
}

/// Apply the manifest rules of the transformers a file was asked to run
/// (`contains`, `reads`) and check that each accepts the module's format: the
/// loader's `format`, or else its name.
pub(crate) fn finish_load(
    registry: &salp_pipeline::PluginRegistry,
    loader: &LoaderConfig,
    path: &Utf8Path,
    source: salp_pipeline::TransformerSource<'_>,
    files: &salp_pipeline::TransformerReads<'_>,
    output: &mut LoadOutput,
) -> Result<(), BuildError> {
    files.resolve_requested(&mut output.transformers, path.as_str(), source);
    // A document a transformer changes is written from its content, not
    // copied as authored.
    if !output.transformers.is_empty() {
        if let ModuleContent::Source { passthrough, .. }
        | ModuleContent::Document { passthrough, .. } = &mut output.content
        {
            *passthrough = false;
            output.passthrough = false;
        }
    }
    let format = output.format.as_deref().unwrap_or(&loader.name);
    // A language loader's document is JSON whatever its source format, so
    // a JSON transformer reads it too, as a header in a YAML file asks.
    let json = output.content.kind() == salp_pipeline::ContentKind::Json;
    for transformer in &mut output.transformers {
        if !registry.has_transformer(&transformer.name) {
            return Err(BuildError::from(salp_pipeline::PipelineError::other(
                format!(
                    "{path}: {}",
                    salp_pipeline::unknown_transformer(&transformer.name)
                ),
            )));
        }
        registry
            .check_format(&transformer.name, format)
            .or_else(|error| {
                if json && registry.check_format(&transformer.name, "json").is_ok() {
                    Ok(())
                } else {
                    Err(error)
                }
            })
            .map_err(|error| {
                BuildError::from(salp_pipeline::PipelineError::other(format!(
                    "{path}: {error}"
                )))
            })?;
        registry.resolve_arguments(path, transformer)?;
    }
    Ok(())
}

/// Reads `path`, sharing the workspace's allocation if it has one.
async fn read_source(fs: &dyn ProjectFs, path: &Utf8Path) -> Result<SourceContent, FsError> {
    match fs.read_shared_source(path).await? {
        Some((source, _)) => Ok(source),
        None => Ok(fs.read(path).await?.into()),
    }
}

/// Read the discovered `paths` in one batch; results are aligned with `paths`.
pub(crate) async fn read_inputs(
    fs: Arc<dyn ProjectFs>,
    paths: &[Utf8PathBuf],
) -> Result<Vec<InputFile>, BuildError> {
    // One batch: a native filesystem reads it on a few blocking threads
    // instead of a task per file.
    // Sources the workspace owner already holds are shared, not copied.
    if let Some(reads) = fs.read_listed_sources(paths).await? {
        return reads
            .into_iter()
            .map(|read| {
                let (source, metadata) = read?;
                Ok(InputFile {
                    owned: Vec::new(),
                    shared: Some(source),
                    metadata,
                })
            })
            .collect();
    }
    // One open file answers both; a separate stat would also spend the
    // browser walk's handle for this path before the read.
    fs.read_batch_with_metadata(paths)
        .await?
        .into_iter()
        .map(|read| {
            let (bytes, metadata) = read?;
            Ok(InputFile {
                owned: bytes,
                shared: None,
                metadata,
            })
        })
        .collect()
}

#[cfg(feature = "native")]
pub(crate) fn input_parallelism() -> usize {
    std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1)
        .min(16)
}

#[cfg(not(feature = "native"))]
pub(crate) fn input_parallelism() -> usize {
    1
}

pub(crate) fn is_builtin_loader(name: &str, registry: &salp_pipeline::PluginRegistry) -> bool {
    registry
        .builtin_loader(name)
        .is_some_and(|id| id.capabilities().incremental)
}

pub(crate) fn is_builtin_transformer(name: &str, registry: &salp_pipeline::PluginRegistry) -> bool {
    registry.builtin_transformer(name).is_some()
}

/// Reads and outputs from a single invocation. A pure load has no reads.
pub(super) struct LoadedModule<'a> {
    pub name: &'a str,
    pub output: LoadOutput,
    pub reads: Option<&'a salp_pipeline::PreparedLoad>,
}

pub(super) enum Origin<'a> {
    Source(Option<FileId>),
    Generated(&'a Utf8Path),
}

#[derive(Default)]
pub(super) struct LoadQueue {
    files: VecDeque<VirtualWork>,
    // Count writes by producer and resolved path so aliases use the last write.
    pending: HashMap<(Utf8PathBuf, Utf8PathBuf), usize>,
}

pub(super) struct LoadGraph<'a> {
    pub pipeline: &'a dyn BuildPipeline,
    pub graph: &'a mut ModuleGraph,
    pub capture: &'a mut SourceCapture,
    pub source_fs: &'a dyn ProjectFs,
    pub generated: &'a mut GeneratedFiles,
    pub warnings: &'a mut Vec<String>,
    pub txn: Option<&'a mut RebuildTransaction>,
    pub queue: &'a mut LoadQueue,
}

#[derive(Default)]
pub(super) struct GeneratedFiles {
    pub backups: BTreeMap<PathKey, ModuleNode>,
}

impl GeneratedFiles {
    pub(super) fn retire(
        &mut self,
        graph: &mut ModuleGraph,
        generator: &Utf8Path,
        txn: &mut RebuildTransaction,
    ) {
        let Some(root) = graph.file_id(generator) else {
            return;
        };
        let mut children = graph.children_of(root).collect::<Vec<_>>();
        // A nested writer can win after a later root has already written.
        // If it retired first, the last writer must restore the covered file
        // even though the winning node is gone.
        if !self.backups.is_empty() {
            children.extend(
                graph
                    .written_by(root)
                    .filter(|&id| graph.node_at(id).is_none()),
            );
        }
        graph.retire_writes(root);
        for id in children {
            graph.remove_at(id);
            if graph.writers_of(id).next().is_none() {
                let child = graph.path_of(id);
                if let Some(original) = txn.take_backup(&mut self.backups, child) {
                    graph.insert(original);
                }
            }
        }
    }
}

impl LoadGraph<'_> {
    pub(super) async fn apply(
        &mut self,
        path: Utf8PathBuf,
        origin: Origin<'_>,
        module: LoadedModule<'_>,
    ) -> Result<FileId, BuildError> {
        let LoadedModule {
            name,
            mut output,
            reads,
        } = module;
        let root = match origin {
            Origin::Generated(root) => root,
            _ => &path,
        };
        let has_children = !output.virtual_files.is_empty();
        for file in std::mem::take(&mut output.virtual_files) {
            let child = resolve_virtual_path(&path, file.path.as_str());
            *self
                .queue
                .pending
                .entry((path.clone(), child.clone()))
                .or_default() += 1;
            self.queue.files.push_back(VirtualWork {
                producer: path.clone(),
                root: root.to_owned(),
                path: child,
                bytes: file.bytes,
            });
        }
        let id = match origin {
            Origin::Generated(root) => {
                self.insert_virtual_node(path, name, output, root, has_children)
            }
            Origin::Source(id) => {
                if let Some(txn) = self.txn.as_deref_mut() {
                    self.generated.retire(self.graph, &path, txn);
                }
                insert_loaded_node(self.graph, id, path, name, output, None)
            }
        };
        if let Some(reads) = reads {
            // The script bundler keeps its own import graph.
            if (!reads.imports.is_empty()
                || !reads.absent.is_empty()
                || matches!(origin, Origin::Generated(_)))
                && self.pipeline.registry().builtin_loader(name) != Some(BuiltinLoader::Script)
            {
                self.graph.set_imports_at(id, reads);
            }
            if !reads.imports.is_empty() {
                self.capture_imports(id, reads).await?;
            }
        }
        Ok(id)
    }

    pub(super) async fn process_virtual_inputs(
        &mut self,
        config: &ProjectConfig,
        loaders: &[PreparedLoader],
        mode: BuildMode,
        files: &salp_pipeline::TransformerReads<'_>,
    ) -> Result<(), BuildError> {
        let pipeline = self.pipeline;
        let mut seen = BTreeSet::new();
        let mut bundled_sources = BTreeSet::new();
        let mut left_out = BTreeMap::<_, Vec<_>>::new();
        while let Some(work) = self.queue.files.pop_front() {
            let path = work.path;
            let count = self
                .queue
                .pending
                .get_mut(&(work.producer.clone(), path.clone()))
                .expect("queued write");
            *count -= 1;
            let later = *count;
            let (loader, overlap) = match_loader(&path, loaders)?;
            if let Some(message) = overlap {
                self.warnings.push(message);
            }

            let Some(loader) = loader else {
                let output =
                    LoadOutput::plain(ModuleContent::bytes(work.bytes), vec![], path.clone(), true);
                self.apply(
                    path,
                    Origin::Generated(&work.root),
                    LoadedModule {
                        name: "passthrough",
                        output,
                        reads: None,
                    },
                )
                .await?;
                continue;
            };

            // Multiple files created by one hook use last-writer-wins semantics.
            // Discard superseded writes before cycle registration so duplicate
            // Collection aliases cannot report a false generation cycle.
            if later > 0 {
                continue;
            }

            let key = (
                work.root.clone(),
                work.producer.clone(),
                path.clone(),
                loader.name.clone(),
            );
            if !seen.insert(key) {
                return Err(BuildError::Other(format!(
                    "virtual file generation cycle at `{path}` through loader `{}`",
                    loader.name
                )));
            }

            // Generated text loads like authored text: through a pure builtin,
            // from an input that keeps its text, so an unchanged file is not
            // parsed again.
            let text = std::str::from_utf8(&work.bytes)
                .ok()
                .filter(|_| query_builtin(pipeline.registry(), Some(loader)).is_some());
            if let Some(text) = text {
                let revision = self.capture.generated_source(path.as_str(), text);
                let loaded = query_load(
                    self.capture,
                    pipeline.registry(),
                    loader,
                    &path,
                    Some(&revision),
                    mode,
                    files,
                )?
                .expect("a pure builtin loads every input");
                self.apply(
                    path,
                    Origin::Generated(&work.root),
                    LoadedModule {
                        name: &loader.name,
                        output: loaded,
                        reads: None,
                    },
                )
                .await?;
                continue;
            }

            let prepared = {
                let session = (pipeline.registry().builtin_loader(&loader.name)
                    == Some(BuiltinLoader::Generator))
                .then(|| crate::queries::ScriptSession::new(self.capture));
                let mut context =
                    PrepareContext::new().with_load(mode, loader.options.as_ref(), None);
                if let Some(session) = &session {
                    context = context.with_compiler(session);
                }
                let prepared = pipeline
                    .prepare_load(self.source_fs, &loader.name, &path, &work.bytes, &context)
                    .await?;
                if let Some(session) = session {
                    session.publish_entry(&path);
                }
                prepared
            };
            bundled_sources.extend(prepared.bundled_sources.iter().map(PathKey::from));
            if let Some(manifest) = prepared.no_script_module.clone() {
                left_out.entry(manifest).or_default().push(path.clone());
            }
            let mut loaded = prepared.finish(
                pipeline.registry(),
                &loader.name,
                &path,
                &work.bytes,
                mode,
                &loader.options.clone().unwrap_or_default(),
            )?;
            finish_load(
                pipeline.registry(),
                loader,
                &path,
                salp_pipeline::TransformerSource::Bytes(&work.bytes),
                files,
                &mut loaded,
            )?;
            self.apply(
                path,
                Origin::Generated(&work.root),
                LoadedModule {
                    name: &loader.name,
                    output: loaded,
                    reads: Some(&prepared),
                },
            )
            .await?;
        }
        self.warnings
            .extend(left_out_scripts(config, left_out, &bundled_sources));
        omit_bundled_sources(self.graph, &bundled_sources, config);
        // Drop the text of files that no generator creates any more.
        self.capture.release_generated(|path| {
            self.graph
                .get(Utf8Path::new(path))
                .is_some_and(|node| node.generated_by.is_some())
        });
        Ok(())
    }

    /// Keep imports outside the packs with the exact contents the loader read.
    async fn capture_imports(
        &mut self,
        id: FileId,
        reads: &salp_pipeline::PreparedLoad,
    ) -> Result<(), BuildError> {
        let graph = &mut self.graph;
        let capture = &mut self.capture;
        for (dependency, read) in &reads.imports {
            if let Some(node) = graph.get(dependency) {
                // Generators can read the same external file independently.
                // A single dependency node cannot describe two versions.
                if node.dependency_only
                    && read.as_ref().is_some_and(|read| {
                        capture
                            .view
                            .content(dependency)
                            .is_some_and(|known| !known.same(read) && known.bytes() != read.bytes())
                    })
                {
                    return Err(BuildError::Other(format!(
                        "`{dependency}` changed while loading imports. Build again."
                    )));
                }
                continue;
            }
            let source = if let Some(known) = capture.view.content(dependency) {
                known.clone()
            } else {
                // Use the contents that were bundled, because the file may have
                // been saved again since.
                let bundled = || capture.script_graph(graph.path_of(id))?.input(dependency);
                let source = match read.clone().or_else(bundled) {
                    Some(source) => source,
                    // A generated script has no graph to take the contents from.
                    None if !self.source_fs.exists(dependency).await? => continue,
                    None => read_source(self.source_fs, dependency).await?,
                };
                if let Some(txn) = self.txn.as_deref_mut() {
                    txn.record_source(capture, dependency);
                }
                capture.add_import(dependency, source.clone());
                source
            };
            graph.insert(ModuleNode::script_dependency(dependency.clone(), source));
        }
        Ok(())
    }
}

fn resolve_virtual_path(producer: &Utf8Path, path: &str) -> Utf8PathBuf {
    let path = normalize_slashes(path);
    let path = path.trim_start_matches('/');
    resolve_relative(producer, path).unwrap_or_else(|| Utf8PathBuf::from(path))
}

impl LoadGraph<'_> {
    fn insert_virtual_node(
        &mut self,
        path: Utf8PathBuf,
        loader_name: &str,
        loaded: LoadOutput,
        root: &Utf8Path,
        has_children: bool,
    ) -> FileId {
        let graph = &mut *self.graph;
        let virtual_backups = &mut self.generated.backups;
        let warnings = &mut self.warnings;
        let txn = &mut self.txn;
        if let Some(existing) = graph.get(&path).filter(|node| node.generated_by.is_none()) {
            RebuildTransaction::cover(txn.as_deref_mut(), virtual_backups, existing);
        }
        let output = graph.register_write(root, &path);
        if graph.writers_of(output).nth(1).is_some() {
            let mut writers = graph
                .writers_of(output)
                .map(|id| graph.path_of(id))
                .collect::<Vec<_>>();
            writers.sort_unstable();
            let producers = writers
                .iter()
                .map(|writer| format!("`{writer}`"))
                .collect::<Vec<_>>()
                .join(" and ");
            warnings.push(format!(
                "`{path}` is generated by {producers}; the last one to run wins"
            ));
        }
        if virtual_backups.contains_path(&path) {
            warnings.push(format!(
                "`{path}` generated by `{root}` replaces the authored file at that path"
            ));
        }
        // A rerun generator emits mostly what it emitted before. Its previous
        // node, transformed content and all, stays when the file loads the same,
        // so the rebuild neither transforms nor encodes it again.
        if let Some(prior) = graph
            .rebuild_prior(&path)
            .filter(|prior| !has_children && emits_same(prior, root, loader_name, &loaded))
            .cloned()
        {
            return graph.insert(prior);
        }
        insert_loaded_node(graph, None, path, loader_name, loaded, Some(root))
    }
}

/// Whether `loaded` is what `prior` was loaded from, by `root` and `loader`.
fn emits_same(prior: &ModuleNode, root: &Utf8Path, loader: &str, loaded: &LoadOutput) -> bool {
    prior.source_content.same_content(&loaded.content)
        && prior.generated_by.as_deref() == Some(root)
        && prior.loader == loader
        && prior.output_path == loaded.output_path
        && prior.transformers == loaded.transformers
        && prior.source_omitted == loaded.omit
        && loaded.children.is_empty()
        && (!prior.transformers.is_empty() || prior.passthrough == loaded.passthrough)
}

fn insert_loaded_node(
    graph: &mut ModuleGraph,
    id: Option<FileId>,
    path: Utf8PathBuf,
    loader_name: &str,
    loaded: LoadOutput,
    generated_by: Option<&Utf8Path>,
) -> FileId {
    let mut node = ModuleNode::new(
        path.clone(),
        loaded.output_path,
        loader_name.into(),
        loaded.content,
        loaded.transformers,
        loaded.passthrough,
    );
    node.generated_by = generated_by.map(ToOwned::to_owned);
    if loaded.omit {
        node.omitted = true;
        node.source_omitted = true;
    }
    let id = match id {
        Some(id) => {
            graph.insert_at(id, node);
            id
        }
        None => graph.insert(node),
    };
    for (child_path, child) in loaded.children {
        insert_loaded_node(
            graph,
            None,
            child_path,
            loader_name,
            child,
            generated_by.or(Some(&path)),
        );
    }
    id
}

pub(crate) fn prepare_loaders(
    config: &ProjectConfig,
    registry: &salp_pipeline::PluginRegistry,
) -> Result<Vec<PreparedLoader>, BuildError> {
    config
        .loaders(registry.extension_loaders())
        .into_iter()
        .map(|mut config| {
            if config.include.is_empty() {
                registry.require_loader(&config.name)?;
                return Err(BuildError::Other(format!(
                    "the loader `{}` in salp.build.loaders needs an `include` list: its extension doesn't say which files it reads",
                    config.name
                )));
            }
            if !config.bundles() {
                config.name = BuiltinLoader::UnbundledScript.name().into();
            }
            Ok(PreparedLoader {
                include: compile_globs(&config.include)?,
                exclude: config.exclude.as_deref().map(compile_globs).transpose()?,
                config,
            })
        })
        .collect()
}

pub(crate) fn select_loader<'a>(
    path: &Utf8Path,
    loaders: &'a [PreparedLoader],
) -> (Option<&'a LoaderConfig>, Option<String>) {
    let matches = |loader: &&PreparedLoader| {
        loader.include.is_match(path.as_str())
            && !loader
                .exclude
                .as_ref()
                .is_some_and(|exclude| exclude.is_match(path.as_str()))
    };
    // Loaders that yield read what the others leave, so sharing a file with
    // them is no overlap.
    let mut matched = loaders
        .iter()
        .filter(matches)
        .enumerate()
        .filter(|(index, loader)| *index == 0 || !loader.config.yields)
        .map(|(_, loader)| loader);
    let Some(first) = matched.next() else {
        return (None, None);
    };
    // Only an overlap needs the names; one match allocates nothing.
    let warning = matched.next().map(|second| {
        let names = [first, second]
            .into_iter()
            .chain(matched)
            .map(|loader| loader.config.name.as_str())
            .collect::<Vec<_>>();
        format!(
            "Multiple loaders match `{path}` ({}). Using `{}`.",
            names.join(", "),
            first.config.name
        )
    });
    (Some(&first.config), warning)
}

pub(crate) fn match_loader<'a>(
    path: &Utf8Path,
    loaders: &'a [PreparedLoader],
) -> Result<(Option<&'a LoaderConfig>, Option<String>), BuildError> {
    Ok(select_loader(path, loaders))
}

/// One warning per manifest that left scripts out of its pack. A script some
/// other entry bundled is in the build after all.
pub(crate) fn left_out_scripts(
    config: &ProjectConfig,
    mut left_out: BTreeMap<Utf8PathBuf, Vec<Utf8PathBuf>>,
    bundled: &BTreeSet<PathKey>,
) -> Vec<String> {
    let mut without_manifest = BTreeMap::<&str, Vec<Utf8PathBuf>>::new();
    for script in left_out.remove(Utf8Path::new("")).unwrap_or_default() {
        let root = salp_project_config::output::find_pack_id(config, &script)
            .and_then(|pack| config.packs.get(pack));
        let root = root.map_or(".", |root| root.trim_start_matches("./"));
        without_manifest.entry(root).or_default().push(script);
    }
    let without_manifest = without_manifest.into_iter().map(|(root, scripts)| {
        let why =
            format!("`{root}` has no manifest.json. Add one whose script module has an `entry`");
        (why, scripts)
    });
    let without_module = left_out.into_iter().map(|(manifest, scripts)| {
        let why = format!("`{manifest}` has no script module. Add one with an `entry`");
        (why, scripts)
    });
    without_manifest
        .chain(without_module)
        .filter_map(|(why, mut scripts)| {
            scripts.retain(|script| !bundled.contains(&PathKey::from(script)));
            let first = scripts.first()?;
            let what = match scripts.len() {
                1 => format!("`{first}` is"),
                2 => format!("`{first}` and 1 other script are"),
                count => format!("`{first}` and {} other scripts are", count - 1),
            };
            Some(format!(
                "{what} not in the build: {why}, or set `\"bundle\": false` in the `script` loader's options."
            ))
        })
        .collect()
}

/// Bundle dependency ownership includes any source-map children generated by an
/// unbundled script. Independently bundled entrypoints retain their outputs.
pub(crate) fn omit_bundled_sources(
    graph: &mut ModuleGraph,
    sources: &BTreeSet<PathKey>,
    config: &ProjectConfig,
) {
    let mut omitted = BTreeSet::new();
    let manifests = config
        .packs
        .values()
        .map(|root| PathKey::from(Utf8Path::new(root).join("manifest.json")))
        .collect::<BTreeSet<_>>();
    for path in sources {
        // Script imports can read pack metadata, but Minecraft still needs its
        // independently loaded and transformed manifest in the emitted pack.
        if manifests.contains(path) {
            continue;
        }
        if graph
            .get(path)
            .is_some_and(|node| node.loader == "script" && !node.source_omitted)
        {
            continue;
        }
        omitted.insert(path.clone());
        omitted.extend(graph.generated_children(path));
    }
    for path in omitted {
        if let Some(node) = graph.get_mut(&path) {
            node.omitted = true;
            node.source_omitted = true;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use salp_fs::{FsFuture, MemFs};
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// Counts combined snapshots apart from separate stats and reads.
    struct SnapshotFs {
        inner: MemFs,
        combined: AtomicUsize,
        separate: AtomicUsize,
    }

    impl ProjectFs for SnapshotFs {
        salp_fs::delegate_project_fs!(inner; write, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir);

        fn read<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<u8>> {
            self.separate.fetch_add(1, Ordering::SeqCst);
            self.inner.read(path)
        }

        fn metadata<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, FsMetadata> {
            self.separate.fetch_add(1, Ordering::SeqCst);
            self.inner.metadata(path)
        }

        fn read_with_metadata<'a>(
            &'a self,
            path: &'a Utf8Path,
        ) -> FsFuture<'a, (Vec<u8>, FsMetadata)> {
            Box::pin(async move {
                self.combined.fetch_add(1, Ordering::SeqCst);
                let bytes = self.inner.read(path).await?;
                let metadata = FsMetadata {
                    is_dir: false,
                    len: bytes.len() as u64,
                    modified_ns: Some(7),
                    version: None,
                };
                Ok((bytes, metadata))
            })
        }
    }

    #[tokio::test]
    async fn one_shot_capture_matches_a_fresh_retained_store() {
        let config =
            parse_project_config(r#"{"name":"capture","packs":{"behaviorPack":"BP"}}"#).unwrap();
        let pipeline = salp_std::BuiltinPipeline::new();
        let large = vec![0xfe; 256 * 1024];
        let larger = vec![0xff; 512 * 1024];
        for files in [
            vec![],
            vec![
                ("BP/textures/z.bin", larger.as_slice()),
                ("BP/textures/a.bin", large.as_slice()),
                ("BP/manifest.json", b"{}"),
            ],
            vec![
                ("BP/a.json", b"{}" as &[u8]),
                ("BP/a/b.json", b"null"),
                ("BP/raw.bin", b"\xff\x00"),
            ],
        ] {
            let fs = Arc::new(SnapshotFs {
                inner: MemFs::with_files(files),
                combined: AtomicUsize::new(0),
                separate: AtomicUsize::new(0),
            });
            let disk =
                inner::read_one_shot(fs.clone(), &config, &BuildOptions::default(), &pipeline)
                    .await
                    .unwrap();
            let mut retained = SourceCapture::new();
            let expected = inner::capture_sources(
                fs,
                &config,
                &BuildOptions::default(),
                &pipeline,
                &mut retained,
                None,
            )
            .await
            .unwrap();
            assert_eq!(disk.revision(), expected.snapshot.revision);
            for path in &disk.files {
                assert_eq!(disk.bytes(path), expected.snapshot.bytes(path));
            }
            let manifest = Utf8Path::new("./BP/manifest.json");
            assert_eq!(disk.bytes(manifest), expected.snapshot.bytes(manifest));
            assert!(disk
                .files
                .iter()
                .map(|path| path.as_str())
                .zip(&disk.states)
                .eq(retained
                    .file_states()
                    .as_map()
                    .iter()
                    .map(|(path, state)| (path.as_str(), state))));
            let (capture, actual) = disk.materialize();
            assert!(actual.snapshot.entries().eq(expected.snapshot.entries()));
            assert_eq!(
                capture.file_states().as_map(),
                retained.file_states().as_map()
            );
            assert!(capture.view.entries().eq(retained.view.entries()));
            for (key, source) in actual.snapshot.entries() {
                let held = capture.view.content(key.as_str().into()).unwrap();
                assert!(source.same(held));
            }
        }
    }

    #[tokio::test]
    async fn inputs_take_bytes_and_metadata_from_one_snapshot() {
        let fs = Arc::new(SnapshotFs {
            inner: MemFs::with_files([
                ("BP/a.json", b"a" as &[u8]),
                ("BP/b.json", b"bb"),
                ("RP/c.lang", b"ccc"),
            ]),
            combined: AtomicUsize::new(0),
            separate: AtomicUsize::new(0),
        });
        let paths = ["BP/a.json", "BP/b.json", "RP/c.lang"].map(Utf8PathBuf::from);
        let inputs = read_inputs(fs.clone(), &paths).await.unwrap();
        assert_eq!(inputs.len(), 3);
        for (input, bytes) in inputs.iter().zip(["a", "bb", "ccc"]) {
            assert_eq!(input.bytes(), bytes.as_bytes());
            assert_eq!(input.metadata.modified_ns, Some(7));
        }
        assert_eq!(fs.combined.load(Ordering::SeqCst), 3);
        assert_eq!(fs.separate.load(Ordering::SeqCst), 0);
        assert!(matches!(
            read_inputs(fs, &["BP/missing.json".into()]).await,
            Err(BuildError::Fs(salp_fs::FsError::NotFound { .. }))
        ));
    }
}
