//! The checker of a whole Salp project: one program for each of its
//! [TypeScript projects](crate::projects), built when a request needs it.
use std::cell::{Cell, OnceCell, RefCell};
use std::collections::BTreeSet;
use std::sync::Arc;

use salp_project_config::is_game_module;
use serde_json::Value;
use tsrs_lsproto as protocol;

use crate::projects::{definitions, Definition};
use crate::{
    configuration_diagnostic_path, is_authored_script, is_declaration, Checker, Sources,
    TypeCheckDiagnostic, TypeCheckReport, TypeScriptError, ENGINE,
};

/// TypeScript reports an import that resolves to nothing with these codes.
const MISSING_MODULE: [i32; 3] = [2307, 2792, 2882];
const BUILD_MODULE: &str = "@salplabs/build";

struct Part {
    definition: Definition,
    /// The modules that the manifest of the project's pack provides.
    modules: BTreeSet<String>,
    checker: OnceCell<Result<Checker, String>>,
    /// The checker of older sources, whose auto-import index the next adopts.
    previous: RefCell<Option<Checker>>,
}

pub struct TypeScriptProject {
    sources: Arc<Sources>,
    parts: Vec<Part>,
    builds: Cell<usize>,
}

impl TypeScriptProject {
    pub fn new(sources: Sources) -> Self {
        Self::from_shared(Arc::new(sources))
    }

    pub fn from_shared(sources: Arc<Sources>) -> Self {
        let parts = definitions(&sources)
            .into_iter()
            .map(|definition| Part::new(definition, &sources))
            .collect();
        Self {
            sources,
            parts,
            builds: Cell::new(0),
        }
    }

    /// Replace the sources. Checkers are updated in place if possible, and
    /// otherwise rebuilt by the next request that needs them.
    pub fn update(&mut self, sources: Arc<Sources>) {
        if Arc::ptr_eq(&self.sources, &sources) {
            return;
        }
        if selects_projects(&self.sources, &sources) {
            let mut old = std::mem::take(&mut self.parts);
            self.parts = definitions(&sources)
                .into_iter()
                .map(|definition| {
                    let part = Part::new(definition, &sources);
                    let Some(index) = old
                        .iter()
                        .position(|old| old.definition.config == part.definition.config)
                    else {
                        return part;
                    };
                    let old = old.swap_remove(index);
                    if old.definition == part.definition {
                        return Part {
                            modules: part.modules,
                            ..old
                        };
                    }
                    let previous = old.checker.into_inner().and_then(Result::ok);
                    part.previous
                        .replace(previous.or_else(|| old.previous.into_inner()));
                    part
                })
                .collect();
        }
        for part in &mut self.parts {
            let current = part
                .checker
                .get_mut()
                .and_then(|checker| checker.as_mut().ok())
                .is_some_and(|checker| checker.try_update_sources(Arc::clone(&sources)));
            if !current {
                if let Some(Ok(checker)) = part.checker.take() {
                    part.previous.replace(Some(checker));
                }
            }
        }
        self.sources = sources;
    }

    pub fn sources(&self) -> &Sources {
        &self.sources
    }

    /// How many programs were built so far.
    pub fn builds(&self) -> usize {
        self.builds.get()
    }

    fn checker<'a>(&'a self, part: &'a Part) -> Result<&'a Checker, TypeScriptError> {
        part.checker
            .get_or_init(|| {
                self.builds.set(self.builds.get() + 1);
                let next = Checker::new(Arc::clone(&self.sources), &part.definition)
                    .map_err(|error| error.to_string())?;
                if let Some(previous) = part.previous.take() {
                    next.inherit_auto_imports(&previous);
                }
                Ok(next)
            })
            .as_ref()
            .map_err(|error| TypeScriptError::Analysis(error.clone()))
    }

    /// The projects that check `path`: the one responsible for it, or else
    /// every one that imports it.
    fn parts_of(&self, path: &str) -> Result<Vec<(&Part, &Checker)>, TypeScriptError> {
        if let Some(part) = self
            .parts
            .iter()
            .find(|part| part.definition.roots.contains(path))
        {
            return Ok(vec![(part, self.checker(part)?)]);
        }
        let mut found = Vec::new();
        for part in &self.parts {
            let checker = self.checker(part)?;
            if checker.contains(path) {
                found.push((part, checker));
            }
        }
        Ok(found)
    }

    pub fn contains(&self, path: &str) -> bool {
        self.parts_of(path).is_ok_and(|parts| {
            parts
                .first()
                .is_some_and(|(_, checker)| checker.contains(path))
        })
    }

    /// LSP values are returned as their standard wire shape, with paths rooted
    /// at `file:///`. Adapters map those URIs to their host workspace root.
    pub fn request(
        &self,
        method: &str,
        params: impl std::borrow::Borrow<Value>,
    ) -> Result<Value, TypeScriptError> {
        let params = params.borrow();
        let file = params["textDocument"]["uri"]
            .as_str()
            .map(|uri| protocol::DocumentUri(uri.into()).file_name())
            .or_else(|| Some(params["data"]["fileName"].as_str()?.to_owned()))
            .ok_or_else(|| TypeScriptError::Analysis(format!("{method} names no file")))?;
        let path = file.strip_prefix('/').unwrap_or(&file);
        let mut everywhere = matches!(method, "textDocument/references" | "textDocument/rename");
        let mut checkers = Vec::new();
        if everywhere {
            // A script of one pack can be imported by another one.
            for part in &self.parts {
                let checker = self.checker(part)?;
                if checker.contains(path) {
                    checkers.push(checker);
                }
            }
            everywhere = checkers.len() > 1;
        } else {
            checkers.extend(self.parts_of(path)?.into_iter().map(|(_, checker)| checker));
        }
        let Some(first) = checkers.first() else {
            return Err(TypeScriptError::Analysis(format!(
                "`{file}` is not part of the program"
            )));
        };
        let mut result = first.request(method, params)?;
        if everywhere {
            for checker in &checkers[1..] {
                merge(&mut result, checker.request(method, params)?);
            }
        }
        Ok(result)
    }

    pub fn diagnostics(&self, path: &str) -> Result<Vec<lsp_types::Diagnostic>, TypeScriptError> {
        let parts = self.parts_of(path)?;
        if parts.is_empty() {
            return Err(TypeScriptError::Analysis(format!(
                "`/{path}` is not part of the program"
            )));
        }
        let mut found = Vec::new();
        for (part, checker) in parts {
            for diagnostic in checker.diagnostics(path)? {
                if let Some(diagnostic) = part.explain(diagnostic) {
                    if !found.contains(&diagnostic) {
                        found.push(diagnostic);
                    }
                }
            }
        }
        Ok(found)
    }

    pub fn source(&self, path: &str) -> Option<String> {
        self.parts
            .iter()
            .find_map(|part| self.checker(part).ok()?.source(path))
    }

    /// Configuration problems, attributed once to their source file rather
    /// than copied onto every script.
    pub fn configuration_diagnostics(&self) -> Vec<TypeCheckDiagnostic> {
        let mut found: Vec<TypeCheckDiagnostic> = Vec::new();
        for part in &self.parts {
            let diagnostics = match self.checker(part) {
                Ok(checker) => checker.configuration_diagnostics(),
                Err(error) => vec![TypeCheckDiagnostic {
                    path: configuration_diagnostic_path(&self.sources),
                    diagnostic: lsp_types::Diagnostic {
                        severity: Some(lsp_types::DiagnosticSeverity::ERROR),
                        source: Some("ts".into()),
                        message: error.to_string(),
                        ..Default::default()
                    },
                }],
            };
            for diagnostic in diagnostics {
                if !found.iter().any(|known| {
                    known.path == diagnostic.path && known.diagnostic == diagnostic.diagnostic
                }) {
                    found.push(diagnostic);
                }
            }
        }
        found
    }

    pub fn check(&self) -> Result<TypeCheckReport, TypeScriptError> {
        let mut report = TypeCheckReport {
            engine: ENGINE.into(),
            files: 0,
            errors: 0,
            warnings: 0,
            diagnostics: self.configuration_diagnostics(),
        };
        for path in self
            .sources
            .files
            .keys()
            .filter(|path| is_authored_script(path) && !is_declaration(path))
        {
            if !self.contains(path) {
                continue;
            }
            report.files += 1;
            report
                .diagnostics
                .extend(self.diagnostics(path)?.into_iter().map(|diagnostic| {
                    TypeCheckDiagnostic {
                        path: Some(path.clone()),
                        diagnostic,
                    }
                }));
        }
        report.diagnostics.sort_by(|a, b| {
            a.path
                .cmp(&b.path)
                .then(a.diagnostic.range.start.cmp(&b.diagnostic.range.start))
                .then(a.diagnostic.message.cmp(&b.diagnostic.message))
        });
        report
            .diagnostics
            .dedup_by(|a, b| a.path == b.path && a.diagnostic == b.diagnostic);
        let count = |severity| {
            report
                .diagnostics
                .iter()
                .filter(|found| found.diagnostic.severity == Some(severity))
                .count()
        };
        report.errors = count(lsp_types::DiagnosticSeverity::ERROR);
        report.warnings = count(lsp_types::DiagnosticSeverity::WARNING);
        Ok(report)
    }
}

impl Part {
    fn new(definition: Definition, sources: &Sources) -> Self {
        let modules = definition
            .pack
            .as_deref()
            .map(|pack| crate::acquisition::manifest_modules(sources, pack))
            .unwrap_or_default()
            .into_iter()
            .map(|(name, _)| name)
            .collect();
        Self {
            definition,
            modules,
            checker: OnceCell::new(),
            previous: RefCell::new(None),
        }
    }

    /// Say why a module of Salp or the game is missing. `None` if type
    /// acquisition already reported that its download failed.
    fn explain(&self, mut diagnostic: lsp_types::Diagnostic) -> Option<lsp_types::Diagnostic> {
        let missing = matches!(
            &diagnostic.code,
            Some(lsp_types::NumberOrString::Number(code)) if MISSING_MODULE.contains(code)
        );
        let name = diagnostic.message.split('\'').nth(1).unwrap_or_default();
        if !missing || !(name == BUILD_MODULE || is_game_module(name)) {
            return Some(diagnostic);
        }
        if self.modules.contains(name) {
            return None;
        }
        diagnostic.message = match &self.definition.pack {
            _ if name == BUILD_MODULE => {
                format!("Only generators and extension hooks can import `{name}`.")
            }
            Some(pack) => {
                let manifest = if pack.is_empty() {
                    "manifest.json".to_owned()
                } else {
                    format!("{pack}/manifest.json")
                };
                format!("`{name}` is not in the `dependencies` of {manifest}.")
            }
            None => format!(
                "`{name}` exists only in the game. Only scripts of a behavior pack can import it."
            ),
        };
        Some(diagnostic)
    }
}

/// Whether the change can affect which projects there are and their configs.
fn selects_projects(before: &Sources, after: &Sources) -> bool {
    // A config can extend JSON of any name.
    let configs = OnceCell::new();
    let configures = |path: &str| {
        configs
            .get_or_init(|| crate::configuration_paths(before))
            .contains(path)
    };
    before.config != after.config
        || before.files.len() != after.files.len()
        || before
            .files
            .iter()
            .zip(&after.files)
            .any(|((path, old), (next, new))| {
                path != next
                    || (old != new
                        && !is_authored_script(path)
                        && (!plain_json(path) || configures(path)))
            })
}

/// JSON that is only data for scripts.
fn plain_json(path: &str) -> bool {
    path.ends_with(".json") && !crate::sources::affects_input_selection(path)
}

/// Add the locations or edits of `other` to the same answer of another program.
fn merge(result: &mut Value, other: Value) {
    match (result, other) {
        (result @ Value::Null, other) => *result = other,
        (Value::Array(known), Value::Array(more)) => {
            for item in more {
                // Edits of one file are grouped.
                let uri = item.pointer("/textDocument/uri").cloned();
                let group = known.iter().position(|known| {
                    uri.is_some() && known.pointer("/textDocument/uri") == uri.as_ref()
                });
                if let Some(index) = group {
                    merge(&mut known[index], item);
                } else if !known.contains(&item) {
                    known.push(item);
                }
            }
        }
        (Value::Object(known), Value::Object(more)) => {
            for (key, value) in more {
                match known.get_mut(&key) {
                    Some(known) => merge(known, value),
                    None => {
                        known.insert(key, value);
                    }
                }
            }
        }
        _ => {}
    }
}
