//! Lower Salp's bundled ESM surface into a script that returns the module's
//! export object, by editing the parsed module rather than matching text.

use oxc::allocator::Allocator;
use oxc::ast::ast::{
    CallExpression, Declaration, ExportDefaultDeclarationKind, Expression, IdentifierReference,
    ImportDeclarationSpecifier, ImportExpression, ImportMeta, ModuleExportName, Statement,
};
use oxc::ast_visit::{walk, Visit};
use oxc::parser::Parser;
use oxc::semantic::SemanticBuilder;
use oxc::span::{GetSpan, SourceType, Span};
use salp_syntax::Order as _;
use thiserror::Error;

/// Local binding that holds an anonymous or expression `export default`.
const DEFAULT_LOCAL: &str = "__salp_default";

/// Older generator scripts use the host-provided Collection binding.
const GENERATOR_MODULE: &str = "@salp/generator-scripts";
const VIRTUAL_MODULES: &[&str] = &["@salp/json", "@salp/path", "@salp/build"];

/// Every module the script host provides, which the bundler leaves external.
pub const HOST_MODULES: [&str; 4] = [
    VIRTUAL_MODULES[0],
    VIRTUAL_MODULES[1],
    VIRTUAL_MODULES[2],
    GENERATOR_MODULE,
];

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum ModuleError {
    #[error("{0}")]
    Syntax(String),
    #[error("dynamic or CommonJS imports are not supported")]
    DynamicOrCommonJs,
    #[error("module import was not bundled from a relative or documented virtual module")]
    StaticImport,
    #[error("re-exports from other modules are not supported; import and export the binding")]
    ReExport,
}

/// A module with its `import` and `export` syntax removed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoweredModule {
    /// Script source in which every export is an ordinary local binding.
    pub body: String,
    /// `(exported name, local binding)` in source order.
    pub exports: Vec<(String, String)>,
}

impl LoweredModule {
    pub fn exports(&self, name: &str) -> bool {
        self.exports.iter().any(|(exported, _)| exported == name)
    }

    /// A module namespace only exposes its own exports.
    pub fn export_object(&self) -> String {
        let entries = self
            .exports
            .iter()
            .map(|(exported, local)| format!("[{exported:?}]: {local}"))
            .collect::<Vec<_>>();
        format!("{{ __proto__: null, {} }}", entries.join(", "))
    }
}

/// Parse `source` as an ES module and strip its module syntax.
pub fn lower_module(source: &str) -> Result<LoweredModule, ModuleError> {
    lower(source, false)
}

/// [`lower_module`] for the body of an async function whose scope has a
/// `require(name)` that resolves to a module's exports. Every import becomes
/// an `await require(name)`; a default import reads `__default__`.
pub fn lower_async_module(source: &str) -> Result<LoweredModule, ModuleError> {
    lower(source, true)
}

/// Static imports are handled by the top-level module pass. Check other
/// module loads in the same parsed tree, excluding property names and text.
#[derive(Default)]
struct ModuleLoads<'a> {
    dynamic: bool,
    require_calls: Vec<&'a IdentifierReference<'a>>,
}

impl<'a> Visit<'a> for ModuleLoads<'a> {
    fn visit_import_expression(&mut self, _: &ImportExpression<'a>) {
        self.dynamic = true;
    }

    fn visit_import_meta(&mut self, _: &ImportMeta) {
        self.dynamic = true;
    }

    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        if let Expression::Identifier(name) = call.callee.without_parentheses() {
            if name.name == "require" {
                self.require_calls.push(self.alloc(name));
            }
        }
        walk::walk_call_expression(self, call);
    }
}

fn lower(source: &str, awaits_imports: bool) -> Result<LoweredModule, ModuleError> {
    let allocator = Allocator::default();
    let parsed = Parser::new(&allocator, source, SourceType::mjs()).parse();
    if let Some(diagnostic) = parsed.diagnostics.first() {
        return Err(ModuleError::Syntax(diagnostic.to_string()));
    }
    let mut edits: Vec<(Span, String)> = Vec::new();
    let mut exports = Vec::new();
    let mut bindings = String::new();
    for statement in &parsed.program.body {
        match statement {
            Statement::ImportDeclaration(import) => {
                let name = import
                    .source
                    .value
                    .as_str()
                    .ok_or(ModuleError::StaticImport)?;
                if awaits_imports {
                    use std::fmt::Write as _;
                    let module = format!("__salp_import_{}", import.span.start);
                    write!(bindings, "const {module} = await require({name:?}); ").unwrap();
                    for specifier in import.specifiers.iter().flatten() {
                        let (local, value) = match specifier {
                            ImportDeclarationSpecifier::ImportSpecifier(specifier) => {
                                let imported = match export_name(&specifier.imported)?.as_str() {
                                    "default" => "__default__".to_owned(),
                                    name => name.to_owned(),
                                };
                                (&specifier.local.name, format!("{module}[{imported:?}]"))
                            }
                            ImportDeclarationSpecifier::ImportNamespaceSpecifier(specifier) => {
                                (&specifier.local.name, module.clone())
                            }
                            ImportDeclarationSpecifier::ImportDefaultSpecifier(specifier) => {
                                (&specifier.local.name, format!("{module}.__default__"))
                            }
                        };
                        write!(bindings, "const {local} = {value}; ").unwrap();
                    }
                } else if name != GENERATOR_MODULE {
                    if !VIRTUAL_MODULES.contains(&name) {
                        return Err(ModuleError::StaticImport);
                    }
                    let module = format!("globalThis.__salp_virtual[{name:?}]");
                    for specifier in import.specifiers.iter().flatten() {
                        use std::fmt::Write as _;
                        match specifier {
                            ImportDeclarationSpecifier::ImportSpecifier(specifier) => {
                                let local = &specifier.local.name;
                                let imported = export_name(&specifier.imported)?;
                                write!(bindings, "const {local} = {module}[{imported:?}]; ")
                                    .unwrap();
                            }
                            ImportDeclarationSpecifier::ImportNamespaceSpecifier(specifier) => {
                                write!(bindings, "const {} = {module}; ", specifier.local.name)
                                    .unwrap();
                            }
                            ImportDeclarationSpecifier::ImportDefaultSpecifier(_) => {
                                return Err(ModuleError::StaticImport);
                            }
                        }
                    }
                }
                edits.push((import.span, String::new()));
            }
            Statement::ExportAllDeclaration(_) | Statement::ExportFromDeclaration(_) => {
                return Err(ModuleError::ReExport);
            }
            Statement::ExportNamedDeclaration(export) => {
                for specifier in &export.specifiers {
                    exports.push((
                        export_name(&specifier.exported)?,
                        export_name(&specifier.local)?,
                    ));
                }
                edits.push((export.span, String::new()));
            }
            Statement::ExportDeclaration(export) => {
                let declaration = &export.declaration;
                edits.push((
                    Span::new(export.span.start, declaration.span().start),
                    String::new(),
                ));
                for name in declared_names(declaration) {
                    exports.push((name.clone(), name));
                }
            }
            Statement::ExportDefaultDeclaration(export) => {
                let named = match &export.declaration {
                    ExportDefaultDeclarationKind::FunctionDeclaration(function) => {
                        function.id.as_ref().map(|id| id.name.to_string())
                    }
                    ExportDefaultDeclarationKind::ClassDeclaration(class) => {
                        class.id.as_ref().map(|id| id.name.to_string())
                    }
                    _ => None,
                };
                let declaration = export.declaration.span();
                let prefix = Span::new(export.span.start, declaration.start);
                match named {
                    Some(name) => {
                        edits.push((prefix, String::new()));
                        exports.push(("default".into(), name));
                    }
                    None => {
                        let value = &source[declaration.start as usize..declaration.end as usize];
                        edits.push((export.span, format!("const {DEFAULT_LOCAL} = ({value});")));
                        exports.push(("default".into(), DEFAULT_LOCAL.into()));
                    }
                }
            }
            _ => {}
        }
    }
    let mut body = source.to_owned();
    edits.order_by_key(|(span, _)| std::cmp::Reverse(span.start));
    for (span, replacement) in edits {
        body.replace_range(span.start as usize..span.end as usize, &replacement);
    }
    // An awaited module's own scope decides what `require` means.
    if !awaits_imports {
        let mut loads = ModuleLoads::default();
        loads.visit_program(&parsed.program);
        if loads.dynamic {
            return Err(ModuleError::DynamicOrCommonJs);
        }
        if !loads.require_calls.is_empty() {
            let semantic = SemanticBuilder::new().build(&parsed.program).semantic;
            if loads
                .require_calls
                .iter()
                .any(|name| semantic.is_reference_to_global_variable(name))
            {
                return Err(ModuleError::DynamicOrCommonJs);
            }
        }
    }
    // Bindings share the first line, so error line numbers match the source.
    bindings.push_str(&body);
    Ok(LoweredModule {
        body: bindings,
        exports,
    })
}

fn declared_names(declaration: &Declaration<'_>) -> Vec<String> {
    match declaration {
        Declaration::VariableDeclaration(variables) => variables
            .declarations
            .iter()
            .flat_map(|declarator| declarator.id.get_binding_identifiers())
            .map(|identifier| identifier.name.to_string())
            .collect(),
        Declaration::FunctionDeclaration(function) => {
            function.id.iter().map(|id| id.name.to_string()).collect()
        }
        Declaration::ClassDeclaration(class) => {
            class.id.iter().map(|id| id.name.to_string()).collect()
        }
        _ => Vec::new(),
    }
}

fn export_name(name: &ModuleExportName<'_>) -> Result<String, ModuleError> {
    Ok(match name {
        ModuleExportName::IdentifierName(name) => name.name.to_string(),
        ModuleExportName::IdentifierReference(name) => name.name.to_string(),
        ModuleExportName::StringLiteral(name) => name
            .value
            .as_str()
            .ok_or_else(|| ModuleError::Syntax("export name contains a lone surrogate".into()))?
            .to_owned(),
    })
}

/// Wrap a module as a script that registers its export object under `key`.
/// The wrapper adds no line before the module's, whose positions stay true.
#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
pub(crate) fn prepare_module(source: &str, key: &str) -> Result<String, ModuleError> {
    let module = lower_module(source)?;
    Ok(format!(
        "globalThis.__salp_modules = globalThis.__salp_modules || {{}}; \
         globalThis.__salp_modules[{key:?}] = (function() {{ {COLLECTION} {body}\nreturn {exports};\n}})();",
        body = module.body,
        exports = module.export_object(),
    ))
}

/// Generator scripts build their output through this class.
#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
const COLLECTION: &str = "class Collection { constructor() { this.__salp_collection = true; this.files = new Map(); } add(path, content, transformers = []) { this.files.set(String(path), { content, transformers }); } get __files() { return Array.from(this.files, ([path, entry]) => ({ path, content: entry.content, transformers: entry.transformers || [] })); } }";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn synchronous_calls_resolve_require_in_their_own_scope() {
        let local = "function load(require) { return (require)(2); }";
        assert!(lower_module(local).is_ok());
        assert_eq!(
            lower_module(&format!("{local} require('x');")),
            Err(ModuleError::DynamicOrCommonJs)
        );
    }

    #[test]
    fn import_like_properties_are_not_module_loads() {
        for expr in [
            "v.import",
            "v?.import",
            "v.require()",
            "({import:1}).import",
            "/import/.test(v)",
        ] {
            let source = format!("export function load(v) {{ return {expr}; }}");
            assert!(lower_module(&source).is_ok(), "{expr}");
        }
        for expr in ["import('x')", "import.meta.url", "require('x')"] {
            assert!(
                matches!(lower_module(expr), Err(ModuleError::DynamicOrCommonJs)),
                "{expr}"
            );
        }
    }

    fn exported(source: &str) -> Vec<(String, String)> {
        lower_module(source).unwrap().exports
    }

    #[test]
    fn import_bindings_keep_line_numbers() {
        let source = "import { omitFile, dependency } from '@salp/build';\nimport * as json from '@salp/json';\nthrow new Error('line 3');\n";
        let body = lower_module(source).unwrap().body;
        assert_eq!(body.lines().count(), source.lines().count(), "{body}");
        assert_eq!(body.lines().nth(2), Some("throw new Error('line 3');"));
    }

    #[test]
    fn async_modules_await_their_imports_on_the_first_line() {
        let source = "import a, { b as c, default as d } from './x'\nimport * as e from 'y'\nimport 'z'\nexport default { require() { return c } }";
        let module = lower_async_module(source).unwrap();
        assert_eq!(module.body.lines().count(), source.lines().count());
        for expected in [
            "await require(\"./x\")",
            "const a = __salp_import_0.__default__;",
            "const c = __salp_import_0[\"b\"];",
            "const d = __salp_import_0[\"__default__\"];",
            "await require(\"z\")",
        ] {
            assert!(module.body.contains(expected), "{}", module.body);
        }
        assert!(lower_module("import x from './x'").is_err());
    }

    #[test]
    fn strips_exports_anywhere_on_a_line() {
        let module = lower_module(
            "export function load(path, raw) { return raw; } export function outputPath(path) { return path; }",
        )
        .unwrap();
        assert!(!module.body.contains("export"));
        assert!(module.exports("load") && module.exports("outputPath"));
    }

    #[test]
    fn collects_declarations_specifiers_and_destructuring() {
        assert_eq!(
            exported("const a = 1, { b, c: d } = {};\nfunction e() {}\nexport { a as x, e };\nexport let { f } = {};"),
            [("x", "a"), ("e", "e"), ("f", "f")].map(|(e, l)| (e.to_owned(), l.to_owned()))
        );
    }

    #[test]
    fn lowers_every_default_export_form() {
        let named = lower_module("export default function main() {}\nmain();").unwrap();
        assert_eq!(named.exports, [("default".to_owned(), "main".to_owned())]);
        assert!(named.body.starts_with("function main"));

        let expression = lower_module("export default { value: 1 };\nconst after = 2;").unwrap();
        assert_eq!(
            expression.exports,
            [("default".to_owned(), DEFAULT_LOCAL.to_owned())]
        );
        assert!(expression.body.contains("const after = 2;"));
        assert!(expression
            .body
            .starts_with("const __salp_default = ({ value: 1 });"));
    }

    #[test]
    fn ignores_export_text_inside_strings_and_comments() {
        let module = lower_module(
            "const s = 'export function nope() {}'; // export const x\nexport const y = s;",
        )
        .unwrap();
        assert_eq!(module.exports, [("y".to_owned(), "y".to_owned())]);
        assert!(module.body.contains("'export function nope() {}'"));
    }

    #[test]
    fn preserves_unicode_export_names_and_rejects_lone_surrogates() {
        assert_eq!(
            exported(r#"const x = 1; export { x as "\u{1f600}" };"#),
            [("😀".to_owned(), "x".to_owned())]
        );
        assert!(matches!(
            lower_module(r#"const x = 1; export { x as "\ud800" };"#),
            Err(ModuleError::Syntax(_))
        ));
    }

    #[test]
    fn rejects_unbundled_imports_and_reexports() {
        assert_eq!(
            lower_module("import x from './x.js';"),
            Err(ModuleError::StaticImport)
        );
        assert_eq!(
            lower_module("export * from './x.js';"),
            Err(ModuleError::ReExport)
        );
        assert_eq!(
            lower_module("export { x } from './x.js';"),
            Err(ModuleError::ReExport)
        );
        assert_eq!(
            lower_module("const x = require('x');"),
            Err(ModuleError::DynamicOrCommonJs)
        );
        assert!(lower_module("import { Collection } from '@salp/generator-scripts';").is_ok());
    }
}
