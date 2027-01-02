//! Synchronous hooks use a separate graph because they reject cycles and resolve
//! relative imports in a different order from pack scripts.
use super::{exports, graph, link, maps, resolve, BundleContext, BundleError, DirectLinkQueries};
use camino::{Utf8Path, Utf8PathBuf};
use oxc::{
    allocator::Allocator,
    ast::ast::*,
    ast_visit::{walk_js, VisitJs},
    parser::Parser,
    span::SourceType,
};
use salp_fs::{ProjectFs, SharedSource};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

mod program;
pub use program::RestrictedScriptProgram;

#[derive(Debug)]
pub struct ScriptBundle {
    pub source: String,
    /// The other files the bundle was made from, with the contents that were
    /// read.
    pub dependencies: Vec<(Utf8PathBuf, SharedSource)>,
    /// Files that weren't there and would change what an import finds.
    pub absent: BTreeSet<Utf8PathBuf>,
    pub exports: BTreeSet<String>,
}

fn import_error(
    path: &Utf8Path,
    source: &str,
    specifier: &str,
    line: usize,
    reason: &str,
) -> BundleError {
    BundleError::ScriptImport {
        path: path.to_owned(),
        source_text: source.to_owned(),
        specifier: specifier.to_owned(),
        line,
        reason: reason.to_owned(),
    }
}

/// Bundle a synchronous hook or generator. A prepare batch can share successful
/// compilation and linking through `program`.
pub async fn bundle_script(
    fs: &dyn ProjectFs,
    path: &Utf8Path,
    source: &str,
    compiler: Option<&dyn crate::Compiler>,
    program: Option<&RestrictedScriptProgram>,
) -> Result<ScriptBundle, BundleError> {
    let mut graph = Graph {
        program,
        resolver: resolve::Resolver::new(),
        modules: Vec::new(),
        ids: BTreeMap::new(),
        pending: BTreeSet::new(),
        order: Vec::new(),
        imports: Vec::new(),
        absent: BTreeSet::new(),
        external: BTreeSet::from([BUILD_MODULE.to_owned()]),
    };
    let context = BundleContext {
        sources: None,
        compiler,
        entry: path,
        mapped: true,
    };
    let entry = graph
        .visit(fs, path.to_owned(), Some(source), &context)
        .await?;
    emit(graph, entry)
}

struct Graph<'a> {
    program: Option<&'a RestrictedScriptProgram>,
    resolver: resolve::Resolver,
    modules: Vec<link::Module>,
    ids: BTreeMap<Utf8PathBuf, usize>,
    pending: BTreeSet<usize>,
    order: Vec<usize>,
    /// Every imported module with the source that was compiled.
    imports: Vec<(Utf8PathBuf, SharedSource)>,
    absent: BTreeSet<Utf8PathBuf>,
    external: BTreeSet<String>,
}
#[cfg(not(target_arch = "wasm32"))]
type GraphFuture<'a> = Pin<Box<dyn Future<Output = Result<usize, BundleError>> + Send + 'a>>;
#[cfg(target_arch = "wasm32")]
type GraphFuture<'a> = Pin<Box<dyn Future<Output = Result<usize, BundleError>> + 'a>>;
impl Graph<'_> {
    fn visit<'a>(
        &'a mut self,
        fs: &'a dyn ProjectFs,
        path: Utf8PathBuf,
        entry: Option<&'a str>,
        ctx: &'a BundleContext<'a>,
    ) -> GraphFuture<'a> {
        Box::pin(async move {
            if let Some(id) = self.ids.get(&path) {
                if self.pending.contains(id) {
                    return Err(import_error(
                        &path,
                        &self.modules[*id].code,
                        "<cycle>",
                        1,
                        "cyclic JavaScript module import",
                    ));
                }
                return Ok(*id);
            }
            let source = match entry {
                Some(source) => source.into(),
                None => {
                    let (source, _) = graph::read_source_shared(fs, &path, None, ctx).await?;
                    let read = SharedSource::Text(source.clone());
                    self.imports.push((path.clone(), read));
                    source
                }
            };
            let compiled = match self.program {
                Some(program) => program.compile(&path, &source, &self.external)?,
                None => Arc::new(compile_restricted(&path, &source, &self.external)?),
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
                    // Hook-authored relatives keep resolve_script precedence.
                    // Modules under node_modules use oxc_resolver so package
                    // relative imports can follow exports and index files.
                    let use_package_resolver = !is_relative_restricted_import(specifier)
                        || path
                            .components()
                            .any(|component| component.as_str() == "node_modules");
                    let resolved = if use_package_resolver {
                        let (resolved, _) =
                            match self.resolver.resolve(fs, &path, specifier, ctx).await {
                                Ok(result) => result,
                                Err(BundleError::Message(_))
                                    if specifier.starts_with("@minecraft/") =>
                                {
                                    return Err(crate::minecraft_resolution_error(
                                        &path, specifier,
                                    ));
                                }
                                Err(error) => return Err(error),
                            };
                        if !matches!(resolved.extension(), Some("js" | "mjs" | "ts" | "mts")) {
                            return Err(import_error(
                                &path,
                                &self.modules[id].code,
                                specifier,
                                1,
                                "only JavaScript/TypeScript hook modules are supported",
                            ));
                        }
                        resolved
                    } else {
                        resolve::resolve_script(fs, &path, specifier, &mut self.absent, ctx).await?
                    };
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

fn compile_restricted(
    path: &Utf8Path,
    source: &str,
    external: &BTreeSet<String>,
) -> Result<crate::CompiledModule, BundleError> {
    let mut compiled = crate::compile_module_inner(
        path,
        source,
        external,
        false,
        crate::ModuleOptions::standard(true),
    )
    .map_err(|error| {
        let line = error.line_in(path).unwrap_or(1);
        import_error(path, source, "<module>", line, &error.to_string())
    })?;
    compiled.dependencies = validate(path, &compiled.code)?
        .into_iter()
        .map(Arc::from)
        .collect();
    Ok(compiled)
}

/// Check emitted JavaScript so type-only TS imports never become graph edges.
fn validate(path: &Utf8Path, source: &str) -> Result<Vec<String>, BundleError> {
    if !matches!(path.extension(), Some("js" | "mjs" | "ts" | "mts")) {
        return Err(import_error(
            path,
            source,
            "<module>",
            1,
            "only JavaScript/TypeScript hook modules are supported",
        ));
    }
    let allocator = Allocator::default();
    let parsed = Parser::new(&allocator, source, SourceType::mjs()).parse();
    let mut visitor = PolicyVisitor {
        path,
        source,
        dependencies: Vec::new(),
        error: None,
        depth: 0,
    };
    visitor.visit_program(&parsed.program);
    if let Some(error) = visitor.error {
        return Err(error);
    }
    Ok(visitor.dependencies)
}

struct PolicyVisitor<'s> {
    path: &'s Utf8Path,
    source: &'s str,
    dependencies: Vec<String>,
    error: Option<BundleError>,
    depth: usize,
}
impl PolicyVisitor<'_> {
    fn reject(&mut self, specifier: &str, start: u32, reason: &str) {
        if self.error.is_none() {
            self.error = Some(import_error(
                self.path,
                self.source,
                specifier,
                self.source[..start as usize].lines().count().max(1),
                reason,
            ));
        }
    }
}

/// Relative paths, `@salplabs/build`, or installed package specifiers (bare or
/// scoped). Schemes such as `node:` / `https:`, `#` import maps, and
/// tsconfig-only aliases stay rejected.
fn allowed_restricted_import(specifier: &str) -> bool {
    is_relative_restricted_import(specifier)
        || specifier == BUILD_MODULE
        || is_package_import(specifier)
}

fn is_relative_restricted_import(specifier: &str) -> bool {
    specifier.starts_with("./") || specifier.starts_with("../")
}

/// The module the script host provides; scripts import it but never bundle it.
const BUILD_MODULE: &str = "@salplabs/build";

/// Every value exported by `@salplabs/build`.
const BUILD_EXPORTS: &[&str] = &[
    "dependency",
    "read",
    "passthrough",
    "omitFile",
    "omitDependency",
    "createVirtualFile",
    "setTransformers",
    "Collection",
    "resolveRelative",
];

/// Bare `name`, `name/subpath`, or scoped `@scope/name` package specifiers.
fn is_package_import(specifier: &str) -> bool {
    if specifier.is_empty()
        || specifier.starts_with('/')
        || specifier.starts_with('.')
        || specifier.starts_with('#')
        || specifier.contains(':')
    {
        return false;
    }
    if let Some(rest) = specifier.strip_prefix('@') {
        let mut parts = rest.splitn(2, '/');
        match (parts.next(), parts.next()) {
            (Some(scope), Some(name)) => !scope.is_empty() && !name.is_empty(),
            _ => false,
        }
    } else {
        !specifier.split('/').next().unwrap_or("").is_empty()
    }
}

impl<'a> VisitJs<'a> for PolicyVisitor<'_> {
    fn visit_import_declaration(&mut self, node: &ImportDeclaration<'a>) {
        let Some(specifier) = node.source.value.as_str() else {
            self.reject(
                "<module>",
                node.span.start,
                "module specifiers must not contain lone surrogates",
            );
            return;
        };
        if !allowed_restricted_import(specifier) {
            self.reject(
                specifier,
                node.span.start,
                "only relative project/plugin imports, installed npm packages, and @salplabs/build are supported",
            );
        } else if specifier == BUILD_MODULE {
            for item in node.specifiers.iter().flatten() {
                match item {
                    ImportDeclarationSpecifier::ImportSpecifier(named) => {
                        match link::name(&named.imported) {
                            Ok(imported) => {
                                if !BUILD_EXPORTS.contains(&imported.as_str()) {
                                    self.reject(
                                        specifier,
                                        named.span.start,
                                        &format!("`{BUILD_MODULE}` has no export `{imported}`"),
                                    );
                                }
                            }
                            Err(_) => {
                                self.reject(
                                    specifier,
                                    named.span.start,
                                    "import names must not contain lone surrogates",
                                );
                            }
                        }
                    }
                    ImportDeclarationSpecifier::ImportDefaultSpecifier(default) => {
                        self.reject(
                            specifier,
                            default.span.start,
                            &format!("`{BUILD_MODULE}` has no export `default`"),
                        );
                    }
                    ImportDeclarationSpecifier::ImportNamespaceSpecifier(_) => {}
                }
            }
        }
        self.dependencies.push(specifier.to_owned());
        walk_js::walk_import_declaration(self, node);
    }
    fn visit_import_expression(&mut self, node: &ImportExpression<'a>) {
        self.reject(
            "<dynamic>",
            node.span.start,
            "dynamic or CommonJS imports are not supported",
        );
    }
    fn visit_import_meta(&mut self, node: &ImportMeta) {
        self.reject(
            "<module>",
            node.span.start,
            "import.meta is not supported in synchronous scripts",
        );
    }
    fn visit_export_all_declaration(&mut self, node: &ExportAllDeclaration<'a>) {
        self.reject(
            &node.source.value.display().to_string(),
            node.span.start,
            "re-exports from other modules are not supported; import and export the binding",
        );
    }
    fn visit_export_from_declaration(&mut self, node: &ExportFromDeclaration<'a>) {
        self.reject(
            &node.source.value.display().to_string(),
            node.span.start,
            "re-exports from other modules are not supported; import and export the binding",
        );
    }
    fn visit_function(&mut self, node: &Function<'a>, flags: oxc::syntax::scope::ScopeFlags) {
        self.depth += 1;
        walk_js::walk_function(self, node, flags);
        self.depth -= 1;
    }
    fn visit_arrow_function_expression(&mut self, node: &ArrowFunctionExpression<'a>) {
        self.depth += 1;
        walk_js::walk_arrow_function_expression(self, node);
        self.depth -= 1;
    }
    fn visit_await_expression(&mut self, node: &AwaitExpression<'a>) {
        if self.depth == 0 {
            self.reject(
                "<module>",
                node.span.start,
                "top-level await is not supported in synchronous scripts",
            );
        }
        walk_js::walk_await_expression(self, node);
    }
    fn visit_for_of_statement(&mut self, node: &ForOfStatement<'a>) {
        if node.r#await && self.depth == 0 {
            self.reject(
                "<module>",
                node.span.start,
                "top-level await is not supported in synchronous scripts",
            );
        }
        walk_js::walk_for_of_statement(self, node);
    }
}

struct ProgramInterfaces<'a>(Option<&'a RestrictedScriptProgram>);
impl crate::LinkQueries for ProgramInterfaces<'_> {
    fn normalize(&self, input: &crate::NormalizeInput) -> Result<crate::ModuleInput, BundleError> {
        crate::LinkQueries::normalize(&DirectLinkQueries, input)
    }
    fn analyze(
        &self,
        module: &crate::ModuleInput,
        id: usize,
        prefix: &str,
        external: &crate::Externals,
    ) -> Result<crate::ModuleAnalysis, BundleError> {
        match self.0 {
            Some(program) => program.analyze(module, id, prefix, external),
            None => crate::LinkQueries::analyze(&DirectLinkQueries, module, id, prefix, external),
        }
    }
    fn link(
        &self,
        module: &crate::ModuleInput,
        id: usize,
        prefix: &str,
        plan: &crate::LinkPlan,
    ) -> Result<crate::LinkedBody, BundleError> {
        crate::LinkQueries::link(&DirectLinkQueries, module, id, prefix, plan)
    }
}

fn emit(graph: Graph<'_>, entry: usize) -> Result<ScriptBundle, BundleError> {
    let program = graph.program;
    const PREFIX: &str = "__salp_script_";
    // Collect occupied suffixes in one pass. A module can contain many
    // consecutive candidates, or a very long run of underscores.
    let mut occupied = BTreeSet::new();
    let mut collision = false;
    for module in &graph.modules {
        for (start, _) in module.code.match_indices(PREFIX) {
            collision = true;
            if let Some((number, _)) = module.code[start + PREFIX.len()..].split_once('_') {
                if let Ok(number) = number.parse::<usize>() {
                    occupied.insert(number);
                }
            }
        }
    }
    let prefix = if collision {
        let mut suffix = 0;
        while occupied.contains(&suffix) {
            suffix += 1;
        }
        format!("{PREFIX}{suffix}_")
    } else {
        PREFIX.to_owned()
    };
    let modules: Vec<_> = graph
        .modules
        .iter()
        .enumerate()
        .map(|(id, module)| {
            let normalize = || {
                let allocator = Allocator::default();
                let parsed = Parser::new(&allocator, &module.code, SourceType::mjs()).parse();
                // Dependencies were already discovered. Side-effect host imports have no
                // separate evaluation and must not survive into the synchronous host.
                let edits: Vec<_> = parsed
                    .program
                    .body
                    .iter()
                    .filter_map(|statement| match statement {
                        Statement::ImportDeclaration(import)
                            if import
                                .specifiers
                                .as_ref()
                                .is_none_or(|items| items.is_empty()) =>
                        {
                            Some(maps::Edit::new(import.span.start, import.span.end, ""))
                        }
                        _ => None,
                    })
                    .collect();
                let exports = edits.is_empty().then(|| module.exports.clone()).flatten();
                let (code, map) = maps::edit_module(&module.code, &module.path, &module.map, edits);
                let prepared = link::Module {
                    path: Arc::clone(&module.path),
                    computed: false,
                    has_default_export: module.has_default_export,
                    code: Arc::from(code),
                    map,
                    exports,
                    link_template: None,
                    dependencies: module.dependencies.clone(),
                };
                link::normalize(&prepared, id, &prefix)
            };
            match program {
                Some(program) => program.normalize(module, id, &prefix, normalize),
                None => Ok(normalize()),
            }
        })
        .collect::<Result<_, BundleError>>()?;
    let interfaces = ProgramInterfaces(program);
    let plan = exports::resolve(&modules, &prefix, &interfaces)?;
    let mut keys = vec![String::new(); modules.len()];
    for &id in &graph.order {
        let mut hash = Sha256::new();
        hash.update(graph.modules[id].path.as_bytes());
        hash.update([0]);
        hash.update(graph.modules[id].code.as_bytes());
        for (specifier, dependency) in graph.modules[id].dependencies.iter() {
            hash.update([0]);
            hash.update(specifier.as_bytes());
            if let Some(dependency) = dependency {
                hash.update(keys[*dependency].as_bytes());
            }
        }
        keys[id] = format!(
            "module_{}",
            hash.finalize()
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect::<String>()
        );
    }
    let object = |id: usize| format!("{prefix}shared[{:?}]", keys[id]);
    let mut runtime: Vec<Arc<exports::Surface>> = plan
        .surfaces
        .iter()
        .map(|s| Arc::new((**s).clone()))
        .collect();
    let mut bindings = BTreeMap::new();
    for (id, surface) in runtime.iter_mut().enumerate() {
        let surface = Arc::make_mut(surface);
        bindings.insert(surface.namespace.clone(), object(id));
        surface.namespace = object(id);
        let own = format!("{prefix}m{id}_");
        for (name, value) in &mut surface.exports {
            let access = format!("(0, {}[{name:?}])", object(id));
            if value.starts_with(&own) {
                bindings
                    .entry(value.clone())
                    .or_insert_with(|| access.clone());
            }
            *value = access;
        }
    }
    let mut globals = String::new();
    for ((module, imported), alias) in &plan.externals {
        let value = match imported {
            Some(name) => format!("globalThis.__salp_virtual[{module:?}][{name:?}]"),
            None => format!("globalThis.__salp_virtual[{module:?}]"),
        };
        globals.push_str(&format!("const {alias} = {value};\n"));
    }
    let mut source = format!(
        "const {prefix}shared = globalThis.__salp_shared = globalThis.__salp_shared || {{}};\n"
    );
    source.push_str(&globals);
    let mut maps = Vec::with_capacity(graph.order.len());
    let (mut lines, mut counted) = (0, 0);
    for &id in &graph.order {
        let linked = match program {
            Some(program) => program.link(&modules[id], id, &prefix, &runtime, &plan.externals),
            None => link::link_isolated(&modules[id], id, &prefix, &runtime, &plan.externals),
        };
        let (linked, locals) = linked.map_err(|error| {
            import_error(
                Utf8Path::new(modules[id].path.as_ref()),
                &graph.modules[id].code,
                "<module>",
                1,
                &error.to_string(),
            )
        })?;
        let own = format!("{prefix}m{id}_");
        let exports: Vec<_> = plan.surfaces[id]
            .exports
            .iter()
            .map(|(name, binding)| {
                let value = if binding.starts_with(&own) {
                    locals[binding].as_str()
                } else {
                    bindings
                        .get(binding)
                        .map_or(binding.as_str(), String::as_str)
                };
                (name, value)
            })
            .collect();
        let values = exports
            .iter()
            .map(|(name, value)| format!("get [{name:?}]() {{ return {value}; }}"))
            .collect::<Vec<_>>()
            .join(", ");
        // The module's code starts on the line after its wrapper.
        lines += source[counted..].matches('\n').count();
        counted = source.len();
        maps.push((linked.map, lines as u32 + 1));
        if id == entry {
            source.push_str(&format!(
                "const {prefix}root = (() => {{\n{}\nreturn {{ {values} }};\n}})();\n",
                linked.code
            ));
            for (index, (name, _)) in exports.iter().enumerate() {
                source.push_str(&format!("const {prefix}export{index} = {prefix}root[{name:?}];\nexport {{ {prefix}export{index} as {} }};\n", super::export_name(name)));
            }
        } else {
            source.push_str(&format!(
                "{} = {} || Object.freeze((() => {{\n{}\nreturn {{ {values} }};\n}})());\n",
                object(id),
                object(id),
                linked.code
            ));
        }
    }
    // The host reports what the script throws where the author wrote it.
    let mut map = oxc_sourcemap::ConcatSourceMapBuilder::default();
    for (module, line) in &maps {
        map.add_sourcemap(module.as_sourcemap(), *line);
    }
    source.push_str("//# sourceMappingURL=");
    source.push_str(&map.into_sourcemap().to_data_url());
    source.push('\n');
    let exports = plan.surfaces[entry].exports.keys().cloned().collect();
    let mut absent = graph.absent;
    let probed = graph.resolver.probed().into_iter();
    absent.extend(
        probed.filter_map(|(path, kind)| {
            (kind == super::resolve::ProbeKind::Missing).then_some(path)
        }),
    );
    let mut dependencies = graph.imports;
    let consulted = graph.resolver.consulted().into_iter();
    dependencies.extend(consulted.map(|(path, read)| (path, read.into())));
    Ok(ScriptBundle {
        source,
        dependencies,
        absent,
        exports,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use salp_fs::MemFs;

    pub(super) fn names(bundle: &ScriptBundle) -> Vec<&str> {
        let files = bundle.dependencies.iter();
        files.map(|(path, _)| path.as_str()).collect()
    }

    #[test]
    fn leaves_external_exactly_the_modules_the_script_host_provides() {
        assert_eq!([BUILD_MODULE], salp_script::HOST_MODULES);
        assert_eq!(BUILD_MODULE, salp_script::BUILD_MODULE);
        let mut bundled = BUILD_EXPORTS.to_vec();
        let mut hosted = salp_script::BUILD_EXPORTS.to_vec();
        bundled.sort_unstable();
        hosted.sort_unstable();
        assert_eq!(bundled, hosted);
    }

    async fn compile(fs: &MemFs, entry: &str) -> Result<ScriptBundle, BundleError> {
        let path = Utf8Path::new(entry);
        let source = String::from_utf8(fs.read(path).await?).unwrap();
        bundle_script(fs, path, &source, None, None).await
    }

    fn call(
        host: &mut salp_script::JavaScriptHost,
        path: &str,
        bundle: &ScriptBundle,
    ) -> serde_json::Value {
        let value = host
            .call_value(
                path,
                &bundle.source,
                "load",
                &[],
                &salp_script::InvocationContext::default(),
            )
            .unwrap()
            .0;
        match value {
            salp_script::ScriptValue::Json(text) => serde_json::from_str(&text).unwrap(),
            salp_script::ScriptValue::Document(document) => document.root_value().unwrap(),
            salp_script::ScriptValue::Text(text) => serde_json::Value::String(text),
            salp_script::ScriptValue::Bytes(bytes) => bytes.into(),
        }
    }

    /// The error `load` or the script itself throws, as `path: underlined code`.
    fn thrown_at(
        host: &mut salp_script::JavaScriptHost,
        path: &str,
        bundle: &ScriptBundle,
    ) -> (String, String) {
        let context = salp_script::InvocationContext::default();
        let error = host
            .call_value(path, &bundle.source, "load", &[], &context)
            .unwrap_err();
        let start = error.span.offset();
        let code = &error.src.inner()[start..start + error.span.len()];
        (format!("{}: {code}", error.src.name()), error.message)
    }

    #[tokio::test]
    async fn errors_are_reported_where_the_author_wrote_them() {
        let fs = MemFs::with_files([
            (
                "entry.ts",
                "import {\n\ttype Kind,\n\tcheck,\n} from './check';\nimport { omitFile } from '@salplabs/build';\n\ninterface Unused {\n\ta: Kind;\n}\n\nexport function load(): void {\n\tconst name: string = '雪😀'; check(name as Kind);\n\tomitFile();\n}\n",
            ),
            (
                "check.ts",
                "export type Kind = string;\n\n/** Checks. */\nexport default function check(kind: Kind): never {\n\tconst text: string = '雪😀'; throw new Error('unknown kind');\n}\nexport { check };\n",
            ),
            (
                "other.js",
                "import check from './check.ts';\n\nexport const load = () => check('other');\n",
            ),
            ("setup.js", "\n\nthrow new TypeError('early');\nexport const load = 1;"),
            ("plain.js", "// Why.\nexport function load() {\n\tthrow 'plain';\n}"),
        ]);
        let mut host = salp_script::JavaScriptHost::new();
        let entry = compile(&fs, "entry.ts").await.unwrap();
        let (place, message) = thrown_at(&mut host, "entry.ts", &entry);
        assert_eq!(place, "check.ts: new Error('unknown kind')");
        assert_eq!(
            message.lines().collect::<Vec<_>>(),
            [
                "Error: unknown kind",
                "    at check (check.ts:5:40)",
                "    at load (entry.ts:12:36)",
            ]
        );

        // Evaluated with `entry.ts`, and still there once that has changed.
        let other = compile(&fs, "other.js").await.unwrap();
        for _ in 0..2 {
            let (place, message) = thrown_at(&mut host, "other.js", &other);
            assert_eq!(place, "check.ts: new Error('unknown kind')");
            assert!(message.contains("(other.js:3:"), "{message}");
            let edited = compile(&fs, "plain.js").await.unwrap();
            thrown_at(&mut host, "entry.ts", &edited);
        }

        let setup = compile(&fs, "setup.js").await.unwrap();
        let (place, _) = thrown_at(&mut host, "setup.js", &setup);
        assert_eq!(place, "setup.js: new TypeError('early')");

        let plain = compile(&fs, "plain.js").await.unwrap();
        let (place, message) = thrown_at(&mut host, "plain.js", &plain);
        assert_eq!(place, "plain.js: ");
        assert_eq!(message, "plain");
    }

    #[tokio::test]
    async fn restricted_scripts_share_one_evaluation_across_diamonds_and_hook_roots() {
        let fs = MemFs::with_files([
            ("a.ts", "import type { Missing } from '@minecraft/server'; import { shared as first } from './shared'; import * as ns from './shared'; import { resolveRelative } from '@salplabs/build'; export function load() { return [first === ns.shared, first.run, resolveRelative('BP/a.ts', './b.json')]; }".as_bytes()),
            ("b.js", "import shared from './reader.js'; export function load() { return shared.run; }".as_bytes()),
            ("reader.js", "import { shared } from './shared'; export { shared as default };".as_bytes()),
            ("shared.ts", "globalThis.hookRuns = (globalThis.hookRuns || 0) + 1; export const shared = {run: globalThis.hookRuns};".as_bytes()),
        ]);
        let a = compile(&fs, "a.ts").await.unwrap();
        let b = compile(&fs, "b.js").await.unwrap();
        assert_eq!(names(&a), ["shared.ts"]);
        assert_eq!(a.exports, BTreeSet::from(["load".to_owned()]));
        let mut host = salp_script::JavaScriptHost::new();
        assert_eq!(
            call(&mut host, "a.ts", &a),
            serde_json::json!([true, 1, "BP/b.json"])
        );
        assert_eq!(call(&mut host, "b.js", &b), serde_json::json!(1));
        assert_eq!(
            call(&mut host, "a.ts", &a),
            serde_json::json!([true, 1, "BP/b.json"])
        );
    }

    #[tokio::test]
    async fn dependency_changes_revoke_transitive_cached_modules() {
        let fs = MemFs::with_files([
            (
                "main.js",
                b"import value from './parent.js'; export function load() { return value; }"
                    .as_slice(),
            ),
            (
                "parent.js",
                b"import value from './child.js'; export default value;".as_slice(),
            ),
            ("child.js", b"export default 1;".as_slice()),
        ]);
        let mut host = salp_script::JavaScriptHost::new();
        assert_eq!(
            call(
                &mut host,
                "main.js",
                &compile(&fs, "main.js").await.unwrap()
            ),
            serde_json::json!(1)
        );
        fs.write(Utf8Path::new("child.js"), b"export default 2;")
            .await
            .unwrap();
        assert_eq!(
            call(
                &mut host,
                "main.js",
                &compile(&fs, "main.js").await.unwrap()
            ),
            serde_json::json!(2)
        );
    }

    #[tokio::test]
    async fn restricted_hook_allows_a_local_require() {
        let fs = MemFs::with_files([(
            "main.js",
            b"const require = x => x + 1; export function load() { return require(2); }".as_slice(),
        )]);
        let bundle = compile(&fs, "main.js").await.unwrap();
        assert_eq!(
            call(&mut salp_script::JavaScriptHost::new(), "main.js", &bundle),
            serde_json::json!(3)
        );
    }

    #[tokio::test]
    async fn restricted_hook_keeps_proto_as_an_export_name() {
        let fs = MemFs::with_files([
            ("main.js", b"import { __proto__ as answer } from './dep.js'; export function load() { return answer === 42; }".as_slice()),
            ("dep.js", b"export const __proto__ = 42;".as_slice()),
        ]);
        let bundle = compile(&fs, "main.js").await.unwrap();
        assert_eq!(
            call(&mut salp_script::JavaScriptHost::new(), "main.js", &bundle),
            serde_json::json!(true)
        );
    }

    #[tokio::test]
    async fn restricted_hook_does_not_repeat_long_export_names_per_read() {
        for name in [
            "n".repeat(2048),
            format!("__salp_script_{}", "_".repeat(2034)),
        ] {
            let reads = "n,".repeat(256);
            let main = format!("import {{ {name} as n }} from './dep.js'; export function load() {{ return [{reads}].length; }}");
            let dependency = format!("export const {name} = 1;");
            let fs = MemFs::with_files([
                ("main.js", main.as_bytes()),
                ("dep.js", dependency.as_bytes()),
            ]);
            let bundle = compile(&fs, "main.js").await.unwrap();
            assert!(
                bundle.source.len() < 128 * 1024,
                "{} bytes",
                bundle.source.len()
            );
            assert_eq!(
                call(&mut salp_script::JavaScriptHost::new(), "main.js", &bundle),
                serde_json::json!(256)
            );
        }
    }

    #[tokio::test]
    async fn restricted_hook_namespace_mutations_cannot_replace_named_imports() {
        let fs = MemFs::with_files([
            ("main.js", b"import { x } from './dep.js'; import * as ns from './dep.js'; export function load() { const deleted = Reflect.deleteProperty(ns, 'x'); const changed = Reflect.defineProperty(ns, 'x', {value:0}); return [deleted, changed, x]; }".as_slice()),
            ("dep.js", b"export const x = 42;".as_slice()),
        ]);
        let bundle = compile(&fs, "main.js").await.unwrap();
        assert_eq!(
            call(&mut salp_script::JavaScriptHost::new(), "main.js", &bundle),
            serde_json::json!([false, false, 42])
        );
    }

    #[tokio::test]
    async fn restricted_hook_reads_live_named_and_namespace_imports() {
        let fs = MemFs::with_files([
            (
                "main.js",
                br#"import { n, inc } from './dep.js';
                import * as ns from './dep.js';
                import count from './reader.js';
                export function load() {
                    const before = n;
                    inc();
                    const { n: destructured } = ns;
                    return [before, n, ns.n, count, { n }, (n => n)(7), destructured,
                        Object.keys(ns).includes("n"), Object.fromEntries(Object.entries(ns)).n,
                        { ...ns }.n, "n" in ns];
                }"#
                .as_slice(),
            ),
            (
                "reader.js",
                b"import { n } from './dep.js'; export { n as default };".as_slice(),
            ),
            (
                "dep.js",
                b"export let n = 0; export function inc() { n++; }".as_slice(),
            ),
        ]);
        let bundle = compile(&fs, "main.js").await.unwrap();
        let mut host = salp_script::JavaScriptHost::new();
        assert_eq!(
            call(&mut host, "main.js", &bundle),
            serde_json::json!([0,1,1,1,{"n":1},7,1,true,1,1,true])
        );
        assert_eq!(
            call(&mut host, "main.js", &bundle),
            serde_json::json!([1,2,2,2,{"n":2},7,2,true,2,2,true])
        );
    }

    #[tokio::test]
    async fn restricted_hook_can_shadow_global_this() {
        let fs = MemFs::with_files([
            ("main.js", b"import { x } from './dep.js'; const globalThis = {}; export function load() { return x; }".as_slice()),
            ("dep.js", b"export const x = 1;".as_slice()),
        ]);
        let bundle = compile(&fs, "main.js").await.unwrap();
        assert_eq!(
            call(&mut salp_script::JavaScriptHost::new(), "main.js", &bundle),
            serde_json::json!(1)
        );
    }

    #[test]
    fn restricted_hook_skips_oversized_export_summaries() {
        let names = (0..2100)
            .map(|i| format!("name{i}"))
            .collect::<Vec<_>>()
            .join(",");
        let source = format!(
            "import {{ {names} }} from '{}dep.js'; export {{ {names} }};",
            "./".repeat(2100)
        );
        let program = RestrictedScriptProgram::default();
        program
            .compile(Utf8Path::new("main.js"), &source, &BTreeSet::new())
            .unwrap();
        assert_eq!(program.stats().0, 0);
    }

    #[tokio::test]
    async fn isolated_hooks_preserve_direct_eval_locals_import_aliases_and_shadowing() {
        let fs = MemFs::with_files([
            ("main.js", br#""use strict";
                import { read as dependency } from './dep';
                import * as namespace from './dep';
                import { Collection, resolveRelative } from '@salplabs/build';
                const value = 7;
                let calls = 0;
                const local = () => eval('value');
                export function load() {
                    eval('calls += 1');
                    const value = 19;
                    let strict = false;
                    try { eval('unboundEvalWrite = true'); } catch { strict = true; }
                    return [local(), eval('value'), eval('dependency()'),
                        eval('namespace.read()'), eval("resolveRelative('BP/a.js', './b.json')"),
                        eval('new Collection().__salp_collection'), strict, calls];
                }
            "#.as_slice()),
            ("second.js", b"import { read } from './dep'; const value = 23; export const load = () => [eval('value'), eval('read()')];".as_slice()),
            ("dep.js", br#"
                import { shared } from './shared';
                const value = 11;
                export function read() { return [eval('value'), eval('shared.runs')]; }
            "#.as_slice()),
            ("shared.js", b"globalThis.evalRuns = (globalThis.evalRuns || 0) + 1; export const shared = {runs: globalThis.evalRuns};".as_slice()),
            ("typed.ts", b"const value: number = 31; export const load = () => eval('value');".as_slice()),
        ]);
        let main = compile(&fs, "main.js").await.unwrap();
        let second = compile(&fs, "second.js").await.unwrap();
        let mut host = salp_script::JavaScriptHost::new();
        assert_eq!(
            call(&mut host, "main.js", &main),
            serde_json::json!([7, 19, [11, 1], [11, 1], "BP/b.json", true, true, 1])
        );
        assert_eq!(
            call(&mut host, "second.js", &second),
            serde_json::json!([23, [11, 1]])
        );
        assert_eq!(
            call(&mut host, "main.js", &main),
            serde_json::json!([7, 19, [11, 1], [11, 1], "BP/b.json", true, true, 2])
        );
        let typed = compile(&fs, "typed.ts").await.unwrap();
        assert_eq!(call(&mut host, "typed.ts", &typed), serde_json::json!(31));
    }

    #[tokio::test]
    async fn restricted_policy_does_not_inherit_pack_script_capabilities() {
        for source in [
            r#"import value from './\ud800.js'; export const load = () => value;"#,
            "import value from 'node:fs'; export const load = () => value;",
            "import value from 'https://example.invalid/module.js'; export const load = () => value;",
            "import value from '@salplabs/build'; export const load = () => value;",
            "import { missing } from '@salplabs/build'; export const load = () => 1;",
            "export const load = () => import('./dep.js');",
            "export const load = name => import(`./${name}.js`);",
            "export const load = () => require('./dep.js');",
            "export * from './dep.js';",
            "export { value } from './dep.js';",
            "await Promise.resolve(); export const load = () => 1;",
            "export const load = () => import.meta.url;",
            "import value from './dep.json'; export const load = () => value;",
        ] {
            let fs = MemFs::with_files([
                ("main.js", source.as_bytes()),
                ("dep.js", b"export const value = 1;".as_slice()),
                ("dep.json", b"{}".as_slice()),
            ]);
            assert!(matches!(compile(&fs, "main.js").await, Err(BundleError::ScriptImport { .. })), "accepted {source}");
        }
    }

    #[tokio::test]
    async fn an_invalid_script_names_the_line() {
        let source = "export const load = () => 1;\nvar a;\nfunction a() {}\nvar eval;";
        let fs = MemFs::with_files([("main.ts", source.as_bytes())]);
        let error = compile(&fs, "main.ts").await.unwrap_err().to_string();
        assert!(error.contains("main.ts:3:10: Identifier `a`"), "{error}");
        assert!(error.ends_with("\nmain.ts:3:1"), "{error}");
    }

    #[tokio::test]
    async fn restricted_policy_bundles_installed_npm_exports() {
        let fs = MemFs::with_files([
            (
                "main.js",
                b"import { answer } from 'demo/sub'; export const load = () => answer;".as_slice(),
            ),
            (
                "node_modules/demo/package.json",
                br#"{"type":"module","exports":{"./sub":{"import":"./esm.js","require":"./cjs.js"}}}"#.as_slice(),
            ),
            (
                "node_modules/demo/esm.js",
                b"import { value } from './nested'; export const answer = value;".as_slice(),
            ),
            (
                "node_modules/demo/nested/index.js",
                b"export const value = 40;".as_slice(),
            ),
            (
                "node_modules/demo/cjs.js",
                b"module.exports = { answer: 0 };".as_slice(),
            ),
        ]);
        let bundle = compile(&fs, "main.js").await.unwrap();
        assert!(names(&bundle).contains(&"node_modules/demo/esm.js"));
        assert!(names(&bundle).contains(&"node_modules/demo/nested/index.js"));
        assert!(names(&bundle).contains(&"node_modules/demo/package.json"));
        assert_eq!(
            call(&mut salp_script::JavaScriptHost::new(), "main.js", &bundle),
            serde_json::json!(40)
        );
    }

    #[tokio::test]
    async fn restricted_policy_rejects_missing_and_unsupported_npm_modules() {
        for source in [
            "import value from 'missing-package'; export const load = () => value;",
            "import value from '#local'; export const load = () => value;",
            "import value from 'fs'; export const load = () => value;",
        ] {
            let fs = MemFs::with_files([
                ("main.js", source.as_bytes()),
                (
                    "tsconfig.json",
                    br##"{"compilerOptions":{"paths":{"#local":["./local.js"]}}}"##.as_slice(),
                ),
                ("local.js", b"export default 1;".as_slice()),
            ]);
            let error = compile(&fs, "main.js").await.unwrap_err().to_string();
            assert!(
                error.contains("cannot import")
                    || error.contains("cannot resolve")
                    || error.contains("Builtin"),
                "accepted {source}: {error}"
            );
        }

        let cjs = MemFs::with_files([
            (
                "main.js",
                b"import value from 'cjs-only'; export const load = () => value;".as_slice(),
            ),
            (
                "node_modules/cjs-only/package.json",
                br#"{"main":"./index.js"}"#.as_slice(),
            ),
            (
                "node_modules/cjs-only/index.js",
                b"module.exports = { value: 1 };".as_slice(),
            ),
        ]);
        let cjs_error = compile(&cjs, "main.js").await.unwrap_err().to_string();
        assert!(
            cjs_error.contains("CommonJS") || cjs_error.contains("not supported"),
            "{cjs_error}"
        );

        let json = MemFs::with_files([
            (
                "main.js",
                b"import value from 'json-pkg'; export const load = () => value;".as_slice(),
            ),
            (
                "node_modules/json-pkg/package.json",
                br#"{"type":"module","exports":{"import":"./data.json"}}"#.as_slice(),
            ),
            (
                "node_modules/json-pkg/data.json",
                b"{\"value\":1}".as_slice(),
            ),
        ]);
        assert!(matches!(
            compile(&json, "main.js").await,
            Err(BundleError::ScriptImport { .. })
        ));
    }

    #[tokio::test]
    async fn relative_resolution_skips_directories_without_index_probing() {
        let fs = MemFs::with_files([
            (
                "main.js",
                b"import value from './helpers'; export const load = () => value;".as_slice(),
            ),
            ("helpers/index.js", b"export default 1;".as_slice()),
        ]);
        let error = compile(&fs, "main.js").await.unwrap_err().to_string();
        assert!(
            error.contains("was not found") || error.contains("cannot import"),
            "{error}"
        );
    }

    #[tokio::test]
    async fn hook_cycles_keep_their_explicit_diagnostic() {
        let fs = MemFs::with_files([
            (
                "main.js",
                b"import './peer.js'; export const load = () => 1;".as_slice(),
            ),
            ("peer.js", b"import './main.js';".as_slice()),
        ]);
        assert!(compile(&fs, "main.js")
            .await
            .unwrap_err()
            .to_string()
            .contains("cyclic JavaScript module import"));
    }

    #[tokio::test]
    async fn relative_resolution_keeps_extension_precedence_and_skips_package_metadata() {
        let fs = MemFs::with_files([
            (
                "main.js",
                b"import value from './value'; export const load = () => value;".as_slice(),
            ),
            ("value.js", b"export default 'js';".as_slice()),
            ("value.ts", b"export default 'ts';".as_slice()),
            ("tsconfig.json", b"not valid JSON".as_slice()),
            ("package.json", b"not valid JSON".as_slice()),
        ]);
        let bundle = compile(&fs, "main.js").await.unwrap();
        assert_eq!(
            bundle.dependencies,
            vec![("value.js".into(), "export default 'js';".into())]
        );
        assert_eq!(
            call(&mut salp_script::JavaScriptHost::new(), "main.js", &bundle),
            serde_json::json!("js")
        );
        fs.remove_file(Utf8Path::new("value.js")).await.unwrap();
        fs.write(
            Utf8Path::new("main.js"),
            b"import value from './value.js'; export const load = () => value;",
        )
        .await
        .unwrap();
        assert!(compile(&fs, "main.js")
            .await
            .unwrap_err()
            .to_string()
            .contains("was not found"));
    }

    #[tokio::test]
    async fn host_globals_and_import_text_stay_synchronous() {
        let fs = MemFs::with_files([
            ("main.js", b"import '@salplabs/build'; import { Collection as Files } from '@salplabs/build'; import * as build from '@salplabs/build'; const source = 'import(\"npm\")'; globalThis.originalVirtual = globalThis.__salp_virtual; globalThis.originalResolve = build.resolveRelative; export function load() { return [new Files().__salp_collection, build.resolveRelative('BP/a.js', './b.json'), source]; }".as_slice()),
            ("second.js", b"import { resolveRelative } from '@salplabs/build'; export function load() { return globalThis.originalVirtual === globalThis.__salp_virtual && globalThis.originalResolve === resolveRelative; }".as_slice()),
        ]);
        let bundle = compile(&fs, "main.js").await.unwrap();
        assert!(bundle.dependencies.is_empty());
        let mut host = salp_script::JavaScriptHost::new();
        assert_eq!(
            call(&mut host, "main.js", &bundle),
            serde_json::json!([true, "BP/b.json", "import(\"npm\")"])
        );
        let second = compile(&fs, "second.js").await.unwrap();
        assert_eq!(
            call(&mut host, "second.js", &second),
            serde_json::json!(true)
        );
        assert_eq!(
            call(&mut host, "second.js", &second),
            serde_json::json!(true)
        );
    }

    #[tokio::test]
    async fn unknown_build_exports_fail_even_when_unused_or_in_helpers() {
        let unused = MemFs::with_files([(
            "main.js",
            b"import { nonexistent } from '@salplabs/build'; export const load = () => 1;"
                .as_slice(),
        )]);
        let error = compile(&unused, "main.js").await.unwrap_err().to_string();
        assert!(
            error.contains("`@salplabs/build` has no export `nonexistent`"),
            "{error}"
        );

        let helper = MemFs::with_files([
            (
                "main.js",
                b"import { value } from './helper.js'; export const load = () => value;".as_slice(),
            ),
            (
                "helper.js",
                b"import { nope } from '@salplabs/build'; export const value = 1;".as_slice(),
            ),
        ]);
        let error = compile(&helper, "main.js").await.unwrap_err().to_string();
        assert!(
            error.contains("`@salplabs/build` has no export `nope`"),
            "{error}"
        );
        assert!(error.contains("helper.js"), "{error}");

        let default_import = MemFs::with_files([(
            "main.js",
            b"import build from '@salplabs/build'; export const load = () => build;".as_slice(),
        )]);
        let error = compile(&default_import, "main.js")
            .await
            .unwrap_err()
            .to_string();
        assert!(
            error.contains("`@salplabs/build` has no export `default`"),
            "{error}"
        );
    }

    #[tokio::test]
    async fn restricted_policy_bundles_installed_minecraft_libraries() {
        let fs = MemFs::with_files([
            (
                "main.js",
                b"import { MinecraftBlockTypes } from '@minecraft/vanilla-data'; export const load = () => MinecraftBlockTypes.Stone;".as_slice(),
            ),
            (
                "node_modules/@minecraft/vanilla-data/package.json",
                br#"{"name":"@minecraft/vanilla-data","exports":"./lib/index.js"}"#.as_slice(),
            ),
            (
                "node_modules/@minecraft/vanilla-data/lib/index.js",
                b"export const MinecraftBlockTypes = { Stone: 'minecraft:stone' };".as_slice(),
            ),
        ]);
        let bundle = compile(&fs, "main.js").await.unwrap();
        assert_eq!(
            call(&mut salp_script::JavaScriptHost::new(), "main.js", &bundle),
            serde_json::json!("minecraft:stone")
        );

        let missing = MemFs::with_files([
            (
                "main.js",
                b"import { world } from '@minecraft/server'; export const load = () => world;"
                    .as_slice(),
            ),
            (
                "node_modules/@minecraft/server/package.json",
                br#"{"name":"@minecraft/server","types":"./index.d.ts"}"#.as_slice(),
            ),
            (
                "node_modules/@minecraft/server/index.d.ts",
                b"export declare const world: unknown;".as_slice(),
            ),
        ]);
        let error = compile(&missing, "main.js").await.unwrap_err().to_string();
        assert!(error.contains("manifest.json"), "{error}");
        assert!(error.contains("install"), "{error}");
    }
}

#[cfg(test)]
mod projection_tests {
    use super::{tests::names, *};
    use salp_fs::MemFs;

    async fn parity(fs: &MemFs, path: &str, program: &RestrictedScriptProgram) -> ScriptBundle {
        let path = Utf8Path::new(path);
        let source = String::from_utf8(fs.read(path).await.unwrap()).unwrap();
        let fresh = bundle_script(fs, path, &source, None, None).await.unwrap();
        let projected = bundle_script(fs, path, &source, None, Some(program))
            .await
            .unwrap();
        assert_eq!(projected.source, fresh.source);
        assert_eq!(projected.dependencies, fresh.dependencies);
        assert_eq!(projected.exports, fresh.exports);
        projected
    }

    #[tokio::test]
    async fn shared_module_projection_reuses_all_pure_stages_and_rechecks_changed_sources() {
        let fs = MemFs::with_files([
            (
                "one.js",
                "import value from './helper.js'; export default value;",
            ),
            (
                "two.js",
                "import value from './helper.js'; export default value + 1;",
            ),
            ("helper.js", "export default function () { return '雪😀'; }"),
        ]);
        let program = RestrictedScriptProgram::default();
        parity(&fs, "one.js", &program).await;
        let before = parity(&fs, "two.js", &program).await;
        assert!(
            program.stats().2.iter().all(|hits| *hits > 0),
            "all pure stages must share the common helper"
        );
        fs.write(
            Utf8Path::new("helper.js"),
            b"export default function () { return 'edited'; }",
        )
        .await
        .unwrap();
        let after = parity(&fs, "two.js", &program).await;
        assert_ne!(before.source, after.source);
        assert!(program.stats().0 <= 256);
        assert!(program.stats().1 <= 8 * 1024 * 1024);
    }

    #[tokio::test]
    async fn projection_rechecks_resolution_when_a_preferred_file_appears() {
        let fs = MemFs::with_files([
            (
                "main.js",
                "import value from './helper'; export default value;",
            ),
            ("helper.ts", "export default 1;"),
        ]);
        let program = RestrictedScriptProgram::default();
        let original = parity(&fs, "main.js", &program).await;
        assert!(names(&original).contains(&"helper.ts"));

        // The importer is unchanged, but .js takes precedence over .ts.
        fs.write(Utf8Path::new("helper.js"), b"export default 2;")
            .await
            .unwrap();
        let shadowed = parity(&fs, "main.js", &program).await;
        assert!(names(&shadowed).contains(&"helper.js"));
        assert!(!names(&shadowed).contains(&"helper.ts"));
        assert_ne!(original.source, shadowed.source);

        fs.remove_file(Utf8Path::new("helper.js")).await.unwrap();
        let restored = parity(&fs, "main.js", &program).await;
        assert_eq!(original.source, restored.source);
        assert_eq!(original.dependencies, restored.dependencies);
    }

    #[tokio::test]
    async fn module_ids_prefixes_external_aliases_and_import_surfaces_remain_exact() {
        let fs = MemFs::with_files([
            ("one.js", "import helper from './helper.js'; import { resolveRelative } from '@salplabs/build'; export default () => helper(resolveRelative('BP/a.js', './b.json'));"),
            ("two.js", "import { Collection } from '@salplabs/build'; import other from './other.js'; import helper from './helper.js'; const __salp_script_ = 1; export default () => helper(other + __salp_script_);"),
            ("helper.js", "import { resolveRelative } from '@salplabs/build'; export default function (value) { const local = resolveRelative('BP/x.js', './y.json'); return eval('value + local'); }"),
            ("other.js", "export default 5;"),
        ]);
        let program = RestrictedScriptProgram::default();
        parity(&fs, "one.js", &program).await;
        parity(&fs, "two.js", &program).await;
        fs.write(
            Utf8Path::new("helper.js"),
            b"export default function (value) { return value; }",
        )
        .await
        .unwrap();
        parity(&fs, "one.js", &program).await;
        parity(&fs, "two.js", &program).await;
    }

    #[tokio::test]
    async fn failed_policy_resolution_and_cycles_retry_without_retained_graph_answers() {
        let fs = MemFs::with_files([
            (
                "main.js",
                "import value from './helper.js'; export default value;",
            ),
            ("helper.js", "export default require('blocked');"),
        ]);
        let program = RestrictedScriptProgram::default();
        let source = "import value from './helper.js'; export default value;";
        let error = bundle_script(&fs, Utf8Path::new("main.js"), source, None, Some(&program))
            .await
            .unwrap_err()
            .to_string();
        assert!(error.contains("CommonJS"));
        fs.write(
            Utf8Path::new("helper.js"),
            b"import value from './main.js'; export default value;",
        )
        .await
        .unwrap();
        let error = bundle_script(&fs, Utf8Path::new("main.js"), source, None, Some(&program))
            .await
            .unwrap_err()
            .to_string();
        assert!(error.contains("cyclic"));
        fs.remove_file(Utf8Path::new("helper.js")).await.unwrap();
        let error = bundle_script(&fs, Utf8Path::new("main.js"), source, None, Some(&program))
            .await
            .unwrap_err()
            .to_string();
        assert!(error.contains("was not found"));
        fs.write(Utf8Path::new("helper.js"), b"export default 42;")
            .await
            .unwrap();
        parity(&fs, "main.js", &program).await;
        let independent =
            MemFs::with_files([("main.js", source), ("helper.js", "export default 99;")]);
        parity(&independent, "main.js", &program).await;
    }
}

#[cfg(test)]
mod projection_execution_tests {
    use super::*;
    use salp_fs::MemFs;

    #[tokio::test]
    async fn live_projection_never_captures_generator_effects_or_later_source_edits() {
        let source = "import { next } from './counter.js'; export default { value: next() };";
        let fs = MemFs::with_files([
            ("one.js", source), ("two.js", source), ("three.js", source), ("four.js", source),
            ("counter.js", "export function next() { globalThis.effectCount = (globalThis.effectCount || 0) + 1; return globalThis.effectCount; }"),
        ]);
        let program = RestrictedScriptProgram::default();
        let mut host = salp_script::JavaScriptHost::new();
        for (index, path) in ["one.js", "two.js", "three.js"].iter().enumerate() {
            let bundle = bundle_script(&fs, Utf8Path::new(path), source, None, Some(&program))
                .await
                .unwrap();
            let value = host.call_generator(path, &bundle.source).unwrap();
            assert_eq!(
                value,
                salp_script::GeneratorOutput::Value(salp_script::ScriptValue::Json(
                    serde_json::json!({"value": index + 1}).to_string()
                ))
            );
        }
        // Compile, normalize, and link hit the shared projection; `counter.js`
        // has no default export so its pre-scanned ExportSummary skips `analyze`.
        let hits = program.stats().2;
        assert!(hits[0] > 0 && hits[1] > 0 && hits[3] > 0, "{hits:?}");
        fs.write(Utf8Path::new("counter.js"), b"export function next() { globalThis.effectCount = (globalThis.effectCount || 0) + 10; return globalThis.effectCount; }").await.unwrap();
        let bundle = bundle_script(&fs, Utf8Path::new("four.js"), source, None, Some(&program))
            .await
            .unwrap();
        assert_eq!(
            host.call_generator("four.js", &bundle.source).unwrap(),
            salp_script::GeneratorOutput::Value(salp_script::ScriptValue::Json(
                serde_json::json!({"value": 13}).to_string()
            ))
        );
    }
}
