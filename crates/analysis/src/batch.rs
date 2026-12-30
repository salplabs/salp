//! Headless project analysis for the linter.
//!
//! [`ProjectDiagnostics`] installs a workspace snapshot exactly like the
//! language server and computes each file's diagnostics through the same
//! code path as the closed-file workspace sweep, so `salp check` and the editor
//! report identical language findings with identical rule ids.

use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

use crate::queries::{SalpDatabase, SourceFile};

use crate::analysis::Analysis;
use crate::documents::uri_path_string;
use crate::findings::FileFindings;
use crate::jobs::{run_project_batch_file, run_script_batch, JobContext, JobServices};
use crate::workspace::WorkspaceSnapshot;
use crate::AnalysisError;

/// An installed project, ready to analyze any of its files.
pub struct ProjectDiagnostics {
    analysis: Analysis,
}

impl std::fmt::Debug for ProjectDiagnostics {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProjectDiagnostics").finish_non_exhaustive()
    }
}

impl ProjectDiagnostics {
    /// A standalone analysis of `snapshot` for one-shot hosts such as the CLI.
    /// Retained language sessions lint through
    /// [`crate::Analysis::prepare_lint`] instead, sharing their salsa
    /// database and open-buffer overlays.
    pub fn new(snapshot: WorkspaceSnapshot) -> Result<Self, AnalysisError> {
        let mut analysis = Analysis::try_new()?;
        analysis.install_project(snapshot)?;
        Ok(Self { analysis })
    }

    /// Read the project as its build left it; see [`Project::set_build`].
    ///
    /// [`Project::set_build`]: crate::project::Project::set_build
    pub fn set_build(&mut self, outputs: Option<&[salp_source::EffectiveOutput]>) {
        self.analysis.set_build(outputs);
    }

    /// Install the extension languages; see [`Analysis::set_languages`].
    pub fn set_languages(&mut self, languages: crate::Languages) {
        self.analysis.set_languages(languages);
    }

    /// Project-relative paths of every file with language diagnostics.
    pub fn files(&self) -> Vec<String> {
        project_files(&self.analysis)
    }

    /// Changes whenever another file's edit, the rule configuration or the
    /// validation settings can change any file's diagnostics. Together with a
    /// file's own content this keys cached per-file results.
    pub fn fingerprint(&self) -> Option<u64> {
        self.analysis.project_sweep_fingerprint()
    }

    /// Project files nothing is known to use; see [`Analysis::unused_files`].
    pub fn unused_files(&self) -> (Vec<salp_bedrock::UnusedFile>, bool) {
        self.analysis.unused_files()
    }

    /// Diagnostics for `paths`, in order. Native hosts spread files across
    /// threads; each worker reads through its own database handle.
    pub fn analyze(&self, paths: &[String]) -> Vec<FileFindings> {
        analyze_paths(&self.analysis, paths)
    }
}

/// Every project file with language diagnostics, open or closed.
pub(crate) fn project_files(analysis: &Analysis) -> Vec<String> {
    let Some(project) = analysis.project.as_ref() else {
        return Vec::new();
    };
    project
        .files()
        .filter(|(path, _)| {
            !path.split('/').any(|part| part == "node_modules")
                && !salp_fs::layout::is_internal(path)
                && analysis.is_supported_path(path)
        })
        .map(|(path, _)| path.to_owned())
        .collect()
}

/// [`project_files`] with their committed text.
pub(crate) fn project_sources(analysis: &Analysis) -> Vec<(String, salp_source::Revision)> {
    let Some(project) = analysis.project.as_ref() else {
        return Vec::new();
    };
    project
        .files()
        .filter(|(path, _)| {
            !path.split('/').any(|part| part == "node_modules")
                && !salp_fs::layout::is_internal(path)
                && analysis.is_supported_path(path)
        })
        .map(|(path, file)| (path.to_owned(), file.revision(&analysis.db).clone()))
        .collect()
}

/// Analyze project files as committed in `analysis` (open-document overlays
/// included), on the calling thread's pool.
pub(crate) fn analyze_paths(analysis: &Analysis, paths: &[String]) -> Vec<FileFindings> {
    // A standalone analysis is never written while this runs, so its lease
    // is never revoked.
    prepare(analysis, paths)
        .run()
        .expect("an unshared analysis is never revoked")
}

/// Revocable access to an analysis' database for a pending lint.
///
/// Prepared lint jobs hold no database handle; a worker checks one out per
/// file. Before the analysis writes its database it revokes every lease, so
/// the write only waits for files already being analyzed, and salsa cancels
/// those.
pub(crate) struct LintLease {
    db: Mutex<Option<SalpDatabase>>,
    services: Arc<JobServices>,
    revoked: Arc<AtomicBool>,
}

impl LintLease {
    pub(crate) fn new(context: JobContext) -> Self {
        let JobContext { db, services } = context;
        Self {
            db: Mutex::new(Some(db)),
            services,
            revoked: Arc::new(AtomicBool::new(false)),
        }
    }

    pub(crate) fn revoke(&self) {
        self.revoked
            .store(true, std::sync::atomic::Ordering::Release);
        self.lock_db().take();
    }

    pub(crate) fn is_revoked(&self) -> bool {
        self.revoked.load(std::sync::atomic::Ordering::Acquire)
    }

    pub(crate) fn revoked_flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.revoked)
    }

    pub(crate) fn services(&self) -> &Arc<JobServices> {
        &self.services
    }

    pub(crate) fn checkout_db(&self) -> Option<SalpDatabase> {
        self.lock_db().clone()
    }

    pub(crate) fn checkout(&self) -> Option<JobContext> {
        Some(JobContext {
            db: self.checkout_db()?,
            services: Arc::clone(&self.services),
        })
    }

    fn lock_db(&self) -> std::sync::MutexGuard<'_, Option<SalpDatabase>> {
        self.db
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

struct PendingFile {
    path: String,
    db_path: String,
    uri: String,
    source: salp_source::Revision,
    file: SourceFile,
}

/// Language-rule work prepared against an analysis, runnable on any thread.
///
/// [`LintJobs::run`] returns `None` when the analysis was edited meanwhile;
/// prepare again against the new revision.
pub struct LintJobs {
    lease: Arc<LintLease>,
    files: Vec<PendingFile>,
}

impl std::fmt::Debug for LintJobs {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LintJobs")
            .field("files", &self.files.len())
            .finish_non_exhaustive()
    }
}

/// Collect the files to analyze; cheap, so it can run on a session actor.
pub(crate) fn prepare(analysis: &Analysis, paths: &[String]) -> LintJobs {
    let lease = analysis.lease_for_lint();
    let files = paths
        .iter()
        .filter_map(|path| {
            let uri = analysis.project_file_uri(path)?;
            if !analysis.is_supported_path(&uri_path_string(&uri)) {
                return None;
            }
            let file = analysis.project_source_file(&uri)?;
            let db_path = file.path(&analysis.db).clone();
            let source = file.revision(&analysis.db).clone();
            Some(PendingFile {
                path: path.clone(),
                db_path,
                uri,
                source,
                file,
            })
        })
        .collect();
    LintJobs { lease, files }
}

impl LintJobs {
    pub fn len(&self) -> usize {
        self.files.len()
    }

    pub fn is_empty(&self) -> bool {
        self.files.is_empty()
    }

    /// Analyze every file, spreading them across threads on native hosts.
    /// `None` when the lease was revoked before all files finished.
    pub fn run(self) -> Option<Vec<FileFindings>> {
        let LintJobs { lease, files } = self;
        run_files(&lease, files)
    }
}

/// One file's diagnostics using shared services and a pre-fetched project index,
/// checking out `SalpDatabase` only for the short Salsa snapshot step.
fn finish_with(
    lease: &LintLease,
    project_index: Option<&Arc<salp_bedrock::BedrockProjectIndex>>,
    mcfunction_schema: &crate::mcfunction::McfunctionSchemaTable,
    pending: PendingFile,
) -> Option<FileFindings> {
    if lease.is_revoked() {
        return None;
    }
    let PendingFile {
        path,
        db_path,
        uri,
        source,
        file,
    } = pending;
    let findings = run_project_batch_file(
        lease.services(),
        || lease.checkout_db(),
        lease.revoked_flag(),
        project_index,
        Some(mcfunction_schema),
        &uri,
        &db_path,
        &source,
        file,
    )?;
    Some(FileFindings {
        path,
        source,
        findings,
    })
}

fn fetch_project_index(
    lease: &LintLease,
) -> Option<Option<Arc<salp_bedrock::BedrockProjectIndex>>> {
    let Some(workspace) = lease.services().workspace else {
        return Some(None);
    };
    let db = lease.checkout_db()?;
    let result = salsa::Cancelled::catch(std::panic::AssertUnwindSafe(|| {
        Arc::clone(&crate::queries::project_index(&db, workspace).index)
    }))
    .ok()?;
    drop(db);
    Some(Some(result))
}

type IndexedPendingFile = (usize, PendingFile);

/// Batch script files in one TypeScript worker round trip so pack
/// workers never stall waiting behind the single-threaded script checker.
fn finish_scripts(
    lease: &LintLease,
    project_index: Option<&Arc<salp_bedrock::BedrockProjectIndex>>,
    scripts: Vec<IndexedPendingFile>,
    abort: Option<Arc<AtomicBool>>,
) -> Option<Vec<(usize, FileFindings)>> {
    if scripts.is_empty() {
        return Some(Vec::new());
    }
    if lease.is_revoked() {
        return None;
    }
    let refs: Vec<(&str, &str)> = scripts
        .iter()
        .map(|(_, pending)| (pending.uri.as_str(), pending.source.as_ref()))
        .collect();
    let findings_batch = run_script_batch(
        lease.services(),
        project_index,
        &refs,
        lease.revoked_flag(),
        abort,
    )?;
    Some(
        scripts
            .into_iter()
            .zip(findings_batch)
            .map(|((index, pending), findings)| {
                (
                    index,
                    FileFindings {
                        path: pending.path,
                        source: pending.source,
                        findings,
                    },
                )
            })
            .collect(),
    )
}

fn partition_scripts(
    files: Vec<PendingFile>,
) -> (Vec<IndexedPendingFile>, Vec<IndexedPendingFile>) {
    let mut scripts = Vec::new();
    let mut others = Vec::new();
    for (index, file) in files.into_iter().enumerate() {
        if crate::Language::detect(&file.uri, "") == crate::Language::Script {
            scripts.push((index, file));
        } else {
            others.push((index, file));
        }
    }
    (scripts, others)
}

#[cfg(not(target_arch = "wasm32"))]
fn run_files(lease: &LintLease, files: Vec<PendingFile>) -> Option<Vec<FileFindings>> {
    use std::sync::atomic::Ordering;

    let total = files.len();
    let project_index = fetch_project_index(lease)?;
    let mcfunction_schema = crate::mcfunction::McfunctionSchemaTable::for_catalog(
        lease.services().mcfunction.catalog(),
    );
    let (script_files, other_files) = partition_scripts(files);
    if other_files.is_empty() {
        let mut results = finish_scripts(lease, project_index.as_ref(), script_files, None)?;
        if lease.is_revoked() {
            return None;
        }
        results.sort_by_key(|(index, _)| *index);
        return Some(results.into_iter().map(|(_, result)| result).collect());
    }
    let threads = std::thread::available_parallelism()
        .map_or(1, |count| count.get())
        .min(total.max(1));
    if threads <= 1 {
        let mut results = finish_scripts(lease, project_index.as_ref(), script_files, None)?;
        for (index, file) in other_files {
            results.push((
                index,
                finish_with(lease, project_index.as_ref(), &mcfunction_schema, file)?,
            ));
        }
        if lease.is_revoked() {
            return None;
        }
        results.sort_by_key(|(index, _)| *index);
        return Some(results.into_iter().map(|(_, result)| result).collect());
    }
    let queue = Mutex::new(other_files.into_iter());
    let results = Mutex::new(Vec::with_capacity(total));
    let cancelled = Arc::new(AtomicBool::new(false));
    let mut script_files = Some(script_files);
    std::thread::scope(|scope| {
        let queue_ref = &queue;
        let results_ref = &results;
        let project_index_ref = project_index.as_ref();
        let mcfunction_schema_ref = &mcfunction_schema;
        for worker in 0..threads {
            let worker_scripts = if worker == 0 {
                script_files.take().filter(|files| !files.is_empty())
            } else {
                None
            };
            let cancelled = Arc::clone(&cancelled);
            scope.spawn(move || {
                if let Some(scripts) = worker_scripts {
                    match finish_scripts(
                        lease,
                        project_index_ref,
                        scripts,
                        Some(Arc::clone(&cancelled)),
                    ) {
                        Some(batch) => results_ref.lock().expect("lint results").extend(batch),
                        None => {
                            cancelled.store(true, Ordering::Release);
                            return;
                        }
                    }
                }
                loop {
                    if cancelled.load(Ordering::Acquire) || lease.is_revoked() {
                        cancelled.store(true, Ordering::Release);
                        break;
                    }
                    let next = queue_ref.lock().expect("lint queue").next();
                    let Some((index, file)) = next else {
                        break;
                    };
                    match finish_with(lease, project_index_ref, mcfunction_schema_ref, file) {
                        Some(result) => results_ref
                            .lock()
                            .expect("lint results")
                            .push((index, result)),
                        None => {
                            cancelled.store(true, Ordering::Release);
                            break;
                        }
                    }
                }
            });
        }
    });
    if cancelled.load(Ordering::Acquire) || lease.is_revoked() {
        return None;
    }
    let mut results = results.into_inner().expect("lint results");
    results.sort_by_key(|(index, _)| *index);
    Some(results.into_iter().map(|(_, result)| result).collect())
}

#[cfg(target_arch = "wasm32")]
fn run_files(lease: &LintLease, files: Vec<PendingFile>) -> Option<Vec<FileFindings>> {
    let project_index = fetch_project_index(lease)?;
    let mcfunction_schema = crate::mcfunction::McfunctionSchemaTable::for_catalog(
        lease.services().mcfunction.catalog(),
    );
    let (script_files, other_files) = partition_scripts(files);
    let mut results = finish_scripts(lease, project_index.as_ref(), script_files, None)?;
    for (index, file) in other_files {
        results.push((
            index,
            finish_with(lease, project_index.as_ref(), &mcfunction_schema, file)?,
        ));
    }
    if lease.is_revoked() {
        return None;
    }
    results.sort_by_key(|(index, _)| *index);
    Some(results.into_iter().map(|(_, result)| result).collect())
}

#[cfg(test)]
mod minecraft_samples_tests {
    use super::*;
    use crate::{WorkspaceFileEntry, WorkspaceSnapshot};

    fn snapshot(config: &str, files: &[(&str, &str)]) -> WorkspaceSnapshot {
        WorkspaceSnapshot {
            root_uri: "file:///my%20project".into(),
            config_source: config.into(),
            revision: 1,
            files: files
                .iter()
                .map(|(path, source)| WorkspaceFileEntry {
                    bytes: None,
                    path: (*path).into(),
                    source: salp_source::Revision::from(*source),
                })
                .collect(),
        }
    }

    #[test]
    fn samples_custom_pack_roots_route_items_and_embedded_sound_references() {
        let state = snapshot(
            r#"{"name":"sample","namespace":"example","targetVersion":"1.26.50","packs":{"behaviorPack":"behavior_packs/example","resourcePack":"resource_packs/example"}}"#,
            &[
                (
                    "behavior_packs/example/items/sword.json",
                    r#"{"format_version":"1.21.70","minecraft:item":{"description":{"identifier":"example:sword","menu_category":{"category":"equipment"}},"components":{"minecraft:display_name":{"value":"Sword"},"minecraft:max_stack_size":1}}}"#,
                ),
                (
                    "behavior_packs/example/entities/ghost.json",
                    r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"example:ghost"},"events":{"minecraft:entity_spawned":{"trigger":"example:scare"},"example:scare":{"queue_command":{"command":"playsound scary @a"}}}}}"#,
                ),
                (
                    "resource_packs/example/sounds/sound_definitions.json",
                    r#"{"format_version":"1.14.0","sound_definitions":{"scary":{"category":"neutral","sounds":["sounds/scary"]}}}"#,
                ),
                ("resource_packs/example/sounds/scary.ogg", ""),
            ],
        );
        let mut analysis = crate::Analysis::try_new().unwrap();
        analysis.install_project(state).unwrap();
        let paths = vec![
            "behavior_packs/example/items/sword.json".into(),
            "behavior_packs/example/entities/ghost.json".into(),
            "resource_packs/example/sounds/sound_definitions.json".into(),
        ];
        for file in analyze_paths(&analysis, &paths) {
            assert!(
                file.findings.is_empty(),
                "{}: {:?}",
                file.path,
                file.findings
            );
        }
        let uri = "file:///my%20project/behavior_packs/example/items/sword.json";
        let source = analysis
            .project_source("behavior_packs/example/items/sword.json")
            .unwrap();
        analysis.open_document(uri.into(), "json".into(), 1, source.to_string(), false);
        let model = analysis
            .json_editor_model(uri, "/minecraft:item/components", false)
            .unwrap();
        assert_eq!(model["fileType"], "item", "{model}");
        analysis.apply_workspace_file_change(
            "config.json",
            Some(r#"{"name":"sample","packs":{"resourcePack":"behavior_packs/example"}}"#),
            None,
        );
        let model = analysis
            .json_editor_model(uri, "/minecraft:item/components", false)
            .unwrap();
        assert_eq!(model["fileType"], "clientItem", "{model}");
        let snapshot = analysis.document(uri).unwrap().ensure_analysis_with_db(
            &analysis.bedrock,
            Some(&analysis.db),
            analysis.source_file(uri),
        );
        assert_eq!(snapshot.schema_context(), Some("clientItem"));
    }

    #[test]
    fn samples_typescript_project_errors_are_attributed_once_to_config_not_scripts() {
        let project = ProjectDiagnostics::new(snapshot(r#"{"name":"sample","packs":{"behaviorPack":"BP"}}"#, &[
            ("tsconfig.json", r#"{"compilerOptions":{"unknownSampleOption":true},"include":["scripts/*.ts"]}"#),
            ("scripts/a.ts", "export const a = 1;"),
            ("scripts/b.ts", "export const b = 2;"),
            ("excluded.config.mjs", "export default {};"),
        ])).unwrap();
        let found = project.analyze(&project.files());
        let errors = found
            .iter()
            .flat_map(|file| {
                file.findings
                    .iter()
                    .filter(|finding| finding.message.contains("unknownSampleOption"))
                    .map(move |_| file.path.as_str())
            })
            .collect::<Vec<_>>();
        assert_eq!(errors, vec!["tsconfig.json"]);
    }

    #[test]
    fn non_canonical_paths_resolve_indexed_active_document_references() {
        let controller = r#"{"format_version":"1.10.0","animation_controllers":{"controller.animation.test":{"initial_state":"default","states":{"default":{}}}}}"#;
        let project = ProjectDiagnostics::new(snapshot(
            r#"{"name":"sample","packs":{"behaviorPack":"BP"}}"#,
            &[("BP/animation_controllers/test.json", controller)],
        ))
        .unwrap();
        let canonical = project.analyze(&["BP/animation_controllers/test.json".into()]);
        let slashed = project.analyze(&["/BP//animation_controllers/test.json".into()]);
        let backslashed = project.analyze(&[r"BP\animation_controllers\test.json".into()]);
        assert_eq!(canonical.len(), 1);
        assert_eq!(slashed.len(), 1);
        assert_eq!(backslashed.len(), 1);
        assert_eq!(canonical[0].findings, slashed[0].findings);
        assert_eq!(canonical[0].findings, backslashed[0].findings);
        assert!(
            slashed[0].findings.is_empty(),
            "active animation controller state must resolve via canonical db_path: {:?}",
            slashed[0].findings
        );
    }

    #[test]
    fn revoking_lint_lease_mid_run_cancels_lint_and_unblocks_database_writes() {
        let mut analysis = Analysis::try_new().unwrap();
        let files: Vec<WorkspaceFileEntry> = (0..64)
            .map(|i| WorkspaceFileEntry { bytes: None,
                path: format!("BP/entities/e{i:03}.json"),
                source: salp_source::Revision::from(format!(
                    r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"demo:e{i:03}"}},"components":{{"minecraft:health":{{"value":10}}}}}}}}"#
                )),
            })
            .collect();
        let paths: Vec<String> = files.iter().map(|entry| entry.path.clone()).collect();
        analysis
            .install_project(WorkspaceSnapshot {
                root_uri: "file:///revoke".into(),
                config_source: r#"{"name":"sample","packs":{"behaviorPack":"BP"}}"#.into(),
                revision: 1,
                files,
            })
            .unwrap();
        let jobs = analysis.prepare_lint(&paths);
        let handle = std::thread::spawn(move || jobs.run());
        // Writing to an open document revokes active lint leases and performs a Salsa write.
        analysis.open_document(
            "file:///revoke/BP/entities/e000.json".into(),
            "json".into(),
            1,
            r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:e000"},"components":{"minecraft:health":{"value":20}}}}"#.into(),
            true,
        );
        analysis.commit_project_now();
        // The worker run either saw revocation and returned None, or completed before the write.
        let _ = handle.join().expect("lint thread must not panic");

        // Explicitly revoking before running must always return None.
        let jobs = analysis.prepare_lint(&paths);
        analysis.apply_workspace_file_change(
            "BP/entities/e001.json",
            Some(r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:e001"},"components":{"minecraft:health":{"value":25}}}}"#),
            None,
        );
        assert!(jobs.run().is_none());
    }

    #[test]
    fn run_files_preserves_input_order_for_mixed_and_script_only_batches() {
        let mut files: Vec<(String, String)> = Vec::new();
        // Interleave scripts with JSON files handled by other workers.
        for i in 0..20 {
            files.push((
                format!("BP/scripts/mod_{i:02}.ts"),
                format!("export const v{i}: number = {i};"),
            ));
            if i % 4 == 0 {
                files.push((
                    format!("BP/entities/e_{i:02}.json"),
                    format!(
                        r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"demo:e_{i:02}"}}}}}}"#
                    ),
                ));
            }
        }
        let borrowed: Vec<(&str, &str)> = files
            .iter()
            .map(|(path, source)| (path.as_str(), source.as_str()))
            .collect();
        let project = ProjectDiagnostics::new(snapshot(
            r#"{"name":"sample","packs":{"behaviorPack":"BP"}}"#,
            &borrowed,
        ))
        .unwrap();

        // Mixed scripts + JSON in reverse-interleaved order.
        let mixed_order: Vec<String> = files.iter().rev().map(|(path, _)| path.clone()).collect();
        let mixed_found = project.analyze(&mixed_order);
        let mixed_paths: Vec<String> = mixed_found.into_iter().map(|file| file.path).collect();
        assert_eq!(mixed_paths, mixed_order);

        // Also check the script-only path (`other_files.is_empty()`).
        let script_only: Vec<String> = files
            .iter()
            .filter(|(path, _)| path.ends_with(".ts"))
            .rev()
            .map(|(path, _)| path.clone())
            .collect();
        let script_found = project.analyze(&script_only);
        let script_paths: Vec<String> = script_found.into_iter().map(|file| file.path).collect();
        assert_eq!(script_paths, script_only);
    }
}
