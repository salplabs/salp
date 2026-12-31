//! Script computations shared by the editor, background diagnostics, and lint.
use crate::{Analysis, Language};
use lsp_types::{Diagnostic, DiagnosticSeverity};
use salp_revision::Revision;
use salp_typescript::{Sources, TypeScriptProject};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};
#[cfg(not(target_arch = "wasm32"))]
mod worker;

/// Recovery is scoped to one immutable input snapshot. Discard a panicking
/// program before serving any further work, including the retry.
#[derive(Default)]
struct CachedProject {
    sources: Arc<Sources>,
    project: Option<Result<TypeScriptProject, String>>,
    #[cfg(test)]
    builds: usize,
    crashes: u8,
    skipped: BTreeSet<String>,
}

impl CachedProject {
    fn ask<T>(
        &mut self,
        sources: &Arc<Sources>,
        file: Option<&str>,
        run: impl Fn(&TypeScriptProject) -> Result<T, String>,
    ) -> Result<T, String> {
        const MAX_CRASHES: u8 = 3;
        let changed = !Arc::ptr_eq(&self.sources, sources);
        if changed {
            self.sources = Arc::clone(sources);
            self.crashes = 0;
            self.skipped.clear();
        }
        if file.is_some_and(|path| self.skipped.contains(path)) {
            return Err("TypeScript analysis failed before for this file".into());
        }
        for attempt in 0..2 {
            if self.crashes >= MAX_CRASHES {
                return Err("TypeScript analysis paused until the next input change".into());
            }
            // Construction, incremental updates and language service calls
            // all enter the checker. Never use a project after unwinding.
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                if self.project.is_none()
                    || (changed
                        && !self.project.as_mut().is_some_and(|project| {
                            project.as_mut().is_ok_and(|project| {
                                project.try_update_sources(Arc::clone(sources))
                            })
                        }))
                {
                    let next = TypeScriptProject::from_shared(Arc::clone(sources))
                        .map_err(|e| e.to_string());
                    if let (Ok(next), Some(Ok(previous))) = (&next, &self.project) {
                        next.inherit_auto_imports(previous);
                    }
                    #[cfg(test)]
                    {
                        self.builds += 1;
                    }
                    self.project = Some(next);
                }
                match self.project.as_ref().expect("installed project") {
                    Ok(project) => run(project),
                    Err(message) => Err(message.clone()),
                }
            }));
            match result {
                Ok(value) => return value,
                Err(_) => {
                    self.project = None;
                    self.crashes += 1;
                    if attempt != 0 {
                        if let Some(path) = file {
                            self.skipped.insert(path.to_owned());
                        }
                    }
                }
            }
        }
        Err("TypeScript analysis failed for this input".into())
    }
}

#[derive(Clone, Default)]
pub(crate) struct ScriptCache {
    #[cfg(target_arch = "wasm32")]
    project: Arc<Mutex<CachedProject>>,
    #[cfg(not(target_arch = "wasm32"))]
    worker: Arc<std::sync::OnceLock<Result<worker::Worker<CachedProject>, String>>>,
    inputs: Arc<Mutex<Option<CapturedInputs>>>,
}

struct CapturedDocument {
    uri: String,
    path: Option<String>,
    /// During a rename both disk spellings can exist. The editor's URI
    /// already names the bound input, so it cannot also name a second file.
    shadowed: Option<String>,
    active: bool,
    version: i32,
    text: Revision,
}

type OpenDocuments = Arc<[CapturedDocument]>;

struct CapturedInputs {
    root: ScriptRoot,
    project_revision: u64,
    documents: OpenDocuments,
    selection: salp_typescript::InputSelection,
    config_paths: Arc<BTreeSet<String>>,
    has_scripts: bool,
    /// The project journal position `selection` reflects.
    journal: Option<crate::project::JournalCursor>,
}

#[derive(Clone, PartialEq, Eq)]
struct ScriptRoot {
    uri: String,
    fold_case: bool,
}

impl ScriptCache {
    fn capture(&self, analysis: &Analysis, root: &ScriptRoot) -> Option<ScriptSnapshot> {
        let mut captured = self
            .inputs
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match captured.as_mut().filter(|previous| &previous.root == root) {
            Some(previous) => previous.refresh(analysis),
            None => *captured = Some(CapturedInputs::build(analysis, root)),
        }
        let captured = captured.as_ref().expect("captured above");
        captured.has_scripts.then(|| ScriptSnapshot {
            sources: Arc::clone(captured.selection.sources()),
            config_paths: Arc::clone(&captured.config_paths),
            documents: Arc::clone(&captured.documents),
            root: root.clone(),
            cache: self.clone(),
        })
    }
}

impl CapturedInputs {
    fn build(analysis: &Analysis, root: &ScriptRoot) -> Self {
        // Project members are ordered, so collect builds the map in linear time.
        let mut candidates = analysis
            .project
            .iter()
            .flat_map(|project| {
                project.files().filter_map(|(path, _)| {
                    if !relevant(path) {
                        return None;
                    }
                    Some((path.to_owned(), project.shared_revision(path)?))
                })
            })
            .collect::<BTreeMap<_, _>>();
        let documents = open_documents(analysis, root);
        for (path, text) in open_sources(&documents) {
            if let Some(text) = text {
                candidates.insert(path.to_owned(), text.clone());
            } else {
                candidates.remove(path);
            }
        }
        let selection = salp_typescript::InputSelection::new(candidates);
        let sources = selection.sources();
        let config_paths = Arc::new(salp_typescript::configuration_paths(sources));
        Self {
            root: root.clone(),
            project_revision: analysis.project_revision,
            documents,
            has_scripts: has_scripts(sources),
            selection,
            config_paths,
            journal: analysis
                .project
                .as_ref()
                .map(crate::project::Project::journal_cursor),
        }
    }

    /// Bring the capture up to date in place. Only files whose source changed
    /// are touched, and inputs are re-selected only when such a file can
    /// change the selection, so a keystroke in data JSON costs a lookup.
    fn refresh(&mut self, analysis: &Analysis) {
        let documents_changed = self.documents.len() != analysis.documents.len()
            || !self.documents.iter().zip(&analysis.documents).all(
                |(previous, (uri, document))| {
                    &previous.uri == uri
                        && previous.version == document.version
                        && previous.text.same(&document.text)
                },
            );
        if self.project_revision == analysis.project_revision && !documents_changed {
            return;
        }
        let documents = open_documents(analysis, &self.root);
        let open = open_sources(&documents);
        let mut rediscover = false;
        let project = analysis.project.as_ref();
        let replay = project
            .zip(self.journal)
            .and_then(|(project, cursor)| Some((project, project.journal_since(cursor)?)));
        if let Some((project, written)) = replay {
            // Only paths written since the last capture can differ from it,
            // so a keystroke costs its own path, not a walk over every file.
            // Open buffers are reconciled below.
            let mut written = written
                .iter()
                .map(String::as_str)
                .filter(|path| relevant(path) && !open.contains_key(*path))
                .collect::<Vec<_>>();
            written.sort_unstable();
            written.dedup();
            self.journal = Some(project.journal_cursor());
            for path in written {
                // Only members are candidates, as in `build`.
                let saved = project
                    .file(path)
                    .and_then(|_| project.shared_revision(path));
                rediscover |= self.selection.update(path, saved, &self.config_paths);
            }
        } else if self.project_revision != analysis.project_revision {
            // A different project or a trimmed journal can change any path.
            // Rebuild from the complete capture, including open documents.
            let next = Self::build(analysis, &self.root);
            self.selection.replace(next.selection);
            self.has_scripts = next.has_scripts;
            self.config_paths = next.config_paths;
            self.documents = next.documents;
            self.project_revision = next.project_revision;
            self.journal = next.journal;
            return;
        }
        for (path, text) in &open {
            rediscover |= self
                .selection
                .update(path, text.cloned(), &self.config_paths);
        }
        // A closed buffer falls back to its saved source.
        for path in self
            .documents
            .iter()
            .flat_map(|doc| doc.path.iter().chain(&doc.shadowed).map(String::as_str))
        {
            if !open.contains_key(path) {
                let saved = project
                    .filter(|project| project.file(path).is_some())
                    .and_then(|project| project.shared_revision(path));
                rediscover |= self.selection.update(path, saved, &self.config_paths);
            }
        }
        self.project_revision = analysis.project_revision;
        self.documents = documents;
        if rediscover {
            let sources = self.selection.sources();
            self.has_scripts = has_scripts(sources);
            self.config_paths = Arc::new(salp_typescript::configuration_paths(sources));
        }
    }
}

/// A live editor wins over a disk spelling shadowed by another editor.
fn open_sources(documents: &[CapturedDocument]) -> BTreeMap<&str, Option<&Revision>> {
    let mut open: BTreeMap<&str, Option<&Revision>> = BTreeMap::new();
    for document in documents {
        if let Some(path) = document.shadowed.as_deref() {
            open.entry(path).or_insert(None);
        }
        if let Some(path) = document.path.as_deref().filter(|_| document.active) {
            open.insert(path, Some(&document.text));
        }
    }
    open
}

fn open_documents(analysis: &Analysis, root: &ScriptRoot) -> OpenDocuments {
    // Two URIs can decode to the same path even on a case-sensitive
    // host. Compare text only for collisions, once per capture.
    let mut selected = BTreeMap::new();
    let mut documents: Vec<_> = analysis
        .documents
        .iter()
        .map(|(uri, document)| {
            let raw = crate::workspace::relative_path_in(&root.uri, uri, root.fold_case);
            let input = analysis.project_document_revision(uri);
            let path = input
                .map(|(path, _)| path.to_owned())
                .or_else(|| raw.clone())
                .filter(|path| relevant(path));
            if let Some(path) = &path {
                let text = input.map_or(&document.text, |(_, text)| text);
                selected
                    .entry(path.clone())
                    .and_modify(|value| *value = Some(text))
                    .or_insert(None);
            }
            let shadowed =
                raw.filter(|raw| root.fold_case && path.as_ref().is_some_and(|path| path != raw));
            CapturedDocument {
                uri: uri.clone(),
                shadowed,
                path,
                active: true,
                version: document.version,
                text: document.text.clone(),
            }
        })
        .collect();
    for document in &mut documents {
        if let Some(Some(text)) = document.path.as_ref().and_then(|path| selected.get(path)) {
            document.active = *text == &document.text;
        }
    }
    documents.into()
}

/// What a file that could not be checked reports: the error on the one file
/// that shows it, and `None` on the others.
fn tsrs_error_for_path(
    path: &str,
    config_target: Option<&str>,
    message: &str,
) -> Option<Vec<Diagnostic>> {
    (config_target == Some(path)).then(|| {
        vec![Diagnostic {
            severity: Some(DiagnosticSeverity::ERROR),
            source: Some("tsrs".into()),
            message: message.to_owned(),
            ..Default::default()
        }]
    })
}

fn map_batch_outcomes(
    paths: &[String],
    outcomes: Vec<Result<Vec<Diagnostic>, String>>,
    config_by_path: &BTreeMap<String, Vec<Diagnostic>>,
    config_target: Option<&str>,
) -> Vec<Option<Vec<Diagnostic>>> {
    paths
        .iter()
        .zip(outcomes)
        .map(|(path, outcome)| match outcome {
            Ok(mut diagnostics) => {
                if let Some(config) = config_by_path.get(path) {
                    diagnostics.extend(config.iter().cloned());
                }
                Some(diagnostics)
            }
            Err(message) => tsrs_error_for_path(path, config_target, &message),
        })
        .collect()
}

fn file_diagnostics(project: &TypeScriptProject, path: &str) -> Result<Vec<Diagnostic>, String> {
    if salp_typescript::is_script(path) && project.contains(path) {
        project.diagnostics(path).map_err(|error| error.to_string())
    } else {
        Ok(Vec::new())
    }
}

fn has_scripts(sources: &Sources) -> bool {
    sources
        .files
        .keys()
        .any(|path| salp_typescript::is_script(path))
}
#[derive(Clone)]
pub(crate) struct ScriptSnapshot {
    documents: OpenDocuments,
    sources: Arc<Sources>,
    config_paths: Arc<BTreeSet<String>>,
    root: ScriptRoot,
    cache: ScriptCache,
}

impl ScriptSnapshot {
    /// Incoming locations use the bound input. Outgoing locations use the
    /// editor whose text supplied it, in the same order as capture.
    fn relative_path(&self, uri: &str) -> Option<String> {
        if let Some(doc) = self.documents.iter().find(|doc| doc.uri == uri) {
            // Diagnostics and edits use offsets from the selected input.
            // They cannot be applied to another editor's different text.
            if !doc.active {
                return None;
            }
            if doc.path.is_some() {
                return doc.path.clone();
            }
        }
        crate::workspace::relative_path_in(&self.root.uri, uri, self.root.fold_case)
    }

    fn editor_uri(&self, path: &str) -> Option<&str> {
        self.documents
            .iter()
            .rev()
            .find(|doc| doc.path.as_deref() == Some(path) && doc.active)
            .map(|doc| doc.uri.as_str())
    }

    /// Whether the checker gets the file at `path`: a script, compiler
    /// configuration, or JSON that one of those names.
    pub(crate) fn reads(&self, path: &str) -> bool {
        self.sources.files.contains_key(path)
    }

    fn is_relevant_script_path(&self, path: &str) -> bool {
        salp_typescript::is_script(path)
            || path == "manifest.json"
            || path.ends_with("/manifest.json")
            || self.config_paths.contains(path)
    }

    pub(crate) fn is_relevant_path(&self, uri: &str) -> bool {
        let path = script_path(self, uri);
        self.is_relevant_script_path(&path)
    }

    /// The findings of one file, or `None` when it could not be checked.
    pub(crate) fn findings(&self, uri: &str, source: &str) -> Option<Vec<crate::Finding>> {
        self.findings_with_cancel(uri, source, None, false)
    }

    pub(crate) fn findings_cancellable(
        &self,
        uri: &str,
        source: &str,
        cancelled: Arc<std::sync::atomic::AtomicBool>,
        background: bool,
    ) -> Option<Vec<crate::Finding>> {
        self.findings_with_cancel(uri, source, Some(cancelled), background)
    }

    /// One worker round trip per sweep, with a foreground turn between
    /// files. Configuration findings belong to this capture alone.
    pub(crate) fn findings_batch(
        &self,
        files: &[(&str, &str)],
        cancelled: Option<Arc<std::sync::atomic::AtomicBool>>,
        abort: Option<Arc<std::sync::atomic::AtomicBool>>,
    ) -> Option<Vec<Option<Vec<crate::Finding>>>> {
        self.check_batch(files, cancelled, abort, file_diagnostics)
    }

    fn check_batch(
        &self,
        files: &[(&str, &str)],
        cancelled: Option<Arc<std::sync::atomic::AtomicBool>>,
        abort: Option<Arc<std::sync::atomic::AtomicBool>>,
        check: impl Fn(&TypeScriptProject, &str) -> Result<Vec<Diagnostic>, String> + Send + 'static,
    ) -> Option<Vec<Option<Vec<crate::Finding>>>> {
        let stopped = move || {
            [&cancelled, &abort]
                .into_iter()
                .flatten()
                .any(|flag| flag.load(std::sync::atomic::Ordering::Acquire))
        };
        if stopped() {
            return None;
        }
        if files.is_empty() {
            return Some(Vec::new());
        }
        let paths = files
            .iter()
            .map(|(uri, _)| script_path(self, uri))
            .collect::<Vec<_>>();
        let sources = Arc::clone(&self.sources);
        let stop = stopped.clone();
        let result = self.on_owner(true, move |cached, foreground| {
            let mut config = None;
            let mut outcomes = Vec::with_capacity(paths.len());
            for path in &paths {
                if !outcomes.is_empty() {
                    foreground(cached);
                    // A request advanced the checker while we yielded. Do
                    // not reinstall an older program or publish a mixed batch.
                    if !Arc::ptr_eq(&cached.sources, &sources) {
                        return None;
                    }
                }
                if stop() {
                    return None;
                }
                let result = cached.ask(&sources, Some(path), |project| {
                    let setup = config
                        .is_none()
                        .then(|| project.configuration_diagnostics());
                    Ok((check(project, path), setup))
                });
                outcomes.push(match result {
                    Ok((outcome, setup)) => {
                        if let Some(setup) = setup {
                            let mut by_path = BTreeMap::<String, Vec<Diagnostic>>::new();
                            for finding in setup {
                                if let Some(path) = finding.path {
                                    by_path.entry(path).or_default().push(finding.diagnostic);
                                }
                            }
                            config = Some(by_path);
                        }
                        outcome
                    }
                    Err(message) => Err(message),
                });
                #[cfg(feature = "script-benchmark")]
                crate::SCRIPT_FILES_CHECKED.fetch_add(1, std::sync::atomic::Ordering::Release);
            }
            let target = outcomes
                .iter()
                .any(Result::is_err)
                .then(|| salp_typescript::configuration_diagnostic_path(&sources))
                .flatten();
            Some(map_batch_outcomes(
                &paths,
                outcomes,
                &config.unwrap_or_default(),
                target.as_deref(),
            ))
        });
        if stopped() {
            return None;
        }
        let diagnostics = match result {
            Ok(diagnostics) => diagnostics?,
            Err(message) => {
                let target = salp_typescript::configuration_diagnostic_path(&self.sources);
                files
                    .iter()
                    .map(|(uri, _)| {
                        tsrs_error_for_path(&script_path(self, uri), target.as_deref(), &message)
                    })
                    .collect()
            }
        };
        let findings = files
            .iter()
            .zip(diagnostics)
            .map(|((_, source), found)| {
                found.map(|mut diagnostics| {
                    self.rewrite_related_uris(&mut diagnostics);
                    self.diagnostics_to_findings(source, diagnostics)
                })
            })
            .collect();
        (!stopped()).then_some(findings)
    }

    fn findings_with_cancel(
        &self,
        uri: &str,
        source: &str,
        cancelled: Option<Arc<std::sync::atomic::AtomicBool>>,
        background: bool,
    ) -> Option<Vec<crate::Finding>> {
        let diagnostics = self.diagnostics_with_cancel(uri, cancelled, background)?;
        Some(self.diagnostics_to_findings(source, diagnostics))
    }

    fn diagnostics_to_findings(
        &self,
        source: &str,
        diagnostics: Vec<Diagnostic>,
    ) -> Vec<crate::Finding> {
        if diagnostics.is_empty() {
            return Vec::new();
        }
        let lines = crate::LineIndex::new(source);
        diagnostics
            .into_iter()
            .map(|diagnostic| {
                let cache_related = diagnostic
                    .related_information
                    .as_ref()
                    .is_some_and(|items| items.len() > 1);
                let mut related_indices = std::collections::HashMap::new();
                let code = diagnostic.code.map(|code| match code {
                    lsp_types::NumberOrString::Number(code) => code.to_string().into(),
                    lsp_types::NumberOrString::String(code) => code.into(),
                });
                crate::Finding {
                    range: lines.offset(source.len(), diagnostic.range.start)
                        ..lines.offset(source.len(), diagnostic.range.end),
                    severity: match diagnostic.severity {
                        Some(DiagnosticSeverity::WARNING) => crate::Severity::Warning,
                        Some(DiagnosticSeverity::INFORMATION) => crate::Severity::Info,
                        Some(DiagnosticSeverity::HINT) => crate::Severity::Hint,
                        _ => crate::Severity::Error,
                    },
                    message: diagnostic.message,
                    code,
                    source: diagnostic.source.map(Into::into),
                    related: diagnostic
                        .related_information
                        .as_ref()
                        .into_iter()
                        .flatten()
                        .filter_map(|related| {
                            let path = script_path(self, related.location.uri.as_str());
                            let source = self.sources.files.get(&path)?.clone();
                            let range = if cache_related && source.len() >= 8192 {
                                let lines = related_indices
                                    .entry(path)
                                    .or_insert_with(|| crate::LineIndex::new(&source));
                                lines.offset(source.len(), related.location.range.start)
                                    ..lines.offset(source.len(), related.location.range.end)
                            } else {
                                let lines = crate::LineIndex::new(&source);
                                lines.offset(source.len(), related.location.range.start)
                                    ..lines.offset(source.len(), related.location.range.end)
                            };
                            Some(crate::FindingRelated {
                                uri: related.location.uri.to_string(),
                                range,
                                source,
                                message: related.message.clone(),
                            })
                        })
                        .collect(),
                    help: diagnostic
                        .related_information
                        .filter(|information| !information.is_empty())
                        .map(|information| {
                            information
                                .into_iter()
                                .map(|item| {
                                    format!(
                                        "{} ({}:{}:{})",
                                        item.message,
                                        item.location.uri.as_str(),
                                        item.location.range.start.line + 1,
                                        item.location.range.start.character + 1
                                    )
                                })
                                .collect::<Vec<_>>()
                                .join("\n")
                                .into()
                        }),
                    ..Default::default()
                }
            })
            .collect()
    }

    fn on_owner<T: Send + 'static>(
        &self,
        background: bool,
        run: impl FnOnce(&mut CachedProject, &dyn Fn(&mut CachedProject)) -> T + Send + 'static,
    ) -> Result<T, String> {
        #[cfg(not(target_arch = "wasm32"))]
        {
            let worker = self
                .cache
                .worker
                .get_or_init(worker::Worker::new)
                .as_ref()
                .map_err(Clone::clone)?;
            let foreground = worker.foreground();
            worker.run(background, move |cached| run(cached, &foreground))
        }
        #[cfg(target_arch = "wasm32")]
        {
            let _ = background;
            let mut cached = self.cache.project.lock().unwrap_or_else(|e| e.into_inner());
            Ok(run(&mut cached, &|_| {}))
        }
    }

    fn with_project<T: Send + 'static>(
        &self,
        run: impl Fn(&TypeScriptProject) -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        let sources = Arc::clone(&self.sources);
        self.on_owner(false, move |cached, _| cached.ask(&sources, None, run))?
    }

    fn rewrite_related_uris(&self, diagnostics: &mut [Diagnostic]) {
        for diagnostic in diagnostics {
            if let Some(related) = &mut diagnostic.related_information {
                for info in related {
                    if let Ok(uri) = map_uri(info.location.uri.as_str(), self, false).parse() {
                        info.location.uri = uri;
                    }
                }
            }
        }
    }

    fn diagnostics_with_cancel(
        &self,
        uri: &str,
        cancelled: Option<Arc<std::sync::atomic::AtomicBool>>,
        background: bool,
    ) -> Option<Vec<Diagnostic>> {
        let path = script_path(self, uri);
        // Other JSON (entities, items, ...) never owns TypeScript findings. Answer
        // before the worker so pack diagnostics never wait behind the checker.
        if !self.is_relevant_script_path(&path) {
            return Some(Vec::new());
        }
        let sources = Arc::clone(&self.sources);
        let result = self
            .on_owner(background, move |cached, _| {
                if cancelled
                    .as_ref()
                    .is_some_and(|flag| flag.load(std::sync::atomic::Ordering::Acquire))
                {
                    return Err("TypeScript analysis cancelled".into());
                }
                cached.ask(&sources, Some(&path), |project| {
                    let mut diagnostics = file_diagnostics(project, &path)?;
                    // Every configuration finding has a path: unlocated ones fall back to
                    // `configuration_diagnostic_path`, and setup findings name their manifest.
                    diagnostics.extend(
                        project
                            .configuration_diagnostics()
                            .into_iter()
                            .filter(|finding| finding.path.as_deref() == Some(path.as_str()))
                            .map(|finding| finding.diagnostic),
                    );
                    Ok(diagnostics)
                })
            })
            .and_then(|result| result);
        match result {
            Ok(mut diagnostics) => {
                self.rewrite_related_uris(&mut diagnostics);
                Some(diagnostics)
            }
            Err(message) => tsrs_error_for_path(
                &script_path(self, uri),
                salp_typescript::configuration_diagnostic_path(&self.sources).as_deref(),
                &message,
            ),
        }
    }
    fn request(&self, method: &str, params: &Value, uri: &str) -> Result<Value, String> {
        let mut params = params.clone();
        if method == "completionItem/resolve" {
            params["data"] = params
                .pointer("/data/original")
                .cloned()
                .unwrap_or(Value::Null);
        }
        map_uris(&mut params, &|uri| map_uri(uri, self, true));
        let path = script_path(self, uri);
        // An inactive editor with different text has no script path.
        if path.is_empty() {
            return Ok(Value::Null);
        }
        let owned_method = method.to_owned();
        let mut result = self.with_project(move |project| {
            if owned_method != "completionItem/resolve" && !project.contains(&path) {
                return Ok(Value::Null);
            }
            project
                .request(&owned_method, &params)
                .map_err(|e| e.to_string())
        })?;
        // The requesting editor wins for edits to its own input, even
        // when a second URI has the same text.
        let requested = map_uri(uri, self, true);
        map_uris(&mut result, &|target| {
            if target == requested {
                uri.to_owned()
            } else {
                map_uri(target, self, false)
            }
        });
        if method == "textDocument/completion" {
            let items = if result.is_array() {
                result.as_array_mut()
            } else {
                result.get_mut("items").and_then(Value::as_array_mut)
            };
            if let Some(items) = items {
                for item in items {
                    // Moved, as `json!` would copy it.
                    let original = item.get_mut("data").map_or(Value::Null, Value::take);
                    let mut data = json!({"$salpTypescript": uri});
                    data["original"] = original;
                    item["data"] = data;
                }
            }
        }
        Ok(result)
    }
}

impl Analysis {
    pub(crate) fn script_snapshot(&self, uri: Option<&str>) -> Option<ScriptSnapshot> {
        let uri = uri.or_else(|| {
            self.documents
                .values()
                .find(|document| document.language == Language::Script)
                .map(|document| document.uri.as_str())
        });
        let root_uri = self
            .project
            .as_ref()
            .map(|p| p.root_uri().to_owned())
            .or_else(|| {
                uri.and_then(|uri| uri.rsplit_once('/').map(|(parent, _)| parent.to_owned()))
            })?;
        let root = ScriptRoot {
            uri: root_uri,
            fold_case: self
                .project
                .as_ref()
                .is_some_and(|project| project.fold_case),
        };
        self.scripts.capture(self, &root)
    }
    /// Standard LSP feature values from the script engine; other languages keep
    /// their existing analysis implementations.
    pub fn typescript_request(
        &self,
        method: &str,
        params: &Value,
    ) -> Option<Result<Value, String>> {
        if !matches!(
            method,
            "textDocument/completion"
                | "completionItem/resolve"
                | "textDocument/hover"
                | "textDocument/definition"
                | "textDocument/references"
                | "textDocument/prepareRename"
                | "textDocument/rename"
                | "textDocument/signatureHelp"
                | "textDocument/documentSymbol"
                | "textDocument/foldingRange"
        ) {
            return None;
        }
        let uri = params
            .pointer("/textDocument/uri")
            .or_else(|| params.pointer("/data/$salpTypescript"))?
            .as_str()?;
        let document = self.document(uri)?;
        if document.language != Language::Script {
            return None;
        }
        // Inside a command string, Salp's own mcfunction features answer.
        if let Some(position) = params.get("position") {
            let position = lsp_types::Position {
                line: position.get("line")?.as_u64()? as u32,
                character: position.get("character")?.as_u64()? as u32,
            };
            let snapshot = document.effective_snapshot();
            let offset = snapshot.position_to_offset(&document.text, position);
            if snapshot
                .embedded_mcfunction()
                .iter()
                .any(|entry| entry.embedded.contains_host_offset(offset))
            {
                return None;
            }
            // Analysis explains and completes `salp-ignore` comments itself.
            let own = match method {
                "textDocument/hover" => {
                    crate::ignore_hover::ignore_hover(self, document, position).is_some()
                }
                "textDocument/completion" => {
                    crate::ignore_completion::completes_ignore(document, position)
                }
                _ => false,
            };
            if own {
                return None;
            }
        }
        Some(
            self.script_snapshot(Some(uri))?
                .request(method, params, uri),
        )
    }
    /// Script inputs for asynchronous host acquisition, including open buffers.
    pub fn typescript_sources(&self) -> Option<Arc<crate::ScriptSources>> {
        self.script_snapshot(None).map(|snapshot| snapshot.sources)
    }

    /// The project's current `config.json` text, which is no script input itself.
    pub fn project_config_source(&self) -> Option<Arc<str>> {
        self.project.as_ref()?.config_source()
    }

    /// Source for a read-only declaration in the script engine's virtual filesystem.
    pub fn typescript_source(&self, path: &str) -> Option<String> {
        let path = salp_fs::layout::types_path(path)?;
        let path = if let Some(lib) = path.strip_prefix("libs/") {
            format!("bundled:///libs/{lib}")
        } else {
            format!("/{path}")
        };
        self.script_snapshot(None)?
            .with_project(move |project| Ok(project.source(&path)))
            .ok()
            .flatten()
    }
}

fn relevant(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    // The acquisition record lives in the types mount but is an input: without
    // it, declarations installed earlier are never replaced.
    if path == salp_typescript::ACQUIRED_SOURCES_PATH {
        return true;
    }
    salp_fs::layout::types_path(path).is_none()
        && (salp_typescript::is_script(path) || name.ends_with(".json") || name.ends_with(".jsonc"))
}

fn map_uri(uri: &str, snapshot: &ScriptSnapshot, incoming: bool) -> String {
    if incoming {
        snapshot
            .relative_path(uri)
            .map(|path| {
                if let Some(virtual_path) = salp_fs::layout::types_path(&path) {
                    if let Some(lib) = virtual_path.strip_prefix("libs/") {
                        format!("bundled:///libs/{lib}")
                    } else {
                        crate::join_workspace_uri("file:///", virtual_path)
                    }
                } else {
                    crate::join_workspace_uri("file:///", &path)
                }
            })
            .unwrap_or_else(|| uri.to_owned())
    } else if let Some(path) = uri.strip_prefix("bundled:///libs/") {
        crate::join_workspace_uri(
            &snapshot.root.uri,
            &format!("{}/libs/{path}", salp_fs::layout::TYPES_DIR),
        )
    } else if let Some(path) = uri
        .strip_prefix("file:///")
        .and_then(|_| crate::relative_path_from_workspace_uri("file:///", uri))
    {
        if path.split('/').any(|component| component == "node_modules") {
            crate::join_workspace_uri(
                &snapshot.root.uri,
                &format!("{}/{path}", salp_fs::layout::TYPES_DIR),
            )
        } else {
            snapshot
                .editor_uri(&path)
                .map(str::to_owned)
                .unwrap_or_else(|| crate::join_workspace_uri(&snapshot.root.uri, &path))
        }
    } else {
        uri.to_owned()
    }
}
fn map_uris(value: &mut Value, map: &impl Fn(&str) -> String) {
    match value {
        Value::Array(values) => values.iter_mut().for_each(|value| map_uris(value, map)),
        Value::Object(object) => {
            for (key, value) in object {
                match key.as_str() {
                    // LSP data is opaque round-trip state. Completion resolve
                    // needs the compiler's original paths, not workspace URIs.
                    "data" => {}
                    "uri" | "targetUri" | "oldUri" | "newUri" | "documentUri" => {
                        if let Value::String(uri) = value {
                            if transport_uri(uri) {
                                *uri = map(uri);
                            }
                        }
                    }
                    "changes" => {
                        if let Value::Object(changes) = value {
                            let fields = std::mem::take(changes);
                            for (uri, mut edits) in fields {
                                map_uris(&mut edits, map);
                                let uri = if transport_uri(&uri) { map(&uri) } else { uri };
                                changes.insert(uri, edits);
                            }
                        } else {
                            map_uris(value, map);
                        }
                    }
                    _ => map_uris(value, map),
                }
            }
        }
        _ => {}
    }
}

fn transport_uri(value: &str) -> bool {
    value.starts_with("file://") || value.starts_with("bundled:///")
}

fn script_path(snapshot: &ScriptSnapshot, uri: &str) -> String {
    let path = snapshot.relative_path(uri).unwrap_or_default();
    match salp_fs::layout::types_path(&path) {
        Some(virtual_path) => match virtual_path.strip_prefix("libs/") {
            Some(lib) => format!("bundled:///libs/{lib}"),
            None => virtual_path.to_owned(),
        },
        None => path,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{WorkspaceFileEntry, WorkspaceSnapshot};

    fn test_root() -> ScriptRoot {
        ScriptRoot {
            uri: "file:///my%20project".into(),
            fold_case: false,
        }
    }

    fn diagnostics(analysis: &Analysis, uri: &str) -> Vec<lsp_types::Diagnostic> {
        let (_, file) = analysis.findings_at(uri, None).unwrap();
        crate::findings_to_lsp(&file.source, &file.findings)
    }

    #[test]
    fn script_captures_reuse_payloads_and_keep_prior_inputs_immutable() {
        let mut analysis = project();
        let before = analysis.typescript_sources().unwrap();
        assert!(Arc::ptr_eq(
            &before,
            &analysis.typescript_sources().unwrap()
        ));
        let helper = "BP/scripts/helper.ts";
        let declaration = "node_modules/@minecraft/server/index.d.ts";
        let uri = "file:///my%20project/BP/scripts/helper.ts";
        let edited = "export const count = 'unsaved';";
        analysis.open_document(uri.into(), "typescript".into(), 1, edited.into(), true);
        let during = analysis.typescript_sources().unwrap();
        assert_eq!(during.files[helper].as_ref(), edited);
        assert_eq!(before.files[helper].as_ref(), "export const count = 3;");
        assert!(before.files[declaration].same(&during.files[declaration]));
        assert!(!before.files[helper].same(&during.files[helper]));
        analysis.commit_project_now();
        assert!(Arc::ptr_eq(
            &during,
            &analysis.typescript_sources().unwrap()
        ));
        analysis.close_document(uri).unwrap();
        let closed = analysis.typescript_sources().unwrap();
        assert_eq!(closed.files[helper].as_ref(), before.files[helper].as_ref());
        assert_eq!(during.files[helper].as_ref(), edited);
        analysis.apply_workspace_file_change(helper, None, None);
        assert!(!analysis
            .typescript_sources()
            .unwrap()
            .files
            .contains_key(helper));
        assert!(before.files.contains_key(helper));
    }

    #[test]
    fn script_capture_keeps_the_editors_split_revision() {
        let mut analysis = project();
        let uri = "file:///my%20project/BP/scripts/helper.ts";
        let path = "BP/scripts/helper.ts";
        analysis.open_document(
            uri.into(),
            "typescript".into(),
            1,
            format!("// {}", "x".repeat(8192)),
            true,
        );
        let before = analysis.typescript_sources().unwrap();
        let change = analysis
            .prepare_document_change(
                uri,
                2,
                vec![crate::DocumentContentChange {
                    range: Some(((0, 128), (0, 129))),
                    text: "λ".into(),
                }],
            )
            .unwrap();
        assert!(analysis.apply_document_change(change, true));
        let after = analysis.typescript_sources().unwrap();
        assert!(after.files[path].same(&analysis.documents[uri].text));
        assert!(!before.files[path].same(&after.files[path]));
        assert_eq!(
            before.files[path].read(128..129, str::to_owned).as_deref(),
            Some("x")
        );
    }

    #[test]
    fn incremental_capture_matches_fresh_selection_across_project_changes() {
        let mut analysis = project();
        let root = test_root();
        let data = "BP/data.json";
        let declaration = "node_modules/@minecraft/server/index.d.ts";
        let import = "import '../data.json';";
        let initial = analysis.typescript_sources().unwrap();
        for changes in [
            vec![(data, Some("{}")), ("other/data.json", Some("{}"))],
            vec![
                ("BP/scripts/a.ts", Some(import)),
                ("BP/scripts/b.ts", Some(import)),
            ],
            vec![
                ("BP/scripts/a.ts", None),
                ("BP/scripts/moved.ts", Some(import)),
            ],
            vec![("BP/scripts/b.ts", Some("export {};")), (data, Some("[]"))],
            vec![(data, None), ("BP/moved/data.json", Some("[1]"))],
            vec![(declaration, Some(import)), ("BP/scripts/moved.ts", None)],
            vec![("tsconfig.json", Some(r#"{"extends":"./other/data"}"#))],
            vec![("tsconfig.json", Some("{}")), (declaration, None)],
            vec![(salp_typescript::ACQUIRED_SOURCES_PATH, Some("[]"))],
            vec![(salp_typescript::ACQUIRED_SOURCES_PATH, Some("[1]"))],
            vec![(salp_typescript::ACQUIRED_SOURCES_PATH, None)],
        ] {
            for &(path, text) in &changes {
                analysis.apply_workspace_file_change(path, text, None);
            }
            analysis.commit_project_now();
            let current = analysis.script_snapshot(None).unwrap();
            let fresh = CapturedInputs::build(&analysis, &root);
            assert_eq!(current.sources, *fresh.selection.sources(), "{changes:?}");
            assert_eq!(current.config_paths, fresh.config_paths, "{changes:?}");
        }
        assert!(initial.files.contains_key(declaration));
        assert!(!initial.files.contains_key(data));
    }

    #[test]
    fn script_capture_catches_up_after_its_journal_is_trimmed() {
        let mut analysis = project();
        let helper = "BP/scripts/helper.ts";
        let _ = analysis.typescript_sources().unwrap();
        // Enough writes elsewhere drop the journal the capture points into.
        for index in 0..=crate::project::JOURNAL_LIMIT {
            let text = format!("{{\"value\":{index}}}");
            analysis.apply_workspace_file_change("BP/data.json", Some(&text), None);
        }
        analysis.apply_workspace_file_change(helper, Some("export const count = 4;"), None);
        let sources = analysis.typescript_sources().unwrap();
        assert_eq!(sources.files[helper].as_ref(), "export const count = 4;");
        // Replay resumes from the renewed journal.
        analysis.apply_workspace_file_change(helper, Some("export const count = 5;"), None);
        let sources = analysis.typescript_sources().unwrap();
        assert_eq!(sources.files[helper].as_ref(), "export const count = 5;");
    }

    #[test]
    fn a_capture_between_trim_and_commit_keeps_the_uncompared_writes() {
        let mut analysis = project();
        let helper = "BP/scripts/helper.ts";
        let _ = analysis.typescript_sources().unwrap();
        // Saved writes awaiting their commit, enough to trim the journal.
        let project = analysis.project.as_mut().unwrap();
        for index in 0..crate::project::JOURNAL_LIMIT {
            let text = format!("{{\"value\":{index}}}");
            project.set_disk(
                analysis.db.write(),
                "BP/data.json".into(),
                Some(text.into()),
            );
        }
        project.set_disk(
            analysis.db.write(),
            helper.into(),
            Some("export const count = 9;".into()),
        );
        // A document change refreshes the capture before the revision moves.
        analysis.open_document(
            "file:///my%20project/BP/notes.json".into(),
            "json".into(),
            1,
            "{}".into(),
            true,
        );
        let _ = analysis.typescript_sources().unwrap();
        analysis.commit_project_now();
        let sources = analysis.typescript_sources().unwrap();
        assert_eq!(sources.files[helper].as_ref(), "export const count = 9;");
    }

    #[test]
    fn script_capture_keeps_the_type_acquisition_record() {
        let mut analysis = project();
        let record = salp_typescript::ACQUIRED_SOURCES_PATH;
        analysis.apply_workspace_file_change(record, Some("[]"), None);
        analysis.commit_project_now();
        assert!(analysis
            .typescript_sources()
            .unwrap()
            .files
            .contains_key(salp_typescript::ACQUIRED_SOURCES_PATH));
    }

    #[test]
    fn script_capture_identity_handles_replaced_buffers_and_project_lifetimes() {
        let mut analysis = project();
        let uri = "file:///my%20project/BP/scripts/main.ts";
        let old = analysis.typescript_sources().unwrap();
        let original = old.files["BP/scripts/main.ts"].to_string();
        analysis.open_document(uri.into(), "typescript".into(), 1, original, true);
        assert!(Arc::ptr_eq(&old, &analysis.typescript_sources().unwrap()));
        analysis.open_document(
            uri.into(),
            "typescript".into(),
            1,
            "const replacement = true;".into(),
            true,
        );
        let changed = analysis.typescript_sources().unwrap();
        assert_eq!(
            changed.files["BP/scripts/main.ts"].as_ref(),
            "const replacement = true;"
        );
        assert_ne!(
            old.files["BP/scripts/main.ts"],
            changed.files["BP/scripts/main.ts"]
        );
        analysis.close_document(uri).unwrap();
        analysis
            .install_project(WorkspaceSnapshot {
                root_uri: "file:///another-project".into(),
                config_source: r#"{"name":"other","packs":{}}"#.into(),
                files: vec![WorkspaceFileEntry {
                    bytes: None,
                    path: "other.ts".into(),
                    source: Revision::from("export const other = true;"),
                }],
                revision: 1,
            })
            .unwrap();
        let other = analysis.typescript_sources().unwrap();
        assert_eq!(other.files.len(), 1);
        assert!(other.files.contains_key("other.ts"));
        assert!(old.files.contains_key("BP/scripts/main.ts"));
        let lifetime = Arc::downgrade(&other);
        drop(other);
        drop(analysis);
        assert!(lifetime.upgrade().is_none());
    }

    #[test]
    fn script_capture_skips_project_json_until_a_script_names_it() {
        let mut analysis = project();
        let before = analysis.typescript_sources().unwrap();
        let entity = "file:///my%20project/BP/entities/zombie.json";
        analysis.open_document(entity.into(), "json".into(), 1, "{}".into(), true);
        assert!(Arc::ptr_eq(
            &before,
            &analysis.typescript_sources().unwrap()
        ));
        analysis.open_document(
            "file:///my%20project/BP/scripts/helper.ts".into(),
            "typescript".into(),
            1,
            "import zombie from '../entities/zombie.json';".into(),
            true,
        );
        assert!(analysis
            .typescript_sources()
            .unwrap()
            .files
            .contains_key("BP/entities/zombie.json"));
    }

    #[test]
    fn data_json_keystrokes_keep_the_script_capture() {
        let mut analysis = project();
        let before = analysis.typescript_sources().unwrap();
        let entity = "file:///my%20project/BP/entities/zombie.json";
        for version in 1..5 {
            analysis.open_document(
                entity.into(),
                "json".into(),
                version,
                format!("{{\"v\": {version}}}"),
                true,
            );
            assert!(Arc::ptr_eq(
                &before,
                &analysis.typescript_sources().unwrap()
            ));
        }
        // Publishing the buffer to the project keeps the capture too.
        analysis.commit_project_now();
        assert!(Arc::ptr_eq(
            &before,
            &analysis.typescript_sources().unwrap()
        ));
        analysis.close_document(entity).unwrap();
        assert!(Arc::ptr_eq(
            &before,
            &analysis.typescript_sources().unwrap()
        ));
    }

    #[test]
    fn closing_an_unedited_imported_json_keeps_the_script_capture() {
        let mut analysis = project();
        let path = "BP/entities/zombie.json";
        analysis.apply_workspace_file_change(path, Some(r#"{"saved": true}"#), None);
        analysis.apply_workspace_file_change(
            "BP/scripts/helper.ts",
            Some("import zombie from '../entities/zombie.json';"),
            None,
        );
        analysis.commit_project_now();
        let entity = "file:///my%20project/BP/entities/zombie.json";
        let before = analysis.typescript_sources().unwrap();
        let saved = before.files[path].to_string();
        // A buffer with the saved text is a new `Arc` with equal content.
        analysis.open_document(entity.into(), "json".into(), 1, saved, true);
        assert!(Arc::ptr_eq(
            &before,
            &analysis.typescript_sources().unwrap()
        ));
        analysis.close_document(entity).unwrap();
        assert!(Arc::ptr_eq(
            &before,
            &analysis.typescript_sources().unwrap()
        ));
    }

    #[test]
    fn retained_checker_observes_imported_json_config_and_declaration_changes() {
        let mut analysis = project();
        let uri = "file:///my%20project/BP/scripts/main.ts";
        let config = r#"{"compilerOptions":{"resolveJsonModule":true,"module":"ESNext","moduleResolution":"Bundler","strict":true,"noEmit":true},"include":["BP/scripts/**/*.ts"]}"#;
        analysis.apply_workspace_file_change("tsconfig.json", Some(config), None);
        analysis.apply_workspace_file_change("BP/settings.json", Some(r#"{"health":20}"#), None);
        analysis.open_document(
            uri.into(),
            "typescript".into(),
            2,
            "import settings from '../settings.json';\nsettings.health;".into(),
            true,
        );
        let params = json!({"textDocument":{"uri":uri},"position":{"line":1,"character":11}});
        let hover = |analysis: &Analysis| {
            analysis
                .typescript_request("textDocument/hover", &params)
                .unwrap()
                .unwrap()
                .to_string()
        };
        let value = hover(&analysis);
        assert!(value.contains(r#"\"health\": number"#), "{value}");
        let old = analysis.typescript_sources().unwrap();
        analysis.open_document(
            "file:///my%20project/BP/settings.json".into(),
            "json".into(),
            1,
            r#"{"health":"latest"}"#.into(),
            true,
        );
        let value = hover(&analysis);
        assert!(value.contains(r#"\"health\": string"#), "{value}");
        assert_eq!(old.files["BP/settings.json"].as_ref(), r#"{"health":20}"#);
        analysis
            .close_document("file:///my%20project/BP/settings.json")
            .unwrap();
        let value = hover(&analysis);
        assert!(value.contains(r#"\"health\": number"#), "{value}");
        analysis.apply_workspace_file_change(
            "node_modules/@minecraft/server/index.d.ts",
            Some("export const world: { readonly changed: 'latest' };"),
            None,
        );
        analysis.open_document(
            uri.into(),
            "typescript".into(),
            3,
            "import { world } from '@minecraft/server';\nworld.changed;".into(),
            true,
        );
        let declaration = analysis
            .typescript_request(
                "textDocument/hover",
                &json!({"textDocument":{"uri":uri},"position":{"line":1,"character":8}}),
            )
            .unwrap()
            .unwrap();
        assert!(declaration.to_string().contains("latest"), "{declaration}");
        analysis.apply_workspace_file_change("tsconfig.json", Some("{"), None);
        analysis.open_document(
            "file:///my%20project/tsconfig.json".into(),
            "json".into(),
            1,
            "{".into(),
            false,
        );
        assert!(diagnostics(&analysis, "file:///my%20project/tsconfig.json")
            .iter()
            .any(|diagnostic| diagnostic.severity == Some(DiagnosticSeverity::ERROR)));
        analysis.close_document("file:///my%20project/tsconfig.json");
        analysis.apply_workspace_file_change("tsconfig.json", Some(config), None);
        assert!(analysis
            .typescript_request(
                "textDocument/hover",
                &json!({"textDocument":{"uri":uri},"position":{"line":1,"character":8}})
            )
            .unwrap()
            .unwrap()
            .to_string()
            .contains("latest"));
    }

    #[test]
    fn javascript_defaults_keep_language_features_without_requiring_types() {
        let mut analysis = project();
        let uri = "file:///my%20project/BP/scripts/javascript.js";
        let source = "import { count } from './helper';\nexport function identity(value) { return value; }\n/** @type {string} */\nconst text = 42;\ncount.toFixed();";
        analysis.open_document(uri.into(), "javascript".into(), 1, source.into(), false);
        let findings = diagnostics(&analysis, uri);
        assert!(findings.is_empty(), "{findings:?}");
        let job = analysis
            .prepare_document_diagnostics(uri, Arc::new(std::sync::atomic::AtomicBool::new(false)))
            .unwrap();
        assert!(crate::run_diagnostics(job).findings.unwrap().is_empty());
        let params = json!({"textDocument":{"uri":uri}, "position":{"line":4,"character":2}});
        let hover = analysis
            .typescript_request("textDocument/hover", &params)
            .unwrap()
            .unwrap();
        assert!(hover.to_string().contains("const count: 3"), "{hover}");
        let definition = analysis
            .typescript_request("textDocument/definition", &params)
            .unwrap()
            .unwrap();
        assert!(
            definition.to_string().contains("/BP/scripts/helper.ts"),
            "{definition}"
        );
        let completions = analysis
            .typescript_request(
                "textDocument/completion",
                &json!({
                    "textDocument":{"uri":uri}, "position":{"line":4,"character":6}
                }),
            )
            .unwrap()
            .unwrap();
        assert!(
            completions["items"]
                .as_array()
                .unwrap()
                .iter()
                .any(|item| item["label"] == "toFixed"),
            "{completions}"
        );

        analysis.open_document(
            uri.into(),
            "javascript".into(),
            2,
            format!("// @ts-check\n{source}"),
            true,
        );
        let findings = diagnostics(&analysis, uri);
        assert!(
            findings
                .iter()
                .any(|d| d.code == Some(lsp_types::NumberOrString::Number(2322))),
            "{findings:?}"
        );
    }

    #[test]
    fn ignores_are_not_judged_in_files_that_were_not_checked() {
        let mut analysis = project();
        let manifest = "file:///my%20project/BP/manifest.json";
        let source = "// salp-ignore-file std/typescript/check\n{}";
        analysis.open_document(manifest.into(), "json".into(), 1, source.into(), false);
        let unused = || {
            let (_, file) = analysis.findings_at(manifest, None).unwrap();
            let job = analysis
                .prepare_document_diagnostics(
                    manifest,
                    Arc::new(std::sync::atomic::AtomicBool::new(false)),
                )
                .unwrap();
            assert_eq!(crate::run_diagnostics(job).findings.unwrap(), file.findings);
            file.findings
                .iter()
                .any(|finding| finding.rule == salp_syntax::UNUSED_IGNORE_RULE)
        };
        assert!(unused());

        // The script checker fails, and another file shows its error.
        let scripts = analysis.script_snapshot(Some(manifest)).unwrap();
        let sources = Arc::clone(&scripts.sources);
        let worker = scripts.cache.worker.get_or_init(worker::Worker::new);
        worker
            .as_ref()
            .unwrap()
            .run(false, move |cached: &mut CachedProject| {
                cached.sources = sources;
                cached.project = Some(Err("broken".into()));
            })
            .unwrap();
        assert!(!unused());
    }

    #[test]
    fn script_findings_keep_byte_spans_and_match_background_diagnostics() {
        let mut analysis = project();
        let uri = "file:///my%20project/BP/scripts/main.ts";
        let source = "const emoji = '😀'; const text: string = 42;\r\n";
        analysis.open_document(uri.into(), "typescript".into(), 2, source.into(), false);
        let (_, file) = analysis.findings_at(uri, None).unwrap();
        let finding = file
            .findings
            .iter()
            .find(|finding| finding.code.as_deref() == Some("2322"))
            .unwrap();
        assert_eq!(&source[finding.range.clone()], "text");
        assert_eq!(finding.rule, "std/typescript/check");
        let serialized = crate::findings_to_lsp(source, &file.findings);
        let diagnostic = serialized
            .iter()
            .find(|diagnostic| diagnostic.code == Some(lsp_types::NumberOrString::Number(2322)))
            .unwrap();
        assert_eq!(
            diagnostic.range.start.character as usize,
            source[..finding.range.start].encode_utf16().count()
        );
        let job = analysis
            .prepare_document_diagnostics(uri, Arc::new(std::sync::atomic::AtomicBool::new(false)))
            .unwrap();
        assert_eq!(crate::run_diagnostics(job).findings.unwrap(), file.findings);
    }

    #[test]
    fn uri_mapping_preserves_hover_code_edit_text_and_opaque_completion_data() {
        let snapshot = project().script_snapshot(None).unwrap();
        let literal = "file:///BP/scripts/main.ts";
        let mut response = json!({
            "uri":literal, "targetUri":literal,
            "contents":[{"language":"typescript","value":literal}],
            "documentation":{"kind":"markdown","value":literal},
            "textEdit":{"newText":literal},
            "changes":{literal:[{"newText":literal}]},
            "data":{"fileName":"/BP/scripts/main.ts","uri":literal}
        });
        map_uris(&mut response, &|uri| map_uri(uri, &snapshot, false));
        assert_eq!(response["uri"], "file:///my%20project/BP/scripts/main.ts");
        assert_eq!(response["targetUri"], response["uri"]);
        assert_eq!(response["contents"][0]["value"], literal);
        assert_eq!(response["documentation"]["value"], literal);
        assert_eq!(response["textEdit"]["newText"], literal);
        assert_eq!(
            response["changes"]["file:///my%20project/BP/scripts/main.ts"][0]["newText"],
            literal
        );
        assert_eq!(response["data"]["uri"], literal);
        map_uris(&mut response, &|uri| map_uri(uri, &snapshot, true));
        assert_eq!(response["uri"], literal);
        assert_eq!(response["changes"][literal][0]["newText"], literal);
    }

    #[test]
    fn script_hover_keeps_file_uri_literals_in_code() {
        let mut analysis = project();
        let uri = "file:///my%20project/BP/scripts/main.ts";
        analysis.open_document(
            uri.into(),
            "typescript".into(),
            2,
            "const endpoint = 'file:///literal';\nendpoint;".into(),
            false,
        );
        let hover = analysis
            .typescript_request(
                "textDocument/hover",
                &json!({"textDocument":{"uri":uri},"position":{"line":1,"character":2}}),
            )
            .unwrap()
            .unwrap();
        assert!(hover.to_string().contains("file:///literal"), "{hover}");
        assert!(
            !hover.to_string().contains("file:///my%20project/literal"),
            "{hover}"
        );
    }

    #[test]
    fn script_completion_resolve_round_trips_compiler_data() {
        let mut analysis = project();
        let uri = "file:///my%20project/BP/scripts/main.ts";
        analysis.open_document(
            uri.into(),
            "typescript".into(),
            2,
            "import { world } from '@minecraft/server';\nworld.".into(),
            false,
        );
        let result = analysis
            .typescript_request(
                "textDocument/completion",
                &json!({"textDocument":{"uri":uri},"position":{"line":1,"character":6}}),
            )
            .unwrap()
            .unwrap();
        let item = result["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["label"] == "sendMessage")
            .unwrap();
        assert_eq!(item["data"]["$salpTypescript"], uri);
        let resolved = analysis
            .typescript_request("completionItem/resolve", item)
            .unwrap()
            .unwrap();
        assert!(
            resolved["documentation"].is_object() || resolved["documentation"].is_string(),
            "{resolved}"
        );
    }

    #[test]
    fn script_identifier_and_argument_completion_offer_resolvable_auto_imports() {
        let mut analysis = project();
        let uri = "file:///my%20project/BP/scripts/main.ts";
        let complete = |analysis: &Analysis, line: u32, character: u32| {
            analysis
                .typescript_request(
                    "textDocument/completion",
                    &json!({"textDocument":{"uri":uri},"position":{"line":line,"character":character}}),
                )
                .unwrap()
                .unwrap()["items"]
                .as_array()
                .cloned()
                .unwrap()
        };
        for version in [2, 3] {
            // The second version rebuilds the checker and reuses the registry.
            analysis.open_document(
                uri.into(),
                "typescript".into(),
                version,
                format!("const x = \nMath.max(\n// {version}"),
                false,
            );
            let identifier = complete(&analysis, 0, 10);
            let argument = complete(&analysis, 1, 9);
            assert!(
                argument.iter().any(|item| item["label"] == "x"),
                "{argument:?}"
            );
            for items in [&identifier, &argument] {
                assert!(
                    items.iter().any(|item| item["label"] == "count"),
                    "{items:?}"
                );
            }
            let item = identifier
                .iter()
                .find(|item| item["label"] == "world")
                .expect("auto-import from an installed package")
                .clone();
            let resolved = analysis
                .typescript_request("completionItem/resolve", &item)
                .unwrap()
                .unwrap();
            assert_eq!(
                resolved["additionalTextEdits"][0]["newText"],
                "import { world } from \"@minecraft/server\";\n\n",
                "{resolved}"
            );
        }
    }

    #[test]
    fn command_strings_in_scripts_are_mcfunction() {
        let mut analysis = project();
        analysis.apply_workspace_file_change(
            "BP/functions/demo/start.mcfunction",
            Some("say hi"),
            None,
        );
        let uri = "file:///my%20project/BP/scripts/commands.ts";
        let source = concat!(
            "import { world } from '@minecraft/server';\n",
            "world.getDimension('overworld').runCommand('function demo/start');\n",
            "world.getDimension('overworld').runCommand('notacommand x');\n",
            "world.sendMessage('function demo/start');\n",
        );
        analysis.open_document(uri.into(), "typescript".into(), 1, source.into(), true);
        let at = |line: u32, character: u32| json!({"textDocument":{"uri":uri},"position":{"line":line,"character":character}});
        // Inside a command string Salp answers; elsewhere TypeScript does,
        // also in a string that is not a command.
        assert!(analysis
            .typescript_request("textDocument/hover", &at(1, 55))
            .is_none());
        assert!(analysis
            .typescript_request("textDocument/hover", &at(3, 8))
            .is_some());
        assert!(analysis
            .typescript_request("textDocument/hover", &at(3, 25))
            .is_some());
        // The function a command names is a definition target.
        let position = lsp_types::TextDocumentPositionParams {
            text_document: lsp_types::TextDocumentIdentifier {
                uri: uri.parse().unwrap(),
            },
            position: lsp_types::Position::new(1, 56),
        };
        let definition = analysis
            .definition(lsp_types::GotoDefinitionParams {
                text_document_position_params: position,
                work_done_progress_params: Default::default(),
                partial_result_params: Default::default(),
            })
            .expect("a definition");
        assert!(
            serde_json::to_string(&definition)
                .unwrap()
                .contains("BP/functions/demo/start.mcfunction"),
            "{definition:?}"
        );
        // The unknown command is reported where the script spells it.
        let (_, findings) = analysis.findings_at(uri, None).unwrap();
        let line = source.find("'notacommand").unwrap() + 1;
        assert!(
            findings
                .findings
                .iter()
                .any(|finding| finding.range.start >= line && finding.range.end <= line + 13),
            "{:?}",
            findings.findings
        );
        // The script's commands are project facts: the function is called.
        let snapshot = analysis.document(uri).unwrap().effective_snapshot();
        assert_eq!(snapshot.embedded_mcfunction().len(), 2);
    }

    fn project() -> Analysis {
        let mut analysis = Analysis::try_new().unwrap();
        analysis
            .install_project(WorkspaceSnapshot {
                root_uri: "file:///my%20project".into(),
                config_source: r#"{"name":"scripts","packs":{"behaviorPack":"BP"}}"#.into(),
                files: vec![
                    WorkspaceFileEntry { bytes: None,
                        path: "node_modules/@minecraft/server/package.json".into(),
                        source: Revision::from(r#"{"name":"@minecraft/server","version":"1.18.0","types":"index.d.ts"}"#),
                    },
                    WorkspaceFileEntry { bytes: None,
                        path: "node_modules/@minecraft/server/index.d.ts".into(),
                        source: Revision::from("export class World {\n  /** Send a message to players. */\n  sendMessage(message: string): void;\n  readonly fixtureApiVersion: '1.18.0';\n}\nexport const world: World;\n"),
                    },
                    WorkspaceFileEntry { bytes: None,
                        path: "BP/scripts/helper.ts".into(),
                        source: Revision::from("export const count = 3;"),
                    },
                    WorkspaceFileEntry { bytes: None,
                        path: "BP/scripts/main.ts".into(),
                        source: Revision::from(
                            "import { count } from './helper';\nconst value: string = count;",
                        ),
                    },
                ],
                revision: 1,
            })
            .unwrap();
        analysis.open_document(
            "file:///my%20project/BP/scripts/main.ts".into(),
            "typescript".into(),
            1,
            "import { count } from './helper';\nconst value: string = count;".into(),
            false,
        );
        analysis
    }

    #[test]
    fn script_lsp_features_use_current_overlays_and_workspace_uris() {
        let mut analysis = project();
        let uri = "file:///my%20project/BP/scripts/main.ts";
        let params = json!({"textDocument":{"uri":uri}, "position":{"line":1,"character":23}});
        let definition = analysis
            .typescript_request("textDocument/definition", &params)
            .unwrap()
            .unwrap();
        assert!(
            definition
                .to_string()
                .contains("file:///my%20project/BP/scripts/helper.ts"),
            "{definition}"
        );
        assert!(!diagnostics(&analysis, uri).is_empty());
        analysis.open_document(
            "file:///my%20project/BP/scripts/helper.ts".into(),
            "typescript".into(),
            1,
            "export const count = 'now a string';".into(),
            true,
        );
        assert!(diagnostics(&analysis, uri)
            .iter()
            .all(|d| d.severity != Some(DiagnosticSeverity::ERROR)));
        let job = analysis
            .prepare_document_diagnostics(uri, Arc::new(std::sync::atomic::AtomicBool::new(false)))
            .unwrap();
        assert!(crate::run_diagnostics(job)
            .findings
            .unwrap()
            .iter()
            .all(|d| d.severity != crate::Severity::Error));
    }

    #[test]
    fn installed_script_api_definitions_can_be_opened_as_read_only_sources() {
        let mut analysis = project();
        let uri = "file:///my%20project/BP/scripts/main.ts";
        analysis.open_document(
            uri.into(),
            "typescript".into(),
            2,
            "import { world } from '@minecraft/server';\nworld.sendMessage('hi');".into(),
            false,
        );
        let value = analysis
            .typescript_request(
                "textDocument/definition",
                &json!({"textDocument":{"uri":uri},"position":{"line":1,"character":9}}),
            )
            .unwrap()
            .unwrap();
        assert!(
            value
                .to_string()
                .contains("salp/.local/types/node_modules/%40minecraft/server/index.d.ts"),
            "{value}"
        );
        assert!(analysis
            .typescript_source("salp/.local/types/node_modules/@minecraft/server/index.d.ts")
            .unwrap()
            .contains("export class World"));
        assert!(analysis.typescript_source("BP/scripts/main.ts").is_none());
    }

    #[test]
    fn authored_libs_directory_is_not_the_virtual_standard_library() {
        let mut analysis = project();
        let uri = "file:///my%20project/libs/helper.ts";
        analysis.open_document(
            uri.into(),
            "typescript".into(),
            1,
            "const value = 3;\nvalue.toFixed();".into(),
            false,
        );
        let hover = analysis
            .typescript_request(
                "textDocument/hover",
                &json!({"textDocument":{"uri":uri},"position":{"line":1,"character":2}}),
            )
            .unwrap()
            .unwrap();
        assert!(hover.to_string().contains("const value: 3"), "{hover}");
        let snapshot = analysis.script_snapshot(Some(uri)).unwrap();
        assert_eq!(map_uri(uri, &snapshot, true), "file:///libs/helper.ts");
        assert_eq!(
            map_uri(
                "file:///my%20project/salp/.local/types/libs/lib.es5.d.ts",
                &snapshot,
                true
            ),
            "bundled:///libs/lib.es5.d.ts"
        );
    }

    #[test]
    fn matching_captured_api_version_checks_the_manifest_selected_declarations() {
        let mut analysis = project();
        analysis.open_document(
            "file:///my%20project/BP/manifest.json".into(),
            "json".into(),
            1,
            r#"{"dependencies":[{"module_name":"@minecraft/server","version":"1.18.0"}]}"#.into(),
            false,
        );
        let uri = "file:///my%20project/BP/scripts/main.ts";
        analysis.open_document(
            uri.into(),
            "typescript".into(),
            2,
            "import { world } from '@minecraft/server';\nconst selected: '1.18.0' = world.fixtureApiVersion;".into(),
            false,
        );
        let diagnostics = diagnostics(&analysis, uri);
        assert!(
            diagnostics
                .iter()
                .all(|finding| finding.severity != Some(DiagnosticSeverity::ERROR)),
            "{diagnostics:?}"
        );
    }

    #[test]
    fn installed_api_version_mismatch_is_reported_on_its_manifest_once() {
        let mut analysis = project();
        analysis.open_document(
            "file:///my%20project/BP/manifest.json".into(),
            "json".into(),
            1,
            r#"{"dependencies":[{"module_name":"@minecraft/server","version":"2.0.0"}]}"#.into(),
            false,
        );
        let uri = "file:///my%20project/BP/scripts/main.ts";
        let mismatch =
            |finding: &lsp_types::Diagnostic| finding.message.starts_with("The manifest selects");
        assert!(!diagnostics(&analysis, uri).iter().any(mismatch));
        let manifest_uri = "file:///my%20project/BP/manifest.json";
        let found = diagnostics(&analysis, manifest_uri);
        let finding = found
            .iter()
            .find(|finding| mismatch(finding))
            .expect("version mismatch on manifest");
        let rule = "std/typescript/check".to_owned();
        assert_eq!(finding.code, Some(lsp_types::NumberOrString::String(rule)));
        assert!(finding.message.contains("2.0.0"));
        let job = analysis
            .prepare_document_diagnostics(
                manifest_uri,
                Arc::new(std::sync::atomic::AtomicBool::new(false)),
            )
            .unwrap();
        let found = crate::run_diagnostics(job).findings.unwrap();
        assert_eq!(
            found
                .iter()
                .filter(|finding| finding.code.as_deref() == Some("salp.typescript.api-version"))
                .count(),
            1
        );
    }

    #[test]
    fn one_checker_panic_retries_on_a_new_program() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let analysis = project();
        let snapshot = analysis.script_snapshot(None).unwrap();
        let path = "BP/scripts/main.ts";
        let files = [(
            "file:///my%20project/BP/scripts/main.ts",
            &*snapshot.sources.files[path],
        )];
        let calls = Arc::new(AtomicUsize::new(0));
        let attempts = Arc::clone(&calls);
        let found = snapshot
            .check_batch(&files, None, None, move |project, path| {
                if attempts.fetch_add(1, Ordering::SeqCst) == 0 {
                    panic!("transient checker failure");
                }
                file_diagnostics(project, path)
            })
            .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        assert_eq!(
            snapshot.on_owner(false, |cached, _| cached.builds).unwrap(),
            2
        );
        assert!(found[0]
            .as_ref()
            .unwrap()
            .iter()
            .any(|f| f.code.as_deref() == Some("2322")));
        assert_eq!(found, snapshot.findings_batch(&files, None, None).unwrap());
    }

    #[test]
    fn repeated_checker_panics_skip_one_file_without_reusing_old_findings() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let mut analysis = project();
        analysis.apply_workspace_file_change(
            "tsconfig.json",
            Some(r#"{"compilerOptions":{"strict":true},"include":["BP/scripts/*.ts"]}"#),
            None,
        );
        analysis.commit_project_now();
        let uri = "file:///my%20project/BP/scripts/helper.ts";
        analysis.open_document(
            uri.into(),
            "typescript".into(),
            1,
            "export const count: number = 'old';".into(),
            true,
        );
        let previous = analysis.script_snapshot(None).unwrap();
        let old = &previous.sources.files["BP/scripts/helper.ts"];
        assert!(!previous.findings(uri, old).unwrap().is_empty());
        let fixed = "export const count = 42;";
        analysis.open_document(uri.into(), "typescript".into(), 2, fixed.into(), true);
        let snapshot = analysis.script_snapshot(None).unwrap();
        let sibling = (
            "file:///my%20project/BP/scripts/main.ts",
            &*snapshot.sources.files["BP/scripts/main.ts"],
        );
        let files = [sibling, (uri, fixed), sibling];
        let calls = Arc::new(AtomicUsize::new(0));
        let attempts = Arc::clone(&calls);
        let found = snapshot
            .check_batch(&files, None, None, move |project, path| {
                if path.ends_with("helper.ts") {
                    attempts.fetch_add(1, Ordering::SeqCst);
                    panic!("persistent checker failure");
                }
                file_diagnostics(project, path)
            })
            .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        assert_eq!(found[1], None);
        assert!(found[0]
            .as_ref()
            .unwrap()
            .iter()
            .any(|f| f.code.as_deref() == Some("2322")));
        assert_eq!(found[0], found[2]);
        assert_eq!(found, snapshot.findings_batch(&files, None, None).unwrap());
        assert_eq!(snapshot.findings(uri, fixed), None);
        analysis.open_document(
            uri.into(),
            "typescript".into(),
            3,
            "export const count = 43;".into(),
            true,
        );
        let next = analysis.script_snapshot(None).unwrap();
        assert_eq!(
            next.findings(uri, "export const count = 43;"),
            Some(Vec::new())
        );
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn checker_panics_are_bounded_until_inputs_change() {
        use std::cell::Cell;
        let sources = project().typescript_sources().unwrap();
        let worker = worker::Worker::<CachedProject>::new().unwrap();
        worker
            .run(false, move |cached| {
                let attempts = Cell::new(0);
                for _ in 0..6 {
                    let result: Result<(), _> = cached.ask(&sources, None, |_| {
                        attempts.set(attempts.get() + 1);
                        panic!("bad input");
                    });
                    assert!(result.is_err());
                }
                assert_eq!(attempts.get(), 3);
                let mut next = (*sources).clone();
                next.files.insert("other.ts".into(), "export {};".into());
                cached.ask(&Arc::new(next), None, |_| Ok(())).unwrap();
            })
            .unwrap();
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn open_document_diagnostics_get_a_turn_before_the_second_file() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let analysis = project();
        let uri = "file:///my%20project/BP/scripts/main.ts";
        let job = analysis
            .prepare_document_diagnostics(uri, Arc::new(AtomicBool::new(false)))
            .unwrap();
        let snapshot = analysis.script_snapshot(None).unwrap();
        let worker = Arc::clone(&snapshot.cache.worker);
        let file = (uri, &*snapshot.sources.files["BP/scripts/main.ts"]);
        let (start, ready) = std::sync::mpsc::channel();
        let (send, received) = std::sync::mpsc::channel();
        let first = AtomicBool::new(true);
        std::thread::scope(|scope| {
            scope.spawn(move || {
                ready.recv().unwrap();
                send.send(crate::run_diagnostics(job).findings.unwrap())
                    .unwrap();
            });
            snapshot
                .check_batch(&[file, file], None, None, move |project, path| {
                    if first.swap(false, Ordering::Relaxed) {
                        start.send(()).unwrap();
                        worker
                            .get()
                            .unwrap()
                            .as_ref()
                            .unwrap()
                            .wait_for_queued_job();
                    } else {
                        let findings = received
                            .recv_timeout(std::time::Duration::from_secs(5))
                            .unwrap();
                        assert!(findings.iter().any(|f| f.code.as_deref() == Some("2322")));
                    }
                    file_diagnostics(project, path)
                })
                .unwrap();
        });
        // A panic inside the callback would have been caught by recovery.
        assert_eq!(
            snapshot
                .on_owner(false, |cached, _| cached.crashes)
                .unwrap(),
            0
        );
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn a_newer_foreground_request_after_one_file_cancels_the_old_batch() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let mut analysis = project();
        let old = analysis.script_snapshot(None).unwrap();
        let uri = "file:///my%20project/BP/scripts/main.ts";
        let original = &old.sources.files["BP/scripts/main.ts"];
        let fixed = "export const ok = true;";
        analysis.open_document(uri.into(), "typescript".into(), 2, fixed.into(), true);
        let current = analysis.script_snapshot(None).unwrap();
        let sources = Arc::clone(&current.sources);
        let worker = Arc::clone(&old.cache.worker);
        let calls = Arc::new(AtomicUsize::new(0));
        let checked = Arc::clone(&calls);
        let result = old.check_batch(
            &[(uri, original), (uri, original)],
            None,
            None,
            move |project, path| {
                checked.fetch_add(1, Ordering::SeqCst);
                let next = Arc::clone(&sources);
                worker
                    .get()
                    .unwrap()
                    .as_ref()
                    .unwrap()
                    .enqueue_foreground(move |cached| {
                        cached
                            .ask(&next, None, |project| {
                                file_diagnostics(project, "BP/scripts/main.ts")
                            })
                            .unwrap();
                    });
                file_diagnostics(project, path)
            },
        );
        assert!(result.is_none());
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(current.findings(uri, fixed), Some(Vec::new()));
    }

    #[test]
    fn findings_batch_matches_per_file_with_config_errors_and_fallback() {
        // 1. Project with tsconfig error + multiple scripts.
        let mut analysis = Analysis::try_new().unwrap();
        let files = [
            (
                "tsconfig.json",
                r#"{"compilerOptions":{"unknownBatchOption":true},"include":["BP/scripts/*.ts"]}"#,
            ),
            ("BP/scripts/a.ts", "const a: number = 'oops';"),
            ("BP/scripts/b.ts", "export const ok = 42;"),
        ];
        analysis
            .install_project(WorkspaceSnapshot {
                root_uri: "file:///batch".into(),
                config_source: r#"{"name":"sample","packs":{"behaviorPack":"BP"}}"#.into(),
                revision: 1,
                files: files
                    .iter()
                    .map(|(path, source)| WorkspaceFileEntry {
                        bytes: None,
                        path: (*path).into(),
                        source: Revision::from(*source),
                    })
                    .collect(),
            })
            .unwrap();
        let snapshot = analysis.script_snapshot(None).unwrap();
        let uri_pairs: Vec<(String, &str)> = files
            .iter()
            .map(|(path, source)| (format!("file:///batch/{path}"), *source))
            .collect();
        let refs: Vec<(&str, &str)> = uri_pairs
            .iter()
            .map(|(uri, source)| (uri.as_str(), *source))
            .collect();
        let batched = snapshot.findings_batch(&refs, None, None).unwrap();
        for ((uri, source), got) in refs.iter().zip(batched) {
            let expected = snapshot.findings_cancellable(
                uri,
                source,
                Arc::new(std::sync::atomic::AtomicBool::new(false)),
                true,
            );
            assert_eq!(got, expected, "{uri}");
        }

        // 2. Fallback project with no tsconfig (configuration diagnostics fall back to script path).
        let mut no_tsconfig = Analysis::try_new().unwrap();
        no_tsconfig
            .install_project(WorkspaceSnapshot {
                root_uri: "file:///notsc".into(),
                config_source: r#"{"name":"sample","packs":{"behaviorPack":"BP"}}"#.into(),
                revision: 1,
                files: vec![
                    WorkspaceFileEntry {
                        bytes: None,
                        path: "BP/scripts/main.ts".into(),
                        source: Revision::from("const x: number = 'bad';"),
                    },
                    WorkspaceFileEntry {
                        bytes: None,
                        path: "BP/scripts/helper.ts".into(),
                        source: Revision::from("export const h = 1;"),
                    },
                ],
            })
            .unwrap();
        let snapshot = no_tsconfig.script_snapshot(None).unwrap();
        let refs = [
            (
                "file:///notsc/BP/scripts/main.ts",
                "const x: number = 'bad';",
            ),
            ("file:///notsc/BP/scripts/helper.ts", "export const h = 1;"),
        ];
        let batched = snapshot.findings_batch(&refs, None, None).unwrap();
        for ((uri, source), got) in refs.iter().zip(batched) {
            let expected = snapshot.findings_cancellable(
                uri,
                source,
                Arc::new(std::sync::atomic::AtomicBool::new(false)),
                true,
            );
            assert_eq!(got, expected, "{uri}");
        }
    }

    #[test]
    fn findings_batch_respects_cancellation_and_per_file_errors_keep_sibling_results() {
        let analysis = project();
        let snapshot = analysis.script_snapshot(None).unwrap();
        let uri = "file:///my%20project/BP/scripts/main.ts";
        let cancelled = Arc::new(std::sync::atomic::AtomicBool::new(true));
        assert!(snapshot
            .findings_batch(&[(uri, "export const x = 1;")], Some(cancelled), None)
            .is_none());
        let abort = Arc::new(std::sync::atomic::AtomicBool::new(true));
        assert!(snapshot
            .findings_batch(&[(uri, "export const x = 1;")], None, Some(abort))
            .is_none());

        // Per-file error must leave sibling diagnostics and config findings intact.
        let paths = vec![
            "BP/scripts/ok.ts".to_owned(),
            "BP/scripts/broken.ts".to_owned(),
            "tsconfig.json".to_owned(),
        ];
        let ok_diag = Diagnostic {
            severity: Some(DiagnosticSeverity::ERROR),
            message: "type mismatch".into(),
            ..Default::default()
        };
        let config_diag = Diagnostic {
            severity: Some(DiagnosticSeverity::WARNING),
            message: "config warning".into(),
            ..Default::default()
        };
        let outcomes = vec![
            Ok(vec![ok_diag.clone()]),
            Err("file checker error".into()),
            Err("config target error".into()),
        ];
        let config_by_path =
            BTreeMap::from([("BP/scripts/ok.ts".to_owned(), vec![config_diag.clone()])]);
        let mapped = map_batch_outcomes(&paths, outcomes, &config_by_path, Some("tsconfig.json"));
        assert_eq!(mapped[0], Some(vec![ok_diag, config_diag]));
        assert_eq!(mapped[1], None);
        let target = mapped[2].as_ref().unwrap();
        assert_eq!(target.len(), 1);
        assert_eq!(target[0].message, "config target error");
    }

    #[test]
    fn is_relevant_path_tracks_manifests_configs_and_extends_edits() {
        let mut analysis = Analysis::try_new().unwrap();
        analysis
            .install_project(WorkspaceSnapshot {
                root_uri: "file:///rel".into(),
                config_source: r#"{"name":"sample","packs":{"behaviorPack":"BP"}}"#.into(),
                revision: 1,
                files: vec![
                    WorkspaceFileEntry {
                        bytes: None,
                        path: "tsconfig.json".into(),
                        source: Revision::from(r#"{"extends":"./tsconfig.base.json"}"#),
                    },
                    WorkspaceFileEntry {
                        bytes: None,
                        path: "tsconfig.base.json".into(),
                        source: Revision::from(r#"{"compilerOptions":{"strict":true}}"#),
                    },
                    WorkspaceFileEntry {
                        bytes: None,
                        path: "tsconfig.alt.json".into(),
                        source: Revision::from(r#"{"compilerOptions":{"strict":false}}"#),
                    },
                    WorkspaceFileEntry {
                        bytes: None,
                        path: "BP/scripts/main.ts".into(),
                        source: Revision::from("export const a = 1;"),
                    },
                    WorkspaceFileEntry {
                        bytes: None,
                        path: "BP/entities/x.json".into(),
                        source: Revision::from("{}"),
                    },
                ],
            })
            .unwrap();
        let snap = analysis.script_snapshot(None).unwrap();
        assert!(snap.is_relevant_path("file:///rel/manifest.json"));
        assert!(snap.is_relevant_path("file:///rel/BP/manifest.json"));
        assert!(snap.is_relevant_path("file:///rel/tsconfig.json"));
        assert!(snap.is_relevant_path("file:///rel/tsconfig.base.json"));
        assert!(!snap.is_relevant_path("file:///rel/tsconfig.alt.json"));
        assert!(!snap.is_relevant_path("file:///rel/BP/entities/x.json"));

        // Editing `tsconfig.json`'s `extends` updates `config_paths`.
        analysis.apply_workspace_file_change(
            "tsconfig.json",
            Some(r#"{"extends":"./tsconfig.alt.json"}"#),
            None,
        );
        let updated = analysis.script_snapshot(None).unwrap();
        assert!(updated.is_relevant_path("file:///rel/tsconfig.alt.json"));
        assert!(!updated.is_relevant_path("file:///rel/tsconfig.base.json"));
    }
}
