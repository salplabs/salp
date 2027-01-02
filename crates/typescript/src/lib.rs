//! TypeScript's type checker and language service over an immutable source capture.
//!
//! The host supplies text; analysis never reads the machine's filesystem, runs
//! project code, installs packages, or emits JavaScript. Builds continue to use oxc.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use salp_revision::Revision;
use tsrs_compiler::{new_compiler_host, new_program, Program, ProgramOptions};
use tsrs_core::arena::Region;
use tsrs_core::context::Context;
use tsrs_core::tspath::Path as TsPath;
use tsrs_core::{Tristate, P};
use tsrs_ls::autoimport::{ProjectID, Registry};
use tsrs_ls::lsconv::{self, Converters};
use tsrs_ls::lsutil::{new_default_user_preferences, UserPreferences};
use tsrs_ls::sourcemap::ECMALineInfo;
use tsrs_ls::{new_language_service, Host, LanguageService};
use tsrs_lsproto::{self as protocol, Json};
use tsrs_tsoptions::ParseConfigHost;
use tsrs_vfs::{vfsmatch, FS};

mod acquisition;
mod autoimport;
mod formatting;
mod library;
mod sources;
mod typings;
mod vfs;
#[cfg(not(target_arch = "wasm32"))]
pub use acquisition::acquire_default_sources_blocking;
pub use acquisition::{
    acquire_default_sources, acquire_project_sources, acquire_sources, acquire_sources_with_memo,
    acquisition_configuration_paths, acquisition_input, configuration_paths, AcquisitionDiagnostic,
    AcquisitionFuture, AcquisitionMemo, AcquisitionReport, GameBuild, TypeAcquisitionHost,
    ACQUIRED_SOURCES_PATH, SCRIPT_TYPES_CACHE,
};
pub use formatting::{format_script, ignored_script_ranges, ScriptFormatError};
pub use sources::{
    affects_input_selection, load_sources_with_captured, load_sources_with_config, InputSelection,
};

pub const ENGINE: &str = "tsrs";
pub const ENGINE_VERSION: &str = "tsrs-a4d40558-salp4";
/// Match upstream tsrs workers: checking nested types needs a large native stack.
#[cfg(not(target_arch = "wasm32"))]
pub const NATIVE_STACK_SIZE: usize = 512 * 1024 * 1024;

#[derive(Debug, thiserror::Error)]
pub enum TypeScriptError {
    #[error("TypeScript configuration: {0}")]
    Configuration(String),
    #[error("TypeScript analysis: {0}")]
    Analysis(String),
}

/// Paths are project-relative, using forward slashes. Include tsconfig/jsconfig,
/// package.json files, and dependency declarations as well as authored sources.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Sources {
    /// Immutable payloads shared by retained captures and acquisition workers.
    pub files: BTreeMap<String, Revision>,
    pub config: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TypeCheckDiagnostic {
    pub path: Option<String>,
    #[serde(flatten)]
    pub diagnostic: lsp_types::Diagnostic,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TypeCheckReport {
    pub engine: String,
    pub files: usize,
    pub errors: usize,
    pub warnings: usize,
    pub diagnostics: Vec<TypeCheckDiagnostic>,
}

struct ProjectHost {
    fs: Arc<dyn FS>,
    converters: Arc<Converters>,
    auto_imports: Arc<autoimport::AutoImports>,
}

impl ParseConfigHost for ProjectHost {
    fn fs(&self) -> &dyn FS {
        &*self.fs
    }
    fn get_current_directory(&self) -> &str {
        "/"
    }
}

impl Host for ProjectHost {
    fn use_case_sensitive_file_names(&self) -> bool {
        true
    }
    fn read_file(&self, path: &str) -> Option<String> {
        self.fs.read_file(path)
    }
    fn converters(&self) -> Arc<Converters> {
        Arc::clone(&self.converters)
    }
    fn get_preferences(&self, _: &str) -> UserPreferences {
        let mut preferences = new_default_user_preferences();
        // No registry is prepared where upstream's clock traps.
        if !autoimport::SUPPORTED {
            preferences.include_completions_for_module_exports = Tristate::False;
        }
        preferences
    }
    fn get_ecma_line_info(&self, _: &str) -> Option<Arc<ECMALineInfo>> {
        None
    }
    fn auto_import_registry(&self) -> Option<Arc<Registry>> {
        self.auto_imports.current()
    }
    fn read_directory(
        &self,
        cwd: &str,
        path: &str,
        extensions: &[String],
        excludes: &[String],
        includes: &[String],
        depth: usize,
    ) -> Vec<String> {
        vfsmatch::read_directory(&*self.fs, cwd, path, extensions, excludes, includes, depth)
    }
    fn get_directories(&self, path: &str) -> Vec<String> {
        self.fs.get_accessible_entries(path).directories
    }
    fn directory_exists(&self, path: &str) -> bool {
        self.fs.directory_exists(path)
    }
    fn file_exists(&self, path: &str) -> bool {
        self.fs.file_exists(path)
    }
}

/// In-place script reuses allowed before a full rebuild reclaims retired programs
/// and region memory (about 40 KB per reuse on a 200-script project).
const MAX_PROGRAM_REUSES: usize = 128;

/// All upstream `'static` program references remain private to this owner.
/// Drop releases the language service before its program, then its allocations.
pub struct TypeScriptProject {
    service: Option<LanguageService>,
    program: &'static Program,
    /// Prior `reuse_program` shells; freed on drop after the live service is gone.
    /// Bounded by [`MAX_PROGRAM_REUSES`], which forces a rebuild that frees them.
    retired_programs: Vec<&'static Program>,
    host: Arc<ProjectHost>,
    region: Region,
    sources: Arc<Sources>,
    context: Context,
    setup_diagnostics: Vec<TypeCheckDiagnostic>,
    inputs: Arc<Mutex<vfs::Inputs>>,
    project_id: ProjectID,
    auto_imports: Arc<autoimport::AutoImports>,
}

impl TypeScriptProject {
    pub fn new(sources: Sources) -> Result<Self, TypeScriptError> {
        Self::from_shared(Arc::new(sources))
    }

    /// Construct a checker without duplicating its retained source capture.
    pub fn from_shared(sources: Arc<Sources>) -> Result<Self, TypeScriptError> {
        let region = Region::new(1 << 20);
        let scope = region.enter();
        let mut files = sources
            .files
            .iter()
            .map(|(path, source)| (absolute(path), source.clone()))
            .collect::<BTreeMap<_, _>>();
        let setup_diagnostics = typings::inject(&mut files);
        let config = sources.config.as_deref().map(absolute).or_else(|| {
            ["/tsconfig.json", "/jsconfig.json"].into_iter().find(|path| files.contains_key(*path)).map(str::to_owned)
        }).unwrap_or_else(|| {
            let config = "/.salp-typescript.json".to_owned();
            // JavaScript keeps language features without requiring TypeScript
            // annotations. Projects can opt in with checkJs or // @ts-check.
            files.insert(config.clone(), serde_json::json!({
                "compilerOptions": {"target":"ES2022", "module":"ESNext", "moduleResolution":"Bundler", "strict":true, "allowJs":true, "checkJs":false, "noEmit":true, "skipLibCheck":true, "lib":["ES2022"]},
                "include":["**/*.ts", "**/*.tsx", "**/*.js", "**/*.jsx", "**/*.mts", "**/*.cts", "**/*.mjs", "**/*.cjs"],
                "exclude":["target", "salp/.local", "node_modules"]
            }).to_string().into());
            config
        });
        let snapshot = vfs::SnapshotFs::new(files);
        let inputs = Arc::clone(&snapshot.inputs);
        let fs: Arc<dyn FS> = Arc::new(snapshot);
        let inputs_for_lines = Arc::clone(&inputs);
        let converters =
            lsconv::new_converters(protocol::PositionEncodingKind::UTF16, move |path| {
                inputs_for_lines
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .line_map(path)
            });
        let auto_imports = Arc::new(autoimport::AutoImports::default());
        let host = Arc::new(ProjectHost {
            fs: Arc::clone(&fs),
            converters,
            auto_imports: Arc::clone(&auto_imports),
        });
        // SAFETY: tsrs requires a static reference. The Arc outlives the
        // parsed config and program, including on early return or unwind.
        let config_host = unsafe { &*Arc::as_ptr(&host) };
        // Both language tooling and `salp check` only analyze. Override emit
        // even when a project's build config enables it, so JavaScript inputs
        // do not produce irrelevant "would overwrite input" diagnostics.
        let overrides = tsrs_core::CompilerOptions {
            no_emit: Tristate::True,
            ..Default::default()
        };
        let (parsed, diagnostics) = tsrs_tsoptions::get_parsed_command_line_of_config_file(
            &config,
            Some(&overrides),
            None,
            config_host,
            None,
        );
        let Some(parsed) = parsed else {
            return Err(TypeScriptError::Configuration(
                diagnostics
                    .iter()
                    .map(|d| d.localize())
                    .collect::<Vec<_>>()
                    .join("\n"),
            ));
        };
        let compiler_host = new_compiler_host("/", fs, library::PATH, None, None, None);
        let mut options = ProgramOptions::new(P::new(parsed), compiler_host);
        options.single_threaded = Tristate::True;
        options.canonical_diagnostics = false;
        options.checker_regions = true;
        let mut capabilities = protocol::ResolvedClientCapabilities::default();
        capabilities.text_document.hover.content_format = vec![protocol::MarkupKind::Markdown];
        capabilities.text_document.definition.link_support = true;
        capabilities
            .text_document
            .completion
            .completion_item
            .documentation_format = vec![protocol::MarkupKind::Markdown];
        capabilities
            .text_document
            .completion
            .completion_item
            .snippet_support = true;
        capabilities
            .text_document
            .document_symbol
            .hierarchical_document_symbol_support = true;
        let context =
            protocol::with_client_capabilities(&Context::background(), Arc::new(capabilities));
        // Install the owner before constructing the service so Drop also
        // frees a successfully created program if service setup panics.
        let mut project = Self {
            service: None,
            program: new_program(options),
            retired_programs: Vec::new(),
            host,
            region,
            sources,
            context,
            setup_diagnostics,
            inputs,
            project_id: ProjectID(config),
            auto_imports,
        };
        project.service = Some(new_language_service(
            project.project_id.clone(),
            project.program,
            project.host.clone(),
            "/",
        ));
        drop(scope);
        Ok(project)
    }

    /// Start from `previous`' auto-import registry, so this checker only
    /// re-extracts exports of the files that changed between the two captures.
    pub fn inherit_auto_imports(&self, previous: &TypeScriptProject) {
        self.auto_imports
            .inherit(&previous.auto_imports, &previous.sources);
    }

    /// Refresh inputs without a full program rebuild when possible.
    ///
    /// Unread JSON overlays and scripts outside of the program stay on the live
    /// checker. A single authored script
    /// edit uses tsrs `reuse_program` so typing does not rebuild the project.
    /// Already-read JSON, configs, metadata, multi-file edits, and import-shape
    /// changes that cannot be replaced in place still rebuild.
    pub fn try_update_sources(&mut self, sources: Arc<Sources>) -> bool {
        if self.sources.config != sources.config || self.sources.files.len() != sources.files.len()
        {
            return false;
        }
        let mut inputs = self.inputs.lock().unwrap_or_else(|e| e.into_inner());
        let mut script_change = None;
        let mut updates = Vec::new();
        // Both maps are ordered. Check membership and compare revisions in one pass.
        for ((path, previous), (next, current)) in self.sources.files.iter().zip(&sources.files) {
            if path != next {
                return false;
            }
            if previous == current {
                continue;
            }
            let abs = absolute(path);
            let name = path.rsplit('/').next().unwrap_or(path);
            let unread_json = (name.ends_with(".json") || name.ends_with(".jsonc"))
                && name != "manifest.json"
                && name != "package.json"
                && !inputs.reads.contains(&abs);
            let authored = is_authored_script(path);
            if unread_json || (authored && !self.contains_absolute(&abs)) {
                updates.push((abs, current.clone()));
            } else if authored
                && script_change.is_none()
                && self.retired_programs.len() < MAX_PROGRAM_REUSES
            {
                script_change = Some((abs, current.clone()));
            } else {
                return false;
            }
        }
        // Apply only after validating the whole capture. Keep the displaced
        // revisions until tsrs accepts the update so a failed reuse can roll back.
        for (path, text) in updates.iter_mut().chain(&mut script_change) {
            inputs.swap(path, text);
        }
        drop(inputs);
        if let Some((abs, _)) = &script_change {
            if !self.reuse_script_program(abs) {
                let mut inputs = self.inputs.lock().unwrap_or_else(|e| e.into_inner());
                for (path, text) in updates.iter_mut().chain(&mut script_change) {
                    inputs.swap(path, text);
                }
                return false;
            }
            self.auto_imports.outdate(&self.sources);
            self.sources = sources;
            // Refresh export indexes now so the next identifier completion does
            // not pay for prepare + retry on the request path.
            self.prepare_auto_imports(abs);
        } else {
            self.sources = sources;
        }
        true
    }

    /// Replace one script in place when tsrs can keep the rest of the program.
    fn reuse_script_program(&mut self, absolute_path: &str) -> bool {
        let host = &self.host;
        let compiler_host =
            new_compiler_host("/", Arc::clone(&host.fs), library::PATH, None, None, None);
        let changed = TsPath::from(absolute_path);
        // Enter the project region so the replacement SourceFile lives with the
        // rest of the capture, matching `from_shared` construction.
        let _scope = self.region.enter();
        let (updated, _, reused) = self
            .program
            .reuse_program(&changed, compiler_host, None, None);
        let Some(updated) = updated.filter(|_| reused) else {
            return false;
        };
        self.retired_programs.push(self.program);
        self.program = updated;
        updated.bind_source_files();
        self.service = Some(new_language_service(
            self.project_id.clone(),
            updated,
            self.host.clone(),
            "/",
        ));
        true
    }

    pub fn sources(&self) -> &Sources {
        &self.sources
    }

    /// LSP values are returned as their standard wire shape, with paths rooted
    /// at `file:///`. Adapters map those URIs to their host workspace root.
    pub fn request(
        &self,
        method: &str,
        params: impl std::borrow::Borrow<serde_json::Value>,
    ) -> Result<serde_json::Value, TypeScriptError> {
        let params = params.borrow();
        let _scope = self.region.enter();
        let service = self.service.as_ref().expect("live service");
        // The language service panics for a file it does not have.
        let uri = params["textDocument"]["uri"].as_str();
        let file = uri
            .map(|uri| protocol::DocumentUri(uri.into()).file_name())
            .or_else(|| Some(params["data"]["fileName"].as_str()?.to_owned()));
        if let Some(file) = &file {
            if self.program.get_source_file(file).is_none() {
                return Err(TypeScriptError::Analysis(format!(
                    "`{file}` is not part of the program"
                )));
            }
            // The language service panics for a file that the registry was not prepared for.
            if matches!(method, "textDocument/completion" | "completionItem/resolve")
                && !self.auto_imports.serves(self, file)
            {
                self.prepare_auto_imports(file);
            }
        }
        let raw = match request_json(params, 0) {
            Some(value) => value,
            None => tsrs_core::json::unmarshal(&params.to_string())
                .map_err(TypeScriptError::Analysis)?,
        };
        macro_rules! parse {
            ($ty:ty) => {
                <$ty>::from_json(&raw).map_err(|e| TypeScriptError::Analysis(e.to_string()))?
            };
        }
        macro_rules! result {
            ($value:expr) => {{
                let value = $value.map_err(|e| TypeScriptError::Analysis(e.to_string()))?;
                Ok(json_value(value.to_json()))
            }};
        }
        match method {
            "textDocument/completion" => {
                let p = parse!(protocol::CompletionParams);
                let complete = || {
                    service.provide_completion(
                        &self.context,
                        &p.text_document.uri,
                        p.position,
                        p.context.as_ref(),
                    )
                };
                let mut list = complete();
                // Identifier positions offer module exports too. Like upstream's
                // server, prepare the registry on first need and retry once.
                if matches!(&list, Err(error) if tsrs_ls::is_err_needs_auto_imports(error)) {
                    self.prepare_auto_imports(&p.text_document.uri.file_name());
                    list = complete();
                }
                let list = list.map_err(|e| TypeScriptError::Analysis(e.to_string()))?;
                let mut list = json_value(list.to_json());
                if !typings::is_generator(&p.text_document.uri.file_name()) {
                    if let Some(items) = list["items"].as_array_mut() {
                        items.retain(|item| {
                            let module = &item["data"]["autoImport"]["moduleSpecifier"];
                            !module
                                .as_str()
                                .is_some_and(|name| name.starts_with("@salp/"))
                        });
                    }
                }
                Ok(list)
            }
            "textDocument/hover" => {
                let p = parse!(protocol::HoverParams);
                result!(service.provide_hover(&self.context, &p))
            }
            "textDocument/definition" => {
                let p = parse!(protocol::DefinitionParams);
                result!(service.provide_definition(&self.context, &p.text_document.uri, p.position))
            }
            "textDocument/references" => {
                let p = parse!(protocol::ReferenceParams);
                result!(service.provide_references(&self.context, &p, None))
            }
            "textDocument/rename" => {
                let p = parse!(protocol::RenameParams);
                result!(service.provide_rename(&self.context, &p, None))
            }
            "textDocument/prepareRename" => {
                let p = parse!(protocol::TextDocumentPositionParams);
                let info =
                    service.get_rename_info(&self.context, "", &p.text_document.uri, p.position);
                if info.can_rename {
                    Ok(
                        serde_json::json!({"range":json_value(info.trigger_span.to_json()),"placeholder":info.display_name}),
                    )
                } else {
                    Ok(serde_json::Value::Null)
                }
            }
            "completionItem/resolve" => {
                let item = parse!(protocol::CompletionItem);
                let data = match &raw {
                    tsrs_core::json::Value::Object(object) => object
                        .get("data")
                        .and_then(|data| protocol::CompletionItemData::from_json(data).ok()),
                    _ => None,
                };
                result!(service.resolve_completion_item(&self.context, item, data.as_ref()))
            }
            "textDocument/diagnostic" => {
                let p = parse!(protocol::DocumentDiagnosticParams);
                result!(service.provide_diagnostics(&self.context, &p.text_document.uri))
            }
            "textDocument/signatureHelp" => {
                let p = parse!(protocol::SignatureHelpParams);
                result!(service.provide_signature_help(
                    &self.context,
                    &p.text_document.uri,
                    p.position,
                    p.context.as_ref()
                ))
            }
            "textDocument/documentSymbol" => {
                let p = parse!(protocol::DocumentSymbolParams);
                result!(service.provide_document_symbols(&self.context, &p.text_document.uri))
            }
            "textDocument/foldingRange" => {
                let p = parse!(protocol::FoldingRangeParams);
                result!(service.provide_folding_range(&self.context, &p.text_document.uri))
            }
            _ => Err(TypeScriptError::Analysis(format!(
                "unsupported request {method}"
            ))),
        }
    }

    fn prepare_auto_imports(&self, file_name: &str) {
        if !autoimport::SUPPORTED {
            return;
        }
        // The registry asks the checker about missing packages while it allocates in a
        // region that it frees at the end. A checker created there would keep its first
        // diagnostics in freed memory, so create it in the project's region before.
        {
            let _scope = self.region.enter();
            if !self.program.unresolved_package_names().is_empty() {
                drop(self.program.get_type_checker(&self.context));
            }
        }
        let host = &self.host;
        self.auto_imports
            .prepare(self, &host.fs, file_name, &host.get_preferences(file_name));
    }

    pub fn diagnostics(&self, path: &str) -> Result<Vec<lsp_types::Diagnostic>, TypeScriptError> {
        let _scope = self.region.enter();
        let uri = lsconv::file_name_to_document_uri(&absolute(path));
        let file = uri.file_name();
        if self.program.get_source_file(&file).is_none() {
            return Err(TypeScriptError::Analysis(format!(
                "`{file}` is not part of the program"
            )));
        }
        // Keep the service's protocol conversion, without serializing and
        // reparsing a request or cloning the entire diagnostic response.
        let report = self
            .service
            .as_ref()
            .expect("live service")
            .provide_diagnostics(&self.context, &uri)
            .map_err(|error| TypeScriptError::Analysis(error.to_string()))?;
        let mut value = json_value(report.to_json());
        let Some(items) = value.get_mut("items") else {
            return Ok(Vec::new());
        };
        salp_json::from_value(items.take()).map_err(|e| TypeScriptError::Analysis(e.to_string()))
    }

    pub fn source(&self, path: &str) -> Option<String> {
        let _scope = self.region.enter();
        self.service
            .as_ref()?
            .read_file(path)
            .or_else(|| self.service.as_ref()?.read_file(&absolute(path)))
    }

    pub fn contains(&self, path: &str) -> bool {
        self.contains_absolute(&absolute(path))
    }

    fn contains_absolute(&self, path: &str) -> bool {
        let _scope = self.region.enter();
        self.program.get_source_file(path).is_some()
    }

    /// Configuration and dependency-version problems, attributed once to their
    /// source file rather than copied onto every script.
    pub fn configuration_diagnostics(&self) -> Vec<TypeCheckDiagnostic> {
        let _scope = self.region.enter();
        let mut diagnostics = self.setup_diagnostics.clone();
        let globals = self
            .program
            .get_config_file_parsing_diagnostics()
            .into_iter()
            .chain(self.program.get_program_diagnostics())
            .chain(self.program.get_global_diagnostics(&self.context));
        for diagnostic in globals {
            let path = diagnostic
                .file()
                .map(|file| file.file_name().trim_start_matches('/').to_owned())
                .filter(|path| self.sources.files.contains_key(path))
                .or_else(|| configuration_diagnostic_path(&self.sources));
            let text = diagnostic.file().map(|file| file.text()).unwrap_or("");
            let position = |offset: usize| {
                let before = &text[..offset.min(text.len())];
                lsp_types::Position::new(
                    before.bytes().filter(|&b| b == b'\n').count() as u32,
                    before
                        .rsplit('\n')
                        .next()
                        .unwrap_or("")
                        .encode_utf16()
                        .count() as u32,
                )
            };
            let severity = match diagnostic.category() as u8 {
                0 => lsp_types::DiagnosticSeverity::WARNING,
                1 => lsp_types::DiagnosticSeverity::ERROR,
                _ => lsp_types::DiagnosticSeverity::INFORMATION,
            };
            diagnostics.push(TypeCheckDiagnostic {
                path,
                diagnostic: lsp_types::Diagnostic {
                    range: lsp_types::Range::new(
                        position(diagnostic.pos().unwrap_or(0) as usize),
                        position(diagnostic.end().unwrap_or(0) as usize),
                    ),
                    severity: Some(severity),
                    code: Some(lsp_types::NumberOrString::Number(diagnostic.code())),
                    source: Some("ts".into()),
                    message: diagnostic.localize(),
                    ..Default::default()
                },
            });
        }
        diagnostics
    }

    pub fn check(&self) -> Result<TypeCheckReport, TypeScriptError> {
        let _scope = self.region.enter();
        let mut report = TypeCheckReport {
            engine: ENGINE.into(),
            files: 0,
            errors: 0,
            warnings: 0,
            diagnostics: self.configuration_diagnostics(),
        };
        for path in self.sources.files.keys().filter(|path| {
            is_script(path)
                && !is_declaration(path)
                && !path.split('/').any(|segment| segment == "node_modules")
        }) {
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
        report.errors = report
            .diagnostics
            .iter()
            .filter(|d| d.diagnostic.severity == Some(lsp_types::DiagnosticSeverity::ERROR))
            .count();
        report.warnings = report
            .diagnostics
            .iter()
            .filter(|d| d.diagnostic.severity == Some(lsp_types::DiagnosticSeverity::WARNING))
            .count();
        Ok(report)
    }
}

impl Drop for TypeScriptProject {
    fn drop(&mut self) {
        self.service.take();
        // SAFETY: the service is gone and no checker is held. Retired shells from
        // `reuse_program` share processed data with the live program; free those
        // first, then the live program including shared data.
        unsafe {
            for previous in self.retired_programs.drain(..) {
                tsrs_compiler::free_program(previous);
            }
            tsrs_compiler::free_unshared_program(self.program);
        }
    }
}

fn absolute(path: &str) -> String {
    if path.starts_with("bundled:///") {
        return path.to_owned();
    }
    let mut absolute = String::with_capacity(path.len() + 1);
    absolute.push('/');
    let path = path.trim_start_matches(['/', '\\']);
    if path.contains('\\') {
        absolute.push_str(&path.replace('\\', "/"));
    } else {
        absolute.push_str(path);
    }
    absolute
}

fn configuration_path(sources: &Sources) -> Option<String> {
    sources.config.clone().or_else(|| {
        ["tsconfig.json", "jsconfig.json"]
            .into_iter()
            .find(|path| sources.files.contains_key(*path))
            .map(str::to_owned)
    })
}

/// The authored location for project-wide errors without an upstream span.
pub fn configuration_diagnostic_path(sources: &Sources) -> Option<String> {
    configuration_path(sources).or_else(|| {
        sources
            .files
            .keys()
            .find(|path| {
                is_script(path)
                    && !is_declaration(path)
                    && !path.split('/').any(|part| part == "node_modules")
            })
            .cloned()
    })
}

pub fn is_script(path: &str) -> bool {
    path.rsplit_once('.').is_some_and(|(_, extension)| {
        ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"]
            .iter()
            .any(|script| extension.eq_ignore_ascii_case(script))
    })
}

/// Whether `path` is a script of the project itself, not of an installed package.
fn is_authored_script(path: &str) -> bool {
    is_script(path) && !path.split('/').any(|segment| segment == "node_modules")
}

pub fn is_declaration(path: &str) -> bool {
    [".d.ts", ".d.mts", ".d.cts"]
        .iter()
        .any(|ext| path.ends_with(ext))
}

/// Convert the already decoded LSP request without printing and reparsing it.
/// As in tsrs unmarshal, all numbers (including integers) are doubles.
fn request_json(value: &serde_json::Value, depth: usize) -> Option<tsrs_core::json::Value> {
    use serde_json::Value;
    use tsrs_core::json::{JsonMap, Value as Json};
    // Beyond serde_json's normal recursion limit, defer to tsrs so its own
    // depth check and error offsets still apply to hand-built requests.
    if depth == 128 {
        return None;
    }
    Some(match value {
        Value::Null => Json::Null,
        Value::Bool(v) => Json::Bool(*v),
        Value::Number(n) => Json::Number(n.as_f64()?),
        Value::String(s) => Json::String(s.clone()),
        Value::Array(values) => {
            let mut array = Vec::with_capacity(values.len());
            for item in values {
                array.push(request_json(item, depth + 1)?);
            }
            Json::Array(array)
        }
        Value::Object(values) => {
            let mut object = JsonMap::with_capacity(values.len());
            for (key, item) in values {
                object.insert(key.clone(), request_json(item, depth + 1)?);
            }
            Json::Object(object)
        }
    })
}

/// The same document as a `serde_json` value, moving its strings.
fn json_value(value: tsrs_core::json::Value) -> serde_json::Value {
    use serde_json::Value;
    use tsrs_core::json::Value as Json;
    /// Every integer below this is exact in an `f64`.
    const EXACT: f64 = (1_u64 << 53) as f64;
    match value {
        Json::Null => Value::Null,
        Json::Bool(value) => Value::Bool(value),
        Json::Number(value) if value.fract() == 0.0 && value.abs() < EXACT => {
            Value::from(value as i64)
        }
        Json::Number(value) => Value::from(value),
        Json::Integer(value) => Value::from(value),
        Json::String(value) => Value::String(value),
        Json::Array(values) => values.into_iter().map(json_value).collect(),
        Json::Object(members) => members
            .into_iter()
            .map(|(name, value)| (name, json_value(value)))
            .collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn direct_diagnostics_match_the_language_service_response() {
        let project = TypeScriptProject::new(Sources {
            files: BTreeMap::from([(
                "a b.ts".into(),
                Revision::from("const x: string = 42;\nconst y = '😀';"),
            )]),
            config: None,
        })
        .unwrap();
        let report = project
            .request(
                "textDocument/diagnostic",
                serde_json::json!({"textDocument":{"uri":"file:///a%20b.ts"}}),
            )
            .unwrap();
        let expected: Vec<lsp_types::Diagnostic> =
            serde_json::from_value(report["items"].clone()).unwrap();
        assert!(!expected.is_empty());
        assert_eq!(project.diagnostics("a b.ts").unwrap(), expected);
        assert!(project.diagnostics("missing.ts").is_err());
    }

    #[test]
    fn request_values_match_the_tsrs_wire_decoder() {
        let params = serde_json::json!({
            "textDocument": {"uri": "file:///a%20b.ts"},
            "position": {"line": 0, "character": 17},
            "data": [null, true, "é😀\n\"\\", 1.25, -0.0, i64::MIN, u64::MAX, 1e300, {}, []],
        });
        let expected = tsrs_core::json::unmarshal(&params.to_string()).unwrap();
        assert_eq!(request_json(&params, 0).unwrap(), expected);
        assert!(request_json(&params, 128).is_none());
    }

    #[test]
    fn json_values_are_what_their_text_reads_back_as() {
        use tsrs_core::json::{marshal, unmarshal, Value};
        let source = r#"{"a":[1,-2,0,0.5,1e300,null,true],"b":{"c":"\u00e9\n","d":{}}}"#;
        for value in [
            unmarshal(source).unwrap(),
            Value::Integer(i64::MIN),
            Value::Integer(i64::MAX),
        ] {
            let text = marshal(&value).unwrap();
            assert_eq!(
                super::json_value(value),
                serde_json::from_str::<serde_json::Value>(&text).unwrap()
            );
        }
    }

    #[test]
    fn script_paths_match_their_extension_in_any_case() {
        for path in ["main.ts", "a.d.ts", "UI.TSX", "dir/x.Mjs", "lib.cjs", ".js"] {
            assert!(is_script(path), "{path}");
        }
        for path in [
            "main.json",
            "ts",
            "dir.ts/file",
            "x.tss",
            "x.t",
            "x.",
            "notes",
        ] {
            assert!(!is_script(path), "{path}");
        }
    }

    #[test]
    fn javascript_type_checking_is_opt_in_but_typescript_stays_strict() {
        let source = "export function identity(value) { return value; }\n/** @type {string} */\nexport const text = 42;";
        let mut files = BTreeMap::new();
        for extension in ["js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts"] {
            files.insert(format!("main-{extension}.{extension}"), source.into());
        }
        let project = TypeScriptProject::new(Sources {
            files,
            config: None,
        })
        .unwrap();
        for extension in ["js", "jsx", "mjs", "cjs"] {
            let path = format!("main-{extension}.{extension}");
            assert!(project.contains(&path), "{path}");
            let diagnostics = project.diagnostics(&path).unwrap();
            assert!(diagnostics.is_empty(), "{extension}: {diagnostics:?}");
        }
        for extension in ["ts", "tsx", "mts", "cts"] {
            let path = format!("main-{extension}.{extension}");
            assert!(project.contains(&path), "{path}");
            let diagnostics = project.diagnostics(&path).unwrap();
            assert!(
                diagnostics
                    .iter()
                    .any(|d| d.code == Some(lsp_types::NumberOrString::Number(7006))),
                "{extension}: {diagnostics:?}"
            );
        }
    }

    #[test]
    fn positions_follow_the_lines_of_an_edited_script() {
        let sources = |helper: &str| Sources {
            files: BTreeMap::from([
                ("helper.ts".into(), helper.into()),
                (
                    "main.ts".into(),
                    "import { help } from './helper';\nhelp();".into(),
                ),
            ]),
            config: None,
        };
        let start = |project: &TypeScriptProject| {
            let found = project
                .request(
                    "textDocument/references",
                    serde_json::json!({
                        "textDocument": {"uri": "file:///main.ts"},
                        "position": {"line": 1, "character": 1},
                        "context": {"includeDeclaration": true},
                    }),
                )
                .unwrap();
            let found = found.as_array().unwrap();
            let helper = found
                .iter()
                .find(|place| place["uri"] == "file:///helper.ts");
            let start = &helper.unwrap()["range"]["start"];
            (
                start["line"].as_u64().unwrap(),
                start["character"].as_u64().unwrap(),
            )
        };
        let mut project = TypeScriptProject::new(sources("export function help() {}")).unwrap();
        assert_eq!(start(&project), (0, 16));
        for (edited, expected) in [
            ("\n\nexport function help() {}", (2, 16)),
            // Characters count as UTF-16 once the text isn't ASCII any more.
            ("/* \u{1f600}\u{e9} */ export function help() {}", (0, 26)),
            ("export function help() {}", (0, 16)),
        ] {
            assert!(project.try_update_sources(Arc::new(sources(edited))));
            assert_eq!(start(&project), expected, "{edited}");
        }
    }

    #[test]
    fn auto_imports_follow_every_file_that_changed_at_once() {
        let sources = |name: &str| Sources {
            files: BTreeMap::from([
                ("main.ts".into(), "const x = ".into()),
                ("a.ts".into(), format!("export const a{name} = 1;").into()),
                ("b.ts".into(), format!("export const b{name} = 1;").into()),
                (
                    "package.json".into(),
                    r#"{"dependencies":{"one":"1.0.0","two":"1.0.0"}}"#.into(),
                ),
                (
                    "node_modules/one/package.json".into(),
                    r#"{"name":"one","version":"1.0.0","types":"index.d.ts"}"#.into(),
                ),
                (
                    "node_modules/one/index.d.ts".into(),
                    format!("export const one{name}: 1;").into(),
                ),
                (
                    "node_modules/two/package.json".into(),
                    r#"{"name":"two","version":"1.0.0","types":"index.d.ts"}"#.into(),
                ),
                (
                    "node_modules/two/index.d.ts".into(),
                    format!("export const two{name}: 1;").into(),
                ),
            ]),
            config: None,
        };
        let offered = |project: &TypeScriptProject| {
            let result = project
                .request(
                    "textDocument/completion",
                    serde_json::json!({
                        "textDocument": {"uri": "file:///main.ts"},
                        "position": {"line": 0, "character": 10},
                    }),
                )
                .unwrap();
            let items = result["items"].as_array().unwrap();
            let labels = items.iter().filter_map(|item| item["label"].as_str());
            labels
                .filter(|label| label.ends_with("Old") || label.ends_with("New"))
                .map(str::to_owned)
                .collect::<std::collections::BTreeSet<_>>()
        };
        let old = TypeScriptProject::new(sources("Old")).unwrap();
        let names = |name: &str| ["a", "b", "one", "two"].map(|file| format!("{file}{name}"));
        assert_eq!(offered(&old), names("Old").into());
        let new = TypeScriptProject::new(sources("New")).unwrap();
        new.inherit_auto_imports(&old);
        drop(old);
        assert_eq!(offered(&new), names("New").into());
    }

    #[test]
    fn worker_and_browser_libraries_check_hover_and_open() {
        for (lib, name, other) in [
            ("WebWorker", "importScripts", "document"),
            ("DOM", "document", "importScripts"),
        ] {
            let config = format!(r#"{{"compilerOptions":{{"lib":["ES2022","{lib}"]}}}}"#);
            let project = TypeScriptProject::new(Sources {
                files: BTreeMap::from([
                    ("main.ts".into(), format!("{name};\n{other};\n").into()),
                    ("tsconfig.json".into(), config.into()),
                ]),
                config: None,
            })
            .unwrap();
            let diagnostics = project.diagnostics("main.ts").unwrap();
            assert!(!diagnostics.is_empty(), "{lib}");
            assert!(
                diagnostics.iter().all(|d| d.range.start.line == 1),
                "{diagnostics:?}"
            );
            let at = serde_json::json!({
                "textDocument": {"uri": "file:///main.ts"},
                "position": {"line": 0, "character": 1},
            });
            let hover = project.request("textDocument/hover", at.clone()).unwrap();
            assert!(
                hover.to_string().contains("developer.mozilla.org"),
                "{hover}"
            );
            // The reported range selects the declaration in the text that the editor opens.
            let found = project.request("textDocument/definition", at).unwrap();
            let link = &found[0];
            let path = format!("bundled:///libs/lib.{}.d.ts", lib.to_lowercase());
            assert_eq!(link["targetUri"], path.as_str(), "{found}");
            let start = &link["targetSelectionRange"]["start"];
            let text = project.source(&path).unwrap();
            let line = text
                .lines()
                .nth(start["line"].as_u64().unwrap() as usize)
                .unwrap();
            let column = start["character"].as_u64().unwrap() as usize;
            assert!(line[column..].starts_with(name), "{line}");
        }
    }

    #[test]
    fn requests_for_files_outside_the_program_are_errors() {
        let project = TypeScriptProject::new(Sources {
            files: BTreeMap::from([
                ("main.ts".into(), "export {};".into()),
                ("tsconfig.json".into(), "{}".into()),
            ]),
            config: None,
        })
        .unwrap();
        for path in ["tsconfig.json", "missing.ts"] {
            let uri = lsconv::file_name_to_document_uri(&absolute(path)).to_string();
            let error = project.diagnostics(path).unwrap_err().to_string();
            assert!(error.contains(path), "{error}");
            let params = serde_json::json!({
                "textDocument": {"uri": uri},
                "position": {"line": 0, "character": 0},
            });
            for method in ["textDocument/hover", "textDocument/definition"] {
                assert!(project.request(method, params.clone()).is_err(), "{method}");
            }
        }
    }

    #[test]
    fn unchecked_javascript_still_reports_invalid_syntax() {
        let project = TypeScriptProject::new(Sources {
            files: BTreeMap::from([("main.js".into(), "const value = ;".into())]),
            config: None,
        })
        .unwrap();
        let diagnostics = project.diagnostics("main.js").unwrap();
        assert!(
            diagnostics
                .iter()
                .any(|d| d.code == Some(lsp_types::NumberOrString::Number(1109))),
            "{diagnostics:?}"
        );
    }

    #[test]
    fn reuse_ignores_only_existing_unread_json() {
        let mut sources = Sources { files: BTreeMap::from([
            ("main.ts".into(), "import settings from './settings.json'; settings.value;".into()),
            ("settings.json".into(), r#"{"value":1}"#.into()),
            ("unused.json".into(), r#"{"value":1}"#.into()),
            ("manifest.json".into(), "{}".into()),
            ("custom.json".into(), r#"{"compilerOptions":{"resolveJsonModule":true,"module":"esnext","moduleResolution":"bundler"}}"#.into()),
            ("tsconfig.json".into(), r#"{"extends":"./custom.json","include":["main.ts"]}"#.into()),
        ]), config: None };
        let mut project = TypeScriptProject::new(sources.clone()).unwrap();
        project.request("textDocument/hover", serde_json::json!({"textDocument":{"uri":"file:///main.ts"},"position":{"line":0,"character":52}})).unwrap();
        sources
            .files
            .insert("unused.json".into(), r#"{"value":2}"#.into());
        assert!(project.try_update_sources(Arc::new(sources.clone())));
        for path in [
            "main.ts",
            "settings.json",
            "custom.json",
            "tsconfig.json",
            "manifest.json",
        ] {
            let mut changed = sources.clone();
            changed
                .files
                .insert(path.into(), r#"{"changed":true}"#.into());
            assert!(!project.try_update_sources(Arc::new(changed)), "{path}");
        }
        let mut changed = sources.clone();
        changed.files.insert("new.json".into(), "{}".into());
        assert!(!project.try_update_sources(Arc::new(changed)));
        sources.files.remove("unused.json");
        assert!(!project.try_update_sources(Arc::new(sources.clone())));
    }

    #[test]
    fn single_script_edit_reuses_program_without_full_rebuild() {
        let mut sources = Sources {
            files: BTreeMap::from([
                (
                    "main.ts".into(),
                    "export const value: number = 1;\nvalue.\n".into(),
                ),
                (
                    "helper.ts".into(),
                    "export function helper(): number { return 2; }\n".into(),
                ),
            ]),
            config: None,
        };
        let mut project = TypeScriptProject::new(sources.clone()).unwrap();
        let before = project
            .request(
                "textDocument/completion",
                serde_json::json!({
                    "textDocument":{"uri":"file:///main.ts"},
                    "position":{"line":1,"character":6}
                }),
            )
            .unwrap();
        assert!(
            before["items"]
                .as_array()
                .unwrap()
                .iter()
                .any(|item| item["label"] == "toFixed"),
            "{before}"
        );
        sources.files.insert(
            "main.ts".into(),
            "export const value: number = 1;\nvalue.to\n".into(),
        );
        assert!(
            project.try_update_sources(Arc::new(sources.clone())),
            "single script edit should reuse the program"
        );
        let after = project
            .request(
                "textDocument/completion",
                serde_json::json!({
                    "textDocument":{"uri":"file:///main.ts"},
                    "position":{"line":1,"character":8}
                }),
            )
            .unwrap();
        assert!(
            after["items"]
                .as_array()
                .unwrap()
                .iter()
                .any(|item| item["label"] == "toFixed"),
            "{after}"
        );
        // Import-shape changes still force a rebuild.
        sources.files.insert(
            "main.ts".into(),
            "import { helper } from './helper';\nhelper();\n".into(),
        );
        assert!(!project.try_update_sources(Arc::new(sources)));
    }

    #[test]
    fn completion_works_in_files_that_import_nothing() {
        let project = TypeScriptProject::new(Sources {
            files: BTreeMap::from([
                (
                    "main.ts".into(),
                    "import settings from './settings.json';\nimport { ping } from 'pkg';\nsettings;\nping();\nhel\n"
                        .into(),
                ),
                ("helper.ts".into(), "export const helper = 1;\n".into()),
                ("settings.json".into(), "{\"value\": hel }".into()),
                (
                    "node_modules/pkg/package.json".into(),
                    r#"{"name":"pkg","version":"1.0.0","types":"index.d.ts"}"#.into(),
                ),
                (
                    "node_modules/pkg/index.d.ts".into(),
                    "export declare function ping(): void;\nhel\n".into(),
                ),
                (
                    "tsconfig.json".into(),
                    r#"{"compilerOptions":{"resolveJsonModule":true,"module":"esnext","moduleResolution":"bundler"}}"#
                        .into(),
                ),
            ]),
            config: None,
        })
        .unwrap();
        let complete = |path: &str, line: u32, character: u32| {
            assert!(project.contains(path), "{path}");
            project
                .request(
                    "textDocument/completion",
                    serde_json::json!({
                        "textDocument": {"uri": format!("file:///{path}")},
                        "position": {"line": line, "character": character},
                    }),
                )
                .unwrap()
        };
        let labels = |list: &serde_json::Value| -> Vec<String> {
            let items = list["items"].as_array().cloned().unwrap_or_default();
            items
                .iter()
                .map(|item| item["label"].as_str().unwrap().to_owned())
                .collect()
        };
        for _ in 0..2 {
            let main = labels(&complete("main.ts", 4, 3));
            assert!(main.contains(&"helper".to_owned()), "{main:?}");
            complete("settings.json", 0, 13);
            let declaration = labels(&complete("node_modules/pkg/index.d.ts", 1, 3));
            assert!(
                declaration.contains(&"helper".to_owned()),
                "{declaration:?}"
            );
        }
    }

    #[test]
    fn edits_of_scripts_outside_of_the_program_do_not_panic() {
        let source = |edit: usize| Sources {
            files: BTreeMap::from([
                ("main.ts".into(), "export const value = 1;\n".into()),
                (
                    "other/unused.ts".into(),
                    format!("export const edit = {edit};\n").into(),
                ),
                ("tsconfig.json".into(), r#"{"include":["main.ts"]}"#.into()),
            ]),
            config: None,
        };
        let mut project = TypeScriptProject::new(source(0)).unwrap();
        assert!(!project.contains("other/unused.ts"));
        // More often than programs may be reused, as this reuses none.
        for edit in 1..=MAX_PROGRAM_REUSES + 1 {
            assert!(project.try_update_sources(Arc::new(source(edit))));
        }
        assert_eq!(project.diagnostics("main.ts").unwrap(), []);
    }

    /// Runs in a process of its own: tsrs reads the variable once, and a mistake may end the process.
    #[test]
    fn edits_with_missing_packages_use_no_freed_memory() {
        let test = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "--ignored", "tests::edit_with_a_missing_package"])
            .env("TSRS_ARENA_POISON", "1")
            .output()
            .unwrap();
        let output = String::from_utf8_lossy(&test.stdout);
        assert!(
            test.status.success() && output.contains("1 passed"),
            "{}\n{output}\n{}",
            test.status,
            String::from_utf8_lossy(&test.stderr)
        );
    }

    #[test]
    #[ignore = "run by edits_with_missing_packages_use_no_freed_memory"]
    fn edit_with_a_missing_package() {
        let source = |edit: usize| {
            let main = format!(
                "import {{ gone }} from 'missing';
gone.call({edit});
export const text: string = {edit};
"
            );
            Sources {
                files: BTreeMap::from([
                    ("main.ts".into(), main.into()),
                    // The checker finds these while it is created.
                    ("one.ts".into(), "const twice = 1;\n".into()),
                    ("two.ts".into(), "const twice = 2;\n".into()),
                ]),
                config: None,
            }
        };
        let mut project = TypeScriptProject::new(source(0)).unwrap();
        let found = serde_json::to_value(project.check().unwrap()).unwrap();
        assert!(found["errors"].as_u64() >= Some(3), "{found}");
        for edit in 1..4 {
            assert!(project.try_update_sources(Arc::new(source(edit))));
            let again = serde_json::to_value(project.check().unwrap()).unwrap();
            assert_eq!(again, found);
        }
    }

    #[test]
    fn in_place_script_reuse_is_bounded_so_a_rebuild_reclaims_memory() {
        let source = |edit: usize| Sources {
            files: BTreeMap::from([(
                "main.ts".into(),
                format!("export const value: number = {edit};\n").into(),
            )]),
            config: None,
        };
        let mut project = TypeScriptProject::new(source(0)).unwrap();
        let reused = (1..=MAX_PROGRAM_REUSES + 1)
            .filter(|edit| project.try_update_sources(Arc::new(source(*edit))))
            .count();
        assert_eq!(reused, MAX_PROGRAM_REUSES);
    }

    #[test]
    fn rejected_capture_keeps_the_last_accepted_unread_json() {
        let mut sources = Sources {
            files: BTreeMap::from([
                ("data.json".into(), "1".into()),
                ("main.ts".into(), "export {};".into()),
                ("package.json".into(), "{}".into()),
            ]),
            config: None,
        };
        let mut project = TypeScriptProject::new(sources.clone()).unwrap();
        sources.files.insert("data.json".into(), "2".into());
        assert!(project.try_update_sources(Arc::new(sources.clone())));
        sources.files.insert("data.json".into(), "3".into());
        sources
            .files
            .insert("package.json".into(), r#"{"type":"module"}"#.into());
        assert!(!project.try_update_sources(Arc::new(sources)));
        assert_eq!(project.source("data.json").as_deref(), Some("2"));
    }

    #[test]
    fn first_lazy_json_read_observes_updates_and_then_invalidates() {
        let mut sources = Sources {
            files: BTreeMap::from([
                ("main.ts".into(), "export const value = 1;".into()),
                ("unused.json".into(), r#"{"value":1}"#.into()),
            ]),
            config: None,
        };
        let mut project = TypeScriptProject::new(sources.clone()).unwrap();
        sources.files.insert(
            "unused.json".into(),
            r#"{"value":"latest and longer"}"#.into(),
        );
        assert!(project.try_update_sources(Arc::new(sources.clone())));
        assert_eq!(
            project.sources().files["unused.json"].as_ref(),
            r#"{"value":"latest and longer"}"#
        );
        assert_eq!(
            project.source("unused.json").as_deref(),
            Some(r#"{"value":"latest and longer"}"#)
        );
        // Once a lazy consumer has read it, changing it must rebuild instead.
        sources.files.insert("unused.json".into(), "{}".into());
        assert!(!project.try_update_sources(Arc::new(sources)));
    }

    #[test]
    fn checking_overrides_emit_enabled_project_configs() {
        let project = TypeScriptProject::new(Sources {
            files: BTreeMap::from([
                (
                    "tsconfig.json".into(),
                    r#"{"compilerOptions":{"allowJs":true,"checkJs":false,"noEmit":false}}"#.into(),
                ),
                ("main.js".into(), "const count = 3;".into()),
            ]),
            config: None,
        })
        .unwrap();
        let report = project.check().unwrap();
        assert_eq!(report.files, 1);
        assert_eq!(report.errors, 0, "{:?}", report.diagnostics);
    }

    #[test]
    fn checks_types_and_navigates_between_modules() {
        let project = TypeScriptProject::new(Sources {
            files: BTreeMap::from([
                ("a.ts".into(), "export const count: number = 3;".into()),
                (
                    "b.ts".into(),
                    "import { count } from './a';\nconst value: string = count;\ncount.toFixed();"
                        .into(),
                ),
            ]),
            config: None,
        })
        .unwrap();
        assert!(project
            .diagnostics("b.ts")
            .unwrap()
            .iter()
            .any(|d| d.code == Some(lsp_types::NumberOrString::Number(2322))));
        let definition = project.request("textDocument/definition", serde_json::json!({"textDocument":{"uri":"file:///b.ts"},"position":{"line":1,"character":22}})).unwrap();
        assert!(
            definition.to_string().contains("file:///a.ts"),
            "{definition}"
        );
    }

    #[test]
    fn generators_know_the_modules_salp_provides() {
        let source = "import { Collection } from '@salp/generator-scripts';\nimport { parse } from '@salp/json';\nimport { resolve_relative } from '@salp/path';\nconst files = new Collection();\nfiles.add('./gem.json', parse('{}'), ['@extend(./base.json)'] as const);\nfiles.add(resolve_relative('BP/a.gen.ts', './b.bin'), new Uint8Array());\nfiles.add(1, {});\nexport default files;\n";
        let project = TypeScriptProject::new(Sources {
            files: BTreeMap::from([("BP/items/gems.gen.ts".into(), source.into())]),
            config: None,
        })
        .unwrap();
        let codes = project
            .diagnostics("BP/items/gems.gen.ts")
            .unwrap()
            .into_iter()
            .map(|finding| (finding.range.start.line, finding.code))
            .collect::<Vec<_>>();
        // Only the number that isn't a path.
        assert_eq!(codes, [(6, Some(lsp_types::NumberOrString::Number(2345)))]);
    }

    #[test]
    fn game_scripts_are_not_offered_the_modules_of_generators() {
        let script = "import { parse } from '@salp/json';\nconst x = \n";
        let offers = |project: &TypeScriptProject, path: &str| {
            let list = project.request("textDocument/completion", serde_json::json!({"textDocument":{"uri":format!("file:///{path}")},"position":{"line":1,"character":10}})).unwrap();
            let items = list["items"].as_array().unwrap();
            assert!(items.iter().any(|item| item["label"] == "helper"));
            items.iter().any(|item| item["label"] == "Collection")
        };
        let unresolved = |project: &TypeScriptProject| {
            let findings = project.diagnostics("BP/scripts/main.ts").unwrap();
            findings
                .iter()
                .any(|finding| finding.code == Some(lsp_types::NumberOrString::Number(2307)))
        };
        let mut files = BTreeMap::from([
            ("BP/scripts/main.ts".into(), script.into()),
            (
                "BP/scripts/helper.ts".into(),
                "export const helper = 1;".into(),
            ),
        ]);
        let game = TypeScriptProject::new(Sources {
            files: files.clone(),
            config: None,
        })
        .unwrap();
        assert!(unresolved(&game));
        assert!(!offers(&game, "BP/scripts/main.ts"));

        files.insert("BP/items/gems.gen.ts".into(), script.into());
        let mixed = TypeScriptProject::new(Sources {
            files,
            config: None,
        })
        .unwrap();
        // A generator could import this script, which then may use the modules.
        assert!(!unresolved(&mixed));
        assert!(!offers(&mixed, "BP/scripts/main.ts"));
        assert!(offers(&mixed, "BP/items/gems.gen.ts"));
    }

    #[test]
    fn declarations_of_the_project_replace_those_of_salp() {
        let project = TypeScriptProject::new(Sources {
            files: BTreeMap::from([
                (
                    "types/salp.d.ts".into(),
                    "declare module '@salp/generator-scripts' { export const own: number; }".into(),
                ),
                (
                    "BP/items/gems.gen.ts".into(),
                    "import { own } from '@salp/generator-scripts';\nexport default own;\n".into(),
                ),
            ]),
            config: None,
        })
        .unwrap();
        assert_eq!(project.diagnostics("BP/items/gems.gen.ts").unwrap(), []);
    }

    #[test]
    fn installed_script_api_completion_diagnostics_and_docs() {
        let source = "import { world } from '@minecraft/server';\nworld.sendMessage(123);\nworld.";
        let project = TypeScriptProject::new(Sources {
            files: BTreeMap::from([
                ("BP/scripts/main.ts".into(), source.into()),
                (
                    "node_modules/@minecraft/server/package.json".into(),
                    r#"{"name":"@minecraft/server","version":"1.18.0","types":"index.d.ts"}"#.into(),
                ),
                (
                    "node_modules/@minecraft/server/index.d.ts".into(),
                    "export class World {\n  /** Send a message to players. */\n  sendMessage(message: string): void;\n}\nexport const world: World;\n".into(),
                ),
            ]),
            config: None,
        })
        .unwrap();
        let diagnostics = project.diagnostics("BP/scripts/main.ts").unwrap();
        assert!(
            diagnostics
                .iter()
                .any(|d| d.code == Some(lsp_types::NumberOrString::Number(2345))),
            "{diagnostics:?}"
        );
        assert!(
            !diagnostics
                .iter()
                .any(|d| d.code == Some(lsp_types::NumberOrString::Number(2307))),
            "{diagnostics:?}"
        );
        let result = project.request("textDocument/completion", serde_json::json!({"textDocument":{"uri":"file:///BP/scripts/main.ts"},"position":{"line":2,"character":6}})).unwrap();
        let items = result
            .get("items")
            .and_then(serde_json::Value::as_array)
            .unwrap();
        let item = items
            .iter()
            .find(|item| item["label"] == "sendMessage")
            .expect("Script API member")
            .clone();
        let resolved = project.request("completionItem/resolve", item).unwrap();
        assert!(resolved.get("documentation").is_some(), "{resolved}");
    }

    #[test]
    fn identifier_argument_and_member_completion_offer_auto_imports() {
        let main =
            "import { world } from '@minecraft/server';\nconst x = \nworld.getDimension(\nworld.";
        let mut sources = Sources {
            files: BTreeMap::from([
                ("BP/scripts/main.ts".into(), main.into()),
                ("BP/scripts/util.ts".into(), "export function localHelper(): number { return 1; }".into()),
                ("package.json".into(), r#"{"dependencies":{"@minecraft/server":"1.18.0"}}"#.into()),
                (
                    "node_modules/@minecraft/server/package.json".into(),
                    r#"{"name":"@minecraft/server","version":"1.18.0","types":"index.d.ts"}"#.into(),
                ),
                (
                    "node_modules/@minecraft/server/index.d.ts".into(),
                    "export class World {\n  getDimension(id: string): Dimension;\n  sendMessage(message: string): void;\n}\nexport class Dimension {}\nexport const world: World;\nexport const system: unknown;\n".into(),
                ),
            ]),
            config: None,
        };
        let complete = |project: &TypeScriptProject, line: u32, character: u32| {
            let result = project.request("textDocument/completion", serde_json::json!({"textDocument":{"uri":"file:///BP/scripts/main.ts"},"position":{"line":line,"character":character}})).unwrap();
            result["items"].as_array().cloned().unwrap_or_default()
        };
        let has = |items: &[serde_json::Value], label: &str| {
            items.iter().any(|item| item["label"] == label)
        };
        let project = TypeScriptProject::new(sources.clone()).unwrap();
        let identifier = complete(&project, 1, 10);
        assert!(has(&identifier, "world"), "{identifier:?}");
        let argument = complete(&project, 2, 19);
        assert!(has(&argument, "world"), "{argument:?}");
        let member = complete(&project, 3, 6);
        assert!(has(&member, "sendMessage"), "{member:?}");
        for label in ["system", "localHelper"] {
            let item = identifier
                .iter()
                .find(|item| item["label"] == label)
                .unwrap_or_else(|| panic!("auto-import {label}: {identifier:?}"))
                .clone();
            let resolved = project.request("completionItem/resolve", item).unwrap();
            // Adds `import { localHelper } from './util'` or extends the existing import.
            let edits = resolved["additionalTextEdits"].as_array().unwrap();
            assert!(
                edits
                    .iter()
                    .any(|edit| edit["newText"].as_str().unwrap().contains(label)),
                "{label}: {resolved}"
            );
        }

        // A rebuilt checker inherits the registry and still sees new exports.
        sources.files.insert(
            "BP/scripts/util.ts".into(),
            "export function renamedHelper(): number { return 1; }".into(),
        );
        let unused = TypeScriptProject::new(sources.clone()).unwrap();
        unused.inherit_auto_imports(&project);
        drop(project);
        // So does the one after a checker that never completed anything.
        let main = format!("{}\n", sources.files["BP/scripts/main.ts"].as_ref());
        sources
            .files
            .insert("BP/scripts/main.ts".into(), main.into());
        let next = TypeScriptProject::new(sources).unwrap();
        next.inherit_auto_imports(&unused);
        drop(unused);
        let identifier = complete(&next, 1, 10);
        assert!(has(&identifier, "renamedHelper"), "{identifier:?}");
        assert!(!has(&identifier, "localHelper"), "{identifier:?}");
        assert!(has(&identifier, "system"), "{identifier:?}");
    }

    #[test]
    fn missing_script_api_declarations_are_not_implicitly_supplied() {
        let project = TypeScriptProject::new(Sources {
            files: BTreeMap::from([
                (
                    "BP/manifest.json".into(),
                    r#"{"dependencies":[{"module_name":"@minecraft/server","version":"1.18.0"}]}"#
                        .into(),
                ),
                (
                    "BP/scripts/main.ts".into(),
                    "import { world } from '@minecraft/server';\nworld.sendMessage('hi');".into(),
                ),
            ]),
            config: None,
        })
        .unwrap();
        assert!(project
            .source("/node_modules/@minecraft/server/index.d.ts")
            .is_none());
        assert!(project
            .diagnostics("BP/scripts/main.ts")
            .unwrap()
            .iter()
            .any(|finding| finding.code == Some(lsp_types::NumberOrString::Number(2307))));
    }

    #[test]
    fn javascript_jsdoc_and_scope_aware_rename() {
        let project = TypeScriptProject::new(Sources { files: BTreeMap::from([
            ("a.js".into(), "// @ts-check\n/** @type {string} */\nlet value = 1;\nfunction shadow(value) { return value; }\nconsole.log(value);".into()),
        ]), config: None }).unwrap();
        assert!(project.check().unwrap().errors > 0);
        let edits = project.request("textDocument/rename", serde_json::json!({"textDocument":{"uri":"file:///a.js"},"position":{"line":2,"character":5},"newName":"name"})).unwrap();
        let text = edits.to_string();
        assert!(text.contains("name"), "{text}");
        assert!(
            !text.contains("\"line\":3"),
            "shadowed local must stay unchanged: {text}"
        );
    }

    #[test]
    fn reports_invalid_compiler_options_and_honors_paths_and_excludes() {
        let project = TypeScriptProject::new(Sources { files: BTreeMap::from([
            ("tsconfig.json".into(), r#"{"compilerOptions":{"strict":true,"moduleResolution":"bundler","module":"esnext","paths":{"@lib/*":["./lib/*"]}},"include":["main.ts","lib/*.ts"],"exclude":["ignored.ts"]}"#.into()),
            ("main.ts".into(), "import { n } from '@lib/util'; const x: string = n;".into()),
            ("lib/util.ts".into(), "export const n = 3;".into()),
            ("ignored.ts".into(), "const broken: number = 'wrong';".into()),
        ]), config: None }).unwrap();
        let report = project.check().unwrap();
        assert!(report.errors > 0);
        assert_eq!(report.files, 2);
        assert!(report
            .diagnostics
            .iter()
            .all(|d| d.diagnostic.code != Some(lsp_types::NumberOrString::Number(2307))));
    }

    #[test]
    fn repeatedly_releases_programs_and_preserves_utf16_locations() {
        for _ in 0..5 {
            let project = TypeScriptProject::new(Sources {
                files: BTreeMap::from([(
                    "main.ts".into(),
                    "/*😀*/ const n: number = 'bad';".into(),
                )]),
                config: None,
            })
            .unwrap();
            let report = project.check().unwrap();
            let diagnostic = report
                .diagnostics
                .iter()
                .find(|d| d.diagnostic.code == Some(lsp_types::NumberOrString::Number(2322)))
                .unwrap();
            assert_eq!(diagnostic.diagnostic.range.start.character, 13);
        }
    }
}
