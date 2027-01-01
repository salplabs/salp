//! Identify module edges, eager glob sites, export summaries, and features
//! which require native ESM chunk evaluation in a single Oxc pass.
pub(super) use super::dynamic_pattern::Pattern;
use super::{
    exports::ExportSummary,
    glob::{self, GlobCall},
    BundleError,
};
use oxc::{
    allocator::Allocator,
    ast::ast::*,
    ast_visit::{walk_js, VisitJs},
    parser::Parser,
    semantic::{Scoping, SemanticBuilder},
    span::{GetSpan, SourceType, Span},
};
use std::collections::{BTreeSet, HashSet};
use std::sync::Arc;

pub(super) struct Scan {
    pub dependencies: Vec<Arc<str>>,
    pub dynamic: Vec<Pattern>,
    pub globs: Vec<GlobCall>,
    pub glob_error: Option<Arc<str>>,
    pub saw_glob: bool,
    pub has_default_export: bool,
    pub exports: Option<Arc<ExportSummary>>,
    pub native: bool,
    pub computed: bool,
}

/// The first name that `program` exports for the second time, and where. Oxc
/// leaves this out for TypeScript, where types may share a name with a value.
pub(super) fn duplicate_export<'a>(program: &Program<'a>) -> Option<(&'a str, usize)> {
    let mut names = HashSet::new();
    let mut again = None;
    let mut export = |name: &'a str, span: Span| {
        if again.is_none() && !names.insert(name) {
            again = Some((name, span.start as usize));
        }
    };
    for statement in &program.body {
        match statement {
            Statement::ExportDeclaration(node) => match &node.declaration {
                Declaration::VariableDeclaration(node) => {
                    for id in node
                        .declarations
                        .iter()
                        .flat_map(|d| d.id.get_binding_identifiers())
                    {
                        export(id.name.as_str(), id.span);
                    }
                }
                Declaration::FunctionDeclaration(node) => {
                    node.id
                        .iter()
                        .for_each(|id| export(id.name.as_str(), id.span));
                }
                Declaration::ClassDeclaration(node) => {
                    node.id
                        .iter()
                        .for_each(|id| export(id.name.as_str(), id.span));
                }
                _ => {}
            },
            Statement::ExportNamedDeclaration(node) => {
                for node in &node.specifiers {
                    export(node.exported.name().as_str(), node.exported.span());
                }
            }
            Statement::ExportFromDeclaration(node) => {
                for node in &node.specifiers {
                    export(node.exported.name().as_str(), node.exported.span());
                }
            }
            Statement::ExportAllDeclaration(node) => {
                node.exported
                    .iter()
                    .for_each(|name| export(name.name().as_str(), name.span()));
            }
            Statement::ExportDefaultDeclaration(node) => export("default", node.span),
            _ => {}
        }
    }
    again
}

pub(super) fn scan_program(
    path: &str,
    program: &Program<'_>,
    scoping: &Scoping,
    external: &BTreeSet<String>,
    scan_globs: bool,
) -> Result<Scan, BundleError> {
    let has_default_export = program
        .body
        .iter()
        .any(|statement| matches!(statement, Statement::ExportDefaultDeclaration(_)));
    let mut visitor = ScanVisitor {
        scoping,
        external,
        scan_globs,
        result: Scan {
            dependencies: vec![],
            dynamic: vec![],
            globs: vec![],
            glob_error: None,
            saw_glob: false,
            has_default_export,
            exports: None,
            native: false,
            computed: false,
        },
        error: None,
        invalid: None,
        nested: false,
        depth: 0,
    };
    visitor.visit_program(program);
    if let Some(error) = visitor.error {
        return Err(BundleError::other(format!("{path}: {error}")));
    }
    if let Some((offset, message)) = visitor.invalid {
        let source = program.source_text;
        return Err(BundleError::at(path, source, offset, message));
    }
    if !has_default_export && visitor.result.globs.is_empty() && visitor.result.glob_error.is_none()
    {
        visitor.result.exports = ExportSummary::extract(program, scoping).map(Arc::new);
    }
    Ok(visitor.result)
}

pub(super) fn scan(
    path: &str,
    code: &str,
    external: &BTreeSet<String>,
    scan_globs: bool,
) -> Result<Scan, BundleError> {
    let allocator = Allocator::default();
    let parsed = Parser::new(&allocator, code, SourceType::mjs()).parse();
    let semantic = SemanticBuilder::new()
        .with_check_syntax_error(true)
        .build(&parsed.program);
    if let Some(error) = parsed.diagnostics.first().or(semantic.diagnostics.first()) {
        return Err(BundleError::other(format!("{path}: {error}")));
    }
    scan_program(
        path,
        &parsed.program,
        semantic.semantic.scoping(),
        external,
        scan_globs,
    )
}
struct ScanVisitor<'a> {
    scoping: &'a Scoping,
    external: &'a BTreeSet<String>,
    scan_globs: bool,
    result: Scan,
    error: Option<&'static str>,
    /// The first thing Oxc takes that Minecraft's JavaScript engine does not.
    invalid: Option<(usize, &'static str)>,
    /// Whether the walk is inside of a statement.
    nested: bool,
    depth: usize,
}
impl ScanVisitor<'_> {
    fn refuse(&mut self, span: Span, message: &'static str) {
        self.invalid.get_or_insert((span.start as usize, message));
    }
    fn parameter_decorators(&mut self, decorators: &[Decorator<'_>]) {
        if let Some(decorator) = decorators.first() {
            self.refuse(
                decorator.span,
                "Decorators are not valid on parameters in JavaScript",
            );
        }
    }
    fn source<'a>(&mut self, node: &StringLiteral<'a>) -> Option<&'a str> {
        let Some(source) = node.value.as_str() else {
            self.error = Some("module specifiers must not contain lone surrogates");
            return None;
        };
        self.result.dependencies.push(Arc::from(source));
        Some(source)
    }
}
impl<'a> VisitJs<'a> for ScanVisitor<'_> {
    fn visit_call_expression(&mut self, node: &CallExpression<'a>) {
        if self.scan_globs {
            if let Some(parsed) = glob::parse_call(node) {
                self.result.saw_glob = true;
                match parsed {
                    Ok(call) => self.result.globs.push(call),
                    Err(error) => self.result.glob_error = Some(Arc::from(error)),
                }
                // Still walk so `import.meta` flags native until expansion runs.
                walk_js::walk_call_expression(self, node);
                return;
            }
        }
        walk_js::walk_call_expression(self, node);
    }
    fn visit_import_declaration(&mut self, node: &ImportDeclaration<'a>) {
        if let Some(source) = self.source(&node.source) {
            // Host packages may have observable side effects; preserve native ESM order.
            self.result.native |=
                self.external.contains(source) && !source.starts_with("@minecraft/");
            self.result.native |= !self.external.contains(source)
                && node.specifiers.iter().flatten().any(|specifier| {
                    matches!(
                        specifier,
                        ImportDeclarationSpecifier::ImportNamespaceSpecifier(_)
                    )
                });
        }
        walk_js::walk_import_declaration(self, node);
    }
    fn visit_export_from_declaration(&mut self, node: &ExportFromDeclaration<'a>) {
        if let Some(source) = self.source(&node.source) {
            self.result.native |=
                self.external.contains(source) && !source.starts_with("@minecraft/");
        }
        walk_js::walk_export_from_declaration(self, node);
    }
    fn visit_export_all_declaration(&mut self, node: &ExportAllDeclaration<'a>) {
        if let Some(source) = self.source(&node.source) {
            self.result.native |= node.exported.is_some() || self.external.contains(source);
        }
        walk_js::walk_export_all_declaration(self, node);
    }
    fn visit_import_expression(&mut self, node: &ImportExpression<'a>) {
        self.result.native = true;
        self.result.computed |= !matches!(node.source, Expression::StringLiteral(_));
        match &node.source {
            Expression::StringLiteral(source) => {
                self.source(source);
            }
            expression => match pattern_parts(expression) {
                Ok(Some(parts)) if parts.len() == 1 => {
                    self.result.dependencies.push(Arc::from(parts[0].as_str()))
                }
                Ok(Some(parts)) if parts[0].starts_with("./") || parts[0].starts_with("../") => {
                    self.result.dynamic.push(Pattern { parts })
                }
                Err(error) => self.error = Some(error),
                _ => self.result.dynamic.push(Pattern {
                    parts: vec![String::new(), String::new()],
                }),
            },
        }
        walk_js::walk_import_expression(self, node);
    }
    fn visit_statement(&mut self, node: &Statement<'a>) {
        if self.nested && node.is_module_declaration() {
            self.refuse(
                node.span(),
                "Imports and exports are only valid at the top level of a module",
            );
        }
        let nested = std::mem::replace(&mut self.nested, true);
        walk_js::walk_statement(self, node);
        self.nested = nested;
    }
    fn visit_variable_declaration(&mut self, node: &VariableDeclaration<'a>) {
        let message = match node.kind {
            VariableDeclarationKind::Using => {
                "Minecraft can't run `using`; use `const` and clean up in `finally`"
            }
            VariableDeclarationKind::AwaitUsing => {
                "Minecraft can't run `await using`; use `const` and clean up in `finally`"
            }
            _ => return walk_js::walk_variable_declaration(self, node),
        };
        self.refuse(node.span, message);
    }
    fn visit_formal_parameter(&mut self, node: &FormalParameter<'a>) {
        self.parameter_decorators(&node.decorators);
        walk_js::walk_formal_parameter(self, node);
    }
    fn visit_formal_parameter_rest(&mut self, node: &FormalParameterRest<'a>) {
        self.parameter_decorators(&node.decorators);
        walk_js::walk_formal_parameter_rest(self, node);
    }
    fn visit_import_meta(&mut self, _: &ImportMeta) {
        self.result.native = true;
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
        self.result.native |= self.depth == 0;
        walk_js::walk_await_expression(self, node);
    }
    fn visit_for_of_statement(&mut self, node: &ForOfStatement<'a>) {
        self.result.native |= node.r#await && self.depth == 0;
        walk_js::walk_for_of_statement(self, node);
    }
    fn visit_identifier_reference(&mut self, node: &IdentifierReference<'a>) {
        if let Some(id) = node.reference_id.get() {
            let reference = self.scoping.get_reference(id);
            if reference.is_write()
                && reference
                    .symbol_id()
                    .is_some_and(|symbol| self.scoping.symbol_flags(symbol).is_import())
            {
                self.error = Some("cannot assign to an import binding");
            }
        }
        if node
            .reference_id
            .get()
            .is_some_and(|id| self.scoping.get_reference(id).symbol_id().is_none())
        {
            if matches!(node.name.as_str(), "require" | "module" | "exports") {
                self.error = Some("CommonJS is not supported; use an ESM package entrypoint");
            } else if node.name == "eval" {
                self.result.native = true;
            }
        }
    }
}
// Literal fragments separated by runtime expressions. Empty first/last fragments
// are retained so the matcher has an explicit anchored prefix and suffix.
pub(super) fn pattern_parts(
    expression: &Expression<'_>,
) -> Result<Option<Vec<String>>, &'static str> {
    Ok(match expression {
        Expression::StringLiteral(source) => Some(vec![source
            .value
            .as_str()
            .ok_or("module specifiers must not contain lone surrogates")?
            .to_owned()]),
        Expression::TemplateLiteral(template) => Some(
            template
                .quasis
                .iter()
                .map(|q| {
                    q.value
                        .cooked
                        .map_or(Ok(q.value.raw.as_str()), |value| {
                            value
                                .as_str()
                                .ok_or("module specifiers must not contain lone surrogates")
                        })
                        .map(str::to_owned)
                })
                .collect::<Result<_, _>>()?,
        ),
        Expression::BinaryExpression(binary)
            if binary.operator == oxc::syntax::operator::BinaryOperator::Addition =>
        {
            let mut left =
                pattern_parts(&binary.left)?.unwrap_or_else(|| vec![String::new(), String::new()]);
            let right =
                pattern_parts(&binary.right)?.unwrap_or_else(|| vec![String::new(), String::new()]);
            // Every supported pattern has at least one literal fragment.
            left.last_mut().unwrap().push_str(&right[0]);
            left.extend(right.into_iter().skip(1));
            Some(left)
        }
        _ => None,
    })
}
