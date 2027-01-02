//! Native stdio owns filesystem effects; the dispatcher consumes captured inputs.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use camino::{Utf8Path, Utf8PathBuf};
use futures_util::{
    future::{self, BoxFuture},
    stream, FutureExt, StreamExt,
};
use salp_analysis::{
    capture, file_uri, file_uri_path, relative_path_from_workspace_uri, CapturePolicy,
    WorkspaceInput,
};
use salp_fs::{FsError, NativeFs, ProjectFs};
use salp_project_config::ProjectConfig;
use salp_workspace::ExtensionManifests;
use salp_workspace::{ProjectLoaders, SourceContent, SourceExclusions, WorkspaceSources};
use serde_json::Value;

use crate::Dispatcher;

const MAX_WATCHED_FILE_REQUESTS: usize = 16;

/// Stdio host that captures filesystem inputs before the pure dispatcher.
#[derive(Default)]
pub(crate) struct NativeWorkspace {
    sources: Arc<WorkspaceSources>,
    /// The folder the editor opened, until its project is loaded.
    folder: Option<PathBuf>,
    /// The first local document may belong to a nested project.
    preloaded: bool,
    filesystem: Option<NativeFs>,
    root_uri: Option<String>,
    /// File endings of the project's extension languages, for watched files.
    extension_files: salp_workspace::ExtensionFiles,
    loaders: ProjectLoaders,
    /// The `config.json` the project was last captured with.
    config: Option<ProjectConfig>,
    /// The project needs another capture, as soon as its config can be parsed.
    outdated: bool,
}

impl NativeWorkspace {
    /// Capture native inputs before a notification reaches the pure dispatcher.
    /// `emit` sends server notifications, such as compile progress, at once.
    pub(crate) async fn prepare(
        &mut self,
        server: &mut Dispatcher,
        message: &Value,
        emit: &mut (dyn FnMut(Value) + Send),
    ) {
        match message["method"].as_str() {
            Some("initialize") => self.folder = opened_folder(&message["params"]),
            // Load the project before a document needs it. Messages that
            // arrive meanwhile wait for this load, so none starts another.
            Some("initialized") if server.workspace_root_uri().is_none() => {
                if let Some(root) = self.folder.take().filter(|folder| is_project(folder)) {
                    self.load(server, &root, emit).await;
                    self.preloaded = self.filesystem.is_some();
                }
            }
            Some("textDocument/didOpen")
                if self.preloaded || server.workspace_root_uri().is_none() =>
            {
                let Some(path) = message["params"]["textDocument"]["uri"]
                    .as_str()
                    .and_then(file_uri_path)
                else {
                    return;
                };
                self.preloaded = false;
                let config = salp_project_config::find_project_config(&path);
                if let Some(root) = config.as_deref().and_then(Path::parent) {
                    if self.filesystem.as_ref().is_some_and(|fs| fs.root() == root) {
                        return;
                    }
                    self.load(server, root, emit).await;
                }
            }
            // The server holds the new text when the watcher reports the file,
            // so compare it before the save.
            Some("textDocument/didSave") => {
                let path = self.root_uri.as_ref().and_then(|root| {
                    let uri = message["params"]["textDocument"]["uri"].as_str()?;
                    relative_path_from_workspace_uri(root, uri)
                });
                if let Some(path) = path {
                    let analysis = server.analysis();
                    self.outdated |= type_input(&path, analysis.saved_project_source(&path))
                        != type_input(&path, analysis.project_source(&path));
                }
            }
            Some("workspace/didChangeWatchedFiles") => {
                let Some(changes) = message["params"]["changes"].as_array() else {
                    return;
                };
                let (Some(fs), Some(root)) = (&self.filesystem, &self.root_uri) else {
                    return;
                };
                let config_path = Utf8Path::new("config.json");
                let paths: Vec<_> = changes
                    .iter()
                    .filter_map(|change| {
                        let path = relative_path_from_workspace_uri(root, change["uri"].as_str()?)?;
                        (!path.is_empty()).then(|| (path, change["type"].as_u64()))
                    })
                    .collect();
                if paths.iter().any(|(path, _)| path == "config.json") {
                    self.sources.invalidate(config_path);
                }
                let config_source = self.sources.read_shared(fs, config_path).await.ok();
                let config = config_source
                    .as_ref()
                    .and_then(SourceContent::text)
                    .and_then(|source| salp_project_config::parse_project_config(source).ok());
                let excluded = SourceExclusions::new(fs, config.as_ref()).await;
                let pruned = excluded.ignore().prune_rules();
                // A whole installation can be reported as a single folder.
                // Recapture through the manifest and import resolvers instead
                // of recursively adding everything under salp or node_modules.
                let extensions = Utf8Path::new(salp_project_config::extension::EXTENSION_ROOT);
                let mut extension_install = false;
                for (path, kind) in &paths {
                    if *kind != Some(1) {
                        continue;
                    }
                    let file = Utf8Path::new(path);
                    if extensions.starts_with(file) || file.parent() == Some(extensions) {
                        extension_install = true;
                        self.sources.invalidate(file);
                    } else if changes_installed_packages(file) {
                        self.outdated = true;
                    }
                }
                self.outdated |= extension_install;
                // Batch the metadata reads: even a path ending in .json can be
                // a folder, and a single notification may create many files.
                let paths: Vec<_> = paths
                    .into_iter()
                    .map(|(path, kind)| {
                        let created = kind == Some(1)
                            && !salp_fs::is_pruned_directory(Utf8Path::new(&path), &pruned);
                        (path, kind, created)
                    })
                    .collect();
                let created: Vec<_> = paths
                    .iter()
                    .filter(|(_, _, created)| *created)
                    .map(|(path, ..)| Utf8PathBuf::from(path))
                    .collect();
                let metadata = fs.metadata_batch(&created).await.unwrap_or_default();
                // Metadata is in request order, so a cursor replaces the
                // path set. Walk independent folders concurrently and publish
                // in notification order even when their reads finish out of order.
                let mut metadata = metadata.into_iter();
                let mut folders = stream::iter(paths)
                    .map(|(path, kind, created)| {
                        // Only created paths have an entry to take.
                        let directory =
                            created && metadata.next().flatten().is_some_and(|meta| meta.is_dir);
                        let pruned = &pruned;
                        async move {
                            let files = if directory {
                                Some(
                                    fs.walk_files_filtered(Utf8Path::new(&path), pruned)
                                        .await
                                        .unwrap_or_default(),
                                )
                            } else {
                                None
                            };
                            (path, kind, files)
                        }
                    })
                    .buffered(MAX_WATCHED_FILE_REQUESTS);
                let mut changed = Vec::new();
                while let Some((path, kind, files)) = folders.next().await {
                    if kind == Some(3) {
                        // A deleted folder is one change, without its files.
                        // Read what is there: the folder can be back already.
                        for file in server.analysis().project_files_under(&path) {
                            // Types that were acquired for the project are no
                            // files on the disk. Only a capture adds them.
                            self.outdated |= is_installed(&file);
                            changed.push((file, None));
                        }
                    }
                    // A new folder, such as a renamed one, can be one change too.
                    if let Some(files) = files {
                        // This directory may have replaced a saved file of the same name.
                        changed.push((path.clone(), Some(3)));
                        changed.extend(
                            files
                                .into_iter()
                                .filter(|file| *file != path)
                                .map(|file| (file.into_string(), kind)),
                        );
                        continue;
                    }
                    changed.push((path, kind));
                }
                let extension_changed = extension_install
                    || changed
                        .iter()
                        .any(|(path, _)| path.starts_with("salp/extensions/"));
                // New file endings, loaders or pack folders make files the
                // last capture skipped part of the project, so capture it
                // again.
                let manifests = if extension_changed {
                    let manifests = ExtensionManifests::load(fs).await;
                    self.outdated |= manifests.files != self.extension_files;
                    Some(manifests)
                } else {
                    None
                };
                let extensions = manifests
                    .as_ref()
                    .map_or(&self.extension_files, |m| &m.files);
                if let Some(config) = &config {
                    self.loaders = ProjectLoaders::new(config, extensions);
                    self.outdated |= self.config.as_ref() != Some(config);
                }
                // Resolve paths first, then overlap independent exclusion checks
                // and reads. Apply results in the original change order.
                let mut planned = Vec::new();
                for (path, change) in changed {
                    if !salp_analysis::accepts_workspace_change(&path, || {
                        server.analysis().saved_project_source(&path).is_some()
                    }) {
                        continue;
                    }
                    let path = Utf8PathBuf::from(path);
                    let kind = WorkspaceInput::in_project(&path, extensions, &self.loaders);
                    if kind == WorkspaceInput::Skip {
                        continue;
                    }
                    planned.push((path, change, kind));
                }
                let loaded = load_watched_file_batch(
                    &self.sources,
                    fs,
                    config_path,
                    &excluded,
                    planned,
                    true,
                )
                .await;
                let mut changes = salp_analysis::WorkspaceChanges::default();
                for (path, kind, source) in loaded {
                    let saved = server.analysis().saved_project_source(path.as_str());
                    let current = source.as_ref().and_then(SourceContent::revision).cloned();
                    self.outdated |=
                        type_input(path.as_str(), saved) != type_input(path.as_str(), current);
                    self.sources.set_saved(path.clone(), source.clone());
                    if kind == WorkspaceInput::Bytes {
                        server.write_workspace_binary(
                            &mut changes,
                            path.as_str(),
                            source.as_ref().map(SourceContent::shared_bytes),
                            None,
                        );
                        continue;
                    }
                    server.write_workspace_file(
                        &mut changes,
                        path.as_str(),
                        source.as_ref().and_then(SourceContent::revision).cloned(),
                        None,
                    );
                }
                server.commit_workspace_changes(changes);
                if self.outdated && config.is_some() {
                    let policy = CapturePolicy::packs(config_path, true);
                    match capture(
                        &self.sources,
                        fs,
                        root,
                        manifests
                            .as_ref()
                            .map_or(policy, |m| policy.with_manifests(m)),
                        &|_, _| {},
                    )
                    .await
                    {
                        Ok(snapshot) => match server.set_workspace_snapshot(snapshot) {
                            Ok(()) => {
                                self.config = config;
                                self.outdated = false;
                            }
                            Err(error) => eprintln!("LSP workspace config: {error}"),
                        },
                        Err(error) => eprintln!("LSP workspace capture: {error}"),
                    }
                }
                if let Some(manifests) = manifests {
                    load_languages(server, fs, &manifests, emit).await;
                    self.extension_files = manifests.files;
                }
            }
            _ => {}
        }
    }

    /// Capture the project in the folder `root` as the server's workspace.
    async fn load(
        &mut self,
        server: &mut Dispatcher,
        root: &Path,
        emit: &mut (dyn FnMut(Value) + Send),
    ) {
        let fs = NativeFs::new(root);
        // Saved sources and ignore rules belong to a single project root.
        let sources = if self.filesystem.is_some() {
            Arc::default()
        } else {
            Arc::clone(&self.sources)
        };
        // One manifest revision drives discovery, loaders and languages.
        let (case, manifests) = future::join(
            fs.case_insensitive(),
            ExtensionManifests::capture(&fs, Some(&sources)),
        )
        .await;
        server.set_case_insensitive_paths(case.unwrap_or(false));
        let root_uri = file_uri(root);
        let policy = CapturePolicy::packs(Utf8Path::new("config.json"), true);
        let captured = capture(
            &sources,
            &fs,
            &root_uri,
            policy.with_manifests(&manifests),
            &|_, _| {},
        )
        .await;
        let snapshot = match captured {
            Ok(snapshot) => snapshot,
            Err(error) => return eprintln!("LSP workspace capture: {error}"),
        };
        let config = salp_project_config::parse_project_config(&snapshot.config_source).ok();
        if let Err(error) = server.set_workspace_snapshot(snapshot) {
            return eprintln!("LSP workspace config: {error}");
        }
        load_languages(server, &fs, &manifests, emit).await;
        self.sources = sources;
        self.outdated = false;
        self.extension_files = manifests.files;
        self.loaders = config
            .as_ref()
            .map(|config| ProjectLoaders::new(config, &self.extension_files))
            .unwrap_or_default();
        self.config = config;
        self.filesystem = Some(fs);
        self.root_uri = Some(root_uri);
    }
}

/// The one folder an editor opened. Of several, only a document tells which
/// project is meant.
fn opened_folder(initialize: &Value) -> Option<PathBuf> {
    let uri = match initialize["workspaceFolders"].as_array().map(Vec::as_slice) {
        Some([folder]) => &folder["uri"],
        Some([_, ..]) => return None,
        _ => &initialize["rootUri"],
    };
    // Collected from its parts, the path has no slash at its end.
    Some(file_uri_path(uri.as_str()?)?.components().collect())
}

/// Whether `folder` has a project's config. Other tools have a `config.json`
/// too, but not a valid one.
fn is_project(folder: &Path) -> bool {
    std::fs::read_to_string(folder.join("config.json"))
        .is_ok_and(|source| salp_project_config::parse_project_config(&source).is_ok())
}

/// Whether `path` is in an installed package.
fn is_installed(path: &str) -> bool {
    path.split('/').any(|part| part == "node_modules")
}

/// Whether a new or removed `path` can mean that packages were installed or
/// removed, which imports have to be resolved again for.
pub fn changes_installed_packages(path: &Utf8Path) -> bool {
    let parent = path.parent().and_then(Utf8Path::file_name);
    is_installed(path.as_str())
        && !path.iter().any(|part| part.starts_with('.'))
        && (path.file_name() == Some("node_modules")
            || parent.is_some_and(|parent| parent == "node_modules" || parent.starts_with('@'))
            || path.file_name() == Some("package.json")
            || [".d.ts", ".d.mts", ".d.cts"]
                .iter()
                .any(|end| path.as_str().ends_with(end)))
}

/// Load the project's extension languages, reporting guest compiles as
/// progress, and install them.
async fn load_languages(
    server: &mut Dispatcher,
    fs: &NativeFs,
    manifests: &ExtensionManifests,
    emit: &mut (dyn FnMut(Value) + Send),
) {
    let reports = server.reports_progress();
    let mut compiled = false;
    let languages = salp_analysis::Languages::load_captured(fs, manifests, &mut |extension| {
        compiled = true;
        for message in crate::dispatcher::extension_progress(reports, Some(extension)) {
            emit(message);
        }
    })
    .await;
    if compiled {
        for message in server.extension_progress(None) {
            emit(message);
        }
    }
    for message in server.set_languages(languages) {
        emit(message);
    }
}

/// The read plan also determines how a host applies a deletion.
pub type WatchedFile = (Utf8PathBuf, WorkspaceInput, Option<SourceContent>);

/// Load watched-file contents after exclusion checks.
///
/// `parallel` overlaps independent awaits (production). The sequential path is
/// kept for criterion comparison against the previous host loop.
///
/// Boxed, so that its callers share one copy of the code.
pub fn load_watched_file_batch<'a>(
    sources: &'a Arc<WorkspaceSources>,
    fs: &'a dyn ProjectFs,
    config_path: &'a Utf8Path,
    excluded: &'a SourceExclusions,
    planned: Vec<(Utf8PathBuf, Option<u64>, WorkspaceInput)>,
    parallel: bool,
) -> BoxFuture<'a, Vec<WatchedFile>> {
    load_batch(sources, fs, config_path, excluded, planned, parallel).boxed()
}

async fn load_batch(
    sources: &WorkspaceSources,
    fs: &dyn ProjectFs,
    config_path: &Utf8Path,
    excluded: &SourceExclusions,
    planned: Vec<(Utf8PathBuf, Option<u64>, WorkspaceInput)>,
    parallel: bool,
) -> Vec<WatchedFile> {
    let loads = if parallel {
        stream::iter(planned)
            .map(|entry| async move {
                let path = &entry.0;
                (path == config_path || !excluded.contains(fs, path).await).then_some(entry)
            })
            .buffered(MAX_WATCHED_FILE_REQUESTS)
            .filter_map(std::future::ready)
            .collect::<Vec<_>>()
            .await
    } else {
        let mut loads = Vec::with_capacity(planned.len());
        for (path, change_type, kind) in planned {
            if path != config_path && excluded.contains(fs, &path).await {
                continue;
            }
            loads.push((path, change_type, kind));
        }
        loads
    };

    for (path, _, _) in &loads {
        sources.invalidate(path);
    }

    let load = |(path, change_type, kind): (Utf8PathBuf, _, _)| async move {
        let source = match read_watched_source(sources, fs, &path, change_type, kind).await {
            Ok(source) => source,
            Err(
                FsError::NotFound { .. }
                | FsError::TypeMismatch { .. }
                | FsError::Io {
                    kind: std::io::ErrorKind::NotADirectory | std::io::ErrorKind::IsADirectory,
                    ..
                },
            ) => None,
            // A transient read error must keep the previous saved source
            // and its project declarations until a later change succeeds.
            Err(_) => return None,
        };
        Some((path, kind, source))
    };
    if parallel {
        stream::iter(loads)
            .map(load)
            .buffered(MAX_WATCHED_FILE_REQUESTS)
            .filter_map(std::future::ready)
            .collect()
            .await
    } else {
        let mut out = Vec::with_capacity(loads.len());
        for entry in loads {
            if let Some(change) = load(entry).await {
                out.push(change);
            }
        }
        out
    }
}

/// What type acquisition reads of the file at `path`.
fn type_input(path: &str, text: Option<salp_revision::Revision>) -> Option<u64> {
    salp_analysis::acquisition_input(path, &text?)
}

async fn read_watched_source(
    sources: &WorkspaceSources,
    fs: &dyn ProjectFs,
    path: &Utf8Path,
    change_type: Option<u64>,
    kind: WorkspaceInput,
) -> Result<Option<SourceContent>, FsError> {
    if change_type == Some(3) {
        return Ok(None);
    }
    Ok(match kind {
        WorkspaceInput::Text => match sources.read_shared(fs, path).await? {
            text @ SourceContent::Text(_) => Some(text),
            // A project loader may read types the built-in capture doesn't know.
            _ if WorkspaceInput::builtin(path) == WorkspaceInput::Skip => {
                Some(SourceContent::from(""))
            }
            _ => None,
        },
        WorkspaceInput::Bytes => Some(sources.read_shared(fs, path).await?),
        WorkspaceInput::Path => fs.exists(path).await?.then(|| SourceContent::from("")),
        WorkspaceInput::Skip => None,
    })
}

impl NativeWorkspace {
    pub(crate) fn observe(&self, server: &Dispatcher, event: Option<crate::DocumentEvent>) {
        if let (Some(root), Some(crate::DocumentEvent::Saved { uri, path, text })) =
            (&self.root_uri, event)
        {
            if let Some(path) = path.or_else(|| {
                server
                    .analysis()
                    .workspace_relative_path(root, uri.as_str())
            }) {
                self.sources
                    .set_saved(path.into(), Some(SourceContent::Text(text)));
            }
        }
    }
}

#[cfg(test)]
#[path = "../../analysis/tests/support/pack.rs"]
mod pack;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct Fixture(std::path::PathBuf);
    impl Fixture {
        fn new() -> Self {
            let stamp = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            Self::with_stamp(stamp)
        }
        fn with_stamp(stamp: u128) -> Self {
            use std::sync::atomic::{AtomicU64, Ordering};
            static NEXT_ID: AtomicU64 = AtomicU64::new(0);

            // Concurrent clock reads can repeat; claim each fixture directory.
            loop {
                let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
                let root = std::env::temp_dir().join(format!(
                    "salp-stdio-workspace-{}-{stamp}-{id}",
                    std::process::id()
                ));
                match std::fs::create_dir(&root) {
                    Ok(()) => return Self(root),
                    Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                    Err(error) => panic!("failed to create fixture {root:?}: {error}"),
                }
            }
        }
        fn write(&self, path: &str, source: &str) {
            let path = self.0.join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, source).unwrap();
        }
        fn uri(&self, path: &str) -> String {
            file_uri(&self.0.join(path))
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn open(uri: &str, text: &str) -> Value {
        json!({"jsonrpc":"2.0","method":"textDocument/didOpen","params":{"textDocument":{"uri":uri,"languageId":"molang","version":1,"text":text}}})
    }
    async fn handle(
        host: &mut NativeWorkspace,
        server: &mut Dispatcher,
        message: Value,
    ) -> Vec<Value> {
        host.prepare(server, &message, &mut |_| {}).await;
        let (responses, event) = server.dispatch_with(message, crate::outbound::Encoding::Value);
        host.observe(server, event);
        responses
            .into_iter()
            .map(crate::Outbound::into_value)
            .collect()
    }
    fn source(host: &NativeWorkspace, path: &str) -> Option<String> {
        host.sources
            .snapshot(None)
            .content(Utf8Path::new(path))
            .and_then(SourceContent::text)
            .map(str::to_owned)
    }

    #[tokio::test]
    async fn repeated_clock_ticks_keep_native_clients_in_separate_workspaces() {
        let first = Fixture::with_stamp(0);
        let second = Fixture::with_stamp(0);
        assert_ne!(
            first.0, second.0,
            "a clock tick cannot identify a workspace"
        );
        first.write("config.json", r#"{"targetVersion":"1.17.30"}"#);
        second.write("config.json", r#"{"name":"test","packs":{"behaviorPack":"BP"},"salp":{"profiles":{"release":{"target":"BP/generated"}}}}"#);
        first.write("BP/example.molang", "1");
        second.write("BP/example.molang", "2");
        second.write("BP/generated/output.molang", "9");
        let mut first_host = NativeWorkspace::default();
        let mut second_host = NativeWorkspace::default();
        let mut first_server = Dispatcher::try_new().unwrap();
        let mut second_server = Dispatcher::try_new().unwrap();
        let (first_responses, _) = tokio::join!(
            handle(
                &mut first_host,
                &mut first_server,
                open(&first.uri("BP/example.molang"), "query.anger_level")
            ),
            handle(
                &mut second_host,
                &mut second_server,
                open(&second.uri("BP/example.molang"), "2")
            ),
        );
        assert!(first_responses[0]["params"]["diagnostics"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["code"] == "std/molang/query-unavailable"));
        assert_eq!(
            source(&first_host, "BP/example.molang").as_deref(),
            Some("1")
        );
        assert_eq!(
            source(&second_host, "BP/example.molang").as_deref(),
            Some("2")
        );
        assert!(!second_server
            .analysis()
            .contains_project_file(&second.uri("BP/generated/output.molang")));
    }

    #[tokio::test]
    async fn bootstrap_is_lazy_and_installs_nearest_partial_config_before_open() {
        let fixture = Fixture::new();
        fixture.write("config.json", r#"{"targetVersion":"1.17.30"}"#);
        fixture.write("BP/nested/example.molang", "0");
        let uri = fixture.uri("BP/nested/example.molang");
        let mut host = NativeWorkspace::default();
        let mut server = Dispatcher::try_new().unwrap();
        host.prepare(
            &mut server,
            &json!({"method":"initialize","params":{"rootUri":fixture.uri("")}}),
            &mut |_| {},
        )
        .await;
        assert!(server.workspace_root_uri().is_none());
        let responses = handle(&mut host, &mut server, open(&uri, "query.anger_level")).await;
        assert_eq!(
            server.workspace_root_uri().as_deref(),
            Some(file_uri(&fixture.0).as_str())
        );
        assert!(responses[0]["params"]["diagnostics"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["code"] == "std/molang/query-unavailable"));
        let saved = host.sources.snapshot(None);
        assert_eq!(
            saved
                .content(Utf8Path::new("BP/nested/example.molang"))
                .unwrap()
                .text(),
            Some("0")
        );
        let document = server.analysis().document_info(&uri).unwrap();
        let (path, shown) = server.analysis().project_document_revision(&uri).unwrap();
        assert_eq!(path, "BP/nested/example.molang");
        assert!(shown.same(&document.text));
    }

    /// `initialize` and `initialized` for an editor that opened `folders`.
    async fn start(host: &mut NativeWorkspace, server: &mut Dispatcher, folders: &[&Fixture]) {
        let folders: Vec<_> = folders
            .iter()
            .map(|folder| json!({"name":"project","uri":folder.uri("")}))
            .collect();
        for message in [
            json!({"method":"initialize","params":{"workspaceFolders":folders}}),
            json!({"method":"initialized","params":{}}),
        ] {
            handle(host, server, message).await;
        }
    }

    #[tokio::test]
    async fn the_first_document_selects_its_nested_project() {
        let fixture = Fixture::new();
        fixture.write(
            "config.json",
            r#"{"name":"parent","targetVersion":"1.21.130","packs":{"behaviorPack":"BP"}}"#,
        );
        fixture.write(
            "child/config.json",
            r#"{"name":"child","targetVersion":"1.17.30","packs":{"behaviorPack":"BP"}}"#,
        );
        fixture.write("BP/example.molang", "1");
        fixture.write("child/BP/example.molang", "2");
        let mut host = NativeWorkspace::default();
        let mut server = Dispatcher::try_new().unwrap();
        start(&mut host, &mut server, &[&fixture]).await;
        let uri = fixture.uri("child/BP/example.molang");
        let responses = handle(&mut host, &mut server, open(&uri, "query.anger_level")).await;
        assert!(responses[0]["params"]["diagnostics"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["code"] == "std/molang/query-unavailable"));
        assert_eq!(source(&host, "BP/example.molang").as_deref(), Some("2"));
        handle(
            &mut host,
            &mut server,
            open(&fixture.uri("BP/example.molang"), "1"),
        )
        .await;
        assert_eq!(server.workspace_root_uri(), Some(fixture.uri("child")));
    }

    #[tokio::test]
    async fn an_opened_project_loads_once_and_before_its_first_document() {
        let fixture = Fixture::new();
        fixture.write(
            "config.json",
            r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#,
        );
        fixture.write("BP/example.molang", "1");
        let mut host = NativeWorkspace::default();
        let mut server = Dispatcher::try_new().unwrap();
        start(&mut host, &mut server, &[&fixture]).await;
        assert_eq!(
            server.workspace_root_uri().as_deref(),
            Some(file_uri(&fixture.0).as_str())
        );
        // A second load would find this file.
        fixture.write("BP/later.molang", "2");
        let uri = fixture.uri("BP/example.molang");
        handle(&mut host, &mut server, open(&uri, "3")).await;
        assert_eq!(source(&host, "BP/example.molang").as_deref(), Some("1"));
        assert_eq!(source(&host, "BP/later.molang"), None);
    }

    #[tokio::test]
    async fn only_one_opened_folder_with_a_projects_config_loads_at_the_start() {
        let project = Fixture::new();
        project.write(
            "config.json",
            r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#,
        );
        let plain = Fixture::new();
        let other_tool = Fixture::new();
        other_tool.write("config.json", r#"{"port":8080}"#);
        for folders in [&[][..], &[&plain], &[&other_tool], &[&plain, &project]] {
            let mut host = NativeWorkspace::default();
            let mut server = Dispatcher::try_new().unwrap();
            start(&mut host, &mut server, folders).await;
            assert!(server.workspace_root_uri().is_none());
            assert!(host.filesystem.is_none());
        }
    }

    #[tokio::test]
    async fn watched_sources_match_a_cold_capture() {
        let fixture = Fixture::new();
        let mut files = pack::project().into_iter();
        let (config_path, config) = files.next().unwrap();
        let config = std::str::from_utf8(&config).unwrap();
        fixture.write(config_path, config);
        let mut host = NativeWorkspace::default();
        let mut server = Dispatcher::try_new().unwrap();
        host.load(&mut server, &fixture.0, &mut |_| {}).await;
        let mut changes = Vec::new();
        for (path, bytes) in files {
            let file = fixture.0.join(path);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, bytes).unwrap();
            changes.push(json!({"uri":fixture.uri(path),"type":1}));
        }
        handle(
            &mut host,
            &mut server,
            json!({"method":"workspace/didChangeWatchedFiles","params":{"changes":changes}}),
        )
        .await;
        let root = host.root_uri.as_ref().unwrap();
        let watched = salp_analysis::WorkspaceSnapshot::from_source_snapshot(
            root,
            config,
            &host.sources.snapshot(None),
        );
        let cold = capture(
            &Default::default(),
            host.filesystem.as_ref().unwrap(),
            root,
            CapturePolicy::packs(config_path.into(), false),
            &|_, _| {},
        )
        .await
        .unwrap();
        assert_eq!(watched.files, cold.files);
        let group = server.analysis().pack_feature_group(pack::TOWN).unwrap();
        assert!(group.members.iter().any(|member| member.path == pack::ROAD));
        assert!(server
            .analysis()
            .saved_project_source("BP/ignored.zip")
            .is_none());
    }

    #[tokio::test]
    async fn files_of_custom_loaders_join_with_the_loader_and_stay_when_binary() {
        const GEM: &str = "BP/items/ruby.gem";
        let fixture = Fixture::new();
        fixture.write(
            "config.json",
            r#"{"name":"t","packs":{"behaviorPack":"BP"}}"#,
        );
        fixture.write("BP/example.molang", "1");
        fixture.write(GEM, "ruby");
        let mut host = NativeWorkspace::default();
        let mut server = Dispatcher::try_new().unwrap();
        let held = |server: &Dispatcher| server.analysis().saved_project_source(GEM);
        let changed = |path: &str, kind: u8| json!({"method":"workspace/didChangeWatchedFiles","params":{"changes":[{"uri":fixture.uri(path),"type":kind}]}});
        handle(
            &mut host,
            &mut server,
            open(&fixture.uri("BP/example.molang"), "1"),
        )
        .await;
        assert_eq!(held(&server), None);
        fixture.write(
            "config.json",
            r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"gem","include":["BP/**/*.gem"]}]}}}"#,
        );
        handle(&mut host, &mut server, changed("config.json", 2)).await;
        assert_eq!(held(&server).as_deref(), Some("ruby"));
        std::fs::write(fixture.0.join(GEM), [0xff]).unwrap();
        handle(&mut host, &mut server, changed(GEM, 2)).await;
        assert_eq!(held(&server).as_deref(), Some(""));
        handle(&mut host, &mut server, changed(GEM, 3)).await;
        assert_eq!(held(&server), None);
    }

    /// Editors report a deleted folder as one change, without its files.
    #[tokio::test]
    async fn a_deleted_folder_takes_its_files_with_it() {
        for replaced in [false, true] {
            check_deleted_folder(replaced).await;
        }
    }

    async fn check_deleted_folder(replaced: bool) {
        const MANIFEST: &str = "salp/extensions/custom/manifest.json";
        let fixture = Fixture::new();
        fixture.write(
            "config.json",
            r#"{"name":"t","packs":{"behaviorPack":"BP"}}"#,
        );
        let gone = ["BP/items/a.json", "BP/items/deep/b.png"];
        let kept = ["BP/items.json", "BP/example.molang"];
        for path in gone.iter().chain(&kept) {
            fixture.write(path, "1");
        }
        fixture.write(
            MANIFEST,
            r#"{"id":"custom","name":"Custom","version":"1.0.0","contributes":{"transformers":[{"name":"own","path":"own.js","formats":["json"]}]}}"#,
        );
        let mut host = NativeWorkspace::default();
        let mut server = Dispatcher::try_new().unwrap();
        let deleted = |path: &str| json!({"method":"workspace/didChangeWatchedFiles","params":{"changes":[{"uri":fixture.uri(path),"type":3}]}});
        let held = |server: &Dispatcher, path: &str| {
            server.analysis().contains_project_file(&fixture.uri(path))
        };
        let extended = |server: &Dispatcher| {
            let catalog = server.analysis().transformer_catalog();
            catalog.iter().any(|entry| entry.name == "own")
        };
        handle(
            &mut host,
            &mut server,
            open(&fixture.uri("BP/example.molang"), "1"),
        )
        .await;
        assert!(gone.iter().chain(&kept).all(|path| held(&server, path)));
        // A late report of a folder that is there again changes nothing.
        handle(&mut host, &mut server, deleted("BP/items")).await;
        assert!(gone.iter().chain(&kept).all(|path| held(&server, path)));
        std::fs::remove_dir_all(fixture.0.join("BP/items")).unwrap();
        // The folder can already have been replaced by a regular file.
        if replaced {
            fixture.write("BP/items", "now a file");
        }
        handle(&mut host, &mut server, deleted("BP/items")).await;
        assert!(gone.iter().all(|path| !held(&server, path)));
        assert!(source(&host, gone[0]).is_none());
        assert!(kept.iter().all(|path| held(&server, path)));
        // A renamed folder is one more change, the new folder.
        for path in gone {
            fixture.write(&path.replace("items", "things"), "1");
        }
        let created = json!({"method":"workspace/didChangeWatchedFiles","params":{"changes":[{"uri":fixture.uri("BP/things"),"type":1}]}});
        handle(&mut host, &mut server, created).await;
        assert!(gone
            .iter()
            .all(|path| held(&server, &path.replace("items", "things"))));

        assert!(extended(&server));
        std::fs::remove_dir_all(fixture.0.join("salp")).unwrap();
        handle(&mut host, &mut server, deleted("salp")).await;
        assert!(!held(&server, MANIFEST));
        assert!(!extended(&server));
    }

    #[tokio::test]
    async fn a_pack_that_the_config_moves_is_read_again() {
        let fixture = Fixture::new();
        let config = |pack: &str| format!(r#"{{"name":"t","packs":{{"behaviorPack":"{pack}"}}}}"#);
        fixture.write("config.json", &config("BP"));
        fixture.write("BP/example.molang", "1");
        fixture.write("Moved/other.molang", "2");
        let mut host = NativeWorkspace::default();
        let mut server = Dispatcher::try_new().unwrap();
        let changed = json!({"method":"workspace/didChangeWatchedFiles","params":{"changes":[{"uri":fixture.uri("config.json"),"type":2}]}});
        let held = |server: &Dispatcher, path: &str| {
            server.analysis().contains_project_file(&fixture.uri(path))
        };
        let config_uri = fixture.uri("config.json");
        handle(&mut host, &mut server, open(&config_uri, &config("BP"))).await;
        assert!(held(&server, "BP/example.molang") && !held(&server, "Moved/other.molang"));
        // Half-written: the packs stay as they are.
        fixture.write("config.json", "{");
        handle(&mut host, &mut server, changed.clone()).await;
        assert!(held(&server, "BP/example.molang") && !held(&server, "Moved/other.molang"));
        // The editor saves first, and the watcher reports it afterwards.
        fixture.write("config.json", &config("Moved"));
        handle(&mut host, &mut server, json!({"method":"textDocument/didChange","params":{"textDocument":{"uri":config_uri,"version":2},"contentChanges":[{"text":config("Moved")}]}})).await;
        handle(
            &mut host,
            &mut server,
            json!({"method":"textDocument/didSave","params":{"textDocument":{"uri":config_uri}}}),
        )
        .await;
        handle(&mut host, &mut server, changed).await;
        assert!(!held(&server, "BP/example.molang") && held(&server, "Moved/other.molang"));
        assert_eq!(
            server
                .analysis()
                .document_info(&config_uri)
                .unwrap()
                .text
                .as_ref(),
            config("Moved")
        );
    }

    #[tokio::test]
    async fn plugin_editor_metadata_is_captured_from_this_workspace_and_refreshes_on_watch() {
        let fixture = Fixture::new();
        fixture.write(
            "config.json",
            r#"{"name":"plugin-owner","packs":{"behaviorPack":"BP"}}"#,
        );
        fixture.write("BP/example.molang", "1");
        let manifest = r#"{"id":"custom","name":"Custom","version":"1","contributes":{"transformers":[{"name":"projectOnly","path":"transform.js","formats":["json"],"editor":{"description":"workspace-owned metadata"}}]}}"#;
        fixture.write("salp/extensions/custom/manifest.json", manifest);
        let mut host = NativeWorkspace::default();
        let mut server = Dispatcher::try_new().unwrap();
        assert!(!server
            .analysis()
            .transformer_catalog()
            .iter()
            .any(|entry| entry.name == "projectOnly"));
        handle(
            &mut host,
            &mut server,
            open(&fixture.uri("BP/example.molang"), "1"),
        )
        .await;
        assert!(
            server
                .analysis()
                .transformer_catalog()
                .iter()
                .any(|entry| entry.name == "projectOnly"
                    && entry.detail == "workspace-owned metadata")
        );
        fixture.write(
            "salp/extensions/custom/manifest.json",
            r#"{"id":"custom","name":"custom","version":"1.0.0","contributes":{"transformers":[{"name":"replacement","path":"new.js","formats":["json"]}]}}"#,
        );
        handle(&mut host,&mut server,json!({"method":"workspace/didChangeWatchedFiles","params":{"changes":[{"uri":fixture.uri("salp/extensions/custom/manifest.json"),"type":2}]}})).await;
        assert!(server
            .analysis()
            .transformer_catalog()
            .iter()
            .any(|entry| entry.name == "replacement"));
        assert!(!server
            .analysis()
            .transformer_catalog()
            .iter()
            .any(|entry| entry.name == "projectOnly"));
        server
            .set_workspace_snapshot(crate::WorkspaceSnapshot {
                root_uri: "file:///another-workspace".into(),
                config_source: r#"{"name":"other","packs":{}}"#.into(),
                files: Vec::new(),
                revision: 1,
            })
            .unwrap();
        assert!(!server
            .analysis()
            .transformer_catalog()
            .iter()
            .any(|entry| entry.name == "replacement"));
    }

    #[tokio::test]
    async fn watched_folder_metadata_stays_aligned_across_mixed_changes() {
        let fixture = Fixture::new();
        fixture.write(
            "config.json",
            r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#,
        );
        fixture.write("BP/example.molang", "1");
        let mut host = NativeWorkspace::default();
        let mut server = Dispatcher::try_new().unwrap();
        handle(
            &mut host,
            &mut server,
            open(&fixture.uri("BP/example.molang"), "1"),
        )
        .await;
        for path in ["BP/one/a.json", "BP/new.json", "BP/two/b.json"] {
            fixture.write(path, "{}");
        }
        fixture.write("salp/a.json", "{}");
        fixture.write("BP/.git/a.json", "{}");
        let changes = [
            ("salp/a.json", 1),
            ("BP/one", 1),
            ("BP/.git", 1),
            ("BP/example.molang", 2),
            ("BP/new.json", 1),
            ("BP/missing.json", 3),
            ("BP/two", 1),
        ]
        .map(|(path, kind)| json!({"uri":fixture.uri(path),"type":kind}));
        handle(
            &mut host,
            &mut server,
            json!({"method":"workspace/didChangeWatchedFiles","params":{"changes":changes}}),
        )
        .await;
        for path in ["BP/one/a.json", "BP/new.json", "BP/two/b.json"] {
            assert!(
                server.analysis().contains_project_file(&fixture.uri(path)),
                "{path}"
            );
        }
    }

    #[tokio::test]
    async fn installed_folders_refresh_only_explicit_inputs() {
        let fixture = Fixture::new();
        fixture.write(
            "config.json",
            r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#,
        );
        let script = "import { x } from 'local.lib';";
        fixture.write("BP/main.ts", script);
        let mut host = NativeWorkspace::default();
        let mut server = Dispatcher::try_new().unwrap();
        handle(
            &mut host,
            &mut server,
            open(&fixture.uri("BP/main.ts"), script),
        )
        .await;

        let manifest = "salp/extensions/custom/manifest.json";
        let declaration = "node_modules/local.lib/index.d.ts";
        fixture.write(manifest, r#"{"id":"custom","name":"Custom","version":"1","contributes":{"transformers":[{"name":"installed","path":"transform.js","formats":["json"]}]}}"#);
        fixture.write("salp/.local/state.json", "{}");
        fixture.write("salp/extensions/custom/transform.ts", "export {};");
        fixture.write("node_modules/unused/index.d.ts", "export {};");
        let created = |path: &str| json!({"method":"workspace/didChangeWatchedFiles","params":{"changes":[{"uri":fixture.uri(path),"type":1}]}});
        handle(&mut host, &mut server, created("salp")).await;
        assert!(server
            .analysis()
            .transformer_catalog()
            .iter()
            .any(|entry| entry.name == "installed"));
        assert!(!server
            .analysis()
            .contains_project_file(&fixture.uri("salp/.local/state.json")));
        let script = "salp/extensions/custom/transform.ts";
        let transform = "import data from './data.json'; export const y = data.y;";
        fixture.write(script, transform);
        handle(&mut host, &mut server, created(script)).await;
        assert_eq!(
            server.analysis().saved_project_source(script).as_deref(),
            Some(transform)
        );
        let data = "salp/extensions/custom/data.json";
        fixture.write(data, r#"{"y":1}"#);
        handle(&mut host, &mut server, created(data)).await;
        assert_eq!(
            server.analysis().saved_project_source(data).as_deref(),
            Some(r#"{"y":1}"#)
        );
        fixture.write(declaration, "export const x: number;");
        handle(&mut host, &mut server, created("node_modules/local.lib")).await;
        assert_eq!(
            server
                .analysis()
                .saved_project_source(declaration)
                .as_deref(),
            Some("export const x: number;")
        );
        assert!(!server
            .analysis()
            .contains_project_file(&fixture.uri("node_modules/unused/index.d.ts")));
    }

    #[tokio::test]
    async fn watched_folders_and_files_follow_project_pruning() {
        let fixture = Fixture::new();
        fixture.write(
            "config.json",
            r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#,
        );
        fixture.write("BP/example.molang", "1");
        let mut host = NativeWorkspace::default();
        let mut server = Dispatcher::try_new().unwrap();
        handle(
            &mut host,
            &mut server,
            open(&fixture.uri("BP/example.molang"), "1"),
        )
        .await;
        let included = "BP/loot_tables/salp/target/a.json";
        let excluded = [
            "salp/a.json",
            "target/a.json",
            "BP/.git/a.json",
            "BP/loot_tables/salp/node_modules/a.json",
        ];
        fixture.write(included, "{}");
        for path in excluded {
            fixture.write(path, "{}");
        }
        let changes = [
            "BP/loot_tables/salp",
            excluded[0],
            excluded[1],
            excluded[2],
            excluded[3],
        ]
        .map(|path| json!({"uri":fixture.uri(path),"type":1}));
        handle(
            &mut host,
            &mut server,
            json!({"method":"workspace/didChangeWatchedFiles","params":{"changes":changes}}),
        )
        .await;
        assert!(server
            .analysis()
            .contains_project_file(&fixture.uri(included)));
        for path in excluded {
            assert!(
                !server.analysis().contains_project_file(&fixture.uri(path)),
                "{path}"
            );
        }
    }

    #[tokio::test]
    async fn watched_created_folder_can_have_a_text_file_suffix() {
        let fixture = Fixture::new();
        fixture.write(
            "config.json",
            r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#,
        );
        fixture.write("BP/example.molang", "1");
        fixture.write("BP/items.json", "{}");
        let mut host = NativeWorkspace::default();
        let mut server = Dispatcher::try_new().unwrap();
        handle(
            &mut host,
            &mut server,
            open(&fixture.uri("BP/example.molang"), "1"),
        )
        .await;
        assert!(server
            .analysis()
            .contains_project_file(&fixture.uri("BP/items.json")));
        std::fs::remove_file(fixture.0.join("BP/items.json")).unwrap();
        let nested = "BP/items.json/a.json";
        fixture.write(nested, "{}");
        handle(&mut host, &mut server, json!({"method":"workspace/didChangeWatchedFiles","params":{"changes":[{"uri":fixture.uri("BP/items.json"),"type":1}]}})).await;
        assert!(server
            .analysis()
            .contains_project_file(&fixture.uri(nested)));
        assert_eq!(source(&host, "BP/items.json"), None);
        assert!(!server
            .analysis()
            .contains_project_file(&fixture.uri("BP/items.json")));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn watched_read_error_keeps_saved_source_and_project_file() {
        let fixture = Fixture::new();
        fixture.write(
            "config.json",
            r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#,
        );
        fixture.write("BP/example.molang", "1");
        let path = "BP/entities/a.json";
        fixture.write(path, "{}");
        let mut host = NativeWorkspace::default();
        let mut server = Dispatcher::try_new().unwrap();
        handle(
            &mut host,
            &mut server,
            open(&fixture.uri("BP/example.molang"), "1"),
        )
        .await;
        let disk = fixture.0.join(path);
        assert!(server.analysis().contains_project_file(&fixture.uri(path)));
        assert_eq!(source(&host, path).as_deref(), Some("{}"));
        // A symlink loop fails even for processes that can bypass mode bits.
        std::fs::remove_file(&disk).unwrap();
        std::os::unix::fs::symlink("a.json", &disk).unwrap();
        assert!(std::fs::read(&disk).is_err());
        handle(&mut host, &mut server, json!({"method":"workspace/didChangeWatchedFiles","params":{"changes":[{"uri":fixture.uri(path),"type":2}]}})).await;
        assert_eq!(source(&host, path).as_deref(), Some("{}"));
        assert!(server.analysis().contains_project_file(&fixture.uri(path)));
    }

    #[tokio::test]
    async fn a_saved_config_updates_the_types_for_other_editors() {
        let fixture = Fixture::new();
        fixture.write(
            "config.json",
            r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#,
        );
        fixture.write("BP/manifest.json", r#"{"modules":[{"type":"data"}]}"#);
        fixture.write("BP/scripts/main.ts", "export {};");
        fixture.write("tsconfig.json", "{}");
        let uri = fixture.uri("tsconfig.json");
        let mut host = NativeWorkspace::default();
        let mut server = Dispatcher::try_new().unwrap();
        handle(&mut host, &mut server, open(&uri, "{}")).await;
        let types = || {
            let path = "salp/.local/types/BP/tsconfig.scripts.json";
            std::fs::read_to_string(fixture.0.join(path)).unwrap()
        };
        assert!(!types().contains("vendor"));
        let text = r#"{"exclude":["BP/vendor"]}"#;
        fixture.write("tsconfig.json", text);
        for message in [
            json!({"method":"textDocument/didChange","params":{"textDocument":{"uri":uri,"version":2},"contentChanges":[{"text":text}]}}),
            json!({"method":"textDocument/didSave","params":{"textDocument":{"uri":uri}}}),
            json!({"method":"workspace/didChangeWatchedFiles","params":{"changes":[{"uri":uri,"type":2}]}}),
        ] {
            handle(&mut host, &mut server, message).await;
        }
        assert!(types().contains("BP/vendor"));
    }

    #[tokio::test]
    async fn watched_changes_keep_saved_bytes_separate_from_open_overlays() {
        let fixture = Fixture::new();
        fixture.write("config.json", r#"{"name":"test","packs":{"behaviorPack":"BP"},"salp":{"profiles":{"release":{"target":"BP/generated"}}}}"#);
        fixture.write("BP/example.molang", "1");
        let uri = fixture.uri("BP/example.molang");
        let mut host = NativeWorkspace::default();
        let mut server = Dispatcher::try_new().unwrap();
        handle(&mut host, &mut server, open(&uri, "2")).await;
        fixture.write("BP/example.molang", "3");
        fixture.write("BP/added.molang", "4");
        fixture.write("BP/generated/output.molang", "9");
        handle(&mut host, &mut server, json!({"method":"workspace/didChangeWatchedFiles","params":{"changes":[{"uri":uri,"type":2},{"uri":fixture.uri("BP/added.molang"),"type":1},{"uri":fixture.uri("BP/generated/output.molang"),"type":1}]}})).await;
        assert_eq!(source(&host, "BP/example.molang").as_deref(), Some("3"));
        assert_eq!(source(&host, "BP/added.molang").as_deref(), Some("4"));
        assert!(source(&host, "BP/generated/output.molang").is_none());
        assert!(!server
            .analysis()
            .contains_project_file(&fixture.uri("BP/generated/output.molang")));
        assert_eq!(
            server.analysis().document_info(&uri).unwrap().text.as_ref(),
            "2"
        );
        handle(
            &mut host,
            &mut server,
            json!({"method":"textDocument/didClose","params":{"textDocument":{"uri":uri}}}),
        )
        .await;
        let text = server.lint_sources();
        let text = text.iter().find(|(path, _)| path == "BP/example.molang");
        assert_eq!(text.unwrap().1.as_ref(), "3");
        std::fs::remove_file(fixture.0.join("BP/added.molang")).unwrap();
        handle(&mut host, &mut server, json!({"method":"workspace/didChangeWatchedFiles","params":{"changes":[{"uri":fixture.uri("BP/added.molang"),"type":3}]}})).await;
        assert!(source(&host, "BP/added.molang").is_none());
        assert!(!server
            .analysis()
            .contains_project_file(&fixture.uri("BP/added.molang")));
    }

    #[tokio::test]
    async fn rejected_save_keeps_the_native_saved_source() {
        let fixture = Fixture::new();
        fixture.write(
            "config.json",
            r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#,
        );
        let path = "BP/example.molang";
        fixture.write(path, "1");
        let uri = fixture.uri(path);
        let mut host = NativeWorkspace::default();
        let mut server = Dispatcher::try_new().unwrap();
        handle(&mut host, &mut server, open(&uri, "1")).await;
        for message in [
            json!({"method":"textDocument/didChange","params":{"textDocument":{"uri":uri,"version":2},"contentChanges":[{"text":"2"}]}}),
            json!({"method":"textDocument/didSave","params":{"textDocument":{"uri":uri},"text":3}}),
            json!({"method":"textDocument/didClose","params":{"textDocument":{"uri":uri}}}),
        ] {
            handle(&mut host, &mut server, message).await;
        }
        assert_eq!(source(&host, path).as_deref(), Some("1"));
    }

    #[tokio::test]
    async fn save_updates_owner_and_seeded_dispatchers_never_discover_native_inputs() {
        let fixture = Fixture::new();
        fixture.write(
            "config.json",
            r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#,
        );
        fixture.write("BP/example.molang", "1");
        let uri = fixture.uri("BP/example.molang");
        let mut host = NativeWorkspace::default();
        let mut server = Dispatcher::try_new().unwrap();
        handle(&mut host, &mut server, open(&uri, "5")).await;
        fixture.write("BP/example.molang", "5");
        handle(
            &mut host,
            &mut server,
            json!({"method":"textDocument/didSave","params":{"textDocument":{"uri":uri}}}),
        )
        .await;
        assert_eq!(source(&host, "BP/example.molang").as_deref(), Some("5"));
        let mut seeded = Dispatcher::with_workspace(salp_analysis::WorkspaceSnapshot {
            root_uri: "file:///virtual/owned".into(),
            config_source: "{}".into(),
            files: Vec::new(),
            revision: 0,
        })
        .unwrap();
        let mut detached = NativeWorkspace::default();
        detached
            .prepare(&mut seeded, &open(&uri, "6"), &mut |_| {})
            .await;
        assert_eq!(
            seeded.workspace_root_uri().as_deref(),
            Some("file:///virtual/owned")
        );
        assert!(detached.filesystem.is_none());
    }

    #[test]
    fn core_dispatcher_does_not_read_native_files_from_document_uris() {
        let fixture = Fixture::new();
        fixture.write("config.json", r#"{"targetVersion":"1.17.30"}"#);
        let mut server = Dispatcher::try_new().unwrap();
        server.handle(open(&fixture.uri("BP/example.molang"), "1"));
        assert!(server.workspace_root_uri().is_none());
    }
}
