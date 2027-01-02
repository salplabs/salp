//! Host-provided workspace snapshots for portable (WASM / embedded) LSP hosts.
//!
//! Native CLI stdio continues to discover projects from disk. Browser and Tauri
//! hosts load a [`WorkspaceSnapshot`] through [`ProjectFs`] and seed the server
//! so definition / references / rename stay project-aware without `std::fs`.

use std::sync::Arc;

use camino::Utf8Path;
use futures_util::{future, stream, StreamExt};
use salp_fs::{normalize_slashes, ProjectFs};
use salp_project_config::parse_project_config;
use salp_workspace::{classify_workspace_path, ExtensionFiles, WorkspacePathKind};
use salp_workspace::{
    discover_source_files, ExtensionManifests, ProjectLoaders, SourceContent, SourceSnapshot,
    WorkspaceSources,
};
use thiserror::Error;

/// Direct editor and watcher notifications do not pass through the directory
/// walker. Only explicit script inputs may cross its fixed project boundaries.
pub fn accepts_workspace_change(path: &str, known: impl FnOnce() -> bool) -> bool {
    let relative = Utf8Path::new(path);
    if salp_workspace::is_search_source_path(relative) {
        return true;
    }
    let extension = relative.starts_with(salp_project_config::extension::EXTENSION_ROOT);
    if (!extension && relative.starts_with("salp"))
        || relative.starts_with("target")
        || relative.iter().any(|name| name == ".git")
    {
        return false;
    }
    if relative.iter().any(|name| name == "node_modules") {
        return known();
    }
    extension
        && (salp_typescript::affects_input_selection(path)
            || matches!(relative.extension(), Some("json" | "jsonc"))
            || known())
}

/// What analysis needs from a file after discovery and exclusions.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum WorkspaceInput {
    Skip,
    Text,
    Path,
    Bytes,
}

impl WorkspaceInput {
    pub fn in_project(
        path: &Utf8Path,
        extensions: &ExtensionFiles,
        loaders: &ProjectLoaders,
    ) -> Self {
        Self::from_kind(path, loaders.classify(path, extensions))
    }

    /// For hosts that only have a path, before a project is loaded.
    pub fn builtin(path: &Utf8Path) -> Self {
        Self::from_kind(path, classify_workspace_path(path))
    }

    /// The index reads the content of assets with NBT rules.
    pub fn asset(path: &str) -> Self {
        if salp_bedrock::indexes_binary_contents(path) {
            Self::Bytes
        } else {
            Self::Path
        }
    }

    fn from_kind(path: &Utf8Path, kind: WorkspacePathKind) -> Self {
        match kind {
            WorkspacePathKind::Skip => Self::Skip,
            WorkspacePathKind::Text => Self::Text,
            WorkspacePathKind::Asset => Self::asset(path.as_str()),
        }
    }
}

/// How many pack files to read concurrently while building a snapshot.
const SNAPSHOT_READ_CONCURRENCY: usize = 32;

/// How many pack files a native host reads per batch.
const NATIVE_READ_BATCH: usize = 256;

/// One authored file in a native analysis input. Clones share immutable text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceFileEntry {
    pub path: String,
    pub source: salp_revision::Revision,
    /// Bytes of a binary file the index reads (see
    /// [`salp_bedrock::indexes_binary_contents`]); its `source` is empty.
    pub bytes: Option<Arc<[u8]>>,
}

/// A captured workspace revision owned by analysis, independent of wire DTOs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceSnapshot {
    pub root_uri: String,
    pub config_source: String,
    pub files: Vec<WorkspaceFileEntry>,
    pub revision: u64,
}

#[derive(Debug, Error)]
pub enum WorkspaceError {
    #[error("workspace filesystem error: {0}")]
    Fs(String),
    #[error("workspace config error: {0}")]
    Config(String),
    #[error("workspace discovery error: {0}")]
    Discover(String),
    #[error("failed to read workspace file `{path}`: {message}")]
    File { path: String, message: String },
}

impl WorkspaceSnapshot {
    /// Normalize `root_uri` (trim trailing `/`) and sort files by path.
    pub fn normalized(mut self) -> Self {
        self.root_uri = normalize_root_uri(&self.root_uri);
        self.files.sort_by(|left, right| left.path.cmp(&right.path));
        self
    }

    /// Build a language-service snapshot from a captured workspace revision.
    pub fn from_source_snapshot(
        root_uri: &str,
        config_source: &str,
        snapshot: &SourceSnapshot,
    ) -> Self {
        let extensions = ExtensionFiles::from_manifests(
            snapshot
                .entries()
                .filter(|(path, _)| {
                    path.as_str()
                        .starts_with(salp_project_config::extension::EXTENSION_ROOT)
                })
                .filter_map(|(path, content)| Some((path.as_str(), content.text()?))),
        );
        let loaders = parse_project_config(config_source)
            .map(|config| ProjectLoaders::new(&config, &extensions))
            .unwrap_or_default();
        let mut files = Vec::with_capacity(snapshot.len());
        for (path, content) in snapshot.entries() {
            let path = path.as_str();
            match WorkspaceInput::in_project(path.into(), &extensions, &loaders) {
                WorkspaceInput::Text => files.push(WorkspaceFileEntry {
                    bytes: None,
                    path: path.to_string(),
                    source: match content {
                        SourceContent::Text(source) => source.clone(),
                        SourceContent::Binary(_) => "".into(),
                    },
                }),
                kind @ (WorkspaceInput::Bytes | WorkspaceInput::Path) => {
                    files.push(WorkspaceFileEntry {
                        bytes: (kind == WorkspaceInput::Bytes).then(|| content.shared_bytes()),
                        path: path.to_string(),
                        source: "".into(),
                    })
                }
                WorkspaceInput::Skip => {}
            }
        }
        Self {
            root_uri: root_uri.to_owned(),
            config_source: config_source.to_owned(),
            files,
            revision: snapshot.revision,
        }
        .normalized()
    }
}

/// Configuration and error handling for a full [`capture`].
#[derive(Debug, Clone, Copy)]
pub struct CapturePolicy<'a> {
    config_path: &'a Utf8Path,
    best_effort: bool,
    manifests: Option<&'a ExtensionManifests>,
}

impl<'a> CapturePolicy<'a> {
    pub fn packs(config_path: &'a Utf8Path, best_effort: bool) -> Self {
        Self {
            config_path,
            best_effort,
            manifests: None,
        }
    }

    /// Use the same declarations as the language registry being configured.
    pub fn with_manifests(mut self, manifests: &'a ExtensionManifests) -> Self {
        self.manifests = Some(manifests);
        self
    }
}

/// Capture only project config — no pack or script file I/O and no
/// [`WorkspaceSources`] owner required.
pub async fn capture_config_only(
    fs: &(impl ProjectFs + ?Sized),
    root_uri: &str,
    config_path: &Utf8Path,
) -> Result<WorkspaceSnapshot, WorkspaceError> {
    let config_bytes = fs
        .read(config_path)
        .await
        .map_err(|error| WorkspaceError::Fs(error.to_string()))?;
    let config_source =
        String::from_utf8(config_bytes).map_err(|error| WorkspaceError::Fs(error.to_string()))?;
    parse_project_config(&config_source)
        .map_err(|error| WorkspaceError::Config(error.to_string()))?;
    Ok(WorkspaceSnapshot {
        root_uri: root_uri.to_owned(),
        config_source,
        files: Vec::new(),
        revision: 0,
    }
    .normalized())
}

/// Capture a workspace revision through [`WorkspaceSources`].
///
/// Use [`capture_config_only`] to open a session before pack discovery.
pub async fn capture(
    sources: &WorkspaceSources,
    fs: &dyn ProjectFs,
    root_uri: &str,
    policy: CapturePolicy<'_>,
    progress: &(dyn Fn(usize, usize) + Sync),
) -> Result<WorkspaceSnapshot, WorkspaceError> {
    let config_path = policy.config_path;
    let best_effort = policy.best_effort;
    let config_text = match sources.read_shared(fs, config_path).await {
        Ok(SourceContent::Text(config)) => Some(config),
        Ok(SourceContent::Binary(_)) => {
            return Err(WorkspaceError::Fs("config is not valid UTF-8".into()))
        }
        Err(salp_fs::FsError::NotFound { .. }) if best_effort => None,
        Err(error) => return Err(WorkspaceError::Fs(error.to_string())),
    };
    let config_source = config_text.as_deref().unwrap_or("{}").to_owned();
    let parsed = parse_project_config(&config_source);
    if let Ok(config) = &parsed {
        sources.set_config_from_source(config_path, &config_source, config.clone());
    }
    if let Err(error) = &parsed {
        if !best_effort {
            return Err(WorkspaceError::Config(error.to_string()));
        }
    }
    // Pack discovery and extension manifests are independent reads; overlap
    // them instead of awaiting each in turn.
    let discover = async {
        match &parsed {
            Ok(config) => discover_source_files(fs, config)
                .await
                .map_err(|error| WorkspaceError::Discover(error.to_string())),
            Err(_) => {
                let ignore = salp_workspace::ProjectIgnore::load(fs, None).await;
                let pruned = ignore.prune_rules();
                let walked = future::try_join_all(
                    salp_bedrock_data::default_pack_folders()
                        .into_iter()
                        .map(|pack_path| {
                            let pruned = &pruned;
                            async move {
                                fs.walk_files_filtered(Utf8Path::new(&pack_path), pruned)
                                    .await
                                    .map_err(|error| WorkspaceError::Discover(error.to_string()))
                            }
                        }),
                )
                .await?;
                Ok(walked
                    .into_iter()
                    .flatten()
                    .filter(|path| !ignore.excludes(path))
                    .collect::<Vec<_>>())
            }
        }
    };
    let capture_manifests = async {
        match policy.manifests {
            Some(_) => None,
            None => Some(ExtensionManifests::capture(fs, Some(sources)).await),
        }
    };
    let (paths, loaded) = future::join(discover, capture_manifests).await;
    let paths = paths?;
    let manifests = match (policy.manifests, &loaded) {
        (Some(manifests), _) => manifests,
        (None, Some(loaded)) => loaded,
        (None, None) => unreachable!("manifests are captured when none are supplied"),
    };
    let mut files = std::collections::BTreeMap::new();
    // Manifests also supply transformer metadata. Use the captured text so
    // indexing and guest selection agree even if the files change mid-scan.
    for entry in &manifests.entries {
        match &entry.source {
            Ok(source) => {
                files.insert(entry.path.to_string(), source.clone());
            }
            Err(_) if best_effort => {}
            Err(error) => {
                return Err(WorkspaceError::File {
                    path: entry.path.to_string(),
                    message: error.to_string(),
                });
            }
        }
    }
    let loaders = parsed
        .as_ref()
        .map(|config| ProjectLoaders::new(config, &manifests.files))
        .unwrap_or_default();
    let mut text_paths = Vec::new();
    let mut binary_paths = Vec::new();
    for path in paths {
        match WorkspaceInput::in_project(&path, &manifests.files, &loaders) {
            WorkspaceInput::Text => text_paths.push(path),
            kind @ (WorkspaceInput::Path | WorkspaceInput::Bytes) => {
                if kind == WorkspaceInput::Bytes {
                    binary_paths.push(path.clone());
                }
                files.insert(path.into_string(), salp_revision::Revision::default());
            }
            WorkspaceInput::Skip => {}
        }
    }
    let total = text_paths.len();
    progress(0, total);
    let mut completed = 0;
    let mut record = |path: camino::Utf8PathBuf,
                      result: Result<SourceContent, salp_fs::FsError>| {
        match result {
            Ok(SourceContent::Text(source)) => {
                files.insert(path.into_string(), source);
            }
            Ok(SourceContent::Binary(_)) if loaders.reads(&path) => {
                files.insert(path.into_string(), salp_revision::Revision::default());
            }
            Ok(SourceContent::Binary(_)) if best_effort => {}
            Ok(SourceContent::Binary(_)) => {
                return Err(WorkspaceError::File {
                    path: path.into_string(),
                    message: "source is not valid UTF-8".into(),
                })
            }
            // Deleted since it was listed.
            Err(salp_fs::FsError::NotFound { .. }) => {}
            Err(_) if best_effort => {}
            Err(error) => {
                return Err(WorkspaceError::File {
                    path: path.into_string(),
                    message: error.to_string(),
                })
            }
        }
        completed += 1;
        if completed % SNAPSHOT_READ_CONCURRENCY == 0 || completed == total {
            progress(completed, total);
        }
        Ok(())
    };
    // A native batch resolves parent folders once and takes a few blocking
    // tasks instead of several per file. Other hosts keep a window of
    // independent reads full, so one slow read holds up no batch.
    let native = fs.native_root().is_some();
    for batch in text_paths.chunks_mut(if native {
        NATIVE_READ_BATCH
    } else {
        total.max(1)
    }) {
        if native {
            // The error of a whole batch names no file. Read those again one
            // by one, for the same errors in the same order.
            // Without a configuration the walk above didn't follow links.
            let results = match &parsed {
                Ok(_) => sources.read_shared_listed(fs, batch).await,
                Err(_) => sources.read_shared_batch(fs, batch).await,
            };
            if let Ok(results) = results {
                for (path, result) in batch.iter_mut().zip(results) {
                    record(std::mem::take(path), result.map(|(source, _)| source))?;
                }
                continue;
            }
        }
        let mut reads = stream::iter(batch.iter_mut())
            .map(|path| async move {
                let result = sources.read_shared(fs, path).await;
                (std::mem::take(path), result)
            })
            .buffered(SNAPSHOT_READ_CONCURRENCY);
        while let Some((path, result)) = reads.next().await {
            record(path, result)?;
        }
    }
    drop(text_paths);
    // Binary files the index reads keep their bytes; one that cannot be
    // read stays a path stub, as every other asset is.
    let read_binaries = async {
        let mut binaries = std::collections::BTreeMap::new();
        let mut reads = stream::iter(binary_paths.iter())
            .map(|path| async move { (path, sources.read_shared(fs, path).await) })
            .buffered(SNAPSHOT_READ_CONCURRENCY);
        while let Some((path, result)) = reads.next().await {
            if let Ok(content) = result {
                binaries.insert(path.to_string(), content.shared_bytes());
            }
        }
        binaries
    };
    // Captured config text governs both pack and dependency exclusions, even
    // when a native project uses a nonstandard config filename.
    // Pack reads above enforce the capture policy. An unreadable extra input
    // outside the packs must not prevent the workspace from opening.
    let scripts =
        salp_typescript::load_sources_with_captured(fs, None, Some(&config_source), true, &files);
    let (mut binaries, scripts) = future::join(read_binaries, scripts).await;
    let mut scripts = match scripts {
        Ok(scripts) => scripts,
        Err(_) if best_effort => salp_typescript::Sources {
            files: std::collections::BTreeMap::new(),
            config: None,
        },
        Err(error) => return Err(WorkspaceError::Fs(error.to_string())),
    };
    let report = salp_typescript::acquire_project_sources(&mut scripts, &config_source).await;
    // Other editors miss the types if this fails, but the analysis has them.
    let types = salp_typescript::type_files(&scripts);
    let _ = salp_typescript::write_type_files(fs, &types, report.offline).await;
    files.extend(scripts.files);
    // Script capture reads JSON on demand, so it no longer adds the config.
    if let Some(config) = config_text {
        files.entry(config_path.to_string()).or_insert(config);
    }
    Ok(WorkspaceSnapshot {
        root_uri: root_uri.to_owned(),
        config_source,
        files: files
            .into_iter()
            .map(|(path, source)| WorkspaceFileEntry {
                bytes: binaries.remove(&path),
                path,
                source,
            })
            .collect(),
        revision: sources.snapshot(None).revision,
    }
    .normalized())
}

/// Join a project-relative path onto a workspace root URI.
pub fn join_workspace_uri(root_uri: &str, relative_path: &str) -> String {
    let root = normalize_root_uri(root_uri);
    let root = if root == "file:" { "file://" } else { &root };
    let relative = normalize_slashes(relative_path.trim_start_matches('/'));
    if relative.is_empty() {
        return root.to_owned();
    }
    let encoded = relative
        .split('/')
        .filter(|part| !part.is_empty())
        .map(encode_path_segment)
        .collect::<Vec<_>>()
        .join("/");
    format!("{root}/{encoded}")
}

/// Return the project-relative path when `file_uri` lives under `root_uri`.
pub fn relative_path_from_workspace_uri(root_uri: &str, file_uri: &str) -> Option<String> {
    relative_path_in(root_uri, file_uri, false)
}

/// [`relative_path_from_workspace_uri`]; with `fold_case`, every segment
/// compares without ASCII case (a case-insensitive filesystem), and the
/// path keeps the URI's spelling.
pub(crate) fn relative_path_in(root_uri: &str, file_uri: &str, fold_case: bool) -> Option<String> {
    let root = crate::documents::file_uri_without_suffix(root_uri).trim_end_matches('/');
    let file_uri = crate::documents::file_uri_without_suffix(file_uri);
    if file_uri == root || (fold_case && file_uri.eq_ignore_ascii_case(root)) {
        return Some(String::new());
    }

    // Compare one decoded segment at a time. Ordinary editor URIs borrow
    // every segment and allocate only the final project-relative path.
    let (root_unc, root_segments) = uri_path_segments(root);
    let (file_unc, mut file_segments) = uri_path_segments(file_uri);
    if root_unc != file_unc {
        return None;
    }
    for (index, expected) in root_segments.enumerate() {
        let actual = file_segments.next()?;
        if !(same_segment(index, &expected, &actual)
            || fold_case && expected.eq_ignore_ascii_case(&actual))
        {
            return None;
        }
    }
    let mut relative = String::with_capacity(file_uri.len().saturating_sub(root.len()));
    for segment in file_segments {
        if !relative.is_empty() {
            relative.push('/');
        }
        relative.push_str(&segment);
    }
    Some(relative)
}

/// Editors spell a Windows drive letter in either case (`C:` and `c%3A`), so
/// the drive segment compares without case; every other segment is exact.
fn same_segment(index: usize, a: &str, b: &str) -> bool {
    let drive = |segment: &str| {
        let bytes = segment.as_bytes();
        bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
    };
    if index == 0 && drive(a) && drive(b) {
        return a.eq_ignore_ascii_case(b);
    }
    a == b
}

pub(crate) fn normalize_root_uri(root_uri: &str) -> String {
    crate::documents::file_uri_without_suffix(root_uri)
        .trim_end_matches('/')
        .to_owned()
}

fn uri_path_segments(uri: &str) -> (bool, impl Iterator<Item = std::borrow::Cow<'_, str>>) {
    let (unc, path) = crate::documents::file_uri_components(uri);
    let segments = path.split('/').filter(|part| !part.is_empty()).map(|part| {
        if part.contains('%') {
            std::borrow::Cow::Owned(crate::documents::percent_decode(part))
        } else {
            std::borrow::Cow::Borrowed(part)
        }
    });
    (unc, segments)
}

fn encode_path_segment(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            'A'..='Z' | 'a'..='z' | '0'..='9' | '-' | '_' | '.' | '~' | ':' => out.push(ch),
            _ => {
                for byte in ch.to_string().into_bytes() {
                    out.push('%');
                    out.push_str(&format!("{byte:02X}"));
                }
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use salp_fs::MemFs;

    /// Holds one read back until the next one starts, and no longer finds the
    /// files in `gone`, although it lists them.
    struct GatedFs {
        inner: MemFs,
        gone: &'static [&'static str],
        last_started: tokio::sync::Notify,
    }
    impl ProjectFs for GatedFs {
        fn read<'a>(&'a self, path: &'a Utf8Path) -> salp_fs::FsFuture<'a, Vec<u8>> {
            Box::pin(async move {
                if path.as_str() == "BP/entities/e031.json" {
                    self.last_started.notified().await;
                } else if path.as_str() == "BP/entities/e032.json" {
                    self.last_started.notify_one();
                }
                if self.gone.contains(&path.as_str()) {
                    return Err(salp_fs::FsError::NotFound {
                        path: path.to_owned(),
                    });
                }
                self.inner.read(path).await
            })
        }
        fn write<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> salp_fs::FsFuture<'a, ()> {
            self.inner.write(path, bytes)
        }
        fn metadata<'a>(
            &'a self,
            path: &'a Utf8Path,
        ) -> salp_fs::FsFuture<'a, salp_fs::FsMetadata> {
            self.inner.metadata(path)
        }
        fn remove_file<'a>(&'a self, path: &'a Utf8Path) -> salp_fs::FsFuture<'a, ()> {
            self.inner.remove_file(path)
        }
        fn create_dir_all<'a>(&'a self, path: &'a Utf8Path) -> salp_fs::FsFuture<'a, ()> {
            self.inner.create_dir_all(path)
        }
        fn remove_dir_all<'a>(&'a self, path: &'a Utf8Path) -> salp_fs::FsFuture<'a, ()> {
            self.inner.remove_dir_all(path)
        }
        fn exists<'a>(&'a self, path: &'a Utf8Path) -> salp_fs::FsFuture<'a, bool> {
            self.inner.exists(path)
        }
        fn is_dir<'a>(&'a self, path: &'a Utf8Path) -> salp_fs::FsFuture<'a, bool> {
            self.inner.is_dir(path)
        }
        fn read_dir<'a>(
            &'a self,
            path: &'a Utf8Path,
        ) -> salp_fs::FsFuture<'a, Vec<salp_fs::DirEntry>> {
            self.inner.read_dir(path)
        }
    }

    #[tokio::test]
    async fn capture_refills_reads_before_the_previous_batch_finishes() {
        let files = std::iter::once((
            "config.json".to_owned(),
            br#"{"name":"probe","packs":{"behaviorPack":"BP"}}"#.to_vec(),
        ))
        .chain((0..33).map(|index| (format!("BP/entities/e{index:03}.json"), b"{}".to_vec())));
        let fs = GatedFs {
            inner: MemFs::with_files(files),
            gone: &[],
            last_started: tokio::sync::Notify::new(),
        };
        let sources = WorkspaceSources::default();
        let progress = std::sync::Mutex::new(Vec::new());
        let snapshot = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            capture(
                &sources,
                &fs,
                "file:///workspace",
                CapturePolicy::packs(Utf8Path::new("config.json"), false),
                &|read, total| progress.lock().unwrap().push((read, total)),
            ),
        )
        .await
        .expect("a slow read must not prevent the next read from starting")
        .unwrap();
        assert_eq!(snapshot.files.len(), 34);
        assert!(snapshot
            .files
            .windows(2)
            .all(|files| files[0].path < files[1].path));
        assert_eq!(*progress.lock().unwrap(), vec![(0, 33), (32, 33), (33, 33)]);
    }

    #[tokio::test]
    async fn native_batches_match_the_portable_capture_across_boundaries() {
        let config = br#"{"name":"probe","packs":{"behaviorPack":"BP"}}"#;
        let files = std::iter::once(("config.json".to_owned(), config.to_vec()))
            .chain((0..521).map(|i| {
                (
                    format!("BP/entities/é-{i:03}.json"),
                    if i == 256 {
                        vec![0xff]
                    } else {
                        format!(r#"{{"id":{i}}}"#).into_bytes()
                    },
                )
            }))
            .chain([
                ("BP/structures/a.mcstructure".into(), vec![0xff, 0]),
                ("BP/textures/b.png".into(), vec![0xff]),
            ])
            .collect::<Vec<_>>();
        let virtual_fs = MemFs::with_files(files.iter().map(|(p, b)| (p, b)));
        let root = std::env::temp_dir().join(format!(
            "salp-batch-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        for (path, bytes) in &files {
            let path = root.join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, bytes).unwrap();
        }
        let native = salp_fs::NativeFs::new(&root);
        let run = async |fs: &dyn ProjectFs, best_effort: bool| {
            let progress = std::sync::Mutex::new(Vec::new());
            let result = capture(
                &WorkspaceSources::default(),
                fs,
                "file:///probe",
                CapturePolicy::packs(Utf8Path::new("config.json"), best_effort),
                &|done, total| progress.lock().unwrap().push((done, total)),
            )
            .await;
            (
                result.map_err(|e| e.to_string()),
                progress.into_inner().unwrap(),
            )
        };
        for best_effort in [false, true] {
            let expected = run(&virtual_fs, best_effort).await;
            assert_eq!(expected.0.is_ok(), best_effort);
            assert_eq!(run(&native, best_effort).await, expected);
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn files_deleted_after_they_were_listed_are_left_out() {
        let gone = &[
            "BP/items/gone.json",
            "scripts/gone.ts",
            "salp/extensions/gone/manifest.json",
        ];
        let kept = ["BP/items/kept.json", "config.json", "scripts/kept.ts"];
        let config = br#"{"name":"probe","packs":{"behaviorPack":"BP"}}"#;
        let files = gone.iter().chain(&kept).map(|path| match *path {
            "config.json" => (*path, config.to_vec()),
            _ => (*path, b"{}".to_vec()),
        });
        let fs = GatedFs {
            inner: MemFs::with_files(files),
            gone,
            last_started: tokio::sync::Notify::new(),
        };
        let snapshot = capture(
            &WorkspaceSources::default(),
            &fs,
            "file:///workspace",
            CapturePolicy::packs(Utf8Path::new("config.json"), false),
            &|_, _| {},
        )
        .await
        .unwrap();
        let paths = snapshot.files.iter().map(|file| file.path.as_str());
        assert_eq!(paths.collect::<Vec<_>>(), kept);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn shared_capture_keeps_custom_config_linked_declarations_and_cycle_policy() {
        use std::fs;
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "salp-native-script-snapshot-{}-{unique}",
            std::process::id()
        ));
        let write = |path: &str, source: &str| {
            let path = root.join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, source).unwrap();
        };
        write(
            "custom.json",
            r#"{"name":"native","packs":{"behaviorPack":"BP"},"salp":{"profiles":{"release":{"target":"compiled"},"dev":{"target":{"behaviorPack":"BP/generated"}}}}}"#,
        );
        write(
            "BP/scripts/main.ts",
            "import { world } from '@minecraft/server';",
        );
        write("tsconfig.json", r#"{"extends":"./configs/base.json"}"#);
        write(
            "configs/base.json",
            r#"{"compilerOptions":{"strict":true}}"#,
        );
        write("libs/helpers.ts", "export const helper = 2;");
        write("compiled/main.js", "const output = 'skip';");
        write("BP/generated/main.js", "const output = 'skip';");
        write("salp/.local/cache/memo.json", "{}");
        write("salp/.local/cache.ts", "const cache = 'skip';");
        write(
            "node_modules/.pnpm/server/package.json",
            r#"{"types":"index.d.ts"}"#,
        );
        write(
            "node_modules/.pnpm/server/index.d.ts",
            "export const world: unknown;",
        );
        write(
            "node_modules/.pnpm/server/implementation.js",
            "const implementation = 'skip';",
        );
        fs::create_dir_all(root.join("node_modules/@minecraft")).unwrap();
        std::os::unix::fs::symlink(
            root.join("node_modules/.pnpm/server"),
            root.join("node_modules/@minecraft/server"),
        )
        .unwrap();
        std::os::unix::fs::symlink(root.join("BP/scripts"), root.join("BP/scripts/cycle")).unwrap();
        let fs = salp_fs::NativeFs::new(&root);
        let sources = Arc::new(WorkspaceSources::default());
        let fs = sources.filesystem(Arc::new(fs));
        let snapshot = capture(
            &sources,
            fs.as_ref(),
            &crate::file_uri(&root),
            CapturePolicy::packs(Utf8Path::new("custom.json"), true),
            &|_, _| {},
        )
        .await
        .unwrap();
        let paths = snapshot
            .files
            .iter()
            .map(|file| file.path.as_str())
            .collect::<Vec<_>>();
        assert!(paths.contains(&"BP/scripts/main.ts"));
        assert!(paths.contains(&"configs/base.json"));
        assert!(paths.contains(&"libs/helpers.ts"));
        assert!(paths.contains(&"node_modules/@minecraft/server/index.d.ts"));
        assert!(
            paths.iter().all(|path| !path.starts_with("compiled/")
                && !path.starts_with("BP/generated/")
                && !path.starts_with("salp/.local/")
                && !path.contains("/cycle/")
                && !path.ends_with("implementation.js")),
            "{paths:?}"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn native_best_effort_missing_config_keeps_conventional_packs_and_skips_unreadable_text()
    {
        let fs = salp_fs::MemFs::with_files([
            ("BP/entities/a.json", b"{}".as_slice()),
            ("BP/entities/bad.json", b"\xff".as_slice()),
            ("BP/loot_tables/salp/target/a.json", b"{}".as_slice()),
            ("BP/loot_tables/node_modules/b.json", b"{}".as_slice()),
        ]);
        let snapshot = capture(
            &WorkspaceSources::default(),
            &fs,
            "file:///workspace",
            CapturePolicy::packs(Utf8Path::new("config.json"), true),
            &|_, _| {},
        )
        .await
        .unwrap();
        assert_eq!(snapshot.config_source, "{}");
        assert!(snapshot
            .files
            .iter()
            .any(|file| file.path == "BP/loot_tables/salp/target/a.json"));
        assert!(!snapshot
            .files
            .iter()
            .any(|file| file.path == "BP/loot_tables/node_modules/b.json"));
        assert!(snapshot
            .files
            .iter()
            .any(|file| file.path == "BP/entities/a.json"));
        assert!(!snapshot
            .files
            .iter()
            .any(|file| file.path == "BP/entities/bad.json"));
        assert!(capture(
            &WorkspaceSources::default(),
            &fs,
            "file:///workspace",
            CapturePolicy::packs(Utf8Path::new("config.json"), false),
            &|_, _| {},
        )
        .await
        .is_err());
    }

    #[test]
    fn uri_helpers_round_trip_virtual_roots() {
        let root = "file:///salp/workspace/demo";
        let uri = join_workspace_uri(root, "BP/entities/cow.json");
        assert_eq!(uri, "file:///salp/workspace/demo/BP/entities/cow.json");
        assert_eq!(
            relative_path_from_workspace_uri(root, &uri).as_deref(),
            Some("BP/entities/cow.json")
        );
        assert_eq!(
            relative_path_from_workspace_uri(&format!("{root}/"), &uri).as_deref(),
            Some("BP/entities/cow.json")
        );
    }

    #[test]
    fn uri_helpers_reject_sibling_prefixes() {
        let root = "file:///Users/demo/project";
        assert_eq!(
            relative_path_from_workspace_uri(root, "file:///Users/demo/project-other/BP/a.json"),
            None
        );
    }

    #[test]
    fn file_uri_suffixes_do_not_change_the_file() {
        for suffix in ["?rev=1", "#line=2", "?rev=1#fragment", "#x?y"] {
            let uri = format!("file:///project/a%3F%23.ts{suffix}");
            assert_eq!(
                relative_path_from_workspace_uri("file:///project", &uri).as_deref(),
                Some("a?#.ts")
            );
            assert_eq!(crate::documents::uri_path_string(&uri), "/project/a?#.ts");
            assert_eq!(crate::Language::detect(&uri, ""), crate::Language::Script);
            let root = format!("file://server/share/{suffix}");
            let file = join_workspace_uri(&root, "a?#.ts");
            assert_eq!(file, "file://server/share/a%3F%23.ts");
            assert_eq!(
                relative_path_from_workspace_uri(&root, &file).as_deref(),
                Some("a?#.ts")
            );
        }
    }

    #[test]
    fn uri_helpers_encode_query_like_names() {
        let root = "file:///salp/workspace/demo";
        let uri = join_workspace_uri(root, "BP/weird?name.json");
        assert!(uri.contains("weird%3Fname.json"));
        assert_eq!(
            relative_path_from_workspace_uri(root, &uri).as_deref(),
            Some("BP/weird?name.json")
        );
    }

    #[test]
    fn relative_segments_preserve_decoded_slashes_and_the_editors_spelling() {
        assert_eq!(
            relative_path_in(
                "file:///C:/Test%20Pack//",
                "file://localhost/c%3A/test pack//BP/%61%2Fb%3F.json",
                true
            )
            .as_deref(),
            Some("BP/a/b?.json")
        );
        assert_eq!(
            relative_path_in("file:///a/b", "file:///a%2Fb/c", false),
            None
        );
        assert_eq!(relative_path_in("file:///a/b", "file:///a", false), None);
    }

    #[test]
    fn uri_aliases_of_one_file_resolve_to_one_relative_path() {
        let roots = [
            "file:///C:/projects/addon",
            "file:///c%3A/projects/addon/",
            "file:///c:/projects/addon",
        ];
        let files = [
            "file:///C:/projects/addon/BP/a.json",
            "file:///c%3A/projects/addon/BP/a.json",
            "file:///c:/projects/addon/BP/a.json",
            "file:///C%3A/projects/addon//BP/a.json",
        ];
        for root in roots {
            for file in files {
                assert_eq!(
                    relative_path_from_workspace_uri(root, file).as_deref(),
                    Some("BP/a.json"),
                    "{root} {file}"
                );
            }
        }
        // Only the drive letter folds; path segments keep their case.
        assert_eq!(
            relative_path_from_workspace_uri(
                "file:///C:/projects/addon",
                "file:///C:/Projects/addon/BP/a.json"
            ),
            None
        );
    }

    #[test]
    fn native_snapshot_keeps_source_allocations() {
        let text = salp_revision::Revision::from("{\"minecraft:entity\":{}}");
        let captured = salp_workspace::SourceSnapshot::from_sorted(
            1,
            [(
                salp_fs::PathKey::from("BP/entities/example.json"),
                SourceContent::Text(text.clone()),
            )]
            .into_iter(),
        );
        let seeded = WorkspaceSnapshot::from_source_snapshot("file:///project", "{}", &captured);
        assert_eq!(seeded.revision, captured.revision);
        assert!(seeded.files[0].source.same(&text));
    }

    #[test]
    fn normalization_keeps_revision_and_shared_sources() {
        let text = salp_revision::Revision::from("{\r\n  \"é🦀\": true\r\n}");
        let snapshot = WorkspaceSnapshot {
            root_uri: "file:///workspace///".into(),
            config_source: "{\r\n  \"name\": \"é🦀\"\r\n}".into(),
            files: vec![
                WorkspaceFileEntry {
                    bytes: None,
                    path: "BP/z.json".into(),
                    source: text.clone(),
                },
                WorkspaceFileEntry {
                    bytes: None,
                    path: "BP/a.json".into(),
                    source: text.clone(),
                },
            ],
            revision: 41,
        };
        let normalized = snapshot.clone().normalized();
        assert_eq!(normalized.root_uri, "file:///workspace");
        assert_eq!(normalized.config_source, snapshot.config_source);
        assert_eq!(normalized.revision, 41);
        assert_eq!(normalized.files[0].path, "BP/a.json");
        assert!(normalized.files.iter().all(|file| file.source.same(&text)));
    }

    #[tokio::test]
    async fn loads_snapshot_from_memfs() {
        let fs = MemFs::new();
        fs.write(
            Utf8Path::new("config.json"),
            br#"{
              "name": "Demo",
              "namespace": "demo",
              "targetVersion": "1.21.0",
              "packs": { "behavior": "BP", "resource": "RP" }
            }"#,
        )
        .await
        .unwrap();
        fs.write(
            Utf8Path::new("BP/entities/cow.json"),
            br#"{ "format_version": "1.21.0", "minecraft:entity": { "description": { "identifier": "demo:cow" } } }"#,
        )
        .await
        .unwrap();
        fs.write(
            Utf8Path::new("BP/scripts/main.ts"),
            b"export const value = 1;\n",
        )
        .await
        .unwrap();
        fs.write(Utf8Path::new("tsconfig.json"), b"{}")
            .await
            .unwrap();
        fs.write(Utf8Path::new("RP/textures/entity/cow.png"), b"\x89PNG\r\n")
            .await
            .unwrap();
        fs.write(
            Utf8Path::new("BP/structures/demo/house.mcstructure"),
            b"\x0a\x00\x00\x00",
        )
        .await
        .unwrap();
        let material = br#"{"materials":{"version":"1.0.0","ghost:entity_alphatest":{}}}"#;
        fs.write(Utf8Path::new("RP/materials/ghost.material"), material)
            .await
            .unwrap();
        fs.create_dir_all(Utf8Path::new("RP")).await.unwrap();

        let manifest = Utf8Path::new("salp/extensions/example/manifest.json");
        fs.write(manifest, b"{}").await.unwrap();
        let sources = WorkspaceSources::default();
        let snapshot = capture(
            &sources,
            &fs,
            "file:///salp/workspace/demo",
            CapturePolicy::packs(Utf8Path::new("config.json"), false),
            &|_, _| {},
        )
        .await
        .unwrap();
        assert_eq!(snapshot.root_uri, "file:///salp/workspace/demo");
        let entry = snapshot
            .files
            .iter()
            .find(|file| file.path == manifest.as_str())
            .unwrap();
        let saved = sources.snapshot(None);
        assert!(entry
            .source
            .same(saved.content(manifest).unwrap().revision().unwrap()));
        let script = snapshot
            .files
            .iter()
            .find(|file| file.path == "BP/scripts/main.ts")
            .expect("pack script captured");
        assert!(
            script.source.same(
                saved
                    .content(Utf8Path::new("BP/scripts/main.ts"))
                    .unwrap()
                    .revision()
                    .unwrap()
            ),
            "parallel script capture must preserve WorkspaceSources allocations for pack files"
        );
        assert!(snapshot
            .files
            .iter()
            .any(|file| file.path == "tsconfig.json"));
        assert!(
            snapshot.revision > 0,
            "session-backed seeds should carry a shared source revision"
        );
        assert!(snapshot
            .files
            .iter()
            .any(|file| file.path == "BP/entities/cow.json"));
        let texture = snapshot
            .files
            .iter()
            .find(|file| file.path == "RP/textures/entity/cow.png")
            .expect("texture path stub");
        assert!(
            texture.source.is_empty() && texture.bytes.is_none(),
            "binary assets should be path-only stubs"
        );
        // Materials are JSON the index reads their names from.
        let ghost = snapshot
            .files
            .iter()
            .find(|file| file.path == "RP/materials/ghost.material")
            .expect("material entry");
        assert_eq!(ghost.source.as_bytes(), material);
        // Structures keep their bytes: the index reads their jigsaw blocks.
        let structure = snapshot
            .files
            .iter()
            .find(|file| file.path == "BP/structures/demo/house.mcstructure")
            .expect("structure entry");
        assert!(structure.source.is_empty());
        assert_eq!(structure.bytes.as_deref(), Some(&b"\x0a\x00\x00\x00"[..]));
        assert!(
            parse_project_config(&snapshot.config_source)
                .unwrap()
                .target_version
                .as_deref()
                == Some("1.21.0")
        );
    }

    #[test]
    fn a_network_share_is_not_the_local_path_of_the_same_name() {
        let file = "BP/a.json";
        for (root, uri, expected) in [
            ("file://server/pack", "file:///server/pack/BP/a.json", None),
            ("file:///server/pack", "file://server/pack/BP/a.json", None),
            (
                "file:///server/pack",
                "file://localhost//server/pack/BP/a.json",
                None,
            ),
            (
                "file://server/pack",
                "file://localhost//server/pack/BP/a.json",
                Some(file),
            ),
            (
                "file://server/pack",
                "file:////server/pack/BP/a.json",
                Some(file),
            ),
            (
                "file:///server/pack",
                "file://localhost/server/pack/BP/a.json",
                Some(file),
            ),
            ("file:///C:/pack", "file://c%3A/pack/BP/a.json", None),
            ("file:///C:/pack", "file:///c%3A/pack/BP/a.json", Some(file)),
        ] {
            assert_eq!(
                relative_path_from_workspace_uri(root, uri).as_deref(),
                expected,
                "{uri} in {root}"
            );
        }
    }

    #[test]
    fn a_local_document_does_not_replace_the_file_on_a_network_share() {
        let entity = |id: &str| {
            format!(
                r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"{id}"}}}}}}"#
            )
        };
        let mut analysis = crate::Analysis::try_new().unwrap();
        analysis
            .install_project(WorkspaceSnapshot {
                root_uri: "file://server/pack".into(),
                config_source: r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#.into(),
                files: vec![WorkspaceFileEntry {
                    path: "BP/entities/a.json".into(),
                    source: entity("demo:remote").as_str().into(),
                    bytes: None,
                }],
                revision: 0,
            })
            .unwrap();
        analysis.open_document(
            "file:///server/pack/BP/entities/a.json".into(),
            "json".into(),
            1,
            entity("demo:local"),
            false,
        );
        let mut identifiers = Vec::new();
        analysis
            .project_index()
            .unwrap()
            .for_each_declared_identifier(|_, _, id| identifiers.push(id.to_owned()));
        assert_eq!(identifiers, ["demo:remote"]);
    }

    #[tokio::test]
    async fn config_snapshot_skips_pack_io() {
        let fs = MemFs::new();
        fs.write(
            Utf8Path::new("config.json"),
            br#"{
              "name": "Demo",
              "namespace": "demo",
              "targetVersion": "1.21.0",
              "packs": { "behavior": "BP", "resource": "RP" }
            }"#,
        )
        .await
        .unwrap();
        let snapshot = capture_config_only(
            &fs,
            "file:///salp/workspace/demo",
            Utf8Path::new("config.json"),
        )
        .await
        .unwrap();
        assert!(snapshot.files.is_empty());
        assert!(!snapshot.config_source.is_empty());
    }
}
