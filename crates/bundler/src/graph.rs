//! Data-oriented retained ESM module graph for incremental import following.
//!
//! Structure-of-arrays split:
//! - [`GraphTopology`] (shared via `Arc`) holds everything immutable across
//!   body-only edits: DFS order, sorted path index, pre-resolved dependency maps,
//!   resolver metadata, glob/dynamic roots, `imports`, and `bundled_sources`.
//! - `payloads` holds only the lightweight per-node compiled `Arc` handles.
//!
//! On a body-only edit to existing script(s) whose imports, resolution
//! metadata, globs, and dynamic patterns did not change, `update` shares the
//! entire `GraphTopology` by `Arc::clone` (O(1)) and recompiles only the
//! edited module(s): 0 resolves, 0 filesystem probes, 0 glob parses, 0 peer
//! visits, and 0 observation updates.

use crate::{
    chunks, glob,
    resolve::{self, ProbeKind, Resolver},
    scan, Bundle, BundleChunk, BundleContext, BundleError, BundleInput, BundleOptions,
    CompiledBatch, CompiledModule, ModuleInput, ModuleOptions, SourceMapMode,
};
use camino::{Utf8Path, Utf8PathBuf};
use salp_fs::{ProjectFs, SharedSource};
use salp_revision::Revision;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, OnceLock};

#[derive(Debug, Clone)]
pub struct EntryGraph {
    topology: Arc<GraphTopology>,
    /// Per-node compiled payloads in dense DFS pre-order (`0..payloads.len()`).
    payloads: Vec<NodePayload>,
    native_count: u32,
}

#[derive(Debug)]
pub(crate) struct GraphTopology {
    entry: Arc<str>,
    mapped: bool,
    external: BTreeSet<String>,
    dynamic_imports: Option<BTreeSet<Utf8PathBuf>>,
    /// Sorted `(path, node_id)` index for O(log N) lookup without hashing.
    by_path: Vec<(Arc<str>, usize)>,
    /// Post-order evaluation sequence (dense node indices).
    order: Vec<usize>,
    cyclic: bool,
    /// Per-node edge/probe metadata aligned with `payloads`.
    edges: Vec<NodeEdges>,
    /// Pre-resolved `specifier -> Option<node_id>` maps aligned with `payloads`,
    /// shared directly into [`ModuleInput`] without rebuilding on every emit.
    dep_maps: Vec<Arc<BTreeMap<String, Option<usize>>>>,
    /// Files `oxc_resolver` read (`package.json`, `tsconfig.json`).
    consulted: BTreeMap<Utf8PathBuf, Arc<[u8]>>,
    /// Every path `oxc_resolver` probed and its observed [`ProbeKind`].
    probed_meta: BTreeMap<Utf8PathBuf, ProbeKind>,
    /// Indices of nodes that contain `import.meta.glob*` calls.
    glob_nodes: Vec<usize>,
    /// Indices of nodes that contain non-literal `import(...)` patterns.
    dynamic_nodes: Vec<usize>,
    /// Module-graph dependencies (excluding `entry`), matching `Graph.imports`.
    imports: BTreeSet<Utf8PathBuf>,
    /// Authored modules bundled into this entry (excluding `entry`).
    bundled_sources: BTreeSet<Utf8PathBuf>,
}

/// What bundling found at a path, so a host can tell later whether it would
/// find the same again.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Found<'a> {
    pub kind: FoundKind,
    /// Where the path leads when it is or lies behind a link.
    pub link: Option<&'a Utf8Path>,
    /// The contents, if the bundle depends on them.
    pub read: Option<&'a [u8]>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FoundKind {
    Missing,
    File,
    Dir,
}

#[derive(Debug, Clone)]
struct NodePayload {
    path: Arc<str>,
    /// The source text that produced `raw`. When `from_host` is true it is the
    /// host's own text, so an unchanged source is found in O(1); keeping it also lets native-ESM bundles lazily
    /// materialize un-hoisted ESM from template-compiled nodes.
    source_text: Revision,
    from_host: bool,
    /// Compiled module before glob expansion.
    raw: Arc<CompiledModule>,
    /// Effective compiled module (equals `raw` when the module has no globs).
    effective: Arc<CompiledModule>,
    /// `raw` as standard ESM, once a native bundle needed it. A template cannot
    /// be turned back into a module, and compiling every module again on each
    /// edit would undo the retained graph.
    standard: Arc<OnceLock<Arc<CompiledModule>>>,
}

/// `(specifier, resolved_target, non_config_file_probes_for_this_edge)`
type StaticEdge = (Arc<str>, Option<Arc<str>>, Vec<Utf8PathBuf>);

#[derive(Debug, Clone)]
struct NodeEdges {
    /// Static dependency edges in `effective.dependencies` order.
    static_edges: Vec<StaticEdge>,
    /// Dynamic pattern edges in deterministic order.
    dynamic_edges: Vec<(Arc<str>, Arc<str>)>,
    /// Subtree roots scanned by this node's globs.
    glob_roots: Vec<chunks::Listing>,
    /// Subtree roots scanned by this node's dynamic imports.
    dynamic_roots: Vec<chunks::Listing>,
    /// Non-config file probes made when resolving this node's dynamic edges.
    dynamic_probes: Vec<Utf8PathBuf>,
}

impl NodeEdges {
    fn roots(&self) -> impl Iterator<Item = &Utf8PathBuf> {
        self.glob_roots
            .iter()
            .chain(&self.dynamic_roots)
            .map(|listing| &listing.root)
    }

    fn all_file_probes(&self) -> impl Iterator<Item = &Utf8PathBuf> {
        self.static_edges
            .iter()
            .flat_map(|(_, _, probes)| probes.iter())
            .chain(self.dynamic_probes.iter())
    }
}

struct BuiltNode {
    payload: NodePayload,
    edges: NodeEdges,
}

/// Result of updating or building an [`EntryGraph`].
pub(crate) struct GraphUpdate {
    pub graph: Arc<EntryGraph>,
    /// False when the fast path ran and observations are unchanged.
    pub observations_changed: bool,
    /// Dense node indices whose compiled payload changed on the topology-preserving fast path.
    pub dirty_nodes: Vec<usize>,
}

/// Read source text, without a copy when the host already holds it.
pub(crate) async fn read_source_shared(
    fs: &dyn ProjectFs,
    path: &Utf8Path,
    entry_bytes: Option<&[u8]>,
    ctx: &BundleContext<'_>,
) -> Result<(Revision, bool), BundleError> {
    // The host's own text needs no copy and no validation, and is known again.
    if let Some(text) = ctx.source_text(path) {
        return Ok((text, true));
    }
    let decode = |bytes: &[u8]| {
        std::str::from_utf8(bytes)
            .map(Revision::from)
            .map_err(|e| BundleError::other(format!("{path}: {e}")))
    };
    if let Some(bytes) = entry_bytes.or_else(|| ctx.sources?.bytes(path)) {
        return Ok((decode(bytes)?, false));
    }
    // The workspace may already have loaded an import from outside the packs
    // that is new to this build. Use its revision without copying the text.
    match fs.read_shared_source(path).await? {
        Some((SharedSource::Text(text), _)) => Ok((text, true)),
        Some((SharedSource::Binary(bytes), _)) => Ok((decode(&bytes)?, false)),
        None => Ok((decode(&fs.read(path).await?)?, false)),
    }
}

fn compile_modules<'a>(
    compiler: Option<&dyn crate::Compiler>,
    items: impl ExactSizeIterator<Item = (&'a Utf8Path, &'a Revision)>,
    external: &BTreeSet<String>,
    options: ModuleOptions,
) -> CompiledBatch {
    if items.len() == 0 {
        return CompiledBatch::new();
    }
    match compiler {
        Some(host) => {
            let inputs: smallvec::SmallVec<[_; 1]> = items.collect();
            host.compile_batch(&inputs, external, options)
        }
        None => items
            .map(|(path, source)| options.compile(path, source, external).map(Arc::new))
            .collect(),
    }
}

async fn expand_module_globs(
    fs: &dyn ProjectFs,
    path: &Utf8Path,
    raw: &Arc<CompiledModule>,
    external: &BTreeSet<String>,
    ctx: &BundleContext<'_>,
) -> Result<(Arc<CompiledModule>, Vec<chunks::Listing>), BundleError> {
    if let Some(error) = &raw.glob_error {
        return Err(BundleError::other(format!("{path}: {error}")));
    }
    if raw.globs.is_empty() {
        return Ok((Arc::clone(raw), Vec::new()));
    }
    let expanded = glob::expand_calls(fs, path, &raw.code, &raw.globs, ctx).await?;
    let map = expanded
        .edit_map
        .map(|edit| {
            crate::SharedSourceMap::from_sourcemap(crate::maps::compose(
                &edit,
                raw.map.as_sourcemap(),
            ))
        })
        .unwrap_or_default();
    let scanned = scan::scan(path.as_str(), &expanded.code, external, false)?;
    let effective = Arc::new(CompiledModule {
        code: Arc::from(expanded.code),
        map,
        dependencies: Arc::from(scanned.dependencies),
        dynamic: Arc::from(
            scanned
                .dynamic
                .into_iter()
                .map(|pattern| pattern.parts)
                .collect::<Vec<_>>(),
        ),
        globs: Arc::from([]),
        glob_error: None,
        has_default_export: scanned.has_default_export,
        exports: scanned.exports,
        link_template: None,
        native: scanned.native,
        computed: scanned.computed,
    });
    Ok((effective, expanded.observed_roots))
}

async fn resolve_static_edges(
    fs: &dyn ProjectFs,
    path: &Utf8Path,
    dependencies: &[Arc<str>],
    external: &BTreeSet<String>,
    resolver: &Resolver,
    ctx: &BundleContext<'_>,
) -> Result<Vec<StaticEdge>, BundleError> {
    let mut edges = Vec::with_capacity(dependencies.len());
    for specifier in dependencies {
        if external.contains(specifier.as_ref()) {
            edges.push((Arc::clone(specifier), None, Vec::new()));
        } else {
            let (resolved, call_probes) = match resolver.resolve(fs, path, specifier, ctx).await {
                Ok(result) => result,
                Err(BundleError::Message(_)) if specifier.starts_with("@minecraft/") => {
                    return Err(crate::minecraft_resolution_error(path, specifier));
                }
                Err(error) => return Err(error),
            };
            edges.push((
                Arc::clone(specifier),
                Some(Arc::from(resolved.as_str())),
                call_probes,
            ));
        }
    }
    Ok(edges)
}

async fn resolve_dynamic_edges(
    fs: &dyn ProjectFs,
    path: &Utf8Path,
    dynamic: &[Vec<String>],
    dynamic_imports: Option<&BTreeSet<Utf8PathBuf>>,
    resolver: &Resolver,
    ctx: &BundleContext<'_>,
) -> Result<
    (
        Vec<(Arc<str>, Arc<str>)>,
        Vec<chunks::Listing>,
        Vec<Utf8PathBuf>,
    ),
    BundleError,
> {
    if dynamic.is_empty() {
        return Ok((Vec::new(), Vec::new(), Vec::new()));
    }
    let mut edges: Vec<(Arc<str>, Arc<str>)> = Vec::new();
    let mut roots = Vec::new();
    let mut probes = Vec::new();
    let mut unlisted = BTreeSet::new();
    let listed = dynamic_imports.map(|paths| {
        paths
            .iter()
            .map(|path| path.strip_prefix(".").unwrap_or(path))
            .filter(|path| chunks::is_script(path))
            .collect::<BTreeSet<_>>()
    });
    for parts in dynamic {
        let pattern = scan::Pattern {
            parts: parts.clone(),
        };
        let prefix = pattern.prefix();
        let directory = prefix
            .rsplit_once('/')
            .map_or("./", |(directory, _)| directory);
        let root = if prefix.is_empty() {
            path.ancestors()
                .skip(1)
                .find(|directory| directory.file_name() == Some("scripts"))
                .unwrap_or(path.parent().unwrap_or(Utf8Path::new("")))
                .to_owned()
        } else {
            chunks::dynamic_root(path, directory)?
        };
        let mut candidates = match &listed {
            Some(paths) => paths
                .iter()
                .copied()
                .filter(|path| path.starts_with(&root))
                .map(Utf8Path::to_owned)
                .collect(),
            None => chunks::candidates(fs, &root, &mut roots).await?,
        };
        if dynamic_imports.is_none() {
            if let Some(compiler) = ctx.compiler {
                candidates.extend(compiler.source_paths_under(&root));
            } else if let Some(sources) = ctx.sources {
                candidates.extend(
                    sources
                        .paths()
                        .into_iter()
                        .filter(|source| source.starts_with(&root)),
                );
            }
        }
        for candidate in candidates {
            if !chunks::is_script(&candidate) {
                continue;
            }
            let relative = chunks::relative(path, &candidate);
            let aliases = chunks::aliases(&relative);
            for specifier in aliases.into_iter().filter(|s| pattern.matches(s)) {
                let (resolved, call_probes) = resolver.resolve(fs, path, &specifier, ctx).await?;
                probes.extend(call_probes);
                let target: Arc<str> = Arc::from(resolved.as_str());
                if listed
                    .as_ref()
                    .is_some_and(|paths| !paths.contains(resolved.as_path()))
                {
                    unlisted.insert(Arc::clone(&target));
                }
                edges.push((Arc::from(specifier), target));
            }
        }
    }
    // An alias can resolve to another listed file through a symlink, even
    // when the link's own name does not match the import pattern.
    for path in listed.into_iter().flatten() {
        if unlisted.is_empty() {
            break;
        }
        probes.push(path.to_owned());
        match resolver.listed_link_target(fs, path, ctx).await {
            Ok(Some(target)) => {
                unlisted.remove(target.as_str());
            }
            Ok(None) => continue,
            // An inaccessible entry cannot authorize a target. Errors for
            // actual import requests already propagate from resolve above.
            Err(_) => {}
        }
        // ProjectFs only exposes a link's final target. An intermediate
        // link anywhere in the project can redirect a listed source.
        if roots.is_empty() {
            roots.push(chunks::Listing::default());
        }
    }
    if !unlisted.is_empty() {
        edges.retain(|(_, target)| !unlisted.contains(target));
    }
    Ok((edges, roots, probes))
}

async fn build_node(
    fs: &dyn ProjectFs,
    path: &Utf8Path,
    entry_bytes: Option<&[u8]>,
    external: &BTreeSet<String>,
    dynamic_imports: Option<&BTreeSet<Utf8PathBuf>>,
    resolver: &Resolver,
    ctx: &BundleContext<'_>,
) -> Result<BuiltNode, BundleError> {
    let (source, from_host) = read_source_shared(fs, path, entry_bytes, ctx).await?;
    let options = ModuleOptions::bundle(ctx.mapped);
    let raw = match ctx.compiler {
        Some(host) => host
            .compile_batch(&[(path, &source)], external, options)
            .pop()
            .expect("one module")?,
        None => Arc::new(options.compile(path, &source, external)?),
    };
    let (effective, glob_roots) = expand_module_globs(fs, path, &raw, external, ctx).await?;
    let static_edges =
        resolve_static_edges(fs, path, &effective.dependencies, external, resolver, ctx).await?;
    let (dynamic_edges, dynamic_roots, dynamic_probes) =
        resolve_dynamic_edges(fs, path, &effective.dynamic, dynamic_imports, resolver, ctx).await?;
    Ok(BuiltNode {
        payload: NodePayload {
            path: Arc::from(path.as_str()),
            source_text: source,
            from_host,
            raw,
            effective,
            standard: Arc::default(),
        },
        edges: NodeEdges {
            static_edges,
            dynamic_edges,
            glob_roots,
            dynamic_roots,
            dynamic_probes,
        },
    })
}

/// Which parts of a retained node are out of date.
struct RefreshScope {
    /// Its source or the files its globs match; its dependency list may differ.
    globs: bool,
    /// The files its imports resolve to.
    resolution: bool,
    /// The files its dynamic import patterns match.
    dynamic: bool,
}

/// Rebuild the outdated parts of a retained node, reusing its other edges.
#[allow(clippy::too_many_arguments)]
async fn refresh_node(
    fs: &dyn ProjectFs,
    old_payload: &NodePayload,
    old_edges: &NodeEdges,
    (source_text, from_host): (Revision, bool),
    raw: Arc<CompiledModule>,
    scope: RefreshScope,
    topo: &GraphTopology,
    resolver: &Resolver,
    ctx: &BundleContext<'_>,
) -> Result<BuiltNode, BundleError> {
    let path = Utf8Path::new(old_payload.path.as_ref());
    let (effective, glob_roots) = if scope.globs {
        expand_module_globs(fs, path, &raw, &topo.external, ctx).await?
    } else {
        (
            Arc::clone(&old_payload.effective),
            old_edges.glob_roots.clone(),
        )
    };

    let static_edges = if scope.resolution {
        resolve_static_edges(
            fs,
            path,
            &effective.dependencies,
            &topo.external,
            resolver,
            ctx,
        )
        .await?
    } else if scope.globs {
        let old_by_specifier: BTreeMap<&str, &StaticEdge> = old_edges
            .static_edges
            .iter()
            .map(|edge| (edge.0.as_ref(), edge))
            .collect();
        let mut edges = Vec::with_capacity(effective.dependencies.len());
        for specifier in effective.dependencies.iter() {
            match old_by_specifier.get(specifier.as_ref()) {
                Some(edge) => edges.push((*edge).clone()),
                None => edges.extend(
                    resolve_static_edges(
                        fs,
                        path,
                        std::slice::from_ref(specifier),
                        &topo.external,
                        resolver,
                        ctx,
                    )
                    .await?,
                ),
            }
        }
        edges
    } else {
        old_edges.static_edges.clone()
    };

    let (dynamic_edges, dynamic_roots, dynamic_probes) =
        if scope.globs || scope.resolution || scope.dynamic {
            resolve_dynamic_edges(
                fs,
                path,
                &effective.dynamic,
                topo.dynamic_imports.as_ref(),
                resolver,
                ctx,
            )
            .await?
        } else {
            (
                old_edges.dynamic_edges.clone(),
                old_edges.dynamic_roots.clone(),
                old_edges.dynamic_probes.clone(),
            )
        };

    let standard = if Arc::ptr_eq(&raw, &old_payload.raw) {
        Arc::clone(&old_payload.standard)
    } else {
        Arc::default()
    };
    Ok(BuiltNode {
        payload: NodePayload {
            path: Arc::clone(&old_payload.path),
            source_text,
            from_host,
            raw,
            effective,
            standard,
        },
        edges: NodeEdges {
            static_edges,
            dynamic_edges,
            glob_roots,
            dynamic_roots,
            dynamic_probes,
        },
    })
}

impl EntryGraph {
    pub fn entry(&self) -> &Utf8Path {
        Utf8Path::new(self.topology.entry.as_ref())
    }

    pub fn bundled_sources(&self) -> &BTreeSet<Utf8PathBuf> {
        &self.topology.bundled_sources
    }

    pub fn imports(&self) -> &BTreeSet<Utf8PathBuf> {
        &self.topology.imports
    }

    pub(crate) fn is_native(&self) -> bool {
        self.native_count > 0
    }

    pub(crate) fn topology_arc(&self) -> Arc<GraphTopology> {
        Arc::clone(&self.topology)
    }

    pub(crate) fn node_count(&self) -> usize {
        self.payloads.len()
    }

    pub(crate) fn order(&self) -> &[usize] {
        &self.topology.order
    }

    pub(crate) fn module_input(&self, id: usize) -> ModuleInput {
        let node = &self.payloads[id];
        ModuleInput {
            path: Arc::clone(&node.path),
            computed: node.effective.computed,
            has_default_export: node.effective.has_default_export,
            code: Arc::clone(&node.effective.code),
            map: node.effective.map.clone(),
            exports: node.effective.exports.clone(),
            link_template: node.effective.link_template.clone(),
            dependencies: Arc::clone(&self.topology.dep_maps[id]),
        }
    }

    pub(crate) fn payload_effective(&self, id: usize) -> &Arc<CompiledModule> {
        &self.payloads[id].effective
    }

    /// Subfolders per search, or `None` if links prevent reuse by timestamps.
    pub fn listed_subfolders(&self) -> impl Iterator<Item = Option<&[Utf8PathBuf]>> {
        let topology = &self.topology;
        let globs = topology
            .glob_nodes
            .iter()
            .flat_map(move |&id| &topology.edges[id].glob_roots);
        let dynamic = topology
            .dynamic_nodes
            .iter()
            .flat_map(move |&id| &topology.edges[id].dynamic_roots);
        globs
            .chain(dynamic)
            .map(|listing| listing.subfolders.as_deref())
    }

    /// Every `(path, subtree)` observation owned by this entry graph.
    pub fn observations(&self) -> BTreeSet<(Utf8PathBuf, bool)> {
        let mut obs = BTreeSet::new();
        for (payload, edges) in self.payloads.iter().zip(&self.topology.edges) {
            obs.insert((Utf8PathBuf::from(payload.path.as_ref()), false));
            for root in edges.roots() {
                obs.insert((root.clone(), true));
            }
        }
        for path in self.topology.probed_meta.keys() {
            obs.insert((path.clone(), false));
        }
        for path in self.topology.consulted.keys() {
            obs.insert((path.clone(), false));
        }
        obs
    }

    /// The revision used to compile an imported module or the entry itself.
    pub fn source_text(&self, path: &Utf8Path) -> Option<&Revision> {
        let id = self.find_node(path.as_str())?;
        Some(&self.payloads[id].source_text)
    }

    /// The contents that bundling read at `path`, either of a module or of a
    /// file that only affected resolution.
    pub fn input(&self, path: &Utf8Path) -> Option<SharedSource> {
        self.source_text(path)
            .cloned()
            .map(SharedSource::Text)
            .or_else(|| {
                self.topology
                    .consulted
                    .get(path)
                    .cloned()
                    .map(SharedSource::from)
            })
    }

    /// What bundling found at `path`, or `None` if it didn't look there.
    pub fn found(&self, path: &Utf8Path) -> Option<Found<'_>> {
        let text = self.source_text(path).map(|text| text.as_bytes());
        let read = text.or_else(|| self.topology.consulted.get(path).map(AsRef::as_ref));
        let (kind, link) = match self.topology.probed_meta.get(path) {
            Some(ProbeKind::Missing) => (FoundKind::Missing, None),
            Some(ProbeKind::Dir) => (FoundKind::Dir, None),
            Some(ProbeKind::Symlink { is_dir, canonical }) => {
                let kind = if *is_dir {
                    FoundKind::Dir
                } else {
                    FoundKind::File
                };
                (kind, Some(canonical.as_path()))
            }
            Some(ProbeKind::File) => (FoundKind::File, None),
            None => (read.map(|_| FoundKind::File)?, None),
        };
        Some(Found { kind, link, read })
    }

    fn find_node(&self, path: &str) -> Option<usize> {
        self.topology
            .by_path
            .binary_search_by(|(p, _)| p.as_ref().cmp(path))
            .ok()
            .map(|idx| self.topology.by_path[idx].1)
    }

    /// Construct a `BundleInput` for emission by sharing `Arc` handles (zero
    /// string copies, zero JSON map encodes, zero dependency-map rebuilds).
    ///
    /// When a sibling module forces native ESM chunk output (`native_count > 0`),
    /// modules compiled to a template are replaced by their standard ESM.
    pub(crate) fn to_bundle_input(
        &self,
        options: &BundleOptions,
        compiler: Option<&dyn crate::Compiler>,
    ) -> Result<BundleInput, BundleError> {
        let is_native = self.native_count > 0;
        if is_native {
            self.compile_standard_modules(compiler)?;
        }
        let modules = self
            .payloads
            .iter()
            .zip(&self.topology.dep_maps)
            .map(|(node, dep_map)| {
                let compiled = match node.standard.get() {
                    Some(standard) if is_native => standard,
                    _ => &node.effective,
                };
                ModuleInput {
                    path: Arc::clone(&node.path),
                    computed: compiled.computed,
                    has_default_export: compiled.has_default_export,
                    code: Arc::clone(&compiled.code),
                    map: compiled.map.clone(),
                    exports: compiled.exports.clone(),
                    link_template: compiled.link_template.clone(),
                    dependencies: Arc::clone(dep_map),
                }
            })
            .collect();
        Ok(BundleInput {
            modules,
            order: self.topology.order.clone(),
            cyclic: self.topology.cyclic,
            native: is_native,
            imports: self.topology.imports.clone(),
            entry: 0,
            source_entry: Utf8PathBuf::from(self.topology.entry.as_ref()),
            options: options.clone(),
        })
    }

    /// Compile the standard ESM of every template module that lacks it.
    fn compile_standard_modules(
        &self,
        compiler: Option<&dyn crate::Compiler>,
    ) -> Result<(), BundleError> {
        let missing: Vec<&NodePayload> = self
            .payloads
            .iter()
            .filter(|node| node.effective.link_template.is_some() && node.standard.get().is_none())
            .collect();
        let compiled = compile_modules(
            compiler,
            missing
                .iter()
                .map(|node| (Utf8Path::new(node.path.as_ref()), &node.source_text)),
            &self.topology.external,
            ModuleOptions::standard(self.topology.mapped),
        );
        for (node, compiled) in missing.into_iter().zip(compiled) {
            // Another holder of this node may have filled it in the meantime.
            let _ = node.standard.set(compiled?);
        }
        Ok(())
    }

    /// The files a build of this graph writes, without their text.
    pub(crate) fn to_empty_bundle(&self, options: &BundleOptions) -> Bundle {
        let map = (options.source_map == SourceMapMode::External).then(String::new);
        let entry = 0;
        let chunks = if self.native_count > 0 {
            let output = options
                .output_path
                .clone()
                .unwrap_or_else(|| self.entry().with_extension("js"));
            let paths = self.payloads.iter().map(|node| &*node.path);
            chunks::output_paths(paths, entry, &output)
                .into_iter()
                .enumerate()
                .filter(|(id, _)| *id != entry)
                .map(|(_, path)| {
                    let chunk = BundleChunk {
                        code: String::new(),
                        map: map.clone(),
                    };
                    (path, chunk)
                })
                .collect()
        } else {
            BTreeMap::new()
        };
        Bundle {
            chunks,
            code: String::new(),
            map,
            dependencies: self.imports().clone(),
            bundled_sources: self.bundled_sources().clone(),
        }
    }

    /// Build a complete [`EntryGraph`] from scratch (cold build or option change).
    pub(crate) async fn build_cold(
        fs: &dyn ProjectFs,
        entry: &Utf8Path,
        entry_bytes: &[u8],
        options: &BundleOptions,
        ctx: &BundleContext<'_>,
    ) -> Result<Self, BundleError> {
        let resolver = Resolver::new();
        let mut reusable: BTreeMap<Arc<str>, BuiltNode> = BTreeMap::new();
        if ctx.compiler.is_some_and(crate::Compiler::supports_parallel) {
            precompile_wavefront(
                fs,
                entry,
                entry_bytes,
                &options.external,
                options.dynamic_imports.as_ref(),
                &resolver,
                ctx,
                &mut reusable,
            )
            .await;
        }
        let mut failed_obs: Vec<(Utf8PathBuf, bool)> = Vec::new();
        let result = assemble_dfs(
            fs,
            entry,
            Some(entry_bytes),
            &options.external,
            options.dynamic_imports.as_ref(),
            &resolver,
            ctx,
            &mut reusable,
            &mut failed_obs,
        )
        .await;
        match result {
            Ok((payloads, edges, by_path, order, cyclic)) => {
                let consulted = resolver.consulted();
                let probed_meta = resolver.probed();
                Ok(finalize_graph(
                    Arc::from(entry.as_str()),
                    ctx.mapped,
                    options.external.clone(),
                    options.dynamic_imports.clone(),
                    payloads,
                    edges,
                    by_path,
                    order,
                    cyclic,
                    consulted,
                    probed_meta,
                ))
            }
            Err(error) => {
                flush_failed_obs(ctx, &failed_obs, &resolver);
                Err(error)
            }
        }
    }

    /// Incrementally update `prev` given `changed` paths from the build session.
    pub(crate) async fn update(
        prev: &Arc<Self>,
        fs: &dyn ProjectFs,
        entry: &Utf8Path,
        entry_bytes: &[u8],
        options: &BundleOptions,
        changed: &[Utf8PathBuf],
        ctx: &BundleContext<'_>,
    ) -> Result<GraphUpdate, BundleError> {
        let topo = &prev.topology;
        if topo.entry.as_ref() != entry.as_str()
            || topo.mapped != ctx.mapped
            || topo.external != options.external
            || topo.dynamic_imports != options.dynamic_imports
        {
            let graph = Self::build_cold(fs, entry, entry_bytes, options, ctx).await?;
            return Ok(GraphUpdate {
                graph: Arc::new(graph),
                observations_changed: true,
                dirty_nodes: Vec::new(),
            });
        }

        // Step 1: Classify `changed` against retained graph in O(|changed| * log N).
        let mut config_resolution_dirty = false;
        let mut dirty_resolution_paths: BTreeSet<Utf8PathBuf> = BTreeSet::new();
        // Always include the entry node (`0`): its source may have changed
        // (e.g. recovering from a rolled-back edit), and checking pointer
        // equality when unchanged is O(1).
        let mut dirty_content_nodes: Vec<usize> = vec![0];
        let mut existence_changed_paths: Vec<Utf8PathBuf> = Vec::new();

        for path in changed {
            if topo.consulted.contains_key(path)
                || topo.consulted.keys().any(|c| c.starts_with(path))
            {
                config_resolution_dirty = true;
            }
            let current_kind = resolve::probe_kind(fs, path, ctx).await?;
            let is_dir_now = matches!(
                current_kind,
                ProbeKind::Dir | ProbeKind::Symlink { is_dir: true, .. }
            );
            if let Some(old_kind) = topo.probed_meta.get(path) {
                if *old_kind != current_kind {
                    if old_kind.is_config_or_dir(path) || current_kind.is_config_or_dir(path) {
                        config_resolution_dirty = true;
                    } else {
                        dirty_resolution_paths.insert(path.clone());
                    }
                }
            }
            let has_probed_below = topo
                .probed_meta
                .range(path.clone()..)
                .take_while(|(p, _)| p.as_str().starts_with(path.as_str()))
                .any(|(p, _)| p != path && p.starts_with(path));
            if is_dir_now || has_probed_below {
                config_resolution_dirty = true;
            }
            let existed_in_graph = prev.find_node(path.as_str()).is_some();
            let exists_now = !matches!(current_kind, ProbeKind::Missing);
            if is_dir_now || !existed_in_graph || !exists_now {
                existence_changed_paths.push(path.clone());
            }
            if let Some(node_id) = prev.find_node(path.as_str()) {
                dirty_content_nodes.push(node_id);
            }
            // A directory event (e.g. `node_modules/demo`) invalidates every
            // graph node located below that directory.
            if is_dir_now || has_probed_below {
                let start = topo
                    .by_path
                    .partition_point(|(p, _)| p.as_ref() < path.as_str());
                for (node_path, node_id) in &topo.by_path[start..] {
                    if !node_path.starts_with(path.as_str()) {
                        break;
                    }
                    if Utf8Path::new(node_path.as_ref()).starts_with(path) {
                        dirty_content_nodes.push(*node_id);
                    }
                }
            }
        }
        dirty_content_nodes.sort_unstable();
        dirty_content_nodes.dedup();

        // Check if any glob or dynamic node's watched subtree saw an addition/removal/dir event.
        let mut dirty_glob_nodes: BTreeSet<usize> = BTreeSet::new();
        for &node_id in &topo.glob_nodes {
            if dirty_content_nodes.binary_search(&node_id).is_ok() {
                dirty_glob_nodes.insert(node_id);
                continue;
            }
            let node_edges = &topo.edges[node_id];
            if existence_changed_paths.iter().any(|p| {
                node_edges
                    .glob_roots
                    .iter()
                    .any(|listing| p.starts_with(&listing.root) || listing.root.starts_with(p))
            }) {
                dirty_glob_nodes.insert(node_id);
            }
        }
        let mut dirty_dynamic_nodes: BTreeSet<usize> = BTreeSet::new();
        for &node_id in &topo.dynamic_nodes {
            if dirty_content_nodes.binary_search(&node_id).is_ok() {
                dirty_dynamic_nodes.insert(node_id);
                continue;
            }
            let node_edges = &topo.edges[node_id];
            if existence_changed_paths.iter().any(|p| {
                node_edges
                    .dynamic_roots
                    .iter()
                    .any(|listing| p.starts_with(&listing.root) || listing.root.starts_with(p))
            }) {
                dirty_dynamic_nodes.insert(node_id);
            }
        }

        // Step 2: Recompile ONLY the dirty content nodes whose source actually changed.
        // A node that cannot be read or compiled is discarded instead of failing here:
        // nothing may import it any more. If something still does, the DFS below
        // rebuilds it and reports its error.
        let mut discarded: BTreeSet<usize> = BTreeSet::new();
        let mut topology_changed = config_resolution_dirty
            || !dirty_resolution_paths.is_empty()
            || !dirty_glob_nodes.is_empty()
            || !dirty_dynamic_nodes.is_empty();

        let mut to_compile: Vec<(usize, Revision, bool)> =
            Vec::with_capacity(dirty_content_nodes.len());
        for &node_id in &dirty_content_nodes {
            let old = &prev.payloads[node_id];
            let node_path = Utf8Path::new(old.path.as_ref());
            let explicit_bytes = (node_id == 0).then_some(entry_bytes);
            let (source, from_host) =
                match read_source_shared(fs, node_path, explicit_bytes, ctx).await {
                    Ok(v) => v,
                    Err(_) => {
                        topology_changed = true;
                        discarded.insert(node_id);
                        continue;
                    }
                };
            // Pointer-equal source text means zero work needed for this node.
            if from_host {
                if old.from_host && old.source_text.same(&source) {
                    continue;
                }
            } else if node_id == 0 {
                // When entry came from raw bytes (not host Arc), skip if unchanged.
                if old.source_text == source {
                    continue;
                }
            }
            to_compile.push((node_id, source, from_host));
        }

        let compiled_results = compile_modules(
            ctx.compiler,
            to_compile.iter().map(|(id, source, _)| {
                let path = Utf8Path::new(prev.payloads[*id].path.as_ref());
                (path, source)
            }),
            &topo.external,
            ModuleOptions::bundle(ctx.mapped),
        );

        let mut recompiled: Vec<(usize, Revision, bool, Arc<CompiledModule>)> =
            Vec::with_capacity(to_compile.len());
        for ((node_id, source, from_host), compiled) in to_compile.into_iter().zip(compiled_results)
        {
            let Ok(new_raw) = compiled else {
                topology_changed = true;
                discarded.insert(node_id);
                continue;
            };
            let old = &prev.payloads[node_id];
            if !new_raw.globs.is_empty()
                || new_raw.glob_error.is_some()
                || !old.raw.globs.is_empty()
                || new_raw.dependencies != old.raw.dependencies
                || new_raw.dynamic != old.raw.dynamic
            {
                topology_changed = true;
            }
            recompiled.push((node_id, source, from_host, new_raw));
        }

        // Step 3: FAST PATH — share `Arc<GraphTopology>` untouched (O(1) topology).
        if !topology_changed {
            if recompiled.is_empty() {
                return Ok(GraphUpdate {
                    graph: Arc::clone(prev),
                    observations_changed: false,
                    dirty_nodes: Vec::new(),
                });
            }
            let mut payloads = prev.payloads.clone();
            let mut native_count = prev.native_count;
            let mut dirty_nodes = Vec::with_capacity(recompiled.len());
            for (node_id, source_text, from_host, new_raw) in recompiled {
                dirty_nodes.push(node_id);
                let node = &mut payloads[node_id];
                let old_native = node.effective.native as u32;
                let new_native = new_raw.native as u32;
                native_count = native_count - old_native + new_native;
                node.source_text = source_text;
                node.from_host = from_host;
                node.raw = Arc::clone(&new_raw);
                node.effective = new_raw;
                node.standard = Arc::default();
            }
            return Ok(GraphUpdate {
                graph: Arc::new(EntryGraph {
                    topology: Arc::clone(topo),
                    payloads,
                    native_count,
                }),
                observations_changed: false,
                dirty_nodes,
            });
        }

        // Step 4: TOPOLOGY-CHANGED PATH — reuse all clean compiled nodes and clean edges,
        // re-evaluating only dirty/newly-discovered modules and running a fast DFS.
        let mut reusable: BTreeMap<Arc<str>, BuiltNode> = BTreeMap::new();
        let recompiled_map: BTreeMap<usize, (Revision, bool, Arc<CompiledModule>)> = recompiled
            .into_iter()
            .map(|(id, src, fh, raw)| (id, (src, fh, raw)))
            .collect();
        let dirty_content_set: BTreeSet<usize> = dirty_content_nodes.into_iter().collect();
        let resolver = Resolver::new();
        let mut failed_obs: Vec<(Utf8PathBuf, bool)> = Vec::new();

        for (node_id, (old_payload, old_edges)) in prev.payloads.iter().zip(&topo.edges).enumerate()
        {
            let content_dirty = dirty_content_set.contains(&node_id);
            let glob_dirty = dirty_glob_nodes.contains(&node_id);
            let dyn_dirty = dirty_dynamic_nodes.contains(&node_id);
            let edges_dirty = config_resolution_dirty
                || (!dirty_resolution_paths.is_empty()
                    && (old_edges
                        .all_file_probes()
                        .any(|p| dirty_resolution_paths.contains(p))
                        || old_edges.static_edges.iter().any(|(_, target, _)| {
                            target
                                .as_deref()
                                .is_some_and(|t| dirty_resolution_paths.contains(Utf8Path::new(t)))
                        })
                        || old_edges.dynamic_edges.iter().any(|(_, target)| {
                            dirty_resolution_paths.contains(Utf8Path::new(target.as_ref()))
                        })));

            if !content_dirty && !glob_dirty && !dyn_dirty && !edges_dirty {
                reusable.insert(
                    Arc::clone(&old_payload.path),
                    BuiltNode {
                        payload: old_payload.clone(),
                        edges: old_edges.clone(),
                    },
                );
                continue;
            }

            if discarded.contains(&node_id) {
                continue;
            }
            let (source_text, from_host, raw) = match recompiled_map.get(&node_id) {
                Some((text, from_host, compiled)) => {
                    (text.clone(), *from_host, Arc::clone(compiled))
                }
                None => (
                    old_payload.source_text.clone(),
                    old_payload.from_host,
                    Arc::clone(&old_payload.raw),
                ),
            };
            // Like a discarded node, one whose globs or imports fail is left
            // for the DFS to rebuild if something still imports it.
            if let Ok(node) = refresh_node(
                fs,
                old_payload,
                old_edges,
                (source_text, from_host),
                raw,
                RefreshScope {
                    globs: content_dirty || glob_dirty,
                    resolution: edges_dirty,
                    dynamic: dyn_dirty,
                },
                topo,
                &resolver,
                ctx,
            )
            .await
            {
                reusable.insert(Arc::clone(&old_payload.path), node);
            }
        }

        let result = assemble_dfs(
            fs,
            entry,
            Some(entry_bytes),
            &topo.external,
            topo.dynamic_imports.as_ref(),
            &resolver,
            ctx,
            &mut reusable,
            &mut failed_obs,
        )
        .await;

        let (payloads, edges, by_path, order, cyclic) = match result {
            Ok(v) => v,
            Err(err) => {
                flush_failed_obs(ctx, &failed_obs, &resolver);
                return Err(err);
            }
        };

        let (consulted, probed_meta) = if config_resolution_dirty {
            (resolver.consulted(), resolver.probed())
        } else {
            let mut consulted = topo.consulted.clone();
            consulted.extend(resolver.consulted());

            let live_file_probes: BTreeSet<&Utf8Path> = payloads
                .iter()
                .zip(&edges)
                .flat_map(|(payload, edges)| {
                    edges
                        .all_file_probes()
                        .map(|p| p.as_path())
                        .chain(std::iter::once(Utf8Path::new(payload.path.as_ref())))
                })
                .collect();
            let mut probed_meta = BTreeMap::new();
            for (path, kind) in &topo.probed_meta {
                if kind.is_config_or_dir(path) || live_file_probes.contains(path.as_path()) {
                    probed_meta.insert(path.clone(), kind.clone());
                }
            }
            for (path, kind) in resolver.probed() {
                probed_meta.insert(path, kind);
            }
            (consulted, probed_meta)
        };

        let graph = finalize_graph(
            Arc::from(entry.as_str()),
            ctx.mapped,
            topo.external.clone(),
            topo.dynamic_imports.clone(),
            payloads,
            edges,
            by_path,
            order,
            cyclic,
            consulted,
            probed_meta,
        );
        Ok(GraphUpdate {
            graph: Arc::new(graph),
            observations_changed: true,
            dirty_nodes: Vec::new(),
        })
    }
}

/// Level-by-level parallel precompilation for cold builds.
///
/// Discovers reachable modules wave by wave, compiles each wave in parallel via
/// `Compiler::compile_batch`, resolves static/dynamic edges using the shared
/// `Resolver`, and inserts every clean `BuiltNode` into `reusable`. Modules
/// with compile or resolution errors are omitted so `assemble_dfs` encounters
/// and reports the exact first error in deterministic DFS order.
#[allow(clippy::too_many_arguments)]
async fn precompile_wavefront(
    fs: &dyn ProjectFs,
    entry: &Utf8Path,
    entry_bytes: &[u8],
    external: &BTreeSet<String>,
    dynamic_imports: Option<&BTreeSet<Utf8PathBuf>>,
    resolver: &Resolver,
    ctx: &BundleContext<'_>,
    reusable: &mut BTreeMap<Arc<str>, BuiltNode>,
) {
    let Some(compiler) = ctx.compiler else {
        return;
    };
    let mut seen: BTreeSet<Arc<str>> = BTreeSet::new();
    let entry_key: Arc<str> = Arc::from(entry.as_str());
    seen.insert(Arc::clone(&entry_key));
    let mut wave: Vec<(Arc<str>, bool)> = vec![(entry_key, true)];

    while !wave.is_empty() {
        let mut loaded: Vec<(Arc<str>, Revision, bool)> = Vec::with_capacity(wave.len());
        for (path_key, is_entry) in std::mem::take(&mut wave) {
            let utf8 = Utf8Path::new(path_key.as_ref());
            let explicit = is_entry.then_some(entry_bytes);
            if let Ok((source, from_host)) = read_source_shared(fs, utf8, explicit, ctx).await {
                loaded.push((path_key, source, from_host));
            }
        }
        if loaded.is_empty() {
            break;
        }
        let compiled_list = compile_modules(
            Some(compiler),
            loaded
                .iter()
                .map(|(path, source, _)| (Utf8Path::new(path.as_ref()), source)),
            external,
            ModuleOptions::bundle(ctx.mapped),
        );

        for ((path_key, source, from_host), compiled) in loaded.into_iter().zip(compiled_list) {
            let Ok(raw) = compiled else {
                continue;
            };
            let utf8 = Utf8Path::new(path_key.as_ref());
            let Ok((effective, glob_roots)) =
                expand_module_globs(fs, utf8, &raw, external, ctx).await
            else {
                continue;
            };
            let Ok(static_edges) =
                resolve_static_edges(fs, utf8, &effective.dependencies, external, resolver, ctx)
                    .await
            else {
                continue;
            };
            let Ok((dynamic_edges, dynamic_roots, dynamic_probes)) =
                resolve_dynamic_edges(fs, utf8, &effective.dynamic, dynamic_imports, resolver, ctx)
                    .await
            else {
                continue;
            };
            for (_, target, _) in &static_edges {
                if let Some(target) = target {
                    if seen.insert(Arc::clone(target)) {
                        wave.push((Arc::clone(target), false));
                    }
                }
            }
            for (_, target) in &dynamic_edges {
                if seen.insert(Arc::clone(target)) {
                    wave.push((Arc::clone(target), false));
                }
            }
            reusable.insert(
                Arc::clone(&path_key),
                BuiltNode {
                    payload: NodePayload {
                        path: path_key,
                        source_text: source,
                        from_host,
                        raw,
                        effective,
                        standard: Arc::default(),
                    },
                    edges: NodeEdges {
                        static_edges,
                        dynamic_edges,
                        glob_roots,
                        dynamic_roots,
                        dynamic_probes,
                    },
                },
            );
        }
    }
}

fn flush_failed_obs(
    ctx: &BundleContext<'_>,
    failed_obs: &[(Utf8PathBuf, bool)],
    resolver: &Resolver,
) {
    if let Some(compiler) = ctx.compiler {
        for (path, subtree) in failed_obs {
            compiler.observe(ctx.entry, path, *subtree);
        }
        for path in resolver.probed().into_keys() {
            compiler.observe(ctx.entry, &path, false);
        }
        for path in resolver.consulted().into_keys() {
            compiler.observe(ctx.entry, &path, false);
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn finalize_graph(
    entry: Arc<str>,
    mapped: bool,
    external: BTreeSet<String>,
    dynamic_imports: Option<BTreeSet<Utf8PathBuf>>,
    payloads: Vec<NodePayload>,
    edges: Vec<NodeEdges>,
    mut by_path: Vec<(Arc<str>, usize)>,
    order: Vec<usize>,
    cyclic: bool,
    consulted: BTreeMap<Utf8PathBuf, Arc<[u8]>>,
    probed_meta: BTreeMap<Utf8PathBuf, ProbeKind>,
) -> EntryGraph {
    by_path.sort_unstable_by(|a, b| a.0.cmp(&b.0));
    let lookup = |path: &str| -> usize {
        let idx = by_path
            .binary_search_by(|(p, _)| p.as_ref().cmp(path))
            .expect("resolved target must exist in entry graph");
        by_path[idx].1
    };

    let mut native_count = 0u32;
    let mut glob_nodes = Vec::new();
    let mut dynamic_nodes = Vec::new();
    let mut imports = BTreeSet::new();
    let mut bundled_sources = BTreeSet::new();
    let mut dep_maps = Vec::with_capacity(payloads.len());

    for (id, (node, node_edges)) in payloads.iter().zip(&edges).enumerate() {
        if node.effective.native {
            native_count += 1;
        }
        if !node.raw.globs.is_empty() || !node_edges.glob_roots.is_empty() {
            glob_nodes.push(id);
        }
        if !node.effective.dynamic.is_empty() || !node_edges.dynamic_roots.is_empty() {
            dynamic_nodes.push(id);
        }
        if id != 0 {
            let p = Utf8PathBuf::from(node.path.as_ref());
            imports.insert(p.clone());
            bundled_sources.insert(p);
        }
        let mut deps = BTreeMap::new();
        for (specifier, target, _) in &node_edges.static_edges {
            deps.insert(specifier.to_string(), target.as_deref().map(lookup));
        }
        for (specifier, target) in &node_edges.dynamic_edges {
            deps.insert(specifier.to_string(), Some(lookup(target)));
        }
        dep_maps.push(Arc::new(deps));
    }
    imports.extend(consulted.keys().cloned());
    imports.remove(Utf8Path::new(entry.as_ref()));

    EntryGraph {
        topology: Arc::new(GraphTopology {
            entry,
            mapped,
            external,
            dynamic_imports,
            by_path,
            order,
            cyclic,
            edges,
            dep_maps,
            consulted,
            probed_meta,
            glob_nodes,
            dynamic_nodes,
            imports,
            bundled_sources,
        }),
        payloads,
        native_count,
    }
}

#[allow(clippy::too_many_arguments, clippy::type_complexity)]
async fn assemble_dfs(
    fs: &dyn ProjectFs,
    entry: &Utf8Path,
    entry_bytes: Option<&[u8]>,
    external: &BTreeSet<String>,
    dynamic_imports: Option<&BTreeSet<Utf8PathBuf>>,
    resolver: &Resolver,
    ctx: &BundleContext<'_>,
    reusable: &mut BTreeMap<Arc<str>, BuiltNode>,
    failed_obs: &mut Vec<(Utf8PathBuf, bool)>,
) -> Result<
    (
        Vec<NodePayload>,
        Vec<NodeEdges>,
        Vec<(Arc<str>, usize)>,
        Vec<usize>,
        bool,
    ),
    BundleError,
> {
    struct Frame {
        id: usize,
        targets: Vec<Arc<str>>,
        next: usize,
    }

    let mut payloads: Vec<NodePayload> = Vec::new();
    let mut edges: Vec<NodeEdges> = Vec::new();
    let mut ids: BTreeMap<Arc<str>, usize> = BTreeMap::new();
    let mut pending: BTreeSet<usize> = BTreeSet::new();
    let mut order: Vec<usize> = Vec::new();
    let mut cyclic = false;
    let mut stack: Vec<Frame> = Vec::new();

    // Push entry frame first.
    let entry_key: Arc<str> = Arc::from(entry.as_str());
    let entry_built = match reusable.remove(&entry_key) {
        Some(node) => node,
        None => {
            failed_obs.push((entry.to_owned(), false));
            build_node(
                fs,
                entry,
                entry_bytes,
                external,
                dynamic_imports,
                resolver,
                ctx,
            )
            .await?
        }
    };
    for root in entry_built.edges.roots() {
        failed_obs.push((root.clone(), true));
    }
    let entry_targets: Vec<Arc<str>> = entry_built
        .edges
        .static_edges
        .iter()
        .filter_map(|(_, target, _)| target.as_ref().map(Arc::clone))
        .chain(
            entry_built
                .edges
                .dynamic_edges
                .iter()
                .map(|(_, target)| Arc::clone(target)),
        )
        .collect();
    ids.insert(entry_key, 0);
    pending.insert(0);
    payloads.push(entry_built.payload);
    edges.push(entry_built.edges);
    stack.push(Frame {
        id: 0,
        targets: entry_targets,
        next: 0,
    });

    while let Some(frame) = stack.last_mut() {
        if frame.next >= frame.targets.len() {
            let done = stack.pop().unwrap();
            pending.remove(&done.id);
            order.push(done.id);
            continue;
        }
        let target = Arc::clone(&frame.targets[frame.next]);
        frame.next += 1;

        if let Some(&existing_id) = ids.get(&target) {
            cyclic |= pending.contains(&existing_id);
            continue;
        }
        let built = match reusable.remove(&target) {
            Some(node) => node,
            None => {
                let utf8 = Utf8Path::new(target.as_ref());
                failed_obs.push((utf8.to_owned(), false));
                build_node(fs, utf8, None, external, dynamic_imports, resolver, ctx).await?
            }
        };
        for root in built.edges.roots() {
            failed_obs.push((root.clone(), true));
        }
        let id = payloads.len();
        ids.insert(target, id);
        pending.insert(id);
        let targets: Vec<Arc<str>> = built
            .edges
            .static_edges
            .iter()
            .filter_map(|(_, target, _)| target.as_ref().map(Arc::clone))
            .chain(
                built
                    .edges
                    .dynamic_edges
                    .iter()
                    .map(|(_, target)| Arc::clone(target)),
            )
            .collect();
        payloads.push(built.payload);
        edges.push(built.edges);
        stack.push(Frame {
            id,
            targets,
            next: 0,
        });
    }

    let by_path = ids.into_iter().collect();
    Ok((payloads, edges, by_path, order, cyclic))
}
