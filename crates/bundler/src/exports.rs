//! Resolve the complete module interface before emitting any bodies. A visited
//! (module, export) pair breaks re-export cycles without losing other star paths.
use super::{
    link::{self, Module},
    BundleError,
};
use oxc::{
    allocator::Allocator,
    ast::ast::*,
    parser::Parser,
    semantic::{Scoping, SemanticBuilder},
    span::SourceType,
};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum Binding {
    Local(String),
    Import(usize, String),
}
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Interface {
    explicit: BTreeMap<String, Binding>,
    stars: Vec<usize>,
}
impl Interface {
    pub(super) fn payload_bytes(&self) -> usize {
        self.explicit.iter().fold(0usize, |bytes, (name, binding)| {
            let value = match binding {
                Binding::Local(value) | Binding::Import(_, value) => value,
            };
            bytes.saturating_add(name.len()).saturating_add(value.len())
        })
    }
}

/// Pre-scanned module export/import descriptor, independent of graph module IDs,
/// bundle prefixes, and resolved target indices. Produced during `scan::scan`
/// so linking can instantiate [`Interface`] without reparsing the module.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ExportSummary {
    /// Non-local import specifiers in source order, for deterministic external
    /// binding allocation matching `analyze()`.
    imports: Vec<SummaryImport>,
    explicit: Vec<(String, SummaryBinding)>,
    stars: Vec<(String, Option<String>)>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct SummaryImport {
    source: String,
    imported: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum SummaryBinding {
    Local(usize),
    Import {
        source: String,
        imported: Option<String>,
    },
}

impl ExportSummary {
    pub(super) fn payload_bytes(&self) -> usize {
        let import_bytes = |source: &str, name: &Option<String>| {
            source
                .len()
                .saturating_add(name.as_ref().map_or(0, String::len))
        };
        self.imports
            .iter()
            .map(|import| import_bytes(&import.source, &import.imported))
            .chain(self.explicit.iter().map(|(name, binding)| {
                name.len().saturating_add(match binding {
                    SummaryBinding::Local(_) => 0,
                    SummaryBinding::Import { source, imported } => import_bytes(source, imported),
                })
            }))
            .chain(
                self.stars
                    .iter()
                    .map(|(source, name)| import_bytes(source, name)),
            )
            .fold(0, usize::saturating_add)
    }

    /// Extract an [`ExportSummary`] from an already-parsed program and scoping.
    /// Returns `None` if a deferred link-time error (such as an unknown export)
    /// must be diagnosed by `exports::analyze`.
    pub(super) fn extract(program: &Program<'_>, scoping: &Scoping) -> Option<Self> {
        let mut bindings: BTreeMap<_, SummaryBinding> = scoping
            .iter_bindings_in(scoping.root_scope_id())
            .enumerate()
            .map(|(n, symbol)| (symbol, SummaryBinding::Local(n)))
            .collect();
        let mut imports = Vec::new();
        for statement in &program.body {
            if let Statement::ImportDeclaration(import) = statement {
                let source = link::string(&import.source).ok()?;
                for specifier in import.specifiers.iter().flatten() {
                    let (local, imported) = match specifier {
                        ImportDeclarationSpecifier::ImportSpecifier(s) => {
                            (&s.local, Some(link::name(&s.imported).ok()?))
                        }
                        ImportDeclarationSpecifier::ImportDefaultSpecifier(s) => {
                            (&s.local, Some("default".into()))
                        }
                        ImportDeclarationSpecifier::ImportNamespaceSpecifier(s) => (&s.local, None),
                    };
                    imports.push(SummaryImport {
                        source: source.to_owned(),
                        imported: imported.clone(),
                    });
                    bindings.insert(
                        local.symbol_id.get()?,
                        SummaryBinding::Import {
                            source: source.to_owned(),
                            imported,
                        },
                    );
                }
            }
        }
        let mut explicit = Vec::new();
        let mut stars = Vec::new();
        for statement in &program.body {
            match statement {
                Statement::ExportDeclaration(export) => {
                    for local in link::declared_names(&export.declaration) {
                        let symbol =
                            scoping.get_binding(scoping.root_scope_id(), local.as_str().into())?;
                        explicit.push((local, bindings[&symbol].clone()));
                    }
                }
                Statement::ExportNamedDeclaration(export) => {
                    for specifier in &export.specifiers {
                        let local = link::name(&specifier.local).ok()?;
                        let symbol =
                            scoping.get_binding(scoping.root_scope_id(), local.as_str().into())?;
                        explicit.push((
                            link::name(&specifier.exported).ok()?,
                            bindings[&symbol].clone(),
                        ));
                    }
                }
                Statement::ExportFromDeclaration(export) => {
                    let source = link::string(&export.source).ok()?;
                    for specifier in &export.specifiers {
                        let local = link::name(&specifier.local).ok()?;
                        explicit.push((
                            link::name(&specifier.exported).ok()?,
                            SummaryBinding::Import {
                                source: source.to_owned(),
                                imported: Some(local),
                            },
                        ));
                    }
                }
                Statement::ExportAllDeclaration(export) => {
                    let source = link::string(&export.source).ok()?;
                    let exported = match &export.exported {
                        Some(name) => Some(link::name(name).ok()?),
                        None => None,
                    };
                    stars.push((source.to_owned(), exported));
                }
                _ => {}
            }
        }
        Some(Self {
            imports,
            explicit,
            stars,
        })
    }

    /// Instantiate this summary for a concrete graph node without reparsing.
    pub(super) fn instantiate(
        &self,
        module: &Module,
        id: usize,
        prefix: &str,
        externals: &mut Externals,
        namespaces: &mut BTreeSet<usize>,
        unknown_stars: &mut bool,
    ) -> Interface {
        // Process imports first so external binding numbers and namespaces
        // match `analyze()` in source order.
        for import in &self.imports {
            let dep = module.dependencies[&import.source];
            match (dep, &import.imported) {
                (Some(_), Some(_)) => {}
                (Some(dep), None) => {
                    namespaces.insert(dep);
                }
                (None, name) => {
                    external_binding(externals, &import.source, name.clone(), prefix);
                }
            }
        }
        let mut explicit = BTreeMap::new();
        for (exported, binding) in &self.explicit {
            let resolved = match binding {
                SummaryBinding::Local(n) => Binding::Local(format!("{prefix}m{id}_{n}")),
                SummaryBinding::Import { source, imported } => {
                    let dep = module.dependencies[source];
                    match (dep, imported) {
                        (Some(dep), Some(name)) => Binding::Import(dep, name.clone()),
                        (Some(dep), None) => {
                            namespaces.insert(dep);
                            Binding::Local(format!("{prefix}ns{dep}"))
                        }
                        (None, name) => external_binding(externals, source, name.clone(), prefix),
                    }
                }
            };
            explicit.insert(exported.clone(), resolved);
        }
        let mut stars = Vec::new();
        for (source, exported) in &self.stars {
            match (module.dependencies[source], exported) {
                (Some(dep), Some(name)) => {
                    namespaces.insert(dep);
                    explicit.insert(name.clone(), Binding::Local(format!("{prefix}ns{dep}")));
                }
                (Some(dep), None) => stars.push(dep),
                (None, Some(name)) => {
                    explicit.insert(
                        name.clone(),
                        external_binding(externals, source, None, prefix),
                    );
                }
                (None, None) => *unknown_stars = true,
            }
        }
        Interface { explicit, stars }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Surface {
    pub exports: BTreeMap<String, String>,
    pub ambiguous: BTreeSet<String>,
    pub namespace: String,
}
#[derive(PartialEq)]
enum Resolution {
    Missing,
    Found(String),
    Ambiguous,
}

pub type Externals = BTreeMap<(String, Option<String>), String>;
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Plan {
    pub surfaces: Vec<Arc<Surface>>,
    pub externals: Externals,
    pub namespaces: BTreeSet<usize>,
    pub unknown_stars: bool,
}
fn external_binding(
    externals: &mut Externals,
    source: &str,
    name: Option<String>,
    prefix: &str,
) -> Binding {
    let next = externals.len();
    Binding::Local(
        externals
            .entry((source.into(), name))
            .or_insert_with(|| format!("{prefix}external{next}"))
            .clone(),
    )
}
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Analysis {
    pub interface: Interface,
    pub externals: Externals,
    pub namespaces: BTreeSet<usize>,
    pub unknown_stars: bool,
}
pub(super) fn resolve(
    modules: &[Module],
    prefix: &str,
    queries: &dyn super::LinkQueries,
) -> Result<Plan, BundleError> {
    let mut externals = Externals::new();
    let mut namespaces = BTreeSet::new();
    let mut interfaces = Vec::with_capacity(modules.len());
    let mut unknown_stars = false;
    for (id, module) in modules.iter().enumerate() {
        if let Some(summary) = &module.exports {
            let interface = summary.instantiate(
                module,
                id,
                prefix,
                &mut externals,
                &mut namespaces,
                &mut unknown_stars,
            );
            interfaces.push(interface);
        } else {
            let analysis = queries.analyze(module, id, prefix, &externals)?;
            interfaces.push(analysis.interface);
            externals = analysis.externals;
            namespaces.extend(analysis.namespaces);
            unknown_stars |= analysis.unknown_stars;
        }
    }
    // Runtime wildcard surfaces are host-owned; retain native host diagnostics.
    if unknown_stars {
        return Ok(Plan {
            surfaces: Vec::new(),
            externals,
            namespaces,
            unknown_stars,
        });
    }
    let mut surfaces = Vec::with_capacity(modules.len());
    for id in 0..modules.len() {
        let mut candidates = BTreeSet::new();
        collect_names(&interfaces, id, &mut BTreeSet::new(), &mut candidates);
        let mut exports = BTreeMap::new();
        let mut ambiguous = BTreeSet::new();
        for name in candidates {
            match resolve_export(&interfaces, id, &name, &mut BTreeSet::new()) {
                Resolution::Found(value) => {
                    exports.insert(name, value);
                }
                Resolution::Ambiguous => {
                    if interfaces[id].explicit.contains_key(&name) {
                        return Err(BundleError::other(format!(
                            "{}: ambiguous export `{name}`",
                            modules[id].path
                        )));
                    }
                    ambiguous.insert(name);
                }
                Resolution::Missing => {
                    // A named export must resolve even when nobody imports it.
                    if interfaces[id].explicit.contains_key(&name) {
                        return Err(BundleError::other(format!(
                            "{}: export `{name}` has no binding (missing or circular re-export)",
                            modules[id].path
                        )));
                    }
                }
            }
        }
        surfaces.push(Arc::new(Surface {
            exports,
            ambiguous,
            namespace: format!("{prefix}ns{id}"),
        }));
    }
    Ok(Plan {
        surfaces,
        externals,
        namespaces,
        unknown_stars,
    })
}
fn collect_names(
    interfaces: &[Interface],
    id: usize,
    seen: &mut BTreeSet<usize>,
    names: &mut BTreeSet<String>,
) {
    if !seen.insert(id) {
        return;
    }
    names.extend(interfaces[id].explicit.keys().cloned());
    for &dep in &interfaces[id].stars {
        let mut nested = BTreeSet::new();
        collect_names(interfaces, dep, seen, &mut nested);
        names.extend(nested.into_iter().filter(|name| name != "default"));
    }
}
fn resolve_export(
    interfaces: &[Interface],
    id: usize,
    name: &str,
    seen: &mut BTreeSet<(usize, String)>,
) -> Resolution {
    if !seen.insert((id, name.to_owned())) {
        return Resolution::Missing;
    }
    if let Some(binding) = interfaces[id].explicit.get(name) {
        return match binding {
            Binding::Local(value) => Resolution::Found(value.clone()),
            Binding::Import(dep, name) => resolve_export(interfaces, *dep, name, seen),
        };
    }
    if name == "default" {
        return Resolution::Missing;
    }
    let mut found = Resolution::Missing;
    for &dep in &interfaces[id].stars {
        let result = resolve_export(interfaces, dep, name, seen);
        match result {
            Resolution::Missing => {}
            Resolution::Ambiguous => return Resolution::Ambiguous,
            Resolution::Found(_) if found == Resolution::Missing => found = result,
            Resolution::Found(_) if found != result => return Resolution::Ambiguous,
            _ => {}
        }
    }
    found
}
pub(super) fn analyze(
    module: &Module,
    id: usize,
    prefix: &str,
    externals: &mut Externals,
    namespaces: &mut BTreeSet<usize>,
    unknown_stars: &mut bool,
) -> Result<Interface, BundleError> {
    if let Some(summary) = &module.exports {
        return Ok(summary.instantiate(module, id, prefix, externals, namespaces, unknown_stars));
    }
    let allocator = Allocator::default();
    let parsed = Parser::new(&allocator, &module.code, SourceType::mjs()).parse();
    let semantic = SemanticBuilder::new()
        .with_check_syntax_error(true)
        .build(&parsed.program);
    if let Some(diagnostic) = parsed.diagnostics.first().or(semantic.diagnostics.first()) {
        return Err(BundleError::other(format!("{}: {diagnostic}", module.path)));
    }
    let scoping = semantic.semantic.scoping();
    let mut bindings: BTreeMap<_, _> = scoping
        .iter_bindings_in(scoping.root_scope_id())
        .enumerate()
        .map(|(n, symbol)| (symbol, Binding::Local(format!("{prefix}m{id}_{n}"))))
        .collect();
    // Imports can appear after exports in source order.
    for statement in &parsed.program.body {
        if let Statement::ImportDeclaration(import) = statement {
            let source = link::string(&import.source)?;
            let dep = module.dependencies[source];
            for specifier in import.specifiers.iter().flatten() {
                let (local, imported) = match specifier {
                    ImportDeclarationSpecifier::ImportSpecifier(s) => {
                        (&s.local, Some(link::name(&s.imported)?))
                    }
                    ImportDeclarationSpecifier::ImportDefaultSpecifier(s) => {
                        (&s.local, Some("default".into()))
                    }
                    ImportDeclarationSpecifier::ImportNamespaceSpecifier(s) => (&s.local, None),
                };
                let value = match (dep, imported) {
                    (Some(dep), Some(name)) => Binding::Import(dep, name),
                    (Some(dep), None) => {
                        namespaces.insert(dep);
                        Binding::Local(format!("{prefix}ns{dep}"))
                    }
                    (None, name) => external_binding(externals, source, name, prefix),
                };
                bindings.insert(
                    local.symbol_id.get().expect("semantic import binding"),
                    value,
                );
            }
        }
    }
    let mut explicit = BTreeMap::new();
    let mut stars = Vec::new();
    for statement in &parsed.program.body {
        match statement {
            Statement::ExportDeclaration(export) => {
                for local in link::declared_names(&export.declaration) {
                    let symbol = scoping
                        .get_binding(scoping.root_scope_id(), local.as_str().into())
                        .expect("semantic export binding");
                    explicit.insert(local, bindings[&symbol].clone());
                }
            }
            Statement::ExportNamedDeclaration(export) => {
                for specifier in &export.specifiers {
                    let local = link::name(&specifier.local)?;
                    let symbol = scoping
                        .get_binding(scoping.root_scope_id(), local.as_str().into())
                        .ok_or_else(|| {
                            BundleError::other(
                                format!("{}: unknown export `{local}`", module.path,),
                            )
                        })?;
                    explicit.insert(link::name(&specifier.exported)?, bindings[&symbol].clone());
                }
            }
            Statement::ExportFromDeclaration(export) => {
                let source = link::string(&export.source)?;
                for specifier in &export.specifiers {
                    let local = link::name(&specifier.local)?;
                    let binding = match module.dependencies[source] {
                        Some(dep) => Binding::Import(dep, local),
                        None => external_binding(externals, source, Some(local), prefix),
                    };
                    explicit.insert(link::name(&specifier.exported)?, binding);
                }
            }
            Statement::ExportAllDeclaration(export) => {
                match (
                    module.dependencies[link::string(&export.source)?],
                    &export.exported,
                ) {
                    (Some(dep), Some(name)) => {
                        namespaces.insert(dep);
                        explicit.insert(
                            link::name(name)?,
                            Binding::Local(format!("{prefix}ns{dep}")),
                        );
                    }
                    (Some(dep), None) => stars.push(dep),
                    (None, Some(name)) => {
                        explicit.insert(
                            link::name(name)?,
                            external_binding(
                                externals,
                                link::string(&export.source)?,
                                None,
                                prefix,
                            ),
                        );
                    }
                    (None, None) => *unknown_stars = true,
                }
            }
            _ => {}
        }
    }
    Ok(Interface { explicit, stars })
}

pub(super) fn namespace_code(surface: &Surface) -> String {
    let mut code = format!("const {} = Object.freeze(Object.defineProperties(Object.create(null), {{\n[Symbol.toStringTag]: {{value: 'Module'}},\n", surface.namespace);
    for (name, binding) in &surface.exports {
        code.push_str(&format!(
            "[{}]: {{ enumerable: true, get: () => {binding} }},\n",
            serde_json::to_string(name).unwrap()
        ));
    }
    code.push_str("}));\n");
    code
}
