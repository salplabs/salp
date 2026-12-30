//! Prepare a complete build transaction; publication belongs to the caller.

use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::io::Write as _;
use std::sync::Arc;

use camino::Utf8PathBuf;
use salp_fs::{PathKey, ProjectFs};
use salp_project_config::ProjectConfig;
use web_time::Instant;

use crate::queries::SourceCapture;
use salp_fs::PathSetExt;

use super::super::encode::{EarlyOutput, EarlyOutputs};
use super::super::partial::ColdScope;

use crate::cache::BuildCache;
use crate::graph::{ModuleContent, ModuleGraph, ModuleNode};
use crate::output_registry::OutputRegistry;

use super::super::session::BuildHost;
use super::super::types::{
    BuildError, BuildOptions, BuildPipeline, BuildProfile, BuildStats, PrepareContext,
};
use super::{
    capture_build_snapshot, input_parallelism, insert_loaded_at, load_inputs_parallel,
    match_loader, prepare_loaders, process_virtual_inputs, LoadInput, VirtualWork,
};

#[allow(clippy::too_many_arguments)]
pub(crate) async fn prepare_with_config_state(
    source_fs: Arc<dyn ProjectFs>,
    output_fs: Arc<dyn ProjectFs>,
    config: &ProjectConfig,
    options: BuildOptions,
    pipeline: &dyn BuildPipeline,
    capture: &mut SourceCapture,
    output_session_id: String,
    previous_cache: &BuildCache,
    scope: Option<&ColdScope>,
) -> Result<(BuildStats, BuildHost), BuildError> {
    let cache_fs = source_fs.clone();
    let (captured, cache) = futures_util::future::join(
        capture_sources(
            source_fs.clone(),
            config,
            &options,
            pipeline,
            capture,
            scope,
        ),
        previous_cache.reload(cache_fs.as_ref()),
    )
    .await;
    let captured = captured?;
    prepare_captured(
        source_fs,
        output_fs,
        config,
        options,
        pipeline,
        capture,
        output_session_id,
        captured,
        BuildScope::Retained(cache),
        scope,
    )
    .await
}

pub(super) enum BuildScope {
    OneShot,
    Retained(BuildCache),
}

/// Discovered and read sources, captured before anything is loaded.
pub(crate) struct CapturedSources {
    pub(crate) snapshot: salp_workspace::SourceSnapshot,
    pub(crate) files: Vec<Utf8PathBuf>,
    exclusions: salp_workspace::SourceExclusions,
    discovery_ms: u128,
    read_ms: u128,
}

pub(super) struct OneShotRead {
    pub(super) files: Vec<Utf8PathBuf>,
    pub(super) states: Vec<salp_cache::ProjectFileState>,
    reads: Vec<super::InputFile>,
    exclusions: salp_workspace::SourceExclusions,
    discovery_ms: u128,
    read_ms: u128,
}

impl OneShotRead {
    pub(super) fn bytes(&self, path: &camino::Utf8Path) -> Option<&[u8]> {
        use salp_fs::PathStr;
        let path = salp_fs::canonical_path_str(path.as_str());
        let index = self
            .files
            .binary_search_by(|file| PathStr::new(file.as_str()).cmp(PathStr::new(&path)))
            .ok()?;
        Some(self.reads[index].bytes())
    }

    pub(super) fn revision(&self) -> u64 {
        u64::from(!self.files.is_empty())
    }

    pub(super) fn materialize(self) -> (SourceCapture, CapturedSources) {
        let revision = self.revision();
        let entries = self
            .files
            .iter()
            .zip(self.reads)
            .zip(self.states)
            .map(|((path, input), state)| (PathKey::from(path), input.into_content(), state));
        let (capture, snapshot) = SourceCapture::from_disk_batch(revision, entries);
        (
            capture,
            CapturedSources {
                snapshot,
                files: self.files,
                exclusions: self.exclusions,
                discovery_ms: self.discovery_ms,
                read_ms: self.read_ms,
            },
        )
    }
}

pub(super) async fn read_one_shot(
    source_fs: Arc<dyn ProjectFs>,
    config: &ProjectConfig,
    options: &BuildOptions,
    pipeline: &dyn BuildPipeline,
) -> Result<OneShotRead, BuildError> {
    pipeline.registry().check_cancelled()?;
    pipeline.registry().set_profile_enabled(options.profile);
    let phase_started = Instant::now();
    let exclusions = super::build_exclusions(source_fs.as_ref(), config, options).await;
    let files =
        super::discover_pack_files_with_exclusions(source_fs.as_ref(), config, &exclusions).await?;
    let read_started = Instant::now();
    let reads = super::read_inputs(source_fs, &files).await?;
    if reads.len() != files.len() {
        return Err(BuildError::Other(
            "Source read batch did not match discovery".into(),
        ));
    }
    let fingerprint = |input: &super::InputFile| match &input.shared {
        Some(source) => {
            super::super::fingerprint::source_state_from_source(source, input.modified_ns)
        }
        None => super::source_state_from_bytes(&input.owned, input.modified_ns, None),
    };
    #[cfg(feature = "native")]
    let states =
        if crate::cache::should_hash_in_parallel(reads.iter().map(|input| match &input.shared {
            Some(salp_fs::SharedSource::Text(text)) => text.len(),
            _ => input.bytes().len(),
        })) {
            use rayon::prelude::*;
            reads.par_iter().map(fingerprint).collect()
        } else {
            reads.iter().map(fingerprint).collect()
        };
    #[cfg(not(feature = "native"))]
    let states = reads.iter().map(fingerprint).collect();
    Ok(OneShotRead {
        files,
        states,
        reads,
        exclusions,
        discovery_ms: read_started.duration_since(phase_started).as_millis(),
        read_ms: read_started.elapsed().as_millis(),
    })
}

pub(crate) async fn capture_sources(
    source_fs: Arc<dyn ProjectFs>,
    config: &ProjectConfig,
    options: &BuildOptions,
    pipeline: &dyn BuildPipeline,
    sources: &mut SourceCapture,
    scope: Option<&ColdScope>,
) -> Result<CapturedSources, BuildError> {
    pipeline.registry().check_cancelled()?;
    pipeline.registry().set_profile_enabled(options.profile);
    let phase_started = Instant::now();
    let exclusions = super::build_exclusions(source_fs.as_ref(), config, options).await;
    // A finalizer or a hook for every module may look at any file.
    let copied = (options.evaluate_only
        && !pipeline.registry().has_project_global_hooks()
        && config
            .salp
            .build
            .finalizers
            .iter()
            .flatten()
            .next()
            .is_none())
    .then(|| prepare_loaders(config, pipeline.registry()))
    .transpose()?;
    let unread = |path: &camino::Utf8Path| {
        copied.as_ref().is_some_and(|loaders| {
            salp_workspace::classify_workspace_path(path) != salp_workspace::WorkspacePathKind::Text
                && super::select_loader(path, loaders).0.is_none()
                // Hooks that read it need its content.
                && !pipeline.registry().reading_bindings().any(|binding| {
                    let reads = binding.reads.as_ref();
                    reads.is_some_and(|reads| reads.is_match(path.as_str()))
                })
        })
    };
    let (snapshot, files, read_started) = capture_build_snapshot(
        source_fs.clone(),
        config,
        sources,
        &exclusions,
        scope,
        unread,
    )
    .await?;
    Ok(CapturedSources {
        snapshot,
        files,
        exclusions,
        discovery_ms: read_started.duration_since(phase_started).as_millis(),
        read_ms: read_started.elapsed().as_millis(),
    })
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn prepare_captured(
    source_fs: Arc<dyn ProjectFs>,
    output_fs: Arc<dyn ProjectFs>,
    config: &ProjectConfig,
    options: BuildOptions,
    pipeline: &dyn BuildPipeline,
    capture: &mut SourceCapture,
    output_session_id: String,
    captured: CapturedSources,
    build_scope: BuildScope,
    scope: Option<&ColdScope>,
) -> Result<(BuildStats, BuildHost), BuildError> {
    let CapturedSources {
        snapshot,
        files,
        exclusions,
        discovery_ms,
        read_ms,
    } = captured;
    let input_revision = snapshot.revision;
    let loaders = prepare_loaders(config, pipeline.registry())?;
    let mut stats = BuildStats {
        files_discovered: scope.map_or(files.len(), |scope| scope.files_discovered),
        input_revision,
        ..Default::default()
    };
    let pipeline_key = pipeline.registry().cache_key().to_owned();
    let is_one_shot = matches!(build_scope, BuildScope::OneShot);
    // Ownership remains authoritative even when transform/output reuse is disabled.
    let allow_direct = scope.is_none()
        && is_one_shot
        && !options.profile
        && !pipeline.registry().has_project_global_hooks()
        && config
            .salp
            .build
            .finalizers
            .iter()
            .flatten()
            .next()
            .is_none();
    let cache = match build_scope {
        BuildScope::Retained(cache) => cache,
        BuildScope::OneShot => BuildCache::load(source_fs.as_ref(), options.mode).await,
    };
    let mut profile = options.profile.then(|| BuildProfile {
        discovery_ms,
        read_ms,
        peak_parallelism: 1,
        ..Default::default()
    });

    let (graph, virtual_backups, virtual_writers, direct, early) = discover_and_load_modules(
        source_fs.clone(),
        config,
        capture,
        &options,
        pipeline,
        &loaders,
        &mut stats,
        &mut profile,
        &snapshot,
        &files,
        allow_direct,
    )
    .await?;

    let targets = Arc::new(
        options
            .targets
            .resolve(config, |path| snapshot.bytes(path))
            .for_output(output_fs.as_ref())
            .await?,
    );
    let mut host = BuildHost {
        source_fs,
        output_fs,
        config: config.clone(),
        options,
        targets,
        loaders,
        graph,
        pipeline_key,
        cache,
        virtual_backups,
        virtual_writers,
        output_registry: OutputRegistry::default(),
        finalizer_runs: Default::default(),
        built: Default::default(),
        warmed: true,
        output_session_id,
        pending_output: None,
        capture: std::mem::take(capture),
        exclusions,
        rolled_back_sources: false,
    };
    let result = async {
        let mut dirty: BTreeSet<_> = host.graph.live_ids().collect();
        // Independent one-shot modules still use the registry for all destinations,
        // identity rewriting, built packs and clone selection.
        if direct {
            host.output_registry = OutputRegistry::from_graph(&host.graph, config, &host.targets);
        } else {
            let transform_calls = dirty.len();
            let transformed = host.transform_modules(&dirty, pipeline)?;
            // A partial build loads what the changed modules import, but writes
            // only the changed modules and the virtual ones they generate.
            if let Some(scope) = scope {
                dirty.retain(|&id| {
                    host.graph.node_at(id).is_some_and(|node| {
                        scope
                            .emit
                            .contains_path(node.generated_by.as_ref().unwrap_or(&node.source_path))
                    })
                });
            }
            host.output_registry = OutputRegistry::from_graph(&host.graph, config, &host.targets);
            let evaluation =
                host.finalize_modules(&mut dirty, pipeline, transformed, BTreeSet::new())?;
            if let Some(profile) = &mut profile {
                profile.transform_ms = evaluation.transform_ms;
                profile.transform_calls = transform_calls;
                profile.finalize_ms = evaluation.finalize_ms;
                profile.finalize_count = evaluation.finalize_count;
            }
        }
        stats.profile = profile;
        let inputs = host.output_inputs(&dirty, &BTreeSet::new(), &mut stats)?;
        let prunable = match scope {
            Some(scope) => scope.prune.clone(),
            None => host
                .targets
                .owned_roots()
                .into_iter()
                .flat_map(|root| host.cache.outputs_under(&root))
                .map(PathKey::from)
                .collect(),
        };
        let mut pending = host
            .prepare_output_batch(
                inputs,
                prunable,
                early,
                input_revision,
                pipeline,
                &mut stats,
            )
            .await?;
        // Only an unscoped build evaluated every module.
        pending.complete = scope.is_none();
        for warning in &stats.warnings {
            // Unlike `eprintln!`, this doesn't panic when nobody reads it.
            let _ = writeln!(std::io::stderr(), "warning: {warning}");
        }
        if let Some(profile) = &mut stats.profile {
            profile.plugin_hooks = pipeline.registry().hook_profile();
            let (hits, misses) = pipeline.script_cache_profile();
            profile.script_cache_hits = hits;
            profile.script_cache_misses = misses;
        }
        pending.stats = stats.clone();
        host.pending_output = Some(pending);
        Ok(stats)
    }
    .await;
    *capture = std::mem::take(&mut host.capture);
    result.map(|stats| (stats, host))
}

/// A text file of a pure builtin loader, with the loader's name and options.
type PureLoad<'a> = (
    salp_fs::FileId,
    &'a Utf8PathBuf,
    Option<&'a salp_project_config::LoaderConfig>,
    &'a str,
    salp_project_config::builtins::BuiltinLoader,
    crate::queries::LoaderOptions,
    &'a salp_json::Revision,
);

#[allow(clippy::too_many_arguments)]
async fn discover_and_load_modules(
    source_fs: Arc<dyn ProjectFs>,
    config: &ProjectConfig,
    capture: &mut SourceCapture,
    options: &BuildOptions,
    pipeline: &dyn BuildPipeline,
    loaders: &[super::PreparedLoader],
    stats: &mut BuildStats,
    profile: &mut Option<BuildProfile>,
    snapshot: &salp_workspace::SourceSnapshot,
    files: &[Utf8PathBuf],
    allow_direct: bool,
) -> Result<
    (
        ModuleGraph,
        BTreeMap<PathKey, ModuleNode>,
        BTreeMap<PathKey, BTreeSet<PathKey>>,
        bool,
        EarlyOutputs,
    ),
    BuildError,
> {
    let load_started = Instant::now();
    let (mut graph, ids) = ModuleGraph::with_sources(files.iter().map(|path| path.as_str()));
    let mut virtual_queue = VecDeque::new();
    let mut virtual_backups = BTreeMap::new();
    let mut virtual_writers = BTreeMap::new();
    let mut load_inputs = Vec::new();
    let registry = pipeline.registry();
    let reads = registry.prepare_reads(files);
    let mut pure: Vec<PureLoad<'_>> = Vec::with_capacity(files.len());
    for (path, &id) in files.iter().zip(&ids) {
        let (loader, overlap) = match_loader(path, loaders)?;
        if let Some(msg) = overlap {
            stats.warnings.push(msg);
        }
        let loader_name = loader
            .as_ref()
            .map(|loader| loader.name.as_str())
            .unwrap_or("passthrough");
        if let (Some(builtin), Some(salp_workspace::SourceContent::Text(text))) = (
            super::query_builtin(registry, loader),
            snapshot.content(path),
        ) {
            let options = capture.loader_options(loader);
            pure.push((id, path, loader, loader_name, builtin, options, text));
            continue;
        }

        // Effecting loaders stay on the host and feed subsequent pure stage values.
        // Do not consult BuildCache artifacts for these slices.
        let bytes = match snapshot.bytes(path) {
            Some(bytes) => bytes,
            None if options.evaluate_only => &[],
            None => unreachable!("captured snapshot must contain every discovered file"),
        };
        load_inputs.push(LoadInput {
            id,
            path: path.clone(),
            loader,
            bytes,
            prepared: Default::default(),
        });
    }
    let mode = options.mode;
    let evaluate_only = options.evaluate_only;
    // A file no other one changes is parsed, encoded, hashed and dropped here.
    let load_pure = |(_, path, _, name, builtin, options, text): &PureLoad<'_>| {
        registry.check_cancelled()?;
        let mut loaded = crate::queries::load_text(path, text, *builtin, mode, options)?;
        let early = (!evaluate_only
            && !loaded.passthrough
            && !loaded.omit
            && loaded.transformers.is_empty()
            && registry.uses_builtin_encoder(name))
        .then(|| {
            let output = &loaded.output_path;
            let bytes = pipeline.encode_builtin(&config.packs, output, &loaded.content, mode);
            loaded.content = loaded.content.closed();
            EarlyOutput {
                content: loaded.content.clone(),
                record: crate::cache::CachedOutput::from_bytes(bytes.bytes()),
                bytes,
            }
        });
        Ok::<_, BuildError>((loaded, early))
    };
    #[cfg(feature = "native")]
    let loaded_pure: Vec<_> = if pure.len() >= crate::build::PARALLEL_MODULES {
        use rayon::prelude::*;
        pure.par_iter().map(load_pure).collect()
    } else {
        pure.iter().map(load_pure).collect()
    };
    #[cfg(not(feature = "native"))]
    let loaded_pure: Vec<_> = pure.iter().map(load_pure).collect();
    let mut early = EarlyOutputs::default();
    let mut cached_loads = Vec::with_capacity(loaded_pure.len());
    // Finishing may run an extension's `resolve`. It stays on this thread:
    // the shared pool would keep the script engine and its variables.
    for ((id, path, loader, loader_name, _, _, text), loaded) in pure.into_iter().zip(loaded_pure) {
        let (mut loaded, output) = loaded?;
        early.extend(output.map(|output| (id, output)));
        if let Some(loader) = loader {
            super::finish_load(
                registry,
                loader,
                path,
                salp_pipeline::TransformerSource::Text(text),
                &reads,
                &mut loaded,
            )?;
        }
        cached_loads.push((id, path.clone(), loader_name, loaded));
    }
    let direct = allow_direct
        && (load_inputs.is_empty()
            || (load_inputs.iter().all(|input| input.loader.is_none())
                && registry.builtin_loader("passthrough").is_some()
                && registry.uses_builtin_encoder("passthrough")))
        && cached_loads.iter().all(|(_, _, loader, loaded)| {
            loaded.transformers.is_empty()
                && !loaded.omit
                && loaded.children.is_empty()
                && loaded.virtual_files.is_empty()
                && registry
                    .builtin_loader(loader)
                    .is_some_and(|builtin| builtin.capabilities().query_owned)
                && registry.uses_builtin_encoder(loader)
        });
    for (id, path, loader, loaded) in cached_loads {
        insert_loaded_at(&mut graph, id, path, loader, loaded);
    }
    if direct {
        for input in load_inputs {
            let content = match snapshot.content(&input.path) {
                Some(content) => ModuleContent::Bytes(content.clone()),
                None => ModuleContent::bytes(input.bytes),
            };
            graph.insert_at(
                input.id,
                ModuleNode::new(
                    input.path.clone(),
                    input.path.clone(),
                    "passthrough".into(),
                    content,
                    vec![],
                    true,
                ),
            );
        }
        return Ok((graph, virtual_backups, virtual_writers, true, early));
    }
    let initial_load = load_started.elapsed();
    let script_prepare_started = Instant::now();
    // Only effecting loaders read fingerprints and sources, and only their
    // outputs queue virtual files; builds of cached loads need neither copy.
    let effecting = !load_inputs.is_empty();
    let prepare_fingerprints = if effecting {
        capture.shared_file_states()
    } else {
        Default::default()
    };
    let mut bundled_sources = BTreeSet::new();
    let mut left_out = BTreeMap::<_, Vec<_>>::new();
    let restricted_program = salp_bundler::RestrictedScriptProgram::default();
    let script_session =
        crate::queries::ScriptSession::with_restricted_program(capture, &restricted_program);
    let prepared = futures_util::future::join_all(load_inputs.iter().map(|input| async {
        let Some(loader) = &input.loader else {
            return Ok::<_, BuildError>(None);
        };
        pipeline
            .prepare_load(
                source_fs.as_ref(),
                &loader.name,
                &input.path,
                input.bytes,
                &PrepareContext::new(&*prepare_fingerprints)
                    .with_load(options.mode, loader.options.as_ref(), Some(snapshot))
                    .with_compiler(&script_session),
            )
            .await
            .map_err(BuildError::from)
            .map(Some)
    }))
    .await;
    for (input, prepared) in load_inputs.iter().zip(&prepared) {
        if prepared.is_ok() {
            script_session.finish(&input.path);
        }
    }
    drop(script_session);
    drop(restricted_program);
    capture.retain_script_entries(
        &load_inputs
            .iter()
            .filter(|input| {
                input
                    .loader
                    .as_ref()
                    .is_some_and(|loader| loader.name == "script")
            })
            .map(|input| PathKey::from(&input.path))
            .collect(),
    );
    for (input, prepared) in load_inputs.iter_mut().zip(prepared) {
        if let Some(prepared) = prepared? {
            bundled_sources.extend(prepared.bundled_sources.iter().map(PathKey::from));
            if let Some(manifest) = prepared.no_script_module.clone() {
                left_out
                    .entry(manifest)
                    .or_default()
                    .push(input.path.clone());
            }
            input.prepared = prepared;
        }
    }
    stats
        .warnings
        .extend(super::left_out_scripts(config, left_out, &bundled_sources));
    if let Some(profile) = profile {
        profile.script_prepare_ms = script_prepare_started.elapsed().as_millis();
    }
    let load_call_count = load_inputs
        .iter()
        .filter(|input| input.loader.is_some())
        .count();
    let load_phase_started = Instant::now();
    let loaded_inputs = load_inputs_parallel(&load_inputs, options.mode, pipeline, &reads);
    for (input, loaded) in load_inputs.iter().zip(loaded_inputs) {
        let loaded = loaded?;
        if let Some(loader) = &input.loader {
            let loaded = loaded.expect("load result prepared");
            if let (Some(profile), Some(generator)) = (&mut *profile, &loaded.generator_profile) {
                profile.generators.push(generator.clone());
            }
            let virtual_files = loaded.virtual_files.clone();
            insert_loaded_at(
                &mut graph,
                input.id,
                input.path.clone(),
                &loader.name,
                loaded,
            );
            virtual_queue.extend(virtual_files.into_iter().map(|file| VirtualWork {
                producer: input.path.clone(),
                root: input.path.clone(),
                path: file.path.to_string(),
                bytes: file.bytes,
            }));
            if matches!(loader.name.as_str(), "generator" | "script") {
                super::record_script_imports(
                    &mut graph,
                    input.id,
                    &input.prepared.imports,
                    source_fs.as_ref(),
                    capture,
                    None,
                )
                .await?;
            }
        } else {
            graph.insert_at(
                input.id,
                ModuleNode::new(
                    input.path.clone(),
                    input.path.clone(),
                    "passthrough".into(),
                    snapshot.content(&input.path).map_or_else(
                        || ModuleContent::bytes(input.bytes),
                        |content| ModuleContent::Bytes(content.clone()),
                    ),
                    vec![],
                    true,
                ),
            );
        }
    }
    process_virtual_inputs(
        &mut virtual_queue,
        capture,
        source_fs.as_ref(),
        config,
        loaders,
        pipeline,
        options.mode,
        &*prepare_fingerprints,
        &reads,
        &mut graph,
        &mut virtual_backups,
        &mut virtual_writers,
        &mut stats.warnings,
        None,
    )
    .await?;
    super::omit_bundled_sources(&mut graph, &bundled_sources, config);
    graph.collect_dependencies();
    graph.check_acyclic()?;
    if let Some(profile) = profile {
        profile.load_ms = (initial_load + load_phase_started.elapsed()).as_millis();
        profile.peak_parallelism = input_parallelism();
        profile.load_calls = load_call_count;
    }
    Ok((graph, virtual_backups, virtual_writers, false, early))
}
