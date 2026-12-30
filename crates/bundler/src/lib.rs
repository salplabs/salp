//! Portable TS/JS bundling and transpilation on the Oxc stack.
//!
//! Synchronous graphs use scope hoisting; evaluation-sensitive graphs emit linked
//! native ESM chunks. This crate does not own project discovery, manifests, build
//! sessions, output commits, or a JavaScript runtime.

mod chunks;
mod dynamic_pattern;
mod embedded;
pub use embedded::{LiteralLanguage, LiteralRule};
mod exports;
mod glob;
mod graph;
mod link;
mod maps;
mod resolve;
mod scan;
mod script;
mod typescript;

use camino::{Utf8Path, Utf8PathBuf};
pub use exports::{
    Analysis as ModuleAnalysis, ExportSummary, Externals, Plan as LinkPlan, Surface,
};
pub use glob::GlobCall;
pub use graph::EntryGraph;
pub use link::LinkTemplate;
pub use maps::SharedSourceMap;
use oxc_sourcemap::{ConcatSourceMapBuilder, SourceMap};
use salp_fs::{ProjectFs, SharedSource, SourceLookup};
pub use script::{
    bundle_script, bundle_script_with_program, RestrictedScriptPolicy, RestrictedScriptProgram,
    ScriptBundle,
};
use std::{
    collections::{BTreeMap, BTreeSet},
    future::Future,
    pin::Pin,
    sync::Arc,
};
pub use typescript::{
    prepare_script_source, transpile_typescript, transpile_typescript_module,
    transpile_with_literals, SourceMapMode, TranspileResult, TypescriptError,
};

#[derive(Debug, thiserror::Error)]
pub enum BundleError {
    #[error(transparent)]
    Fs(#[from] salp_fs::FsError),
    #[error(transparent)]
    Transpile(#[from] TypescriptError),
    #[error("{0}")]
    Message(String),
    #[error("cannot import `{specifier}`: {reason}\n{path}:{line}:1")]
    ScriptImport {
        path: Utf8PathBuf,
        source_text: String,
        specifier: String,
        line: usize,
        reason: String,
    },
}
impl BundleError {
    fn other(message: impl Into<String>) -> Self {
        Self::Message(message.into())
    }

    /// `message` at the byte `offset` of `source`, the text of `path`.
    fn at(path: &str, source: &str, offset: usize, message: impl std::fmt::Display) -> Self {
        Self::Message(place(path, source, offset, message))
    }

    /// What Oxc reports about `source`, the text of `path`, on one line, as
    /// hosts read the place of the first from its start.
    fn invalid(path: &str, source: &str, diagnostics: &oxc::diagnostics::Diagnostics) -> Self {
        let messages = diagnostics.iter().map(|diagnostic| {
            // A name declared again has a label at the first declaration too.
            let offsets = diagnostic
                .labels
                .iter()
                .map(|label| label.offset() as usize);
            place(path, source, offsets.max().unwrap_or(0), diagnostic)
        });
        Self::Message(messages.collect::<Vec<_>>().join("; "))
    }

    /// The line this says something about, if it starts with a place in `path`.
    fn line_in(&self, path: &Utf8Path) -> Option<usize> {
        let Self::Message(message) = self else {
            return None;
        };
        let place = message.strip_prefix(path.as_str())?.strip_prefix(':')?;
        place.split_once(':')?.0.parse().ok()
    }
}

fn place(path: &str, source: &str, offset: usize, message: impl std::fmt::Display) -> String {
    let before = source.get(..offset).unwrap_or_default();
    let (lines, line) = before.rsplit_once('\n').unwrap_or(("", before));
    let number = before.len() - line.len();
    let number = if number == 0 {
        1
    } else {
        lines.matches('\n').count() + 2
    };
    format!("{path}:{number}:{}: {message}", line.chars().count() + 1)
}

/// Runtime externals and final output settings; resolution never installs packages.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct BundleOptions {
    pub external: BTreeSet<String>,
    /// Optional project-relative source allowlist for nonliteral import() discovery.
    pub dynamic_imports: Option<BTreeSet<Utf8PathBuf>>,
    pub minify: bool,
    pub literals: &'static [LiteralRule],
    pub source_map: SourceMapMode,
    pub output_path: Option<Utf8PathBuf>,
}
impl Default for BundleOptions {
    fn default() -> Self {
        Self {
            external: BTreeSet::new(),
            dynamic_imports: None,
            minify: false,
            literals: &[],
            source_map: SourceMapMode::External,
            output_path: None,
        }
    }
}

/// Generated bundle plus dependency/output ownership information for the caller.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Bundle {
    /// Additional native ESM chunks, keyed by their project-relative output path.
    pub chunks: BTreeMap<Utf8PathBuf, BundleChunk>,
    pub code: String,
    pub map: Option<String>,
    pub dependencies: BTreeSet<Utf8PathBuf>,
    pub bundled_sources: BTreeSet<Utf8PathBuf>,
}
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct BundleChunk {
    pub code: String,
    pub map: Option<String>,
}
pub(crate) struct BundleContext<'a> {
    pub mapped: bool,
    pub sources: Option<&'a dyn SourceLookup>,
    pub compiler: Option<&'a dyn Compiler>,
    pub entry: &'a Utf8Path,
    pub restricted_program: Option<&'a RestrictedScriptProgram>,
}

impl BundleContext<'_> {
    pub(crate) fn has_source(&self, path: &Utf8Path) -> bool {
        if let Some(compiler) = self.compiler {
            if compiler.has_source(path) {
                return true;
            }
        }
        self.sources
            .and_then(|sources| sources.bytes(path))
            .is_some()
    }

    pub(crate) fn source_text(&self, path: &Utf8Path) -> Option<Arc<str>> {
        self.compiler
            .and_then(|compiler| match compiler.source(path) {
                Some(SharedSource::Text(text)) => Some(text.materialize_arc().clone()),
                _ => None,
            })
    }

    pub(crate) fn read_bytes_sync(&self, path: &Utf8Path) -> Option<Vec<u8>> {
        if let Some(compiler) = self.compiler {
            if let Some(source) = compiler.source(path) {
                return Some(match source {
                    SharedSource::Text(text) => text.as_bytes().to_vec(),
                    SharedSource::Binary(bytes) => bytes.to_vec(),
                });
            }
        }
        self.sources
            .and_then(|sources| sources.bytes(path))
            .map(|bytes| bytes.to_vec())
    }
}

/// Bundle an entry using caller-supplied source bytes and optional frozen sources.
/// The caller owns output publication; this function only reads its filesystem.
pub async fn bundle(
    fs: &dyn ProjectFs,
    path: &Utf8Path,
    bytes: &[u8],
    options: &BundleOptions,
    sources: Option<&dyn SourceLookup>,
) -> Result<Bundle, BundleError> {
    bundle_with_compiler(fs, path, bytes, options, sources, None).await
}

/// Bundle with compiler-owned pure queries and observation recording.
pub async fn bundle_with_compiler(
    fs: &dyn ProjectFs,
    path: &Utf8Path,
    bytes: &[u8],
    options: &BundleOptions,
    sources: Option<&dyn SourceLookup>,
    compiler: Option<&dyn Compiler>,
) -> Result<Bundle, BundleError> {
    if let Some(paths) = &options.dynamic_imports {
        for path in paths {
            if salp_fs::has_root_or_prefix(path.as_std_path())
                || path.as_str().contains([':', '\\'])
                || path.components().any(|part| part.as_str() == "..")
            {
                return Err(BundleError::other(format!(
                    "invalid project-relative dynamic import source `{path}`"
                )));
            }
        }
    }
    let ctx = BundleContext {
        mapped: options.source_map != SourceMapMode::Off,
        sources,
        compiler,
        entry: path,
        restricted_program: None,
    };
    let update = match compiler.and_then(|c| Some((c.entry_graph(path)?, c.changed_paths()?))) {
        Some((prev, changed)) => {
            EntryGraph::update(&prev, fs, path, bytes, options, changed, &ctx).await?
        }
        None => graph::GraphUpdate {
            graph: Arc::new(EntryGraph::build_cold(fs, path, bytes, options, &ctx).await?),
            observations_changed: true,
            dirty_nodes: Vec::new(),
        },
    };
    if let Some(compiler) = compiler {
        compiler.commit_entry_graph(path, Arc::clone(&update.graph), update.observations_changed);
        if compiler.skips_output() {
            // Links kept from an earlier build would fall behind the graph.
            compiler.commit_flat_link(path, None);
            return Ok(update.graph.to_empty_bundle(options));
        }
        if compiler.supports_flat_link_cache() && !options.minify && !update.graph.is_native() {
            return emit_flat_with_cache(
                path,
                &update.graph,
                &update.dirty_nodes,
                options,
                compiler,
            );
        }
        compiler.commit_flat_link(path, None);
    }
    let input = update.graph.to_bundle_input(options, compiler)?;
    match compiler {
        Some(compiler) => compiler.emit(&input),
        None => emit_bundle(&input),
    }
}

/// Retained per-entry linked flat bundle state for O(|edited|) body-edit
/// linking and zero-copy per-module VLQ source map splicing.
#[derive(Debug)]
pub struct FlatLinkCache {
    topology: Arc<graph::GraphTopology>,
    prefix: String,
    modules: Vec<CachedLinkedModule>,
    /// Index by path for reusing unchanged peer links even across topology changes.
    by_path: BTreeMap<Arc<str>, usize>,
    header: Arc<str>,
    header_lines: u32,
    footer: Arc<str>,
}

#[derive(Debug, Clone)]
struct CachedLinkedModule {
    id: usize,
    // Printed template code can be identical for different imported names.
    // Keep every input to linking, even when there is no map with source text.
    input: ModuleInput,
    scoped_plan: ScopedLinkPlan,
    linked_code: Arc<str>,
    linked_lines: u32,
    linked_map: SharedSourceMap,
}

fn scoped_plan_for(module: &ModuleInput, plan: &exports::Plan) -> ScopedLinkPlan {
    let mut surfaces = BTreeMap::new();
    for dep in module.dependencies.values().flatten() {
        surfaces
            .entry(*dep)
            .or_insert_with(|| Arc::clone(&plan.surfaces[*dep]));
    }
    let mut externals = BTreeMap::new();
    for (key, alias) in &plan.externals {
        if module.dependencies.contains_key(&key.0) {
            externals.insert(key.clone(), alias.clone());
        }
    }
    ScopedLinkPlan {
        surfaces,
        externals,
    }
}

fn format_bundle_header(plan: &exports::Plan) -> Arc<str> {
    let mut header = String::new();
    for ((source, imported), alias) in &plan.externals {
        let specifier = match imported {
            Some(name) => format!("{{ {} as {alias} }}", export_name(name)),
            None => format!("* as {alias}"),
        };
        header.push_str(&format!(
            "import {specifier} from {};\n",
            serde_json::to_string(source).unwrap()
        ));
    }
    // Module namespace objects are instantiated before evaluation, including
    // through cycles. Getter access retains the binding's native TDZ behavior.
    for &id in &plan.namespaces {
        header.push_str(&exports::namespace_code(&plan.surfaces[id]));
    }
    Arc::from(header)
}

fn format_bundle_footer(entry_surface: &exports::Surface) -> Arc<str> {
    if entry_surface.exports.is_empty() {
        return Arc::from("");
    }
    let mut footer = String::from("export {\n");
    for (name, binding) in &entry_surface.exports {
        footer.push_str(&format!("{binding} as {},\n", export_name(name)));
    }
    footer.push_str("};\n");
    Arc::from(footer)
}

fn assemble_flat_bundle(
    entry_path: &Utf8Path,
    graph: &EntryGraph,
    cache: &FlatLinkCache,
    options: &BundleOptions,
) -> Bundle {
    let output = options
        .output_path
        .clone()
        .unwrap_or_else(|| entry_path.with_extension("js"));
    let order = graph.order();
    let total_code_len: usize = cache.header.len()
        + cache.footer.len()
        + order
            .iter()
            .map(|&id| cache.modules[id].linked_code.len())
            .sum::<usize>()
        + 64;
    let mut code = String::with_capacity(total_code_len);
    code.push_str(&cache.header);
    for &id in order {
        code.push_str(&cache.modules[id].linked_code);
    }
    code.push_str(&cache.footer);

    let result = if options.source_map == SourceMapMode::Off {
        BundleChunk { code, map: None }
    } else {
        let segments: Vec<(u32, &SharedSourceMap)> = order
            .iter()
            .map(|&id| {
                let m = &cache.modules[id];
                (m.linked_lines, &m.linked_map)
            })
            .collect();
        emit_spliced(&output, code, cache.header_lines, &segments, options)
    };
    Bundle {
        code: result.code,
        map: result.map,
        chunks: BTreeMap::new(),
        dependencies: graph.imports().clone(),
        bundled_sources: graph.bundled_sources().clone(),
    }
}

fn emit_flat_with_cache(
    entry_path: &Utf8Path,
    graph: &EntryGraph,
    dirty_nodes: &[usize],
    options: &BundleOptions,
    compiler: &dyn Compiler,
) -> Result<Bundle, BundleError> {
    let map_lines = |code: &str| {
        if options.source_map == SourceMapMode::Off {
            0
        } else {
            code.bytes().filter(|b| *b == b'\n').count() as u32
        }
    };
    let topology = graph.topology_arc();
    let prev_cache = compiler.flat_link(entry_path);

    // Fast path: topology pointer-equal and every dirty node kept its exact
    // export surface (no default export added, no prefix collision).
    if let Some(prev) = &prev_cache {
        if Arc::ptr_eq(&prev.topology, &topology) {
            let surface_preserved = dirty_nodes.iter().all(|&id| {
                let eff = graph.payload_effective(id);
                let prev_mod = &prev.modules[id];
                !eff.has_default_export
                    && eff.exports.is_some()
                    && eff.exports == prev_mod.input.exports
                    && !eff.code.contains(&prev.prefix)
            });
            if surface_preserved {
                if dirty_nodes.is_empty() {
                    return Ok(assemble_flat_bundle(entry_path, graph, prev, options));
                }
                let requests: Vec<(ModuleInput, usize, ScopedLinkPlan)> = dirty_nodes
                    .iter()
                    .map(|&id| {
                        let module = graph.module_input(id);
                        let scoped = prev.modules[id].scoped_plan.clone();
                        (module, id, scoped)
                    })
                    .collect();
                let linked_bodies = compiler.link_many_scoped(&requests, &prev.prefix)?;
                let mut modules = prev.modules.clone();
                for ((module, id, scoped), body) in requests.into_iter().zip(linked_bodies) {
                    let linked_lines = map_lines(&body.code);
                    modules[id] = CachedLinkedModule {
                        id,
                        input: module,
                        scoped_plan: scoped,
                        linked_code: body.code,
                        linked_lines,
                        linked_map: body.map,
                    };
                }
                let next = Arc::new(FlatLinkCache {
                    topology,
                    prefix: prev.prefix.clone(),
                    modules,
                    by_path: prev.by_path.clone(),
                    header: Arc::clone(&prev.header),
                    header_lines: prev.header_lines,
                    footer: Arc::clone(&prev.footer),
                });
                let bundle = assemble_flat_bundle(entry_path, graph, &next, options);
                compiler.commit_flat_link(entry_path, Some(next));
                return Ok(bundle);
            }
        }
    }

    // Cold build, topology change, or export-surface change:
    // normalize only default-export modules, resolve exports, reuse any
    // unchanged peer links from `prev_cache`, and link the rest in parallel.
    let count = graph.node_count();
    let raw_modules: Vec<ModuleInput> = (0..count).map(|id| graph.module_input(id)).collect();
    let prefix = bundle_prefix(&raw_modules);
    let modules: Vec<ModuleInput> = raw_modules
        .into_iter()
        .enumerate()
        .map(|(id, module)| {
            if !module.has_default_export {
                module
            } else {
                link::normalize(&module, id, &prefix)
            }
        })
        .collect();
    let plan = exports::resolve(&modules, &prefix, &DirectLinkQueries)?;
    if plan.unknown_stars {
        return Err(BundleError::other(format!(
            "{entry_path}: runtime wildcard exports require native ESM output"
        )));
    }
    let header = format_bundle_header(&plan);
    let header_lines = map_lines(&header);
    let footer = format_bundle_footer(&plan.surfaces[0]);

    let mut cached_slots: Vec<Option<CachedLinkedModule>> = vec![None; count];
    let mut to_link: Vec<(ModuleInput, usize, ScopedLinkPlan)> = Vec::new();

    for (id, module) in modules.into_iter().enumerate() {
        let scoped = scoped_plan_for(&module, &plan);
        let reused = prev_cache.as_ref().and_then(|prev| {
            if prev.prefix != prefix {
                return None;
            }
            let &old_idx = prev.by_path.get(&module.path)?;
            let old = &prev.modules[old_idx];
            if old.id == id && old.input == module && old.scoped_plan == scoped {
                Some(old.clone())
            } else {
                None
            }
        });
        if let Some(entry) = reused {
            cached_slots[id] = Some(entry);
        } else {
            to_link.push((module, id, scoped));
        }
    }

    if !to_link.is_empty() {
        let linked_bodies = compiler.link_many_scoped(&to_link, &prefix)?;
        for ((module, id, scoped), body) in to_link.into_iter().zip(linked_bodies) {
            let linked_lines = map_lines(&body.code);
            cached_slots[id] = Some(CachedLinkedModule {
                id,
                input: module,
                scoped_plan: scoped,
                linked_code: body.code,
                linked_lines,
                linked_map: body.map,
            });
        }
    }

    let modules: Vec<CachedLinkedModule> = cached_slots
        .into_iter()
        .map(|slot| slot.expect("every module slot populated"))
        .collect();
    let by_path: BTreeMap<Arc<str>, usize> = modules
        .iter()
        .enumerate()
        .map(|(id, m)| (Arc::clone(&m.input.path), id))
        .collect();
    let next = Arc::new(FlatLinkCache {
        topology,
        prefix,
        modules,
        by_path,
        header,
        header_lines,
        footer,
    });
    let bundle = assemble_flat_bundle(entry_path, graph, &next, options);
    compiler.commit_flat_link(entry_path, Some(next));
    Ok(bundle)
}

/// An owned, deterministic graph. Graph discovery and filesystem effects precede emission.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct BundleInput {
    pub modules: Vec<ModuleInput>,
    pub order: Vec<usize>,
    pub cyclic: bool,
    pub native: bool,
    pub imports: BTreeSet<Utf8PathBuf>,
    pub entry: usize,
    pub source_entry: Utf8PathBuf,
    pub options: BundleOptions,
}
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ModuleInput {
    pub path: Arc<str>,
    pub computed: bool,
    pub has_default_export: bool,
    pub code: Arc<str>,
    pub map: SharedSourceMap,
    pub exports: Option<Arc<ExportSummary>>,
    pub link_template: Option<Arc<LinkTemplate>>,
    pub dependencies: Arc<BTreeMap<String, Option<usize>>>,
}
impl ModuleInput {
    // Direct emission can receive modules compiled separately with positions.
    fn for_output(&self, options: &BundleOptions) -> Self {
        let mut module = self.clone();
        if options.source_map == SourceMapMode::Off && !module.map.is_empty() {
            module.map = SharedSourceMap::default();
        }
        module
    }

    fn normalized(
        &self,
        options: &BundleOptions,
        id: usize,
        prefix: &str,
        queries: &dyn LinkQueries,
    ) -> Result<Self, BundleError> {
        let module = self.for_output(options);
        if !module.has_default_export {
            return Ok(module);
        }
        queries.normalize(&NormalizeInput {
            module,
            id,
            prefix: prefix.to_owned(),
        })
    }
}

/// Pure linking and emission, suitable for a retained compiler query.
pub fn emit_bundle(input: &BundleInput) -> Result<Bundle, BundleError> {
    emit_bundle_with_chunks(input, &emit_chunk)
}

pub fn emit_bundle_with_chunks(
    input: &BundleInput,
    chunk: &dyn Fn(&ChunkInput) -> Result<BundleChunk, BundleError>,
) -> Result<Bundle, BundleError> {
    emit_bundle_with_queries(input, chunk, &DirectLinkQueries)
}

pub fn emit_bundle_with_queries(
    input: &BundleInput,
    chunk: &dyn Fn(&ChunkInput) -> Result<BundleChunk, BundleError>,
    queries: &dyn LinkQueries,
) -> Result<Bundle, BundleError> {
    let entry = input.entry;
    let path = input.source_entry.as_path();
    let options = &input.options;
    let output = options
        .output_path
        .clone()
        .unwrap_or_else(|| path.with_extension("js"));
    let prefix = bundle_prefix(&input.modules);
    if input.native {
        return chunks::bundle(
            &input.modules,
            entry,
            &output,
            options,
            &prefix,
            input.imports.clone(),
            path,
            chunk,
            queries,
        );
    }
    let modules: Vec<ModuleInput> = input
        .modules
        .iter()
        .enumerate()
        .map(|(id, module)| module.normalized(options, id, &prefix, queries))
        .collect::<Result<_, BundleError>>()?;
    let plan = exports::resolve(&modules, &prefix, queries)?;
    if plan.unknown_stars {
        return Err(BundleError::other(format!(
            "{path}: runtime wildcard exports require native ESM output"
        )));
    }
    let surfaces = &plan.surfaces;
    let total_code_len: usize = modules.iter().map(|m| m.code.len() + 64).sum();
    let mut code = String::with_capacity(total_code_len);
    for ((source, imported), alias) in &plan.externals {
        let specifier = match imported {
            Some(name) => format!("{{ {} as {alias} }}", export_name(name)),
            None => format!("* as {alias}"),
        };
        code.push_str(&format!(
            "import {specifier} from {};\n",
            serde_json::to_string(source).unwrap()
        ));
    }
    // Module namespace objects are instantiated before evaluation, including
    // through cycles. Getter access retains the binding's native TDZ behavior.
    for &id in &plan.namespaces {
        code.push_str(&exports::namespace_code(&surfaces[id]));
    }
    let linked = input
        .order
        .iter()
        .map(|&id| queries.link(&modules[id], id, &prefix, &plan))
        .collect::<Result<Vec<_>, _>>()?;

    let want_map = options.source_map != SourceMapMode::Off;
    let header_lines = if want_map {
        code.bytes().filter(|b| *b == b'\n').count() as u32
    } else {
        0
    };
    let mut segments: Vec<(u32, &SharedSourceMap)> = if want_map && !options.minify {
        Vec::with_capacity(linked.len())
    } else {
        Vec::new()
    };
    let mut source_map = (want_map && options.minify).then(ConcatSourceMapBuilder::default);
    let mut line = header_lines;
    for module in &linked {
        if want_map {
            let module_lines = module.code.bytes().filter(|b| *b == b'\n').count() as u32;
            if let Some(source_map) = &mut source_map {
                source_map.add_sourcemap(module.map.as_sourcemap(), line);
                line += module_lines;
            } else {
                segments.push((module_lines, &module.map));
            }
        }
        code.push_str(&module.code);
    }
    let entry_surface = &surfaces[entry];
    if !entry_surface.exports.is_empty() {
        code.push_str("export {\n");
        for (name, binding) in &entry_surface.exports {
            code.push_str(&format!("{binding} as {},\n", export_name(name)));
        }
        code.push_str("};\n");
    }
    let result = if options.minify {
        emit(
            &output,
            &code,
            source_map
                .map(ConcatSourceMapBuilder::into_sourcemap)
                .as_ref(),
            options,
            !input.cyclic,
        )?
    } else {
        // Each linked module was already codegenned and source-map-composed in
        // its own memoized link query; non-minified bundles splice pre-encoded
        // VLQ/JSON fragments directly.
        emit_spliced(&output, code, header_lines, &segments, options)
    };
    let bundled_sources = input
        .modules
        .iter()
        .map(|module| Utf8PathBuf::from(module.path.as_ref()))
        .filter(|source| source.as_path() != path)
        .collect();
    Ok(Bundle {
        code: result.code,
        map: result.map,
        chunks: BTreeMap::new(),
        dependencies: input.imports.clone(),
        bundled_sources,
    })
}
fn emit_spliced(
    output: &Utf8Path,
    mut code: String,
    header_lines: u32,
    segments: &[(u32, &SharedSourceMap)],
    options: &BundleOptions,
) -> BundleChunk {
    let maps = options.source_map;
    if maps == SourceMapMode::Off {
        return BundleChunk { code, map: None };
    }
    let text = maps::splice_sourcemap_json(output.file_name(), "salp:///", header_lines, segments);
    let mut map = None;
    if maps == SourceMapMode::Inline {
        use base64::Engine;
        code.push_str(&format!(
            "\n//# sourceMappingURL=data:application/json;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(text)
        ));
    } else {
        code.push_str(&format!(
            "\n//# sourceMappingURL={}.map",
            output.file_name().unwrap_or("main.js")
        ));
        map = Some(text);
    }
    BundleChunk { code, map }
}

fn emit(
    output: &Utf8Path,
    code: &str,
    source_map: Option<&SourceMap<'_>>,
    options: &BundleOptions,
    compress: bool,
) -> Result<BundleChunk, BundleError> {
    let maps = options.source_map;
    let minify = options.minify;
    let mut result = typescript::transpile_bundle(
        output.as_str(),
        code,
        minify,
        if maps == SourceMapMode::Off {
            SourceMapMode::Off
        } else {
            SourceMapMode::External
        },
        compress,
        options.literals,
    )?;
    let mut map = None;
    if let Some((final_map, source_map)) = result.map.zip(source_map) {
        // External returns the map separately. Any directive in the code
        // belongs to the input (and may even be part of a template literal).
        let composed = maps::compose(final_map.as_sourcemap(), source_map);
        let mut parts = composed.into_parts();
        parts.file = output.file_name().map(|name| name.to_owned().into());
        // Stable project URIs avoid resolving authored paths inside the output directory.
        parts.source_root = Some("salp:///".into());
        let text = SourceMap::from_parts(parts).to_json_string();
        if maps == SourceMapMode::Inline {
            use base64::Engine;
            result.code.push_str(&format!(
                "\n//# sourceMappingURL=data:application/json;base64,{}",
                base64::engine::general_purpose::STANDARD.encode(text)
            ));
        } else {
            result.code.push_str(&format!(
                "\n//# sourceMappingURL={}.map",
                output.file_name().unwrap_or("main.js")
            ));
            map = Some(text);
        }
    }
    Ok(BundleChunk {
        code: result.code,
        map,
    })
}
fn export_name(name: &str) -> String {
    if oxc::syntax::identifier::is_identifier_name(name) {
        name.to_owned()
    } else {
        serde_json::to_string(name).unwrap()
    }
}

fn bundle_prefix(modules: &[ModuleInput]) -> String {
    let mut prefix = "__salp_bundle_".to_owned();
    while modules
        .iter()
        .any(|module| module.link_template.is_none() && module.code.contains(&prefix))
    {
        prefix.push('_');
    }
    prefix
}

async fn read(
    fs: &dyn ProjectFs,
    path: &Utf8Path,
    ctx: &BundleContext<'_>,
) -> Result<Vec<u8>, BundleError> {
    if let Some(bytes) = ctx.read_bytes_sync(path) {
        return Ok(bytes);
    }
    Ok(fs.read(path).await?)
}

struct Graph {
    policy: GraphPolicy,
    resolver: resolve::Resolver,
    modules: Vec<link::Module>,
    ids: BTreeMap<Utf8PathBuf, usize>,
    pending: BTreeSet<usize>,
    order: Vec<usize>,
    imports: BTreeSet<Utf8PathBuf>,
    external: BTreeSet<String>,
}
#[derive(Clone, Copy, PartialEq, Eq)]
enum GraphPolicy {
    RestrictedScript,
}
#[cfg(not(target_arch = "wasm32"))]
type GraphFuture<'a> = Pin<Box<dyn Future<Output = Result<usize, BundleError>> + Send + 'a>>;
#[cfg(target_arch = "wasm32")]
type GraphFuture<'a> = Pin<Box<dyn Future<Output = Result<usize, BundleError>> + 'a>>;
impl Graph {
    fn visit<'a>(
        &'a mut self,
        fs: &'a dyn ProjectFs,
        path: Utf8PathBuf,
        bytes: Option<Vec<u8>>,
        ctx: &'a BundleContext<'a>,
    ) -> GraphFuture<'a> {
        Box::pin(async move {
            if let Some(id) = self.ids.get(&path) {
                if self.policy == GraphPolicy::RestrictedScript && self.pending.contains(id) {
                    return Err(script::import_error(
                        &path,
                        &self.modules[*id].code,
                        "<cycle>",
                        1,
                        "cyclic JavaScript module import",
                    ));
                }
                return Ok(*id);
            }
            let source = String::from_utf8(match bytes {
                Some(bytes) => bytes,
                None => read(fs, &path, ctx).await?,
            })
            .map_err(|e| BundleError::other(format!("{path}: {e}")))?;
            let compiled = match ctx.restricted_program {
                Some(program) => program.compile(&path, &source, &self.external)?,
                None => Arc::new(script::compile_restricted(&path, &source, &self.external)?),
            };
            let specifiers = compiled.dependencies.clone();
            let id = self.modules.len();
            self.ids.insert(path.clone(), id);
            self.pending.insert(id);
            self.modules.push(link::Module {
                path: Arc::from(path.as_str()),
                computed: compiled.computed,
                has_default_export: compiled.has_default_export,
                code: Arc::clone(&compiled.code),
                map: compiled.map.clone(),
                exports: compiled.exports.clone(),
                link_template: compiled.link_template.clone(),
                dependencies: Arc::new(BTreeMap::new()),
            });
            let mut deps = BTreeMap::new();
            for specifier in specifiers.iter() {
                let dep = if self.external.contains(specifier.as_ref()) {
                    None
                } else {
                    if specifier.starts_with("@minecraft/") {
                        return Err(BundleError::other(format!(
                            "{path}: `{specifier}` must be configured as a runtime external"
                        )));
                    }
                    // Hook-authored relatives keep resolve_script precedence.
                    // Modules under node_modules use oxc_resolver so package
                    // relative imports can follow exports and index files.
                    let use_package_resolver = !script::is_relative_restricted_import(specifier)
                        || path
                            .components()
                            .any(|component| component.as_str() == "node_modules");
                    let resolved = if use_package_resolver {
                        let (resolved, _) =
                            self.resolver.resolve(fs, &path, specifier, ctx).await?;
                        if !matches!(resolved.extension(), Some("js" | "mjs" | "ts" | "mts")) {
                            return Err(script::import_error(
                                &path,
                                &self.modules[id].code,
                                specifier,
                                1,
                                "only JavaScript/TypeScript hook modules are supported",
                            ));
                        }
                        resolved
                    } else {
                        resolve::resolve_script(fs, &path, specifier).await?
                    };
                    self.imports.insert(resolved.clone());
                    Some(self.visit(fs, resolved, None, ctx).await?)
                };
                deps.insert(specifier.to_string(), dep);
            }
            self.modules[id].dependencies = Arc::new(deps);
            self.pending.remove(&id);
            self.order.push(id);
            Ok(id)
        })
    }
}

#[cfg(test)]
mod tests;

/// Owned module analysis; Oxc allocations never escape the query.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct CompiledModule {
    pub code: Arc<str>,
    pub map: SharedSourceMap,
    pub dependencies: Arc<[Arc<str>]>,
    pub dynamic: Arc<[Vec<String>]>,
    pub globs: Arc<[GlobCall]>,
    pub glob_error: Option<Arc<str>>,
    pub has_default_export: bool,
    pub exports: Option<Arc<ExportSummary>>,
    pub link_template: Option<Arc<LinkTemplate>>,
    pub native: bool,
    pub computed: bool,
}

/// Keep the result of a single depth-first visit or edit inline.
pub type CompiledBatch = smallvec::SmallVec<[Result<Arc<CompiledModule>, BundleError>; 1]>;

/// Host-provided query adapter. Observations are separate from load imports:
/// missing probes and directory candidates must never become output modules.
pub trait Compiler: Sync {
    /// Return one result per input, in order. Hosts must key retained modules
    /// on both the template and source map settings.
    fn compile_batch(
        &self,
        items: &[(&Utf8Path, &Arc<str>, bool)],
        external: &BTreeSet<String>,
        options: ModuleOptions,
    ) -> CompiledBatch;
    fn emit(&self, input: &BundleInput) -> Result<Bundle, BundleError>;
    /// Whether to leave the files of bundles empty once their imports are
    /// followed, for a caller that only asks what they are made of.
    fn skips_output(&self) -> bool {
        false
    }
    fn observe(&self, entry: &Utf8Path, path: &Utf8Path, subtree: bool);
    /// Direct lookup into host-owned sources without building a full snapshot.
    fn has_source(&self, _path: &Utf8Path) -> bool {
        false
    }
    /// Direct shared read of a host-owned source without copying.
    fn source(&self, _path: &Utf8Path) -> Option<SharedSource> {
        None
    }
    /// Captured source paths under `root`, for glob and dynamic-import scans.
    fn source_paths_under(&self, _root: &Utf8Path) -> Vec<Utf8PathBuf> {
        Vec::new()
    }
    /// Previously retained graph for `entry`, if any.
    fn entry_graph(&self, _entry: &Utf8Path) -> Option<Arc<EntryGraph>> {
        None
    }
    /// Exact changed paths of an incremental rebuild (`None` for a full build).
    fn changed_paths(&self) -> Option<&[Utf8PathBuf]> {
        None
    }
    /// Commit an updated entry graph and (when `observations_changed`) replace
    /// the entry's observation trace in one batch.
    fn commit_entry_graph(
        &self,
        entry: &Utf8Path,
        graph: Arc<EntryGraph>,
        observations_changed: bool,
    ) {
        if observations_changed {
            for (path, subtree) in graph.observations() {
                self.observe(entry, &path, subtree);
            }
        }
    }
    /// Optional pure restricted-module projection owned by this prepare batch.
    fn restricted_program(&self) -> Option<&RestrictedScriptProgram> {
        None
    }
    /// Whether this compiler can execute batch module compilation and linking in parallel.
    fn supports_parallel(&self) -> bool {
        false
    }
    /// Link a batch of independent modules against their scoped plans (parallelized by native hosts).
    fn link_many_scoped(
        &self,
        items: &[(ModuleInput, usize, ScopedLinkPlan)],
        prefix: &str,
    ) -> Result<Vec<LinkedBody>, BundleError> {
        items
            .iter()
            .map(|(module, id, scoped)| link_module_scoped(module, *id, prefix, scoped))
            .collect()
    }
    /// Whether this host retains per-entry [`FlatLinkCache`] state across builds.
    fn supports_flat_link_cache(&self) -> bool {
        false
    }
    /// Previously retained flat link cache for `entry`, if any.
    fn flat_link(&self, _entry: &Utf8Path) -> Option<Arc<FlatLinkCache>> {
        None
    }
    /// Commit or clear the retained flat link cache for `entry`.
    fn commit_flat_link(&self, _entry: &Utf8Path, _cache: Option<Arc<FlatLinkCache>>) {}
}

/// Module compilation depends on whether the linker can use a template and
/// whether it needs original positions. Inline and external maps share both.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct ModuleOptions {
    pub template: bool,
    pub mapped: bool,
}

impl ModuleOptions {
    pub fn standard(mapped: bool) -> Self {
        Self {
            template: false,
            mapped,
        }
    }

    /// Use a single-pass [`LinkTemplate`] when the module supports it.
    pub fn bundle(mapped: bool) -> Self {
        Self {
            template: true,
            mapped,
        }
    }

    pub fn compile(
        self,
        path: &Utf8Path,
        source: &str,
        external: &BTreeSet<String>,
    ) -> Result<CompiledModule, BundleError> {
        compile_module_inner(path, source, external, true, self)
    }
}

fn compile_module_inner(
    path: &Utf8Path,
    source: &str,
    external: &BTreeSet<String>,
    scan_globs: bool,
    options: ModuleOptions,
) -> Result<CompiledModule, BundleError> {
    if !matches!(path.extension(), Some("ts" | "js" | "mts" | "mjs" | "json")) {
        return Err(BundleError::other(format!(
            "{path}: only ESM JavaScript/TypeScript modules are supported"
        )));
    }
    let json = path.extension() == Some("json");
    let (script_owned, json_map) = if json {
        serde_json::from_str::<serde_json::Value>(source)
            .map_err(|error| BundleError::other(format!("{path}: invalid JSON module: {error}")))?;
        let (code, map) = maps::edit(
            source,
            path.as_str(),
            vec![maps::Edit::new(
                0,
                source.len() as u32,
                format!(
                    "export default JSON.parse({});",
                    serde_json::to_string(&source).unwrap()
                ),
            )],
            options.mapped,
        );
        (Some(code), map)
    } else {
        (None, None)
    };
    let input_text = script_owned.as_deref().unwrap_or(source);
    let source_type = if json {
        oxc::span::SourceType::mjs()
    } else {
        oxc::span::SourceType::from_path(path.as_str())
            .unwrap_or_else(|_| {
                if matches!(path.extension(), Some("ts" | "mts")) {
                    oxc::span::SourceType::ts()
                } else {
                    oxc::span::SourceType::mjs()
                }
            })
            // Without imports and exports, Oxc would take it for a script, where
            // more is valid than in a module.
            .with_module(true)
    };

    // Single-pass parse -> semantic -> (optional TS transform + semantic) -> scan -> codegen.
    // Eliminates the redundant second Oxc parse (`scan::scan`) and SHA-256 cache lookup.
    let allocator = oxc::allocator::Allocator::default();
    let parsed = oxc::parser::Parser::new(&allocator, input_text, source_type)
        .with_options(oxc::parser::ParseOptions {
            build_module_record: true,
            ..Default::default()
        })
        .parse();
    if !parsed.diagnostics.is_empty() {
        return Err(BundleError::invalid(
            path.as_str(),
            input_text,
            &parsed.diagnostics,
        ));
    }
    let mut program = parsed.program;
    // Types and merged declarations count here too, and so does the default
    // export, which is no binding.
    let record = parsed
        .module_record
        .expect("parser was asked to build a module record");
    let exports = record.local_export_entries.len() + record.indirect_export_entries.len();
    let may_repeat_exports = exports > record.exported_bindings.len();
    let semantic = oxc::semantic::SemanticBuilder::new()
        .with_check_syntax_error(true)
        .with_enum_eval(source_type.is_typescript())
        .build(&program);
    if !semantic.diagnostics.is_empty() {
        return Err(BundleError::invalid(
            path.as_str(),
            input_text,
            &semantic.diagnostics,
        ));
    }
    let scoping = if source_type.is_typescript() {
        static TRANSFORM_OPTIONS: std::sync::OnceLock<oxc::transformer::TransformOptions> =
            std::sync::OnceLock::new();
        let stats = semantic.semantic.stats();
        let initial_scoping = semantic.semantic.into_scoping();
        let transformed = oxc::transformer::Transformer::new(
            &allocator,
            std::path::Path::new(path.as_str()),
            TRANSFORM_OPTIONS.get_or_init(oxc::transformer::TransformOptions::default),
        )
        .build_with_scoping(initial_scoping, &mut program);
        if transformed.diagnostics.has_errors() {
            return Err(BundleError::invalid(
                path.as_str(),
                input_text,
                &transformed.diagnostics,
            ));
        }
        // Oxc leaves this to TypeScript, where a type may share the name.
        let repeated = may_repeat_exports.then(|| scan::duplicate_export(&program));
        if let Some((name, offset)) = repeated.flatten() {
            let message = format!("Duplicated export '{name}'");
            return Err(BundleError::at(path.as_str(), input_text, offset, message));
        }
        // Rebuild scoping on the already-parsed transformed AST so root binding
        // order and symbols match the emitted JS without a second parse.
        let rebuilt = oxc::semantic::SemanticBuilder::new()
            .with_stats(stats)
            .with_excess_capacity(2.0)
            .with_check_syntax_error(true)
            .build(&program);
        if !rebuilt.diagnostics.is_empty() {
            return Err(BundleError::invalid(
                path.as_str(),
                input_text,
                &rebuilt.diagnostics,
            ));
        }
        rebuilt.semantic.into_scoping()
    } else {
        semantic.semantic.into_scoping()
    };

    link::settle_comments(&mut program);
    let ast_scan = scan::scan_program(path.as_str(), &program, &scoping, external, scan_globs)?;
    let can_template = options.template
        && !json
        && !ast_scan.native
        && !ast_scan.has_default_export
        && !ast_scan.saw_glob
        && ast_scan.exports.is_some()
        && !input_text.contains("__salp_bundle_");
    if can_template {
        let Some((template, map)) = link::build_template_from_program(
            path.as_str(),
            input_text,
            &allocator,
            &mut program,
            &scoping,
            external,
            options.mapped,
        )?
        else {
            return compile_module_inner(
                path,
                source,
                external,
                scan_globs,
                ModuleOptions::standard(options.mapped),
            );
        };
        let code = Arc::clone(&template.code);
        return Ok(CompiledModule {
            code,
            map,
            dependencies: Arc::from(ast_scan.dependencies),
            dynamic: Arc::from(
                ast_scan
                    .dynamic
                    .into_iter()
                    .map(|pattern| pattern.parts)
                    .collect::<Vec<_>>(),
            ),
            globs: Arc::from(ast_scan.globs),
            glob_error: ast_scan.glob_error,
            has_default_export: ast_scan.has_default_export,
            exports: ast_scan.exports,
            link_template: Some(Arc::new(template)),
            native: false,
            computed: ast_scan.computed,
        });
    }
    let codegen_options = oxc::codegen::CodegenOptions {
        source_map_path: options.mapped.then(|| path.as_std_path().to_owned()),
        ..Default::default()
    };
    let ret = oxc::codegen::Codegen::new()
        .with_options(codegen_options)
        .build(&program);
    let printed_code = ret.code;
    let map = ret
        .map
        .map(|map| {
            SharedSourceMap::from_sourcemap(match json_map {
                Some(json_map) => maps::compose(&map, &json_map),
                None => map.into_owned(),
            })
        })
        .unwrap_or_default();
    // Only modules that actually invoke `import.meta.glob*` need byte spans
    // relative to the printed JS string.
    let scanned = if ast_scan.saw_glob {
        scan::scan(path.as_str(), &printed_code, external, scan_globs)?
    } else {
        ast_scan
    };

    Ok(CompiledModule {
        code: Arc::from(printed_code),
        map,
        dependencies: Arc::from(scanned.dependencies),
        dynamic: Arc::from(
            scanned
                .dynamic
                .into_iter()
                .map(|pattern| pattern.parts)
                .collect::<Vec<_>>(),
        ),
        globs: Arc::from(scanned.globs),
        glob_error: scanned.glob_error,
        has_default_export: scanned.has_default_export,
        exports: scanned.exports,
        link_template: None,
        native: json || scanned.native,
        computed: scanned.computed,
    })
}

/// A native chunk depends on its own module body and routing, never peer bodies.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ChunkInput {
    pub module: ModuleInput,
    pub id: usize,
    pub paths: Vec<String>,
    pub outputs: Vec<Utf8PathBuf>,
    pub options: BundleOptions,
}
pub fn emit_chunk(input: &ChunkInput) -> Result<BundleChunk, BundleError> {
    chunks::emit_chunk(input)
}

/// Prepare stable native emission requests without parsing or filesystem effects.
pub fn native_chunk_inputs(input: &BundleInput) -> Vec<ChunkInput> {
    if !input.native {
        return Vec::new();
    }
    let output = input
        .options
        .output_path
        .clone()
        .unwrap_or_else(|| input.source_entry.with_extension("js"));
    chunks::chunk_inputs(&input.modules, input.entry, &output, &input.options)
}

/// Owned per-module linking stages. The host supplies retained query identities.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct NormalizeInput {
    pub module: ModuleInput,
    pub id: usize,
    pub prefix: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct LinkedBody {
    pub code: Arc<str>,
    pub map: SharedSourceMap,
}
/// Sparse dependency surfaces passed to [`link_module_scoped`], bounded by a
/// module's own import degree rather than the whole graph size.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ScopedLinkPlan {
    pub surfaces: BTreeMap<usize, Arc<Surface>>,
    pub externals: Externals,
}
pub trait LinkQueries {
    fn normalize(&self, input: &NormalizeInput) -> Result<ModuleInput, BundleError>;
    fn analyze(
        &self,
        module: &ModuleInput,
        id: usize,
        prefix: &str,
        externals: &Externals,
    ) -> Result<ModuleAnalysis, BundleError>;
    fn link(
        &self,
        module: &ModuleInput,
        id: usize,
        prefix: &str,
        plan: &LinkPlan,
    ) -> Result<LinkedBody, BundleError>;
}
pub struct DirectLinkQueries;
impl LinkQueries for DirectLinkQueries {
    fn normalize(&self, input: &NormalizeInput) -> Result<ModuleInput, BundleError> {
        Ok(link::normalize(&input.module, input.id, &input.prefix))
    }
    fn analyze(
        &self,
        module: &ModuleInput,
        id: usize,
        prefix: &str,
        externals: &Externals,
    ) -> Result<ModuleAnalysis, BundleError> {
        let mut externals = externals.clone();
        let mut namespaces = BTreeSet::new();
        let mut unknown_stars = false;
        let interface = exports::analyze(
            module,
            id,
            prefix,
            &mut externals,
            &mut namespaces,
            &mut unknown_stars,
        )?;
        Ok(ModuleAnalysis {
            interface,
            externals,
            namespaces,
            unknown_stars,
        })
    }
    fn link(
        &self,
        module: &ModuleInput,
        id: usize,
        prefix: &str,
        plan: &LinkPlan,
    ) -> Result<LinkedBody, BundleError> {
        let linked = link::link(
            module,
            id,
            prefix,
            |dep| plan.surfaces[dep].as_ref(),
            &plan.externals,
        )?;
        Ok(LinkedBody {
            code: linked.code,
            map: linked.map,
        })
    }
}

/// Link a single module against only the dependency surfaces it actually consumes.
pub fn link_module_scoped(
    module: &ModuleInput,
    id: usize,
    prefix: &str,
    plan: &ScopedLinkPlan,
) -> Result<LinkedBody, BundleError> {
    let linked = link::link(
        module,
        id,
        prefix,
        |dep| plan.surfaces[&dep].as_ref(),
        &plan.externals,
    )?;
    Ok(LinkedBody {
        code: linked.code,
        map: linked.map,
    })
}

pub fn link_inputs(input: &BundleInput) -> Vec<NormalizeInput> {
    let prefix = bundle_prefix(&input.modules);
    input
        .modules
        .iter()
        .enumerate()
        .map(|(id, module)| NormalizeInput {
            module: module.for_output(&input.options),
            id,
            prefix: prefix.clone(),
        })
        .collect()
}
