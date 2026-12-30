//! Immutable computations submitted by host schedulers.
use crate::queries::{BedrockCatalogInput, ProjectWorkspaceInput, SalpDatabase, SourceFile};
use crate::{
    analysis::Analysis,
    diagnostics::{document_findings, script_findings, DiagnosticsContext, ScriptContext},
    documents::Document,
    semantic_tokens::document_tokens,
    transformer::TransformerInfo,
};
use salp_bedrock_catalog::BedrockCatalog;
use salp_mcfunction::McfunctionLanguageService;
use salp_molang::MolangLanguageService;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
/// Cheaply shared immutable services for background jobs, kept separate from
/// the Salsa database handle so workers can drop `SalpDatabase` before slow
/// non-Salsa work (schema validation, projections, TypeScript).
pub(crate) struct JobServices {
    pub(crate) bedrock: Option<BedrockCatalog>,
    pub(crate) molang: MolangLanguageService,
    pub(crate) mcfunction: McfunctionLanguageService,
    pub(crate) transformers: Arc<[TransformerInfo]>,
    pub(crate) rules: Arc<salp_project_config::RuleSet>,
    pub(crate) workspace: Option<ProjectWorkspaceInput>,
    pub(crate) catalog: Option<BedrockCatalogInput>,
    pub(crate) scripts: Option<crate::typescript::ScriptSnapshot>,
    pub(crate) languages: crate::Languages,
}

/// What a background job reads besides its document. Cloning is cheap: the
/// database is a handle and the services and catalog share their data.
#[derive(Clone)]
pub(crate) struct JobContext {
    pub(crate) db: SalpDatabase,
    pub(crate) services: Arc<JobServices>,
}

impl std::ops::Deref for JobContext {
    type Target = JobServices;

    fn deref(&self) -> &Self::Target {
        &self.services
    }
}

impl JobContext {
    /// For the document at `uri`, or for any files of the project.
    pub(crate) fn new(analysis: &Analysis, uri: Option<&str>, include_scripts: bool) -> Self {
        let configured = uri.map_or(&analysis.project_services, |uri| analysis.services(uri));
        let workspace = match uri {
            Some(uri) => analysis.project_input(uri),
            None => analysis.project.as_ref().map(|project| project.input),
        };
        Self {
            db: analysis.db.clone(),
            services: Arc::new(JobServices {
                bedrock: analysis.bedrock.clone(),
                molang: configured.molang.clone(),
                mcfunction: configured.mcfunction.clone(),
                transformers: Arc::clone(&analysis.transformers),
                languages: analysis.languages.clone(),
                rules: Arc::clone(&analysis.rules),
                workspace,
                catalog: Some(configured.catalog),
                scripts: include_scripts
                    .then(|| analysis.script_snapshot(None))
                    .flatten(),
            }),
        }
    }
}

enum DiagnosticDocument {
    Open(Document),
    Project(salp_source::Revision),
}

pub struct DiagnosticJob {
    context: JobContext,
    uri: String,
    document: DiagnosticDocument,
    file: Option<SourceFile>,
    revision: u64,
    cancelled: Arc<AtomicBool>,
}

impl DiagnosticJob {
    /// The document this job analyzes.
    pub fn uri(&self) -> &str {
        &self.uri
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }

    pub(crate) fn new(
        context: JobContext,
        uri: String,
        document: Document,
        file: Option<SourceFile>,
        revision: u64,
        cancelled: Arc<AtomicBool>,
    ) -> Self {
        Self {
            context,
            uri,
            document: DiagnosticDocument::Open(document),
            file,
            revision,
            cancelled,
        }
    }

    pub(crate) fn project(
        context: JobContext,
        uri: String,
        source: salp_source::Revision,
        file: SourceFile,
        revision: u64,
        cancelled: Arc<AtomicBool>,
    ) -> Self {
        Self {
            context,
            uri,
            document: DiagnosticDocument::Project(source),
            file: Some(file),
            revision,
            cancelled,
        }
    }
}

pub struct DiagnosticResult {
    pub uri: String,
    pub version: i32,
    /// Project revision the diagnostics were computed against.
    pub revision: u64,
    /// `None` when the job was cancelled or its database view went stale.
    pub findings: Option<Vec<crate::Finding>>,
    /// Exact source revision used by the findings.
    pub source: salp_source::Revision,
    pub cancelled: Arc<AtomicBool>,
    /// The analysis's line index of exactly `source`, when it built one.
    pub lines: Option<salp_text::LineIndex>,
}

impl DiagnosticResult {
    /// The findings as a publish writes them; `None` when the job produced
    /// none. Positions reuse the analysis's line index of `source`.
    pub fn publish_diagnostics(&self) -> Option<crate::PublishDiagnostics<'_>> {
        let findings = self.findings.as_deref()?;
        Some(match &self.lines {
            Some(lines) => crate::PublishDiagnostics::with_lines(&self.source, lines, findings),
            None => crate::PublishDiagnostics::new(&self.source, findings),
        })
    }
}

#[cfg(test)]
thread_local! {
    static CANCEL_AFTER_PREPARATION: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

pub fn run_diagnostics(job: DiagnosticJob) -> DiagnosticResult {
    let DiagnosticJob {
        context,
        uri,
        document,
        file,
        revision,
        cancelled,
    } = job;
    let (version, language, source) = match &document {
        DiagnosticDocument::Open(document) => {
            (document.version, document.language, document.text.clone())
        }
        DiagnosticDocument::Project(source) => {
            (0, crate::Language::detect(&uri, ""), source.clone())
        }
    };
    let extension = (matches!(document, DiagnosticDocument::Project(_))
        && language == crate::Language::Other)
        .then(|| context.languages.detect(&uri, "").cloned())
        .flatten();
    let language = if extension.is_some() {
        crate::Language::Extension
    } else {
        language
    };
    let mut result = DiagnosticResult {
        uri,
        version,
        revision,
        findings: None,
        source,
        cancelled,
        lines: None,
    };
    if result.cancelled.load(Ordering::Acquire) {
        return result;
    }
    let JobContext { db, services } = context;
    let JobServices {
        bedrock,
        molang,
        mcfunction,
        transformers,
        rules,
        workspace,
        catalog,
        scripts,
        languages,
    } = services.as_ref();
    let installed = languages.installed().map(AsRef::as_ref);
    if language == crate::Language::Script {
        // An open script holds its commands; a closed one is read here.
        let commands: Arc<[_]> = match &document {
            DiagnosticDocument::Open(document) => {
                Arc::clone(&document.effective_snapshot().embedded_mcfunction_shared())
            }
            DiagnosticDocument::Project(source) => crate::documents::script_commands(
                &crate::documents::uri_path_string(&result.uri),
                source,
            )
            .into(),
        };
        // Command arguments resolve against the project index, read before
        // the database handle is released; a script without commands needs
        // none.
        let project_index = (!commands.is_empty())
            .then(|| {
                salsa::Cancelled::catch(std::panic::AssertUnwindSafe(|| {
                    workspace.map(|workspace| {
                        Arc::clone(&crate::queries::project_index(&db, workspace).index)
                    })
                }))
                .ok()
                .flatten()
            })
            .flatten();
        drop(db);
        let checked = scripts.as_ref().and_then(|scripts| {
            scripts.findings_cancellable(
                &result.uri,
                &result.source,
                Arc::clone(&result.cancelled),
                matches!(document, DiagnosticDocument::Project(_)),
            )
        });
        let findings = script_findings(
            ScriptContext {
                mcfunction,
                catalog: bedrock.as_ref(),
                project_index,
                rules,
                installed,
            },
            &result.uri,
            &result.source,
            checked,
            &commands,
        );
        if !result.cancelled.load(Ordering::Acquire) {
            result.findings = Some(findings);
        }
        return result;
    }
    // Parse and fetch the project index through salsa, then release the
    // database handle: input writes on the actor wait for every handle, and
    // schema validation below does not need one.
    let prepared = salsa::Cancelled::catch(std::panic::AssertUnwindSafe(|| {
        let snapshot = match &document {
            DiagnosticDocument::Open(document) => {
                if language != crate::Language::Extension {
                    document.ensure_analysis_with_db(bedrock, Some(&db), file);
                }
                None
            }
            DiagnosticDocument::Project(source) if extension.is_some() => {
                Some(crate::DocumentSnapshot::extension(
                    0,
                    source.clone(),
                    salp_text::LineIndex::new(source),
                    extension.clone().expect("checked above"),
                    None,
                ))
            }
            DiagnosticDocument::Project(source) => {
                Some(crate::documents::project_diagnostic_snapshot(
                    &result.uri,
                    source,
                    bedrock,
                    &db,
                    crate::documents::DocumentInput {
                        file: file.expect("project source"),
                        workspace: *workspace,
                    },
                ))
            }
        };
        let project_index = workspace
            .map(|workspace| Arc::clone(&crate::queries::project_index(&db, workspace).index));
        let built = (language == crate::documents::Language::Json)
            .then(|| crate::queries::built_document(&db, *workspace, file))
            .flatten();
        let (validation, active_path) = if language == crate::documents::Language::Json {
            match (&document, &project_index, bedrock) {
                // A file with a transformed build output validates against
                // its merged facts, like its editor; the rest read the index.
                (DiagnosticDocument::Project(_), Some(_), Some(_)) if built.is_none() => {
                    (None, file.map(|file| file.path(&db).clone()))
                }
                _ => (
                    file.zip(*catalog).map(|(file, catalog)| match *workspace {
                        Some(workspace) => {
                            crate::queries::validation_context(&db, catalog, workspace, file)
                                .cloned_context()
                        }
                        None => crate::queries::validation_context_unscoped(&db, catalog, file)
                            .cloned_context(),
                    }),
                    None,
                ),
            }
        } else {
            (None, None)
        };
        (snapshot, project_index, validation, active_path, built)
    }));
    drop(db);
    let Ok((snapshot, project_index, validation, active_path, built)) = prepared else {
        return result;
    };
    #[cfg(test)]
    if CANCEL_AFTER_PREPARATION.with(std::cell::Cell::get) {
        result.cancelled.store(true, Ordering::Release);
    }
    // Parsing/index preparation can outlive the request that queued this job.
    // After releasing its database view, skip schema validation if a newer
    // request has already superseded this job.
    if result.cancelled.load(Ordering::Acquire) {
        return result;
    }
    let snapshot = snapshot.as_ref().unwrap_or_else(|| match &document {
        DiagnosticDocument::Open(document) => document.effective_snapshot(),
        DiagnosticDocument::Project(_) => unreachable!(),
    });
    if !snapshot.prepare_projection(&result.cancelled) {
        return result;
    }
    let validation = validation.or_else(|| {
        let (path, index, catalog) = active_path
            .as_deref()
            .zip(project_index.as_ref())
            .zip(bedrock.as_ref())
            .map(|((path, index), catalog)| (path, index, catalog))?;
        let format_version = snapshot
            .json_document_of(snapshot.source.as_ref())
            .filter(|document| document.is_tolerant())
            .and_then(|document| document.root())
            .and_then(|root| root.get("format_version"))
            .and_then(salp_json::JsonNode::as_str);
        let schema = index.schema_context_for_indexed(path, format_version);
        Some(catalog.validation_context(schema))
    });
    // A projected snapshot indexes its own text, not the document's.
    if snapshot.source.same(&result.source)
        || std::ptr::eq(snapshot.source.as_ref(), result.source.as_ref())
    {
        result.lines = Some(snapshot.line_index.clone());
    }
    let configuration = scripts
        .as_ref()
        .filter(|scripts| {
            language == crate::Language::Json && scripts.is_relevant_path(&result.uri)
        })
        .map_or(Some(Vec::new()), |scripts| {
            scripts.findings_cancellable(
                &result.uri,
                &result.source,
                Arc::clone(&result.cancelled),
                matches!(document, DiagnosticDocument::Project(_)),
            )
        });
    let findings = document_findings(
        &DiagnosticsContext {
            bedrock: bedrock.as_ref(),
            project_index: project_index.as_ref(),
            validation,
            molang,
            mcfunction,
            mcfunction_schema: None,
            transformers,
            rules,
            installed,
            reuse_validation_result: matches!(document, DiagnosticDocument::Open(_)),
            built,
        },
        &result.uri,
        language,
        snapshot,
        configuration,
    );
    if !result.cancelled.load(Ordering::Acquire) {
        result.findings = Some(findings);
    }
    result
}

/// Analyze one project file on a lint worker using shared services and a
/// pre-fetched project index. Acquires a short-lived `SalpDatabase` handle only
/// for Salsa snapshot preparation and drops it before projection, schema
/// validation, or TypeScript checking so editor writes never block behind
/// non-Salsa work.
#[allow(clippy::too_many_arguments)]
pub(crate) fn run_project_batch_file(
    services: &JobServices,
    checkout_db: impl FnOnce() -> Option<SalpDatabase>,
    cancelled: Arc<AtomicBool>,
    project_index: Option<&Arc<salp_bedrock::BedrockProjectIndex>>,
    mcfunction_schema: Option<&crate::mcfunction::McfunctionSchemaTable>,
    uri: &str,
    db_path: &str,
    source: &salp_source::Revision,
    file: SourceFile,
) -> Option<Vec<crate::Finding>> {
    if cancelled.load(Ordering::Acquire) {
        return None;
    }
    let base_language = crate::Language::detect(uri, "");
    let extension = (base_language == crate::Language::Other)
        .then(|| services.languages.detect(uri, "").cloned())
        .flatten();
    let language = if extension.is_some() {
        crate::Language::Extension
    } else {
        base_language
    };
    if language == crate::Language::Script {
        let commands: Arc<[_]> =
            crate::documents::script_commands(&crate::documents::uri_path_string(uri), source)
                .into();
        let checked = services.scripts.as_ref().and_then(|scripts| {
            scripts.findings_cancellable(uri, source, Arc::clone(&cancelled), true)
        });
        if cancelled.load(Ordering::Acquire) {
            return None;
        }
        let findings = script_findings(
            script_context(services, project_index),
            uri,
            source,
            checked,
            &commands,
        );
        return (!cancelled.load(Ordering::Acquire)).then_some(findings);
    }
    let (snapshot, fallback_validation, built) = if let Some(extension) = extension {
        (
            crate::DocumentSnapshot::extension(
                0,
                source.clone(),
                salp_text::LineIndex::new(source),
                extension,
                None,
            ),
            None,
            None,
        )
    } else {
        let db = checkout_db()?;
        let prepared = salsa::Cancelled::catch(std::panic::AssertUnwindSafe(|| {
            let snapshot = crate::documents::project_diagnostic_snapshot(
                uri,
                source,
                &services.bedrock,
                &db,
                crate::documents::DocumentInput {
                    file,
                    workspace: services.workspace,
                },
            );
            let built = (language == crate::Language::Json)
                .then(|| crate::queries::built_document(&db, services.workspace, Some(file)))
                .flatten();
            // A file with a transformed build output validates against its
            // merged facts, like its editor; the rest read the index.
            let fallback_validation = if language == crate::Language::Json
                && (project_index.is_none() || services.bedrock.is_none() || built.is_some())
            {
                services.catalog.map(|catalog| match services.workspace {
                    Some(workspace) => {
                        crate::queries::validation_context(&db, catalog, workspace, file)
                            .cloned_context()
                    }
                    None => crate::queries::validation_context_unscoped(&db, catalog, file)
                        .cloned_context(),
                })
            } else {
                None
            };
            (snapshot, fallback_validation, built)
        }));
        drop(db);
        prepared.ok()?
    };
    if cancelled.load(Ordering::Acquire) || !snapshot.prepare_projection(&cancelled) {
        return None;
    }
    let validation = if language == crate::Language::Json {
        fallback_validation.or_else(|| {
            let (index, catalog) = project_index.zip(services.bedrock.as_ref())?;
            let format_version = snapshot
                .json_document_of(snapshot.source.as_ref())
                .filter(|document| document.is_tolerant())
                .and_then(|document| document.root())
                .and_then(|root| root.get("format_version"))
                .and_then(salp_json::JsonNode::as_str);
            let schema = index.schema_context_for_indexed(db_path, format_version);
            Some(catalog.validation_context(schema))
        })
    } else {
        None
    };
    let configuration = services
        .scripts
        .as_ref()
        .filter(|scripts| language == crate::Language::Json && scripts.is_relevant_path(uri))
        .map_or(Some(Vec::new()), |scripts| {
            scripts.findings_cancellable(uri, source, Arc::clone(&cancelled), true)
        });
    let findings = document_findings(
        &DiagnosticsContext {
            bedrock: services.bedrock.as_ref(),
            project_index,
            validation,
            molang: &services.molang,
            mcfunction: &services.mcfunction,
            mcfunction_schema,
            transformers: &services.transformers,
            rules: &services.rules,
            installed: services.languages.installed().map(AsRef::as_ref),
            reuse_validation_result: false,
            built,
        },
        uri,
        language,
        &snapshot,
        configuration,
    );
    (!cancelled.load(Ordering::Acquire)).then_some(findings)
}

fn script_context<'a>(
    services: &'a JobServices,
    project_index: Option<&Arc<salp_bedrock::BedrockProjectIndex>>,
) -> ScriptContext<'a> {
    ScriptContext {
        mcfunction: &services.mcfunction,
        catalog: services.bedrock.as_ref(),
        project_index: project_index.cloned(),
        rules: &services.rules,
        installed: services.languages.installed().map(AsRef::as_ref),
    }
}

/// Analyze a batch of project script files in a single TypeScript worker
/// round-trip using shared services and a pre-fetched project index (no
/// `SalpDatabase` handle held).
pub(crate) fn run_script_batch(
    services: &JobServices,
    project_index: Option<&Arc<salp_bedrock::BedrockProjectIndex>>,
    files: &[(&str, &str)],
    cancelled: Arc<AtomicBool>,
    abort: Option<Arc<AtomicBool>>,
) -> Option<Vec<Vec<crate::Finding>>> {
    let is_stopped = || {
        cancelled.load(Ordering::Acquire)
            || abort
                .as_ref()
                .is_some_and(|flag| flag.load(Ordering::Acquire))
    };
    if is_stopped() {
        return None;
    }
    let commands_per_file: Vec<Vec<_>> = files
        .iter()
        .map(|(uri, source)| {
            crate::documents::script_commands(&crate::documents::uri_path_string(uri), source)
        })
        .collect();
    let checked = match services.scripts.as_ref() {
        Some(scripts) => {
            scripts.findings_batch(files, Some(Arc::clone(&cancelled)), abort.clone())?
        }
        None => vec![None; files.len()],
    };
    if is_stopped() {
        return None;
    }
    let batch_findings = checked
        .into_iter()
        .zip(files)
        .zip(&commands_per_file)
        .map(|((checked, (uri, source)), commands)| {
            script_findings(
                script_context(services, project_index),
                uri,
                source,
                checked,
                commands,
            )
        })
        .collect();
    (!is_stopped()).then_some(batch_findings)
}

/// Builds the project index for one revision on a worker, so the actor's
/// next [`Analysis::sweep_inputs`] reads it from the memo instead of folding
/// every file's facts while requests wait.
///
/// Until it starts, the job holds only a lease on the database. A write
/// revokes the lease instead of waiting for the job, which then reports an
/// incomplete build.
pub struct IndexJob {
    lease: Arc<crate::batch::ReadLease>,
    input: ProjectWorkspaceInput,
    revision: u64,
}

pub struct IndexResult {
    /// Project revision the index was built for.
    pub revision: u64,
    /// False when an input write revoked or cancelled the build.
    pub complete: bool,
}

pub fn run_index(job: IndexJob) -> IndexResult {
    let IndexJob {
        lease,
        input,
        revision,
    } = job;
    // A write that finds the lease empty waits for this handle alone, which
    // Salsa cancels.
    let db = lease.take();
    drop(lease);
    let complete = db.is_some_and(|db| {
        salsa::Cancelled::catch(std::panic::AssertUnwindSafe(|| {
            salp_bedrock::index_queries::project_declarations(&db, input);
        }))
        .is_ok()
    });
    IndexResult { revision, complete }
}

pub struct SemanticJob {
    db: Option<SalpDatabase>,
    services: crate::analysis::Services,
    bedrock: Option<BedrockCatalog>,
    document: Document,
    range: Option<crate::SourceRange>,
    cancelled: Arc<AtomicBool>,
}

impl SemanticJob {
    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }
}

pub struct SemanticResult {
    pub version: i32,
    pub tokens: Option<Box<[u32]>>,
    /// Retained through delivery, including results completed before cancellation.
    pub cancelled: Arc<AtomicBool>,
}

pub fn run_semantic_tokens(job: SemanticJob) -> SemanticResult {
    let version = job.document.version;
    if job.document.language == crate::Language::Extension {
        let snapshot = job.document.effective_snapshot();
        let tokens = if snapshot.prepare_projection(&job.cancelled) {
            Some(
                crate::semantic_tokens::projected_tokens(snapshot, job.range.map(crate::lsp_range))
                    .into_boxed_slice(),
            )
        } else {
            None
        };
        return SemanticResult {
            version,
            tokens: tokens.filter(|_| !job.cancelled.load(Ordering::Acquire)),
            cancelled: job.cancelled,
        };
    }
    // A write can cancel any query, including embedded languages while
    // building a cold snapshot. Return a terminal result for every waiter.
    let tokens = if job.cancelled.load(Ordering::Acquire) {
        None
    } else {
        salsa::Cancelled::catch(std::panic::AssertUnwindSafe(|| {
            document_tokens(
                job.db,
                &job.services,
                &job.bedrock,
                &job.document,
                job.range.map(crate::lsp_range),
            )
        }))
        .ok()
    };
    SemanticResult {
        version,
        tokens: tokens.filter(|_| !job.cancelled.load(Ordering::Acquire)),
        cancelled: job.cancelled,
    }
}

impl Analysis {
    pub fn prepare_index(&self) -> Option<IndexJob> {
        let input = self.project.as_ref()?.input;
        Some(IndexJob {
            lease: self.register_read(self.db.clone()),
            input,
            revision: self.project_revision(),
        })
    }

    pub fn prepare_document_diagnostics(
        &self,
        uri: &str,
        cancelled: Arc<AtomicBool>,
    ) -> Option<DiagnosticJob> {
        Some(DiagnosticJob::new(
            JobContext::new(
                self,
                Some(uri),
                matches!(
                    self.documents.get(uri)?.language,
                    crate::Language::Script | crate::Language::Json
                ),
            ),
            uri.to_owned(),
            self.documents.get(uri)?.clone(),
            self.source_file(uri),
            self.project_revision(),
            cancelled,
        ))
    }
    pub fn prepare_project_diagnostics(
        &self,
        uri: &str,
        cancelled: Arc<AtomicBool>,
    ) -> Option<DiagnosticJob> {
        let file = self.project_source_file(uri)?;
        Some(self.project_diagnostic_job(uri.to_owned(), file, cancelled))
    }

    /// [`Self::prepare_project_diagnostics`] for a project-relative path.
    pub fn prepare_project_file_diagnostics(
        &self,
        relative_path: &str,
        cancelled: Arc<AtomicBool>,
    ) -> Option<DiagnosticJob> {
        let project = self.project.as_ref()?;
        let file = project.file(relative_path)?;
        Some(self.project_diagnostic_job(project.file_uri(relative_path), file, cancelled))
    }

    fn project_diagnostic_job(
        &self,
        uri: String,
        file: SourceFile,
        cancelled: Arc<AtomicBool>,
    ) -> DiagnosticJob {
        let script_inputs = matches!(
            crate::Language::detect(&uri, ""),
            crate::Language::Script | crate::Language::Json
        );
        DiagnosticJob::project(
            JobContext::new(self, None, script_inputs),
            uri,
            file.revision(&self.db).clone(),
            file,
            self.project_revision(),
            cancelled,
        )
    }
    pub fn prepare_semantic_tokens(
        &self,
        uri: &str,
        range: Option<crate::SourceRange>,
        cancelled: Arc<AtomicBool>,
    ) -> Option<SemanticJob> {
        let document = self.documents.get(uri)?;
        // A queued snapshot must not pin the database behind unrelated work.
        let needs_db = match document.language {
            crate::Language::Script | crate::Language::Extension => false,
            crate::Language::Json | crate::Language::Mcfunction => {
                document.analysis.get().is_none()
            }
            _ => true,
        };
        Some(SemanticJob {
            db: needs_db.then(|| self.db.clone()),
            services: self.services(uri).clone(),
            bedrock: if needs_db { self.bedrock.clone() } else { None },
            document: document.clone(),
            range,
            cancelled,
        })
    }
}
#[cfg(test)]
mod read_lease_tests {
    use super::*;

    #[test]
    fn cancelled_database_reads_never_kill_the_token_worker_or_publish_empty_data() {
        use salsa::Database;
        for (uri, language, text) in [
            ("file:///workspace/a.molang", "molang", "return 1"),
            ("file:///workspace/texts/en_US.lang", "lang", "demo=hello"),
            (
                "file:///workspace/BP/animations/a.json",
                "json",
                r#"{"format_version":"1.8.0","animations":{"animation.demo":{"timeline":{"0.0":["v.x + 1"]}}}}"#,
            ),
        ] {
            let (send, receive) = std::sync::mpsc::channel();
            let mut analysis = Analysis::try_new_observed(Box::new(move |event| {
                if matches!(event.kind, salsa::EventKind::DidSetCancellationFlag) {
                    let _ = send.send(());
                }
            }))
            .unwrap();
            analysis.open_document(uri.into(), language.into(), 1, text.into(), true);
            let job = analysis
                .prepare_semantic_tokens(uri, None, Default::default())
                .unwrap();
            // Start the reader only once the writer has cancelled its view.
            receive.try_iter().for_each(drop);
            let worker = std::thread::spawn(move || {
                receive
                    .recv_timeout(std::time::Duration::from_secs(5))
                    .unwrap();
                run_semantic_tokens(job)
            });
            analysis.db.trigger_cancellation();
            let result = worker.join().expect("token worker survived cancellation");
            let fresh = analysis.semantic_token_data(uri, None);
            assert!(!fresh.is_empty(), "{uri}");
            if let Some(data) = result.tokens {
                assert_eq!(data, fresh, "{uri}");
            }
        }
    }

    #[test]
    fn queued_snapshot_tokens_allow_writes_and_keep_the_original_revision() {
        let mut analysis = Analysis::try_new().unwrap();
        for (uri, language, text) in [
            ("file:///a.json", "json", r#"{"key":"😀"}"#),
            ("file:///b.mcfunction", "mcfunction", "say hello"),
            ("file:///c.ts", "typescript", "let i = 1;"),
        ] {
            analysis.open_document(uri.into(), language.into(), 1, text.into(), false);
            let expected = analysis.semantic_token_data(uri, None);
            let job = analysis
                .prepare_semantic_tokens(uri, None, Default::default())
                .unwrap();
            assert!(job.db.is_none(), "queued {language} holds a read handle");
            analysis.open_document(uri.into(), language.into(), 2, String::new(), true);
            let result = run_semantic_tokens(job);
            assert_eq!(result.version, 1);
            assert_eq!(result.tokens.as_deref(), Some(expected.as_ref()));
        }
    }

    #[test]
    fn model_read_leases_omit_script_inputs_while_lint_retains_them() {
        let mut analysis = Analysis::try_new().unwrap();
        analysis.open_document(
            "file:///workspace/scripts/main.ts".into(),
            "typescript".into(),
            1,
            "const value: number = 'wrong';".into(),
            true,
        );
        let model_read = analysis.lease_for_read(None, false).checkout().unwrap();
        let lint_read = analysis.lease_for_lint().checkout().unwrap();
        assert!(
            model_read.scripts.is_none(),
            "JSON model preparation must not clone TypeScript workspace sources"
        );
        assert!(
            lint_read.scripts.is_some(),
            "lint must retain TypeScript findings input"
        );
    }
}

#[cfg(test)]
#[path = "index_job_tests.rs"]
mod index_job_tests;

#[cfg(test)]
#[path = "cancellation_probe.rs"]
mod cancellation_probe;

#[cfg(test)]
mod project_diagnostic_tests {
    use super::*;

    #[test]
    fn closed_and_open_jobs_and_lint_report_identical_findings() {
        let fixtures = [
            (
                "BP/entities/test.json",
                r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:test"},"components":{"minecraft:health":{"value":"wrong"}},"events":{"demo:spawn":{"queue_command":{"command":["not_a_command"]}}}}}"#,
            ),
            (
                "BP/animation_controllers/test.json",
                r#"{"format_version":"1.10.0","animation_controllers":{"controller.animation.test":{"initial_state":"missing_state","states":{"default":{"transitions":[{"other":"1.0"}]},"other":{}}}}}"#,
            ),
            (
                "RP/entity/test.json",
                r#"{"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:test","textures":{"default":"textures/entity/test"},"geometry":{"default":"geometry.demo.test"},"render_controllers":["controller.render.default"]}}}"#,
            ),
            ("RP/textures/entity/test.png", ""),
            (
                "BP/entities/broken.json",
                r#"{"format_version":"1.21.0","broken": [}"#,
            ),
            ("BP/functions/test.mcfunction", "not_a_command\nsay hello"),
            (
                "BP/scripts/main.ts",
                r#"declare const dimension: { runCommand(cmd: string): void }; dimension.runCommand("not_a_command");"#,
            ),
            (
                "RP/texts/en_US.lang",
                "invalid line\nkey=value\nkey=duplicate",
            ),
            ("BP/test.molang", "query.is_on_ground + ???"),
            ("BP/entities/ext.yaml", "format_version: 1.21.0\n"),
        ];
        let mut analysis = Analysis::try_new().unwrap();
        analysis
            .install_project(crate::WorkspaceSnapshot {
                root_uri: "file:///workspace".into(),
                config_source:
                    r#"{"name":"test","packs":{"behaviorPack":"BP","resourcePack":"RP"}}"#.into(),
                files: fixtures
                    .iter()
                    .map(|(path, text)| crate::WorkspaceFileEntry {
                        bytes: None,
                        path: (*path).into(),
                        source: (*text).into(),
                    })
                    .collect(),
                revision: 0,
            })
            .unwrap();
        for (path, text) in fixtures {
            if !analysis.is_supported_path(path) {
                continue;
            }
            let uri = format!("file:///workspace/{path}");
            let job = analysis
                .prepare_project_diagnostics(&uri, Arc::new(AtomicBool::new(false)))
                .unwrap();
            let expected_source = job.file.unwrap().revision(&analysis.db).clone();
            let closed = run_diagnostics(job);
            assert!(closed.source.same(&expected_source));
            let lint = analysis.prepare_lint(&[path.into()]).run().unwrap();
            assert_eq!(
                closed.findings.as_ref().unwrap(),
                &lint[0].findings,
                "{path}"
            );
            analysis.open_document(uri.clone(), String::new(), 1, text.into(), true);
            let open = run_diagnostics(
                analysis
                    .prepare_document_diagnostics(&uri, Arc::new(AtomicBool::new(false)))
                    .unwrap(),
            );
            assert_eq!(closed.findings, open.findings, "{path}");
            analysis.close_document(&uri);
        }
    }
}

#[cfg(test)]
mod reused_schema_tests {
    use super::*;

    #[test]
    fn cached_schema_findings_follow_rules_and_unsaved_overlays() {
        let mut analysis = Analysis::try_new().unwrap();
        let path = "BP/entities/test.json";
        let uri = "file:///reuse/BP/entities/test.json";
        let source = r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:test"},"components":{"minecraft:health":{"value":"wrong"}}}}"#;
        analysis
            .install_project(crate::WorkspaceSnapshot {
                root_uri: "file:///reuse".into(),
                config_source: r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#.into(),
                files: vec![crate::WorkspaceFileEntry {
                    bytes: None,
                    path: path.into(),
                    source: source.into(),
                }],
                revision: 0,
            })
            .unwrap();
        let findings = |analysis: &Analysis| {
            run_diagnostics(
                analysis
                    .prepare_project_diagnostics(uri, Arc::new(AtomicBool::new(false)))
                    .unwrap(),
            )
            .findings
            .unwrap()
        };
        let first = findings(&analysis);
        assert!(first
            .iter()
            .any(|finding| finding.rule == "std/schema/invalid-value"));
        assert_eq!(first, findings(&analysis));
        analysis.apply_workspace_file_change("config.json", Some(r#"{"name":"test","packs":{"behaviorPack":"BP"},"salp":{"check":{"rules":{"std/schema/invalid-value":"off"}}}}"#),None);
        assert!(!findings(&analysis)
            .iter()
            .any(|finding| finding.rule == "std/schema/invalid-value"));
        analysis.apply_workspace_file_change(
            "config.json",
            Some(r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#),
            None,
        );
        assert_eq!(first, findings(&analysis));
        analysis.open_document(
            uri.into(),
            "json".into(),
            1,
            source.replace("\"wrong\"", "20"),
            true,
        );
        analysis.commit_project_now();
        assert!(!findings(&analysis)
            .iter()
            .any(|finding| finding.rule == "std/schema/invalid-value"));
        assert!(!analysis.prepare_lint(&[path.into()]).run().unwrap()[0]
            .findings
            .iter()
            .any(|finding| finding.rule == "std/schema/invalid-value"));
        analysis.close_document(uri);
        analysis.commit_project_now();
        assert_eq!(
            first,
            findings(&analysis),
            "closing restores saved-source diagnostics"
        );
    }
}
