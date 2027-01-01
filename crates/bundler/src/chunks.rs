//! Native ESM chunks for features whose evaluation must remain with the host.
use super::{
    emit, link,
    maps::{self, Edit},
    Bundle, BundleError, BundleOptions,
};
use camino::{Utf8Path, Utf8PathBuf};
use oxc::{
    allocator::Allocator,
    ast::ast::*,
    ast_visit::{walk_js, VisitJs},
    parser::Parser,
    span::{GetSpan, SourceType},
};
use salp_fs::project_child;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

pub(super) fn dynamic_root(
    importer: &Utf8Path,
    directory: &str,
) -> Result<Utf8PathBuf, BundleError> {
    let joined = importer
        .parent()
        .unwrap_or(Utf8Path::new(""))
        .join(directory);
    let mut parts = Vec::new();
    for part in joined.components() {
        match part {
            camino::Utf8Component::Normal(name) => parts.push(name),
            camino::Utf8Component::CurDir => {}
            camino::Utf8Component::ParentDir if parts.pop().is_some() => {}
            _ => {
                return Err(BundleError::other(format!(
                    "{importer}: dynamic import escapes the project"
                )))
            }
        }
    }
    Ok(parts.join("/").into())
}

/// A change anywhere below the root affects the search. For timestamps we
/// need each subfolder too, since only a file's immediate parent changes.
#[derive(Clone, Debug, Default)]
pub(super) struct Listing {
    pub root: Utf8PathBuf,
    pub subfolders: Option<std::sync::Arc<[Utf8PathBuf]>>,
}

pub(super) async fn candidates(
    fs: &dyn salp_fs::ProjectFs,
    root: &Utf8Path,
    observed: &mut Vec<Listing>,
) -> Result<BTreeSet<Utf8PathBuf>, BundleError> {
    let mut pending = vec![root.to_owned()];
    let mut subfolders = Some(Vec::new());
    let mut visited = BTreeSet::new();
    let mut files = BTreeSet::new();
    while let Some(directory) = pending.pop() {
        let canonical = match fs.canonicalize(&directory).await {
            Ok(path) => path,
            Err(salp_fs::FsError::NotFound { .. }) => continue,
            Err(error) => return Err(error.into()),
        };
        if !visited.insert(canonical) {
            continue;
        }
        let (entries, links) = match fs.read_dir_with_links(&directory).await {
            Ok(entries) => entries,
            Err(salp_fs::FsError::NotFound { .. }) => continue,
            Err(error) => return Err(error.into()),
        };
        if links {
            subfolders = None;
        }
        for entry in entries {
            if entry.is_dir {
                if !matches!(
                    entry.name.as_str(),
                    "node_modules" | ".git" | "__salp_chunks"
                ) {
                    if let Some(subfolders) = &mut subfolders {
                        subfolders.push(entry.path.clone());
                    }
                    pending.push(entry.path);
                }
            } else {
                files.insert(entry.path);
            }
        }
    }
    observed.push(Listing {
        root: root.to_owned(),
        subfolders: subfolders.map(Into::into),
    });
    Ok(files)
}
pub(super) fn is_script(path: &Utf8Path) -> bool {
    matches!(path.extension(), Some("ts" | "js" | "mts" | "mjs" | "json"))
        && !path.as_str().ends_with(".d.ts")
        && !path.as_str().ends_with(".d.mts")
        && !path.as_str().ends_with(".gen.ts")
        && !path.as_str().ends_with(".gen.js")
}
pub(super) fn relative(from: &Utf8Path, to: &Utf8Path) -> String {
    let from: Vec<_> = from
        .parent()
        .unwrap_or(Utf8Path::new(""))
        .components()
        .collect();
    let to: Vec<_> = to.components().collect();
    let common = from.iter().zip(&to).take_while(|(a, b)| a == b).count();
    let mut result = "../".repeat(from.len() - common);
    result.push_str(
        &to[common..]
            .iter()
            .map(|c| c.as_str())
            .collect::<Vec<_>>()
            .join("/"),
    );
    if !result.starts_with("../") {
        result.insert_str(0, "./");
    }
    result
}
pub(super) fn aliases(relative: &str) -> BTreeSet<String> {
    let mut names = BTreeSet::from([relative.to_owned()]);
    let path = Utf8Path::new(relative);
    if matches!(path.extension(), Some("ts" | "mts")) {
        names.insert(
            path.with_extension(if path.extension() == Some("mts") {
                "mjs"
            } else {
                "js"
            })
            .to_string(),
        );
    }
    if path.extension() != Some("json") {
        let stem = path.with_extension("").to_string();
        names.insert(stem.clone());
        if let Some(directory) = stem.strip_suffix("/index") {
            names.insert(directory.to_owned());
        }
    }
    names
}
fn digest(value: &str) -> String {
    Sha256::digest(value.as_bytes())[..16]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}
pub(super) fn bundle(
    input: &super::BundleInput,
    prefix: &str,
    chunk: Option<&super::ChunkQuery<'_>>,
    queries: &dyn super::LinkQueries,
) -> Result<Bundle, BundleError> {
    let modules = &input.modules;
    // Preserve native export-star resolution where runtime exports are unknown.
    // For fully known interfaces, retain the same build-time diagnostics as the
    // flat linker (missing/ambiguous bindings and writes to imports).
    let normalized = modules
        .iter()
        .enumerate()
        .map(|(id, module)| module.normalized(&input.options, id, prefix, queries))
        .collect::<Result<Vec<_>, _>>()?;
    let plan = super::exports::resolve(&normalized, prefix, queries)?;
    if !plan.unknown_stars {
        for (id, module) in normalized.iter().enumerate() {
            queries.link(module, id, prefix, &plan)?;
        }
    }
    let mut chunks = BTreeMap::new();
    let mut root = None;
    // Direct builds prepare their own routes only after validation.
    // In a local route table, slot zero always belongs to the module itself.
    let direct;
    let chunk = match chunk {
        Some(query) => query,
        None => {
            let inputs = super::native_chunk_inputs(input);
            direct = move |id: usize| {
                let request = &inputs[id];
                Ok((request.outputs[0].clone(), emit_chunk(request)?))
            };
            &direct
        }
    };
    for id in 0..modules.len() {
        let (output, compiled) = chunk(id)?;
        if id == input.entry {
            root = Some(compiled);
        } else {
            chunks.insert(output, compiled);
        }
    }
    let root = root.expect("entry chunk");
    Ok(Bundle {
        code: root.code,
        map: root.map,
        chunks,
        dependencies: input.imports.clone(),
        bundled_sources: modules
            .iter()
            .map(|module| Utf8PathBuf::from(module.path.as_ref()))
            .filter(|path| path != &input.source_entry)
            .collect(),
    })
}
/// Where the chunk of each module goes; the one of the entry is the bundle.
pub(crate) fn output_paths<'a>(
    modules: impl Iterator<Item = &'a str>,
    entry: usize,
    output: &Utf8Path,
) -> Vec<Utf8PathBuf> {
    let chunks = project_child(
        output.parent().unwrap_or(Utf8Path::new("")),
        "__salp_chunks",
    );
    let directory = project_child(&chunks, &digest(output.as_str()));
    modules
        .enumerate()
        .map(|(id, path)| {
            if id == entry {
                output.to_owned()
            } else {
                project_child(&directory, &format!("{}.js", digest(path)))
            }
        })
        .collect()
}

pub(crate) fn chunk_inputs(
    modules: &[super::ModuleInput],
    entry: usize,
    output: &Utf8Path,
    options: &BundleOptions,
) -> Vec<super::ChunkInput> {
    let outputs = output_paths(modules.iter().map(|module| &*module.path), entry, output);
    modules
        .iter()
        .enumerate()
        .map(|(id, module)| {
            // Local numbering makes this chunk independent of traversal order and
            // unrelated graph additions. Only computed imports need the whole route set.
            let targets = if module.computed {
                (0..modules.len())
                    .filter(|target| *target != id)
                    .collect::<BTreeSet<_>>()
            } else {
                module
                    .dependencies
                    .values()
                    .flatten()
                    .copied()
                    .filter(|target| *target != id)
                    .collect()
            };
            let mut targets = targets.into_iter().collect::<Vec<_>>();
            targets.sort_by_key(|target| &modules[*target].path);
            targets.insert(0, id);
            let local_ids = targets
                .iter()
                .enumerate()
                .map(|(local, original)| (*original, local))
                .collect::<BTreeMap<_, _>>();
            let mut chunk_options = options.clone();
            chunk_options.output_path = None;
            let input = super::ChunkInput {
                module: super::ModuleInput {
                    dependencies: std::sync::Arc::new(
                        module
                            .dependencies
                            .iter()
                            .map(|(specifier, target)| {
                                (specifier.clone(), target.map(|target| local_ids[&target]))
                            })
                            .collect(),
                    ),
                    ..module.for_output(options)
                },
                id: 0,
                paths: targets
                    .iter()
                    .map(|target| modules[*target].path.to_string())
                    .collect(),
                outputs: targets
                    .iter()
                    .map(|target| outputs[*target].clone())
                    .collect(),
                options: chunk_options,
            };
            input
        })
        .collect()
}
pub(crate) fn emit_chunk(input: &super::ChunkInput) -> Result<super::BundleChunk, BundleError> {
    let module = &input.module;
    let id = input.id;
    let outputs = &input.outputs;
    let options = &input.options;
    let mut helper = "__salp_dynamic_import".to_owned();
    while module.code.contains(&helper) {
        helper.push('_');
    }
    let allocator = Allocator::default();
    let parsed = Parser::new(&allocator, &module.code, SourceType::mjs()).parse();
    let mut imports = BTreeMap::new();
    for statement in &parsed.program.body {
        if let Statement::ImportDeclaration(import) = statement {
            let source = link::string(&import.source)?;
            let (target, attributes) = match module.dependencies[source] {
                Some(target) => (relative(&outputs[id], &outputs[target]), String::new()),
                None => (
                    source.to_owned(),
                    import
                        .with_clause
                        .as_ref()
                        .map_or_else(String::new, |attributes| {
                            module.code
                                [import.source.span.end as usize..attributes.span.end as usize]
                                .to_owned()
                        }),
                ),
            };
            for specifier in import.specifiers.iter().flatten() {
                let named = match specifier {
                    ImportDeclarationSpecifier::ImportSpecifier(specifier) => Some((
                        specifier.local.name.to_string(),
                        link::name(&specifier.imported)?,
                    )),
                    ImportDeclarationSpecifier::ImportDefaultSpecifier(specifier) => {
                        Some((specifier.local.name.to_string(), "default".into()))
                    }
                    ImportDeclarationSpecifier::ImportNamespaceSpecifier(_) => None,
                };
                if let Some((local, imported)) = named {
                    imports.insert(local, (target.clone(), imported, attributes.clone()));
                }
            }
        }
    }
    let mut visitor = Rewrite {
        module,
        output: &outputs[id],
        outputs,
        helper: helper.clone(),
        edits: vec![],
        imports,
        reexports: String::new(),
        computed: false,
        options: false,
        error: None,
    };
    visitor.visit_program(&parsed.program);
    if let Some(error) = visitor.error {
        return Err(error);
    }
    let (mut code, map) = maps::edit(
        &module.code,
        &module.path,
        visitor.edits,
        options.source_map != crate::SourceMapMode::Off,
    );
    code.push_str(&visitor.reexports);
    if visitor.computed {
        let mut routes = BTreeMap::new();
        for (specifier, target) in module.dependencies.iter() {
            routes.insert(
                specifier.clone(),
                target.map_or_else(
                    || specifier.clone(),
                    |target| relative(&outputs[id], &outputs[target]),
                ),
            );
        }
        // Runtime variables may name other already captured local modules.
        for (target, source) in input.paths.iter().enumerate() {
            for alias in aliases(&relative(
                Utf8Path::new(module.path.as_ref()),
                Utf8Path::new(source),
            )) {
                routes
                    .entry(alias)
                    .or_insert_with(|| relative(&outputs[id], &outputs[target]));
            }
        }
        for external in &options.external {
            routes.insert(external.clone(), external.clone());
        }
        code.push_str(&format!(
            "\nfunction {}(value{}) {{\ntry {{\nconst key = `${{value}}`;\nswitch (key) {{\n",
            visitor.helper,
            if visitor.options { ", options" } else { "" }
        ));
        for (specifier, target) in routes {
            code.push_str(&format!(
                "case {}: return import({}{});\n",
                serde_json::to_string(&specifier).unwrap(),
                serde_json::to_string(&target).unwrap(),
                if visitor.options && options.external.contains(&specifier) {
                    ", options"
                } else {
                    ""
                }
            ));
        }
        // Reject without consulting a module-local Promise binding. Successful
        // routes still return the native import promise directly.
        code.push_str(&format!("default: throw new TypeError('Unknown dynamic script module ' + key + ' in ' + {});\n}}\n}} catch (error) {{ return (async () => {{ throw error; }})(); }}\n}}\n", serde_json::to_string(module.path.as_ref()).unwrap()));
    }
    let map = map.map(|edit| maps::compose(&edit, module.map.as_sourcemap()));
    // Do not compress across module/async boundaries or erase host-link errors.
    emit(&outputs[id], &code, map.as_ref(), options, false)
}
struct Rewrite<'a> {
    module: &'a link::Module,
    output: &'a Utf8Path,
    outputs: &'a [Utf8PathBuf],
    helper: String,
    edits: Vec<Edit>,
    imports: BTreeMap<String, (String, String, String)>,
    reexports: String,
    computed: bool,
    options: bool,
    error: Option<BundleError>,
}
impl Rewrite<'_> {
    fn source(&mut self, source: &StringLiteral<'_>) -> bool {
        let value = match link::string(source) {
            Ok(value) => value,
            Err(error) => {
                self.error = Some(error);
                return false;
            }
        };
        if let Some(Some(target)) = self.module.dependencies.get(value) {
            self.edits.push(Edit::new(
                source.span.start,
                source.span.end,
                serde_json::to_string(&relative(self.output, &self.outputs[*target])).unwrap(),
            ));
            return true;
        }
        false
    }
    fn attributes(&mut self, source: &StringLiteral<'_>, attributes: Option<&WithClause<'_>>) {
        if self.source(source) {
            if let Some(attributes) = attributes {
                // All captured chunks are JavaScript, including compiled JSON modules.
                self.edits
                    .push(Edit::new(source.span.end, attributes.span.end, ""));
            }
        }
    }
}
impl<'a> VisitJs<'a> for Rewrite<'_> {
    fn visit_import_declaration(&mut self, node: &ImportDeclaration<'a>) {
        self.attributes(&node.source, node.with_clause.as_deref());
    }
    fn visit_export_from_declaration(&mut self, node: &ExportFromDeclaration<'a>) {
        self.attributes(&node.source, node.with_clause.as_deref());
    }
    fn visit_export_named_declaration(&mut self, node: &ExportNamedDeclaration<'a>) {
        let result = (|| -> Result<(), BundleError> {
            if !node.specifiers.is_empty() {
                let mut retained = String::new();
                for specifier in &node.specifiers {
                    let local = link::name(&specifier.local)?;
                    if let Some((source, imported, attributes)) = self.imports.get(&local) {
                        // Make indirect bindings explicit. Some QuickJS versions
                        // treat a locally re-exported import as a separate binding
                        // in star diamonds. Keep the original import and append this
                        // duplicate request, preserving dependency evaluation order.
                        self.reexports.push_str(&format!(
                            "\nexport {{ {} as {} }} from {}{};\n",
                            super::export_name(imported),
                            super::export_name(&link::name(&specifier.exported)?),
                            serde_json::to_string(source).unwrap(),
                            attributes
                        ));
                    } else {
                        retained.push_str(&format!(
                            "export {{ {} }};\n",
                            &self.module.code
                                [specifier.span.start as usize..specifier.span.end as usize]
                        ));
                    }
                }
                self.edits
                    .push(Edit::new(node.span.start, node.span.end, retained));
            }
            Ok(())
        })();
        if let Err(error) = result {
            self.error = Some(error);
        }
        walk_js::walk_export_named_declaration(self, node);
    }
    fn visit_export_all_declaration(&mut self, node: &ExportAllDeclaration<'a>) {
        self.attributes(&node.source, node.with_clause.as_deref());
    }
    fn visit_import_expression(&mut self, node: &ImportExpression<'a>) {
        match &node.source {
            Expression::StringLiteral(source) => {
                if self.source(source) {
                    if let Some(options) = &node.options {
                        // Preserve evaluation of the options expression but remove JSON
                        // import attributes from the resulting JavaScript chunk request.
                        self.edits.push(Edit::new(
                            options.span().start,
                            options.span().start,
                            "void (",
                        ));
                        self.edits
                            .push(Edit::new(options.span().end, options.span().end, ")"));
                    }
                }
            }
            _ => {
                self.computed = true;
                self.options |= node.options.is_some();
                self.edits.push(Edit::new(
                    node.span.start,
                    node.source.span().start,
                    format!("{}(", self.helper),
                ));
            }
        }
        walk_js::walk_import_expression(self, node);
    }
}
