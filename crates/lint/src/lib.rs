//! Project linter shared by `salp check`, the desktop IDE and the browser IDE.
//!
//! A lint run combines three rule families, all addressed by hierarchical
//! rule ids that `salp.check.rules` configures:
//!
//! - **project** rules (`std/config/*`, `std/doctor/*`) check setup;
//! - **language** rules are the language server's diagnostics, computed by
//!   the same analysis the editor uses. Retained IDE sessions provide a
//!   [`LanguageBackend`] over their live database (unsaved buffers included);
//!   one-shot hosts let the engine install a standalone analysis;
//! - **plugin** rules run JavaScript `check` hooks. The rule set and
//!   file content identify reusable results.
//!
//! Per-file results persist in the `salp_cache` store (`PersistKey::for_lint`),
//! so unchanged files are not analyzed again across runs.

mod fix;
#[cfg(feature = "language")]
mod language;
mod memo;
#[cfg(feature = "language")]
mod overlay;
#[cfg(feature = "plugins")]
mod plugins;
mod project;
mod text;

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use camino::Utf8Path;
use salp_fs::{normalize_slashes, ProjectFs};
use salp_project_config::{parse_project_config, RuleSet, RuleSeverity};
use salp_protocol::{
    LintCategory, LintDiagnostic, LintFixMode, LintProfile, LintReport, LintRunRequest,
    LintSeverity,
};
use salp_workspace::{ExtensionFiles, ProjectLoaders};
use thiserror::Error;
use web_time::Instant;

#[cfg(feature = "language")]
pub use overlay::{introduced, OverlayLint, OverlayReport};
#[cfg(feature = "language")]
pub use salp_analysis::{FileFindings, FindingFix, SweepFingerprint};

/// Language analysis is not compiled into this host.
#[cfg(not(feature = "language"))]
#[derive(Debug)]
pub enum FileFindings {}

/// Language analysis is not compiled into this host.
#[cfg(not(feature = "language"))]
#[derive(Debug, Clone, Copy)]
pub enum SweepFingerprint {}

/// Bump when rule or schema validation semantics or the memo layout change.
pub const ENGINE_VERSION: &str = "salp-lint-v16";

#[cfg(not(target_arch = "wasm32"))]
pub type BoxFuture<'a, T> = std::pin::Pin<Box<dyn std::future::Future<Output = T> + Send + 'a>>;
#[cfg(target_arch = "wasm32")]
pub type BoxFuture<'a, T> = std::pin::Pin<Box<dyn std::future::Future<Output = T> + 'a>>;

/// What the host knows that a project filesystem cannot tell.
#[derive(Debug, Clone, Default)]
pub struct LintEnvironment {
    /// Workspace root URI for language analysis (`file:///…` or a host scheme).
    pub root_uri: String,
}

/// The files a language backend covers and the project fingerprint that,
/// with each file's content hash, keys cached results.
#[derive(Debug, Clone, Default)]
pub struct LanguageInventory {
    /// `(project-relative path, content hash)`.
    pub files: Vec<(String, String)>,
    pub fingerprint: Option<SweepFingerprint>,
}

/// Language analysis over a retained session (its source snapshot and open
/// buffers). The engine asks for the inventory first and then analyzes only
/// files without a cached result. An analysis is `None` when the project
/// changed since its inventory; the engine then asks for both again.
///
/// Native hosts hold the backend across `.await` points inside a `Send`
/// service future (Tauri IPC), so the trait object must be `Send` there.
#[cfg(not(target_arch = "wasm32"))]
pub trait LanguageBackend: Send {
    fn inventory(&mut self) -> BoxFuture<'_, Result<LanguageInventory, String>>;
    fn analyze(
        &mut self,
        paths: Vec<String>,
    ) -> BoxFuture<'_, Result<Option<Vec<FileFindings>>, String>>;
}

/// Browser hosts are single-threaded; the backend need not be `Send`.
#[cfg(target_arch = "wasm32")]
pub trait LanguageBackend {
    fn inventory(&mut self) -> BoxFuture<'_, Result<LanguageInventory, String>>;
    fn analyze(
        &mut self,
        paths: Vec<String>,
    ) -> BoxFuture<'_, Result<Option<Vec<FileFindings>>, String>>;
}

/// Every output of a project's build, as the project index reads them.
#[cfg(feature = "language")]
pub type BuildOutputs = salp_analysis::OutputList;

/// Binary inputs of the language index. A failed read leaves the path listed.
#[cfg(feature = "language")]
pub type BinaryInputs = BTreeMap<String, Option<Arc<[u8]>>>;

/// Builds the project in memory, so files are checked against what generators,
/// loaders and transformers make, not only against what is written by hand.
/// Hosts without the build engine have none.
#[cfg(not(target_arch = "wasm32"))]
pub trait ProjectBuilder: Send + Sync {
    /// Use the same texts, edits and binary inputs as the language index.
    #[cfg(feature = "language")]
    fn build<'a>(
        &'a self,
        config: &'a str,
        texts: &'a BTreeMap<String, Option<salp_revision::Revision>>,
        binaries: &'a BinaryInputs,
    ) -> BoxFuture<'a, Result<BuildOutputs, salp_protocol::HostError>>;
}

/// See the native trait: browser hosts need not be `Send`.
#[cfg(target_arch = "wasm32")]
pub trait ProjectBuilder {
    #[cfg(feature = "language")]
    fn build<'a>(
        &'a self,
        config: &'a str,
        texts: &'a BTreeMap<String, Option<salp_revision::Revision>>,
        binaries: &'a BinaryInputs,
    ) -> BoxFuture<'a, Result<BuildOutputs, salp_protocol::HostError>>;
}

#[derive(Debug, Error)]
pub enum LintError {
    #[error("could not read config.json: {0}")]
    Config(String),
    #[error("could not discover project files: {0}")]
    Discover(String),
    #[error("language analysis failed: {0}")]
    Language(String),
    #[error("{0} rules are not available in this host")]
    Unavailable(&'static str),
    #[error("could not write fixes to `{path}`: {message}")]
    Write { path: String, message: String },
}

pub use salp_cache::hash_revision;

/// Content hash used for lint memo entries.
pub fn content_hash(text: &str) -> String {
    salp_cache::hash(text.as_bytes())
}

/// Project text read from overlays first, then the filesystem.
pub(crate) struct Sources {
    overlays: BTreeMap<String, Arc<str>>,
}

impl Sources {
    fn new(request: &LintRunRequest) -> Self {
        Self {
            overlays: request
                .overlays
                .iter()
                .map(|overlay| {
                    (
                        normalize_path(&overlay.path),
                        Arc::from(overlay.text.as_str()),
                    )
                })
                .collect(),
        }
    }

    pub(crate) fn is_overlay(&self, path: &str) -> bool {
        self.overlays.contains_key(path)
    }

    pub(crate) async fn read_text(&self, fs: &dyn ProjectFs, path: &str) -> Option<String> {
        if let Some(text) = self.overlays.get(path) {
            return Some(text.to_string());
        }
        String::from_utf8(fs.read(Utf8Path::new(path)).await.ok()?).ok()
    }
}

pub(crate) fn normalize_path(path: &str) -> String {
    let path = normalize_slashes(path);
    let mut path = path.as_str();
    while let Some(rest) = path.strip_prefix("./") {
        path = rest;
    }
    path.trim_start_matches('/')
        .trim_end_matches('/')
        .to_owned()
}

/// Whether this host links the engine of `category`.
pub fn compiled(category: LintCategory) -> bool {
    match category {
        LintCategory::Project => true,
        LintCategory::Language => cfg!(feature = "language"),
        LintCategory::Plugin => cfg!(feature = "plugins"),
    }
}

/// A category the request names explicitly must be compiled in; an implicit
/// "all categories" run skips it.
fn available(request: &LintRunRequest, category: LintCategory) -> Result<bool, LintError> {
    if compiled(category) {
        return Ok(true);
    }
    if request.categories.contains(&category) {
        return Err(LintError::Unavailable(match category {
            LintCategory::Language => "language",
            LintCategory::Plugin => "plugin",
            LintCategory::Project => "project",
        }));
    }
    Ok(false)
}

/// Selected project files or directories; empty selects everything.
pub(crate) struct PathFilter(Vec<String>);

impl PathFilter {
    fn new(paths: &[String]) -> Self {
        Self(
            paths
                .iter()
                .map(|path| normalize_path(path))
                .filter(|path| !path.is_empty() && path != ".")
                .collect(),
        )
    }

    pub(crate) fn matches(&self, path: &str) -> bool {
        self.0.is_empty()
            || self.0.iter().any(|selected| {
                path == selected
                    || path
                        .strip_prefix(selected.as_str())
                        .is_some_and(|rest| rest.starts_with('/'))
            })
    }
}

/// Run the linter over the project in `fs`. A `backend` brings its own view of
/// the project; without one, language rules read what `builder` makes of it.
pub async fn run(
    fs: &dyn ProjectFs,
    request: &LintRunRequest,
    environment: &LintEnvironment,
    backend: Option<&mut dyn LanguageBackend>,
    builder: Option<&dyn ProjectBuilder>,
) -> Result<LintReport, LintError> {
    let report = run_once(fs, request, environment, backend, builder).await?;
    if report.fixed_files.is_empty() {
        return Ok(report);
    }
    // Remaining findings were located in the text before the fixes. Lint the
    // written project again so their ranges match the files on disk; the
    // fixed files now differ from any session buffer, so read from disk.
    let mut again = request.clone();
    again.fix = LintFixMode::None;
    let mut rerun = run_once(fs, &again, environment, None, builder).await?;
    rerun.fixes_applied = report.fixes_applied;
    rerun.fixed_files = report.fixed_files;
    rerun.profile.fix_ms = report.profile.fix_ms;
    Ok(rerun)
}

/// Files shared by the standalone language check, the build and plugin rules.
struct PackFiles<'a> {
    #[cfg(feature = "language")]
    config: &'a salp_project_config::ProjectConfig,
    extensions: &'a ExtensionFiles,
    loaders: ProjectLoaders,
    texts: BTreeMap<String, Option<salp_revision::Revision>>,
    #[cfg(feature = "language")]
    paths: Vec<String>,
    #[cfg(feature = "language")]
    binaries: BinaryInputs,
}

impl<'a> PackFiles<'a> {
    async fn read(
        &mut self,
        fs: &dyn ProjectFs,
        sources: &Sources,
    ) -> BTreeMap<String, salp_fs::FsError> {
        let texts = read_all(fs, sources, &mut self.texts);
        #[cfg(feature = "language")]
        {
            let binaries = async {
                let mut inputs = self.binaries.iter_mut();
                while inputs.len() != 0 {
                    let reads = inputs.by_ref().take(32).map(|(path, bytes)| async move {
                        *bytes = fs.read(path.as_str().into()).await.ok().map(Into::into);
                    });
                    futures_util::future::join_all(reads).await;
                }
            };
            futures_util::future::join(texts, binaries).await.0
        }
        #[cfg(not(feature = "language"))]
        texts.await
    }

    fn select(
        config: &'a salp_project_config::ProjectConfig,
        extensions: &'a ExtensionFiles,
        discovered: &[camino::Utf8PathBuf],
        #[cfg_attr(not(feature = "language"), allow(unused_variables))] standalone: bool,
        plugin: &dyn Fn(&str) -> bool,
    ) -> Self {
        let loaders = ProjectLoaders::new(config, extensions);
        let mut files = Self {
            #[cfg(feature = "language")]
            config,
            extensions,
            loaders,
            texts: BTreeMap::new(),
            #[cfg(feature = "language")]
            paths: Vec::new(),
            #[cfg(feature = "language")]
            binaries: BinaryInputs::new(),
        };
        for path in discovered {
            let key = normalize_path(path.as_str());
            #[cfg(feature = "language")]
            if standalone {
                use salp_analysis::WorkspaceInput;
                match WorkspaceInput::in_project(path, extensions, &files.loaders) {
                    WorkspaceInput::Path => files.paths.push(key),
                    WorkspaceInput::Bytes => {
                        files.binaries.insert(key, None);
                    }
                    WorkspaceInput::Skip if !plugin(&key) => {}
                    WorkspaceInput::Text | WorkspaceInput::Skip => {
                        files.texts.insert(key, None);
                    }
                }
                continue;
            }
            if plugin(&key)
                && files.loaders.classify(path, files.extensions)
                    != salp_workspace::WorkspacePathKind::Asset
            {
                files.texts.insert(key, None);
            }
        }
        files
    }
}

async fn run_once(
    fs: &dyn ProjectFs,
    request: &LintRunRequest,
    environment: &LintEnvironment,
    backend: Option<&mut dyn LanguageBackend>,
    builder: Option<&dyn ProjectBuilder>,
) -> Result<LintReport, LintError> {
    let mut profile = LintProfile::default();
    let sources = Sources::new(request);
    let config_source = sources
        .read_text(fs, project::CONFIG_PATH)
        .await
        .ok_or_else(|| LintError::Config("config.json is missing or not UTF-8".into()))?;
    let config = match parse_project_config(&config_source) {
        Ok(config) => config,
        Err(error) => {
            let diagnostics = vec![project::invalid_config(&config_source, &error)];
            return Ok(finish_report(diagnostics, 1, 0, Vec::new(), profile));
        }
    };
    let rules = RuleSet::from_config(config.salp.check.rules.as_ref());
    let filter = PathFilter::new(&request.paths);
    let mut diagnostics = Vec::new();

    let mut originals = fix::Originals::new();
    let mut check_project = async |extensions: Option<&ExtensionFiles>| {
        if !request.runs(LintCategory::Project) {
            return;
        }
        let phase = Instant::now();
        for finding in project::project_rules(
            fs,
            &sources,
            &config_source,
            &config,
            extensions,
            &mut originals,
        )
        .await
        {
            let severity = rules.severity(finding.rule, finding.default);
            if let Some(severity) = lint_severity(severity) {
                diagnostics.push(LintDiagnostic {
                    severity,
                    ..finding.diagnostic
                });
            }
        }
        profile.project_ms = elapsed_ms(phase);
    };

    let run_language =
        request.runs(LintCategory::Language) && available(request, LintCategory::Language)?;
    let run_plugins =
        request.runs(LintCategory::Plugin) && available(request, LintCategory::Plugin)?;
    if !run_language && !run_plugins {
        check_project(None).await;
        return finish_fixes(fs, &sources, &originals, request, diagnostics, 0, profile).await;
    }

    // Run extension setup + memo load concurrently with pack discovery, which
    // does not depend on setup.
    let setup_future = async {
        let phase = Instant::now();
        let manifests = salp_workspace::ExtensionManifests::load(fs);
        // Without plugin rules there is nothing to read or memoize.
        #[cfg(feature = "plugins")]
        let (manifests, registry) = futures_util::future::join(manifests, async {
            match run_plugins {
                true => match salp_std::PluginRegistry::load_lint(fs).await {
                    Ok(registry) if !registry.has_lint_rules() => None,
                    loaded => Some(loaded),
                },
                false => None,
            }
        })
        .await;
        #[cfg(not(feature = "plugins"))]
        let manifests = manifests.await;
        let cache = if request.no_cache {
            None
        } else {
            #[cfg(feature = "plugins")]
            let plugin_key = match &registry {
                Some(Ok(registry)) => registry.lint_cache_key(),
                _ => String::new(),
            };
            #[cfg(not(feature = "plugins"))]
            let plugin_key = String::new();
            // Both families judge ignores by the installed extensions, also those
            // without lint rules.
            let key = memo::key(&rules, &(plugin_key + &manifests.fingerprint()));
            let loaded = memo::load(fs, &key).await.unwrap_or_default();
            Some((key, loaded))
        };
        #[cfg(feature = "plugins")]
        {
            (manifests, registry, cache, elapsed_ms(phase))
        }
        #[cfg(not(feature = "plugins"))]
        {
            (manifests, cache, elapsed_ms(phase))
        }
    };
    let discover_future = async {
        let phase = Instant::now();
        let discovered_result = salp_workspace::discover_source_files(fs, &config).await;
        (discovered_result, elapsed_ms(phase))
    };
    let (setup_result, (discovered_result, discover_ms)) =
        futures_util::future::join(setup_future, discover_future).await;
    #[cfg(feature = "plugins")]
    let (manifests, registry, mut cache, setup_ms) = setup_result;
    #[cfg(not(feature = "plugins"))]
    let (manifests, mut cache, setup_ms) = setup_result;
    profile.setup_ms = setup_ms;
    check_project(Some(&manifests.files)).await;
    // Files no plugin rule checks are not read or run for plugin rules; a
    // registry that failed to load reports its error once instead.
    #[cfg(feature = "plugins")]
    let plugin_checks = |path: &str| match &registry {
        // Rules of extensions check what is in packs.
        Some(Ok(registry)) => {
            path != project::CONFIG_PATH && filter.matches(path) && registry.checks(path)
        }
        _ => false,
    };
    #[cfg(not(feature = "plugins"))]
    let plugin_checks = |_: &str| false;
    // Project files: every discovered path, with text read on demand.
    let read_phase = Instant::now();
    let discovered = discovered_result.map_err(|error| LintError::Discover(error.to_string()))?;
    #[cfg_attr(not(feature = "language"), allow(unused_mut))]
    let mut checked_paths = discovered
        .iter()
        .map(|path| normalize_path(path.as_str()))
        .collect::<BTreeSet<_>>();
    let standalone_language = run_language && backend.is_none();
    let mut files = PackFiles::select(
        &config,
        &manifests.files,
        &discovered,
        standalone_language,
        &plugin_checks,
    );
    for (path, error) in files.read(fs, &sources).await {
        if plugin_checks(&path) {
            return Err(LintError::Discover(format!(
                "cannot check `{path}`: {error}"
            )));
        }
    }
    if standalone_language {
        files.texts.insert(
            project::CONFIG_PATH.into(),
            Some(config_source.as_str().into()),
        );
    }
    let texts = &files.texts;
    profile.load_ms = discover_ms.saturating_add(elapsed_ms(read_phase));

    #[cfg(feature = "language")]
    let mut build_error = None;
    #[cfg(feature = "language")]
    if run_language {
        let phase = Instant::now();
        let mut language = language::LanguageRun {
            memo: cache.as_mut().map(|(_, memo)| memo),
            filter: &filter,
            rules: &rules,
            profile: &mut profile,
        };
        let found = match backend {
            Some(backend) => {
                language
                    .with_backend(
                        backend,
                        (request.fix == LintFixMode::All).then_some(&mut originals),
                    )
                    .await
            }
            None => {
                let build = async {
                    Some(
                        builder?
                            .build(&config_source, texts, &files.binaries)
                            .await
                            .map_err(|error| build_error = Some(error))
                            .ok(),
                    )
                };
                let (snapshot_result, languages, build) = futures_util::future::join3(
                    language::snapshot(
                        fs,
                        &sources,
                        environment,
                        &config_source,
                        &files,
                        (&rules, &filter),
                        &mut originals,
                    ),
                    salp_analysis::Languages::from_manifests(fs, &manifests),
                    build,
                )
                .await;
                let build = build.as_ref().map(Option::as_ref);
                let (snapshot, acquisition, configurations) = snapshot_result?;
                diagnostics.extend(acquisition);
                // Pack texts are already in checked_paths. Only the config and
                // compiler inputs outside the packs can add authored paths.
                let compiler_input = |path: &str| {
                    (salp_typescript::is_script(path) || configurations.authored.contains(path))
                        && !path.split('/').any(|part| part == "node_modules")
                        && !salp_fs::layout::is_internal(path)
                };
                checked_paths.insert(project::CONFIG_PATH.to_owned());
                checked_paths.extend(
                    snapshot
                        .files
                        .iter()
                        .filter(|file| {
                            compiler_input(&file.path) && !texts.contains_key(&file.path)
                        })
                        .map(|file| file.path.clone()),
                );
                let authored = |path: &str| texts.contains_key(path) || compiler_input(path);
                if request.fix == LintFixMode::All {
                    for file in &snapshot.files {
                        if authored(&file.path) && filter.matches(&file.path) {
                            originals.insert(
                                (LintCategory::Language, file.path.clone()),
                                Some(salp_cache::hash_revision(&file.source)),
                            );
                        }
                    }
                }
                language.standalone(snapshot, languages, build, &config_source, authored)
            }
        }?;
        diagnostics.extend(found);
        profile.language_ms = elapsed_ms(phase);
    }
    #[cfg(not(feature = "language"))]
    let _ = (backend, builder, texts, environment);

    #[cfg(feature = "plugins")]
    if let Some(registry) = &registry {
        let phase = Instant::now();
        match registry {
            Ok(registry) => {
                let files = texts
                    .iter()
                    .filter(|(path, text)| text.is_some() && plugin_checks(path))
                    .map(|(path, text)| (path.clone(), text.as_ref().expect("text").clone()))
                    .collect::<Vec<_>>();
                let mut found = plugins::run(
                    registry,
                    &rules,
                    manifests.installed().as_deref(),
                    files,
                    cache.as_mut().map(|(_, memo)| memo),
                    &mut profile,
                );
                for diagnostic in &found {
                    if fix::selected_fix(diagnostic, request.fix).is_some() {
                        if let Some(path) = &diagnostic.path {
                            originals
                                .entry((LintCategory::Plugin, path.clone()))
                                .or_insert_with(|| {
                                    texts.get(path)?.as_ref().map(salp_cache::hash_revision)
                                });
                        }
                    }
                }
                plugins::drop_reported_ignores(&mut found, &diagnostics);
                diagnostics.extend(found);
            }
            Err(error) => diagnostics.push(LintDiagnostic {
                rule: "std/plugin/load".into(),
                category: LintCategory::Plugin,
                severity: LintSeverity::Error,
                path: None,
                message: error.to_string(),
                help: Some("fix the extension manifest or hook under salp/extensions".into()),
                range: None,
                fixes: Vec::new(),
            }),
        }
        profile.plugin_ms = elapsed_ms(phase);
    }

    // Last, because a finding that already explains the failure is enough.
    #[cfg(feature = "language")]
    if let Some(error) = build_error {
        diagnostics.extend(language::build_failure(&error, &rules, &diagnostics));
    }

    if let Some((key, memo)) = &mut cache {
        // A whole-project run knows every live file: forget deleted or renamed ones.
        if filter.0.is_empty() {
            memo.retain_paths(&checked_paths);
        }
        if memo.changed {
            memo::save(fs, key, memo).await;
        }
    }
    let files_checked = checked_paths
        .iter()
        .filter(|path| filter.matches(path))
        .count();
    finish_fixes(
        fs,
        &sources,
        &originals,
        request,
        diagnostics,
        files_checked,
        profile,
    )
    .await
}

/// Fill `texts`, whose paths source discovery listed.
async fn read_all(
    fs: &dyn ProjectFs,
    sources: &Sources,
    texts: &mut BTreeMap<String, Option<salp_revision::Revision>>,
) -> BTreeMap<String, salp_fs::FsError> {
    let mut errors = BTreeMap::new();
    let mut disk_keys = Vec::new();
    let mut disk_paths = Vec::new();
    for (path, slot) in texts.iter_mut() {
        if let Some(overlay) = sources.overlays.get(path) {
            *slot = Some(Arc::clone(overlay).into());
        } else {
            disk_keys.push(path.clone());
            disk_paths.push(camino::Utf8PathBuf::from(path.as_str()));
        }
    }
    if disk_paths.is_empty() {
        return errors;
    }
    // A binary input is intentionally skipped. Retain I/O failures so
    // selected plugin inputs cannot silently count as checked.
    let mut store =
        |path, read: Result<Option<salp_revision::Revision>, salp_fs::FsError>| match read {
            Ok(text) => {
                texts.insert(path, text);
            }
            Err(error) => {
                errors.insert(path, error);
            }
        };
    if let Ok(Some(shared)) = fs.read_listed_sources(&disk_paths).await {
        for (key, read) in disk_keys.into_iter().zip(shared) {
            store(
                key,
                read.map(|(source, _)| match source {
                    salp_fs::SharedSource::Text(text) => Some(text),
                    salp_fs::SharedSource::Binary(_) => None,
                }),
            );
        }
        return errors;
    }
    let decode = |bytes| {
        String::from_utf8(bytes)
            .ok()
            .map(salp_revision::Revision::from)
    };
    // Native backends batch all reads across coarse blocking tasks; browser
    // backends without `read_shared_sources` keep 64-way plain `fs.read` calls
    // so they avoid extra per-file metadata IPC and keep concurrency high.
    #[cfg(not(target_arch = "wasm32"))]
    if let Ok(reads) = fs.read_batch_with_metadata(&disk_paths).await {
        for (key, read) in disk_keys.into_iter().zip(reads) {
            store(key, read.map(|(bytes, _)| decode(bytes)));
        }
        return errors;
    }
    const CONCURRENCY: usize = 64;
    for chunk in disk_keys.chunks(CONCURRENCY) {
        let reads = chunk
            .iter()
            .map(|path| async move { (path, fs.read(Utf8Path::new(path)).await) });
        for (path, read) in futures_util::future::join_all(reads).await {
            store(path.clone(), read.map(decode));
        }
    }
    errors
}

pub(crate) fn lint_severity(severity: RuleSeverity) -> Option<LintSeverity> {
    match severity {
        RuleSeverity::Off => None,
        RuleSeverity::Warning => Some(LintSeverity::Warning),
        RuleSeverity::Error => Some(LintSeverity::Error),
    }
}

async fn finish_fixes(
    fs: &dyn ProjectFs,
    sources: &Sources,
    originals: &fix::Originals,
    request: &LintRunRequest,
    mut diagnostics: Vec<LintDiagnostic>,
    files_checked: usize,
    mut profile: LintProfile,
) -> Result<LintReport, LintError> {
    let mut fixes_applied = 0;
    let mut fixed_files = Vec::new();
    if request.fix != LintFixMode::None {
        let phase = Instant::now();
        let outcome = fix::apply(fs, sources, originals, request.fix, &diagnostics).await?;
        fixes_applied = outcome.fixed.len();
        fixed_files = outcome.files;
        let mut index = 0;
        diagnostics.retain(|_| {
            let keep = !outcome.fixed.contains(&index);
            index += 1;
            keep
        });
        profile.fix_ms = elapsed_ms(phase);
    }
    Ok(finish_report(
        diagnostics,
        files_checked,
        fixes_applied,
        fixed_files,
        profile,
    ))
}

fn finish_report(
    mut diagnostics: Vec<LintDiagnostic>,
    files_checked: usize,
    fixes_applied: usize,
    fixed_files: Vec<String>,
    profile: LintProfile,
) -> LintReport {
    diagnostics.sort_by(|left, right| {
        (
            &left.path,
            left.range.map(|range| range.start),
            &left.rule,
            &left.message,
        )
            .cmp(&(
                &right.path,
                right.range.map(|range| range.start),
                &right.rule,
                &right.message,
            ))
    });
    diagnostics.dedup();
    let errors = diagnostics
        .iter()
        .filter(|diagnostic| diagnostic.severity == LintSeverity::Error)
        .count();
    let warnings = diagnostics
        .iter()
        .filter(|diagnostic| diagnostic.severity == LintSeverity::Warning)
        .count();
    LintReport {
        diagnostics,
        files_checked,
        errors,
        warnings,
        fixes_applied,
        fixed_files,
        profile,
    }
}

fn elapsed_ms(start: Instant) -> u64 {
    start.elapsed().as_millis() as u64
}

#[cfg(test)]
mod tests {
    use super::*;
    use salp_fs::{FsMetadata, MemFs, SharedSource};

    #[tokio::test]
    async fn read_all_preserves_overlays_missing_and_invalid_utf8_across_memfs_and_shared_sources()
    {
        let fs = MemFs::with_files([
            ("BP/a.json", b"disk-a".as_slice()),
            ("BP/b.json", b"disk-b".as_slice()),
            ("BP/bin.json", &[0xff, 0xfe][..]),
        ]);
        let sources = Sources {
            overlays: BTreeMap::from([("BP/a.json".to_owned(), Arc::from("overlay-a"))]),
        };
        let make_texts = || {
            BTreeMap::from([
                ("BP/a.json".to_owned(), None),
                ("BP/b.json".to_owned(), None),
                ("BP/bin.json".to_owned(), None),
                ("BP/missing.json".to_owned(), None),
            ])
        };

        // 1. Plain MemFs (`read_batch_with_metadata` / `read` fallback).
        let mut texts = make_texts();
        read_all(&fs, &sources, &mut texts).await;
        assert_eq!(texts["BP/a.json"].as_deref(), Some("overlay-a"));
        assert_eq!(texts["BP/b.json"].as_deref(), Some("disk-b"));
        assert_eq!(texts["BP/bin.json"], None);
        assert_eq!(texts["BP/missing.json"], None);

        // 2. Filesystem exposing `read_shared_sources` (Text + Binary + NotFound).
        let shared_fs = SharedFs::new(fs);
        let mut texts = make_texts();
        read_all(&shared_fs, &sources, &mut texts).await;
        assert_eq!(texts["BP/a.json"].as_deref(), Some("overlay-a"));
        assert_eq!(texts["BP/b.json"].as_deref(), Some("disk-b"));
        assert_eq!(texts["BP/bin.json"], None);
        assert_eq!(texts["BP/missing.json"], None);
    }

    struct SharedFs {
        files: MemFs,
        manifest_reads: std::sync::atomic::AtomicUsize,
    }

    impl SharedFs {
        fn new(files: MemFs) -> Self {
            Self {
                files,
                manifest_reads: Default::default(),
            }
        }
    }

    impl ProjectFs for SharedFs {
        fn read<'a>(&'a self, path: &'a Utf8Path) -> salp_fs::FsFuture<'a, Vec<u8>> {
            if path == "salp/extensions/demo/manifest.json" {
                self.manifest_reads
                    .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            }
            self.files.read(path)
        }
        fn write<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> salp_fs::FsFuture<'a, ()> {
            self.files.write(path, bytes)
        }
        fn save<'a>(&'a self, _: &'a Utf8Path, _: &'a [u8]) -> salp_fs::FsFuture<'a, ()> {
            Box::pin(async { Err(salp_fs::FsError::Other("sync failed".into())) })
        }
        fn remove_file<'a>(&'a self, path: &'a Utf8Path) -> salp_fs::FsFuture<'a, ()> {
            self.files.remove_file(path)
        }
        fn create_dir_all<'a>(&'a self, path: &'a Utf8Path) -> salp_fs::FsFuture<'a, ()> {
            self.files.create_dir_all(path)
        }
        fn remove_dir_all<'a>(&'a self, path: &'a Utf8Path) -> salp_fs::FsFuture<'a, ()> {
            self.files.remove_dir_all(path)
        }
        fn exists<'a>(&'a self, path: &'a Utf8Path) -> salp_fs::FsFuture<'a, bool> {
            self.files.exists(path)
        }
        fn is_dir<'a>(&'a self, path: &'a Utf8Path) -> salp_fs::FsFuture<'a, bool> {
            self.files.is_dir(path)
        }
        fn read_dir<'a>(
            &'a self,
            path: &'a Utf8Path,
        ) -> salp_fs::FsFuture<'a, Vec<salp_fs::DirEntry>> {
            self.files.read_dir(path)
        }

        fn read_shared_sources<'a>(
            &'a self,
            paths: &'a [camino::Utf8PathBuf],
        ) -> salp_fs::FsFuture<'a, Option<Vec<salp_fs::SharedRead>>> {
            Box::pin(async move {
                let mut out = Vec::with_capacity(paths.len());
                for path in paths {
                    match self.files.read(path).await {
                        Ok(bytes) => {
                            let source = match String::from_utf8(bytes) {
                                Ok(text) => SharedSource::Text(text.into()),
                                Err(err) => SharedSource::Binary(Arc::from(err.into_bytes())),
                            };
                            out.push(Ok((source, FsMetadata::default())));
                        }
                        Err(err) => out.push(Err(err)),
                    }
                }
                Ok(Some(out))
            })
        }
    }

    #[cfg(feature = "language")]
    #[tokio::test]
    async fn doctor_and_language_share_extension_manifests() {
        let fs = SharedFs::new(MemFs::with_files([
            ("config.json", br#"{"name":"test","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":["script"]}}}"#.as_slice()),
            ("BP/manifest.json", br#"{"modules":[{"type":"data"}]}"#),
            ("BP/scripts/main.js", b"export {}"),
            ("salp/extensions/demo/manifest.json", br#"{"id":"demo","name":"Demo","version":"1.0.0"}"#),
        ]));
        let mut request = LintRunRequest::new(".");
        request.categories = vec![LintCategory::Project, LintCategory::Language];
        request.no_cache = true;
        let report = run(&fs, &request, &LintEnvironment::default(), None, None)
            .await
            .unwrap();
        assert!(report
            .diagnostics
            .iter()
            .any(|d| d.rule == "std/doctor/missing-script-module"));
        assert_eq!(
            fs.manifest_reads.load(std::sync::atomic::Ordering::Relaxed),
            1
        );
    }

    #[tokio::test]
    async fn fix_reports_failed_save_and_preserves_original() {
        let fs = SharedFs::new(MemFs::with_files([
            ("config.json", br#"{"name":"test","packs":{}}"#.as_slice()),
            (".gitignore", b"private/".as_slice()),
        ]));
        let mut request = LintRunRequest::new(".");
        request.categories = vec![LintCategory::Project];
        request.fix = LintFixMode::Safe;
        let result = run(&fs, &request, &LintEnvironment::default(), None, None).await;
        assert!(matches!(result, Err(LintError::Write { path, message })
            if path == ".gitignore" && message.contains("sync failed")));
        assert_eq!(
            fs.read(Utf8Path::new(".gitignore")).await.unwrap(),
            b"private/"
        );
    }
}
