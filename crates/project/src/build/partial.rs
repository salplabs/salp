//! Partial cold builds: a new process builds only the sources that changed
//! since the last build and everything that imports them.
//!
//! A full build saves each module's direct imports and the outputs it wrote
//! (the module graph) beside its trusted inputs (see [`super::stamp`]). The
//! next fresh session compares every source's size and modification time with
//! that record. When only existing files changed, it loads the changed files,
//! the modules that import them and what those import, writes only the
//! changed modules' outputs and removes only their old outputs that went away.
//! Everything else stays as the last build left it.
//!
//! It falls back to a full build when files were added or removed (an added
//! file can satisfy an import that didn't resolve before), when a finalizer or
//! a project-global hook reads the whole project, when the record is missing
//! or was made with other settings, and when most of the project changed.

use std::collections::BTreeSet;

use salp_fs::PathKey;

#[cfg(not(target_arch = "wasm32"))]
pub(crate) use native::*;

/// What a partial cold build reads, writes and may remove.
pub(crate) struct ColdScope {
    /// Sources to read and load.
    pub(crate) load: BTreeSet<PathKey>,
    /// Sources whose outputs this build writes.
    pub(crate) emit: BTreeSet<PathKey>,
    /// The outputs those sources wrote last time; any not written again are removed.
    pub(crate) prune: BTreeSet<PathKey>,
    /// Every source of the project.
    pub(crate) files_discovered: usize,
}

#[cfg(not(target_arch = "wasm32"))]
mod native {
    use std::collections::{BTreeMap, BTreeSet};

    use camino::{Utf8Path, Utf8PathBuf};
    use salp_cache::CacheCatalog;
    use salp_fs::{canonical_path_str, is_within, PathKey, PathMapExt, ProjectFs};
    use salp_project_config::ProjectConfig;
    use serde::{Deserialize, Serialize};

    use super::super::outside;
    use super::super::session::BuildHost;
    use super::super::stamp::{self, StampInputs, TrustedInput, TrustedSources, STAMP_VERSION};
    use super::super::types::{BuildOptions, BuildPipeline, BuildStats};
    use super::ColdScope;
    use crate::cache::{CachedOutput, OutputTimes};

    /// A partial build's scope with the records it merges into afterwards.
    pub(crate) struct PartialPlan {
        pub(crate) scope: ColdScope,
        pub(crate) checked_outputs: String,
        recorded: TrustedSources,
        graph: GraphRecord,
        /// Every source of the project, by its place in `recorded`.
        discovered: BTreeMap<PathKey, usize>,
    }

    /// One module of the last build: its direct imports and the outputs it wrote,
    /// including those of virtual modules it generated.
    #[derive(Debug, Clone, Default, Serialize, Deserialize)]
    struct RecordedModule {
        imports: Vec<String>,
        outputs: Vec<String>,
        /// Whether it hides dependencies' outputs, which a change to it can
        /// show or hide again: only a full build gets those right.
        omits: bool,
        /// Pack files that are part of its bundle instead of outputs of their
        /// own. Losing or gaining one takes a full build as well.
        bundles: Vec<String>,
    }

    #[derive(Debug, Clone, Default, Serialize, Deserialize)]
    struct GraphRecord {
        modules: BTreeMap<String, RecordedModule>,
        /// Each script entry with the paths its bundle looked at, `(path,
        /// subtree)`: a change at or below one rebuilds the entry.
        scripts: BTreeMap<String, Vec<(String, bool)>>,
    }

    fn graph_name(options: &BuildOptions) -> String {
        format!("{}-graph.json", options.mode.as_str())
    }

    /// Builds that may run partially: stamped builds of projects whose every
    /// output depends only on recorded imports.
    fn eligible(
        config: &ProjectConfig,
        options: &BuildOptions,
        pipeline: &dyn BuildPipeline,
    ) -> bool {
        stamp::applies(options, pipeline)
            && config
                .salp
                .build
                .finalizers
                .as_ref()
                .is_none_or(|finalizers| finalizers.is_empty())
    }

    /// A change in the bundled pack files can expose an output or a warning
    /// about a script whose pack has no script module.
    fn bundled<'a>(host: &'a BuildHost, entry: &Utf8Path) -> impl Iterator<Item = &'a str> {
        let graph = host.capture.script_graph(entry);
        let sources = graph.into_iter().flat_map(|graph| graph.bundled_sources());
        sources
            .filter(move |path| outside::in_packs(host, path))
            .map(|path| path.as_str())
    }

    /// The modules of `host`'s graph as recorded for the next process.
    fn graph_of(host: &BuildHost) -> GraphRecord {
        let mut modules = BTreeMap::<String, RecordedModule>::new();
        // A generated module is recorded under the source that generates it,
        // so importing it depends on that source.
        let owners = host
            .graph
            .nodes()
            .filter_map(|node| Some((node.source_path.as_str(), node.generated_by.as_ref()?)))
            .collect::<BTreeMap<_, _>>();
        for id in host.graph.live_ids() {
            let Some(node) = host.graph.node_at(id) else {
                continue;
            };
            if node.finalized_by.is_some() {
                continue;
            }
            let owner = node.generated_by.as_ref().unwrap_or(&node.source_path);
            let module = modules.entry(owner.to_string()).or_default();
            module.omits |= !node.omitted_dependencies.is_empty();
            module
                .bundles
                .extend(bundled(host, &node.source_path).map(str::to_owned));
            module.imports.extend(node.imports.iter().map(|path| {
                owners
                    .get(path.as_str())
                    .map_or(path.as_str(), |owner| owner.as_str())
                    .to_owned()
            }));
            if let Some(mapping) = host.output_registry.mapping_for(id) {
                if !mapping.omitted {
                    module.outputs.extend(
                        mapping
                            .resolved_paths()
                            .map(|path| path.as_str().to_owned()),
                    );
                }
            }
        }
        for module in modules.values_mut() {
            module.imports.sort();
            module.imports.dedup();
            module.outputs.sort();
            module.outputs.dedup();
        }
        let scripts = host
            .capture
            .script_observations()
            .map(|(entry, observed)| {
                (
                    entry.as_str().to_owned(),
                    observed
                        .iter()
                        .map(|(path, subtree)| (path.to_string(), *subtree))
                        .collect(),
                )
            })
            .collect();
        GraphRecord { modules, scripts }
    }

    /// Save `host`'s graph after a full build that recorded its trusted
    /// inputs, or forget the last one if it didn't. The graph and stamp
    /// share a key so a failed graph write cannot pair two different builds.
    pub(crate) async fn record_full(
        host: &BuildHost,
        pipeline: &dyn BuildPipeline,
        key: Option<&str>,
    ) {
        let store = CacheCatalog::project().build();
        let fs = host.source_fs.as_ref();
        let name = graph_name(&host.options);
        // Plugins may read files without recording an import, so only a graph
        // without them says everything a change affects.
        match key.filter(|_| {
            eligible(&host.config, &host.options, pipeline) && host.graph_is_recorded(pipeline)
        }) {
            Some(key) => {
                let _ = store
                    .save_versioned(fs, &name, STAMP_VERSION, key, &graph_of(host))
                    .await;
            }
            None => {
                let _ = fs.remove_file(&store.path(&name)).await;
            }
        }
    }

    /// The scope of a partial build of what changed since the last recorded one,
    /// or `None` to build everything.
    pub(crate) async fn plan(
        source_fs: &dyn ProjectFs,
        output_fs: &dyn ProjectFs,
        config: &ProjectConfig,
        options: &BuildOptions,
        pipeline: &dyn BuildPipeline,
        recorded: TrustedSources,
        changed: Vec<String>,
    ) -> Option<(PartialPlan, OutputTimes<CachedOutput>)> {
        if !eligible(config, options, pipeline) {
            return None;
        }
        let store = CacheCatalog::project().build();
        let targets = stamp::resolve_targets(source_fs, output_fs, config, options)
            .await
            .ok()?;
        let stamp_key = stamp::key_of(
            config,
            &targets,
            options,
            pipeline,
            recorded
                .files
                .iter()
                .map(|input| (input.path.as_str(), input.fingerprint.as_str())),
            &recorded.rules,
            outside::identities(&recorded.outside),
        )?;
        let graph = store
            .load_versioned::<GraphRecord>(
                source_fs,
                &graph_name(options),
                STAMP_VERSION,
                &stamp_key,
            )
            .await?;
        if changed.iter().any(|path| !graph.modules.contains_key(path)) {
            return None;
        }
        // Outputs it doesn't rebuild must be exactly what the last build left.
        let (checked_outputs, observed) =
            stamp::outputs_match(source_fs, output_fs, &targets, options, &stamp_key).await?;
        // Every module that imports a changed one, transitively, builds again.
        let mut dependents = BTreeMap::<&str, Vec<&str>>::new();
        for (path, module) in &graph.modules {
            for import in &module.imports {
                dependents
                    .entry(import.as_str())
                    .or_default()
                    .push(path.as_str());
            }
        }
        let mut emit = BTreeSet::new();
        let mut pending = changed.iter().map(String::as_str).collect::<Vec<_>>();
        // Bundles that looked at a changed path, as the retained rebuild decides.
        for (entry, observed) in &graph.scripts {
            let looked_at = |changed: &str| {
                observed.iter().any(|(path, subtree)| {
                    let (changed, path) = (Utf8Path::new(changed), Utf8Path::new(path));
                    changed == path
                        || (*subtree && changed.starts_with(path))
                        || path.starts_with(changed)
                })
            };
            if changed.iter().any(|changed| looked_at(changed)) {
                pending.push(entry.as_str());
            }
        }
        // A labeled pack's manifest and language files are emitted together.
        let names = targets
            .branded_packs(config)
            .iter()
            .map(|pack| {
                let modules = graph
                    .modules
                    .iter()
                    .filter(|(_, module)| {
                        module
                            .outputs
                            .iter()
                            .filter_map(|output| pack.inside(output))
                            .any(salp_export::names_pack)
                    })
                    .map(|(path, _)| path.as_str())
                    .collect::<Vec<_>>();
                (pack.has_identity, modules)
            })
            .collect::<Vec<_>>();
        loop {
            while let Some(path) = pending.pop() {
                if emit.insert(path) {
                    pending.extend(dependents.get(path).into_iter().flatten().copied());
                }
            }
            for (always, modules) in &names {
                if *always || modules.iter().any(|path| emit.contains(path)) {
                    pending.extend(modules.iter().filter(|path| !emit.contains(*path)));
                }
            }
            if pending.is_empty() {
                break;
            }
        }
        if emit
            .iter()
            .any(|path| graph.modules.get(*path).is_some_and(|module| module.omits))
        {
            return None;
        }
        // They load with everything they import, transitively, and the manifests.
        let mut load = BTreeSet::new();
        let mut pending = emit.iter().copied().collect::<Vec<_>>();
        while let Some(path) = pending.pop() {
            if load.insert(path) {
                if let Some(module) = graph.modules.get(path) {
                    pending.extend(module.imports.iter().map(String::as_str));
                }
            }
        }
        let manifests = stamp::manifest_paths(config);
        let mut load = load
            .into_iter()
            .map(|path| PathKey::from(Utf8PathBuf::from(path).as_path()))
            .collect::<BTreeSet<_>>();
        load.extend(manifests.iter().map(|path| PathKey::from(path.as_path())));
        // Past half the project, a full build reads about as much.
        if load.len() * 2 > recorded.files.len() {
            return None;
        }
        // Like a full build, never outside of the folders this build owns.
        let owned = targets.owned_roots();
        let owned = |path: &&String| {
            let mut roots = owned.iter();
            roots.any(|root| is_within(path, &canonical_path_str(root.as_str())))
        };
        let prune = emit
            .iter()
            .filter_map(|path| graph.modules.get(*path))
            .flat_map(|module| &module.outputs)
            .filter(owned)
            .map(|path| PathKey::from(Utf8PathBuf::from(path).as_path()))
            .collect();
        let emit = emit
            .into_iter()
            .map(|path| PathKey::from(Utf8PathBuf::from(path).as_path()))
            .collect();
        Some((
            PartialPlan {
                checked_outputs,
                scope: ColdScope {
                    load,
                    emit,
                    prune,
                    files_discovered: recorded.files.len(),
                },
                graph,
                discovered: recorded
                    .files
                    .iter()
                    .enumerate()
                    .map(|(at, file)| (PathKey::from(Utf8Path::new(&file.path)), at))
                    .collect(),
                recorded,
            },
            observed,
        ))
    }

    /// Whether a module the partial build rebuilt now hides dependencies'
    /// outputs, which modules it didn't rebuild may have published.
    pub(crate) fn omits(host: &BuildHost, plan: &PartialPlan) -> bool {
        plan.scope.emit.iter().any(|path| {
            host.graph
                .file_id(path.as_path())
                .and_then(|id| host.graph.node_at(id))
                .is_some_and(|node| !node.omitted_dependencies.is_empty())
        })
    }

    /// Whether a script the partial build bundled again now holds other pack
    /// files: those it dropped need outputs of their own, and those it took in
    /// lose theirs.
    pub(crate) fn rebundles(host: &BuildHost, plan: &PartialPlan) -> bool {
        plan.scope.emit.iter().any(|path| {
            let recorded = plan.graph.modules.get(path.as_str());
            recorded.is_some_and(|module| !bundled(host, path).eq(module.bundles.iter()))
        })
    }

    /// Whether a module the partial build rebuilt now imports or references
    /// a source it didn't load, which only a full build reads: the last
    /// build's graph didn't know about the edge.
    pub(crate) fn reaches_unloaded(host: &BuildHost, plan: &PartialPlan) -> bool {
        plan.scope.emit.iter().any(|path| {
            let Some(id) = host.graph.file_id(path.as_path()) else {
                return false;
            };
            let unloaded = |dependency: &PathKey| {
                !plan.scope.load.contains(dependency) && plan.discovered.contains_key(dependency)
            };
            host.graph
                .node_at(id)
                .is_some_and(|node| node.imports.iter().any(unloaded))
                || host
                    .graph
                    .references_of(id)
                    .iter()
                    .any(|&dependency| unloaded(&host.graph.key_of(dependency)))
        })
    }

    /// Whether a source the partial build only read, without rebuilding its
    /// outputs, was saved since the changed sources were found. Its other
    /// dependents would keep what they have from the old one.
    pub(crate) fn outdated(host: &BuildHost, plan: &PartialPlan) -> bool {
        if plan.recorded.rules != host.exclusions.ignore().rules_key() {
            return true;
        }
        let sources = host.capture.file_states().as_map().iter();
        sources
            .filter(|(path, _)| !plan.scope.emit.contains(*path))
            .any(|(path, read)| {
                plan.discovered
                    .get(path)
                    .is_some_and(|&at| plan.recorded.files[at].fingerprint != read.fingerprint)
            })
    }

    /// Whether the partial build `host` prepared writes an output where a
    /// module it didn't rebuild wrote one, which a full build reports as a
    /// collision.
    pub(crate) fn collides(host: &BuildHost, plan: &PartialPlan) -> bool {
        let kept = plan
            .graph
            .modules
            .iter()
            .filter(|(path, _)| {
                !plan
                    .scope
                    .emit
                    .contains(&PathKey::from(Utf8Path::new(path.as_str())))
            })
            .flat_map(|(_, module)| module.outputs.iter().map(String::as_str))
            .collect::<BTreeSet<_>>();
        graph_of(host)
            .modules
            .iter()
            .filter(|(path, _)| {
                plan.scope
                    .emit
                    .contains(&PathKey::from(Utf8Path::new(path.as_str())))
            })
            .flat_map(|(_, module)| &module.outputs)
            .any(|output| kept.contains(output.as_str()))
    }

    /// After a partial build of `scope`, update the trusted inputs, the graph and
    /// the stamp so the next process sees the whole project as built.
    pub(crate) async fn record_partial(
        host: &BuildHost,
        pipeline: &dyn BuildPipeline,
        stats: &BuildStats,
        plan: PartialPlan,
        read_started_ns: u128,
    ) {
        let scope = &plan.scope;
        let store = CacheCatalog::project().build();
        let fs = host.source_fs.as_ref();
        let inputs = stamp::inputs_name(&host.options);
        let graph_name = graph_name(&host.options);
        let loaded = stamp::trusted_inputs(host, read_started_ns);
        let found = if stats.warnings.is_empty() && host.graph_is_recorded(pipeline) {
            let discovered = |path: &Utf8Path| plan.discovered.contains_path(path);
            outside::observed(host, &discovered, read_started_ns)
                .await
                .and_then(|found| outside::merged(plan.recorded.outside, found))
        } else {
            None
        };
        let merged = loaded.zip(found).map(|(loaded, outside)| {
            let mut loaded = loaded
                .into_iter()
                .map(|input| (input.path.clone(), input))
                .collect::<BTreeMap<_, _>>();
            let checked_ns = plan.recorded.checked_ns;
            let files = plan
                .recorded
                .files
                .into_iter()
                .map(|input| loaded.remove(&input.path).unwrap_or(input))
                .collect::<Vec<TrustedInput>>();
            TrustedSources {
                files,
                outside,
                rules: plan.recorded.rules,
                checked_ns,
            }
        });
        let Some(sources) = merged else {
            // Something read now can't be trusted by metadata yet: build fully next time.
            stamp::clear(fs, &host.options).await;
            let _ = fs.remove_file(&store.path(&inputs)).await;
            let _ = fs.remove_file(&store.path(&graph_name)).await;
            return;
        };
        let key = stamp::key_of(
            &host.config,
            &host.targets,
            &host.options,
            pipeline,
            sources
                .files
                .iter()
                .map(|input| (input.path.as_str(), input.fingerprint.as_str())),
            &sources.rules,
            outside::identities(&sources.outside),
        );
        stamp::record(host, pipeline, stats, key.as_deref()).await;
        let mut graph = plan.graph;
        let rebuilt = graph_of(host);
        for path in &scope.emit {
            let path = path.as_str();
            match rebuilt.modules.get(path) {
                Some(module) => graph.modules.insert(path.to_owned(), module.clone()),
                None => graph.modules.remove(path),
            };
            // A rebundled entry may look at other files now.
            match rebuilt.scripts.get(path) {
                Some(observed) => graph.scripts.insert(path.to_owned(), observed.clone()),
                None => graph.scripts.remove(path),
            };
        }
        if let Some(key) = key {
            let _ = store
                .save_versioned(fs, &graph_name, STAMP_VERSION, &key, &graph)
                .await;
        } else {
            let _ = fs.remove_file(&store.path(&graph_name)).await;
        }
        let _ = store
            .save_versioned(
                fs,
                &inputs,
                STAMP_VERSION,
                "inputs",
                &StampInputs { sources },
            )
            .await;
    }
}
