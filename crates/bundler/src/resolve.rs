//! Resolve against a lazily hydrated, metadata-first snapshot without blocking on ProjectFs.
//!
//! File bytes are only read when `oxc_resolver` actually calls `read()` (i.e.
//! for `package.json` and `tsconfig.json`), never for `.ts`/`.js` targets whose
//! metadata alone suffices. Relative specifiers pre-hydrate their direct
//! candidate metadata before entering `resolve_file`, eliminating per-module
//! `clear_cache()` retries on cold builds.
use crate::{BundleContext, BundleError};
use camino::{Utf8Path, Utf8PathBuf};
use oxc_resolver::{
    FileMetadata, FileSystem, ResolveError, ResolveOptions, ResolverGeneric, TsconfigDiscovery,
};
use salp_fs::{layout::TYPES_DIR, ProjectFs};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    io,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

#[cfg(target_os = "windows")]
const ROOT: &str = "C:/salp";
#[cfg(not(target_os = "windows"))]
const ROOT: &str = "/salp";

/// Filesystem metadata kind observed during module resolution.
///
/// Editing the body of an existing non-config file keeps its `ProbeKind` equal
/// (`File` -> `File`), so no importer's resolution is invalidated.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) enum ProbeKind {
    Missing,
    File,
    Dir,
    Symlink {
        is_dir: bool,
        canonical: Utf8PathBuf,
    },
}

impl ProbeKind {
    fn to_file_metadata(&self) -> Option<FileMetadata> {
        match self {
            Self::Missing => None,
            Self::File => Some(FileMetadata::new(true, false, false)),
            Self::Dir => Some(FileMetadata::new(false, true, false)),
            Self::Symlink { is_dir, .. } => Some(FileMetadata::new(!*is_dir, *is_dir, true)),
        }
    }

    pub(crate) fn is_config_or_dir(&self, path: &Utf8Path) -> bool {
        matches!(self, Self::Dir | Self::Symlink { is_dir: true, .. })
            || matches!(path.file_name(), Some("package.json" | "tsconfig.json"))
            || path
                .components()
                .any(|component| component.as_str() == "node_modules")
    }
}

#[derive(Clone, Default)]
struct SnapshotFs(Arc<Mutex<Files>>);

#[derive(Default)]
struct Files {
    /// Cached metadata for hydrated paths (never holds `.ts`/`.js` contents).
    meta: HashMap<PathBuf, ProbeKind>,
    /// File bytes only for paths `oxc_resolver` actually reads (`package.json`, `tsconfig.json`).
    contents: HashMap<PathBuf, Option<Arc<[u8]>>>,
    pending_meta: BTreeSet<PathBuf>,
    pending_read: BTreeSet<PathBuf>,
    /// Paths `oxc_resolver` actually queried (metadata or read) during resolution.
    probed: BTreeMap<Utf8PathBuf, ProbeKind>,
    /// Paths `oxc_resolver` actually read (content-dependent resolution inputs).
    consulted: BTreeSet<Utf8PathBuf>,
    /// Non-config file probes touched during the current `resolve()` call.
    call_probes: Vec<Utf8PathBuf>,
}

fn relative(path: &Path) -> io::Result<Utf8PathBuf> {
    let relative = path
        .strip_prefix(ROOT)
        .map_err(|_| io::Error::new(io::ErrorKind::PermissionDenied, "import escapes project"))?;
    Utf8PathBuf::from_path_buf(relative.to_owned())
        .map(salp_fs::normalize_path_separators)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "non UTF-8 path"))
}

fn virtual_path(rel: &Utf8Path) -> PathBuf {
    if rel.as_str().is_empty() {
        PathBuf::from(ROOT)
    } else {
        Path::new(ROOT).join(rel.as_std_path())
    }
}

impl SnapshotFs {
    fn get_meta(&self, path: &Path) -> io::Result<FileMetadata> {
        let rel = relative(path)?;
        let mut files = self.0.lock().expect("resolver snapshot poisoned");
        match files.meta.get(path).cloned() {
            Some(kind) => {
                if !kind.is_config_or_dir(&rel) {
                    files.call_probes.push(rel.clone());
                }
                files.probed.insert(rel, kind.clone());
                kind.to_file_metadata()
                    .ok_or_else(|| io::ErrorKind::NotFound.into())
            }
            None => {
                files.pending_meta.insert(path.to_owned());
                Err(io::ErrorKind::NotFound.into())
            }
        }
    }
}

impl FileSystem for SnapshotFs {
    fn new() -> Self {
        Self::default()
    }
    fn read(&self, path: &Path) -> io::Result<Vec<u8>> {
        let rel = relative(path)?;
        let mut files = self.0.lock().expect("resolver snapshot poisoned");
        if let Some(kind) = files.meta.get(path).cloned() {
            files.probed.insert(rel.clone(), kind.clone());
            match kind {
                ProbeKind::Missing | ProbeKind::Dir | ProbeKind::Symlink { is_dir: true, .. } => {
                    return Err(io::ErrorKind::NotFound.into());
                }
                ProbeKind::File | ProbeKind::Symlink { is_dir: false, .. } => {}
            }
        }
        match files.contents.get(path) {
            Some(Some(bytes)) => {
                let bytes = bytes.to_vec();
                files.consulted.insert(rel);
                Ok(bytes)
            }
            Some(None) => Err(io::ErrorKind::NotFound.into()),
            None => {
                files.pending_read.insert(path.to_owned());
                Err(io::ErrorKind::NotFound.into())
            }
        }
    }
    fn read_to_string(&self, path: &Path) -> io::Result<String> {
        String::from_utf8(self.read(path)?)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
    }
    fn metadata(&self, path: &Path) -> io::Result<FileMetadata> {
        self.get_meta(path)
    }
    fn symlink_metadata(&self, path: &Path) -> io::Result<FileMetadata> {
        self.metadata(path)
    }
    fn read_link(&self, path: &Path) -> Result<PathBuf, ResolveError> {
        let files = self.0.lock().expect("resolver snapshot poisoned");
        match files.meta.get(path) {
            Some(ProbeKind::Symlink { canonical, .. }) => Ok(virtual_path(canonical)),
            _ => Err(ResolveError::from(io::Error::from(io::ErrorKind::NotFound))),
        }
    }
    fn canonicalize(&self, path: &Path) -> io::Result<PathBuf> {
        relative(path)?;
        let files = self.0.lock().expect("resolver snapshot poisoned");
        match files.meta.get(path) {
            Some(ProbeKind::Symlink { canonical, .. }) => Ok(virtual_path(canonical)),
            _ => Ok(path.to_owned()),
        }
    }
}

/// Everything a resolution depends on besides the file system: the importer's
/// directory, the tsconfig that owns the importer, and the specifier.
type ResolvedEdgeKey = (Utf8PathBuf, Option<PathBuf>, String);
type ResolvedEdgeCache = BTreeMap<ResolvedEdgeKey, (Utf8PathBuf, Vec<Utf8PathBuf>)>;

pub(super) struct Resolver {
    snapshot: SnapshotFs,
    options: ResolveOptions,
    resolver: ResolverGeneric<SnapshotFs>,
    resolved_cache: Mutex<ResolvedEdgeCache>,
    /// Per-directory cache of whether any ancestor has a `tsconfig.json` or symlink
    /// (requiring `oxc_resolver` even for direct relative file imports).
    dir_needs_engine: Mutex<HashMap<Utf8PathBuf, bool>>,
}

/// Probe the current [`ProbeKind`] of `relative` against captured sources first,
/// falling back to a single `fs.metadata` (plus `canonicalize` if present).
/// Stands in for the config that Salp generates in [`TYPES_DIR`], which a
/// project's `tsconfig.json` references. The generated one maps packages to
/// their declarations and may not exist yet. A build needs only the project's
/// own `paths`, for every script.
const PROJECT_CONFIG: &[u8] = br#"{
    "extends": "../../../tsconfig.json",
    "compilerOptions": { "allowJs": true },
    "include": ["../../../**/*"],
    "exclude": ["../../../**/node_modules"]
}"#;

fn is_project_config(path: &Utf8Path) -> bool {
    salp_fs::layout::types_path(path.as_str()) == Some("tsconfig.json")
}

pub(crate) async fn probe_kind(
    fs: &dyn ProjectFs,
    relative: &Utf8Path,
    ctx: &BundleContext<'_>,
) -> Result<ProbeKind, BundleError> {
    if relative.as_str().is_empty() {
        return Ok(ProbeKind::Dir);
    }
    if relative == TYPES_DIR {
        return Ok(ProbeKind::Dir);
    }
    if salp_fs::layout::types_path(relative.as_str()).is_some() {
        return Ok(if is_project_config(relative) {
            ProbeKind::File
        } else {
            ProbeKind::Missing
        });
    }
    if ctx.has_source(relative) {
        return Ok(ProbeKind::File);
    }
    match fs.metadata(relative).await {
        Ok(meta) => {
            let canonical = fs.canonicalize(relative).await?;
            if canonical != relative {
                Ok(ProbeKind::Symlink {
                    is_dir: meta.is_dir,
                    canonical,
                })
            } else if meta.is_dir {
                Ok(ProbeKind::Dir)
            } else {
                Ok(ProbeKind::File)
            }
        }
        Err(salp_fs::FsError::NotFound { .. }) => Ok(ProbeKind::Missing),
        Err(salp_fs::FsError::Io {
            kind: io::ErrorKind::NotADirectory,
            ..
        }) => Ok(ProbeKind::Missing),
        Err(error) => Err(error.into()),
    }
}

/// Relative imports for synchronous hooks skip package metadata, TS aliases,
/// index probing and extension remapping. Bare package imports use
/// [`Resolver`] instead. Candidate precedence for extensionless relatives is
/// part of the hook contract. Every candidate that lost to the result goes to
/// `absent`: it wins once it is a file.
pub(super) async fn resolve_script(
    fs: &dyn ProjectFs,
    from: &Utf8Path,
    specifier: &str,
    absent: &mut BTreeSet<Utf8PathBuf>,
    ctx: &BundleContext<'_>,
) -> Result<Utf8PathBuf, BundleError> {
    if !(specifier.starts_with("./") || specifier.starts_with("../")) {
        return Err(BundleError::other(format!(
            "invalid JavaScript import `{specifier}`"
        )));
    }
    let relative = salp_fs::normalize_slashes(specifier);
    let base =
        salp_fs::normalize_lexical_path(&from.parent().unwrap_or(Utf8Path::new("")).join(relative));
    let mut candidates = vec![base.clone()];
    if base.extension().is_none() {
        for extension in ["js", "mjs", "ts", "mts"] {
            candidates.push(base.with_extension(extension));
        }
    }
    for candidate in candidates {
        if ctx.has_source(&candidate)
            || fs.exists(&candidate).await? && !fs.is_dir(&candidate).await?
        {
            return Ok(candidate);
        }
        absent.insert(candidate);
    }
    Err(BundleError::other(format!(
        "JavaScript import `{specifier}` from `{from}` was not found"
    )))
}

fn normalized_relative_target(importer: &Utf8Path, specifier: &str) -> Option<Utf8PathBuf> {
    if !(specifier.starts_with("./") || specifier.starts_with("../")) {
        return None;
    }
    // Strip query/fragment if any; let oxc_resolver handle unusual specifiers directly.
    if specifier.contains(['?', '#', '\0']) {
        return None;
    }
    let joined = importer
        .parent()
        .unwrap_or(Utf8Path::new(""))
        .join(specifier);
    let mut parts = Vec::new();
    for part in joined.components() {
        match part {
            camino::Utf8Component::Normal(name) => parts.push(name),
            camino::Utf8Component::CurDir => {}
            camino::Utf8Component::ParentDir => {
                parts.pop()?;
            }
            _ => return None,
        }
    }
    if parts.is_empty() {
        return None;
    }
    Some(Utf8PathBuf::from(parts.join("/")))
}

impl Resolver {
    pub fn new() -> Self {
        let snapshot = SnapshotFs::default();
        let options = ResolveOptions {
            extensions: [".ts", ".js", ".mts", ".mjs", ".json"]
                .into_iter()
                .map(str::to_owned)
                .collect(),
            extension_alias: vec![
                (".js".into(), vec![".js".into(), ".ts".into()]),
                (".mjs".into(), vec![".mjs".into(), ".mts".into()]),
            ],
            condition_names: vec!["import".into(), "default".into()],
            main_fields: vec!["module".into(), "main".into()],
            builtin_modules: true,
            tsconfig: Some(TsconfigDiscovery::Auto),
            symlinks: true,
            ..Default::default()
        };
        Self {
            resolver: ResolverGeneric::new_with_file_system(snapshot.clone(), options.clone()),
            options,
            snapshot,
            resolved_cache: Mutex::new(BTreeMap::new()),
            dir_needs_engine: Mutex::new(HashMap::new()),
        }
    }

    /// Whether `dir` or any of its ancestors contains a `tsconfig.json` or is a
    /// symlink. Probed `tsconfig.json` paths are recorded into `SnapshotFs::probed`
    /// so creating a `tsconfig.json` later still invalidates the retained graph.
    async fn dir_needs_engine(
        &self,
        fs: &dyn ProjectFs,
        dir: &Utf8Path,
        ctx: &BundleContext<'_>,
    ) -> Result<bool, BundleError> {
        if let Some(&cached) = self
            .dir_needs_engine
            .lock()
            .expect("resolver dir cache poisoned")
            .get(dir)
        {
            return Ok(cached);
        }
        let mut needs = false;
        for ancestor in dir.ancestors() {
            if !ancestor.as_str().is_empty() {
                let kind = self.ensure_meta(fs, ancestor, ctx).await?;
                if matches!(kind, ProbeKind::Symlink { .. }) {
                    needs = true;
                }
            }
            let tsconfig = if ancestor.as_str().is_empty() {
                Utf8PathBuf::from("tsconfig.json")
            } else {
                salp_fs::normalize_path_separators(ancestor.join("tsconfig.json"))
            };
            let ts_kind = self.ensure_meta(fs, &tsconfig, ctx).await?;
            self.snapshot
                .0
                .lock()
                .expect("resolver snapshot poisoned")
                .probed
                .insert(tsconfig, ts_kind.clone());
            if !matches!(ts_kind, ProbeKind::Missing) {
                needs = true;
            }
        }
        self.dir_needs_engine
            .lock()
            .expect("resolver dir cache poisoned")
            .insert(dir.to_owned(), needs);
        Ok(needs)
    }

    async fn ensure_meta(
        &self,
        fs: &dyn ProjectFs,
        rel: &Utf8Path,
        ctx: &BundleContext<'_>,
    ) -> Result<ProbeKind, BundleError> {
        let vp = virtual_path(rel);
        if let Some(existing) = self
            .snapshot
            .0
            .lock()
            .expect("resolver snapshot poisoned")
            .meta
            .get(&vp)
            .cloned()
        {
            return Ok(existing);
        }
        let kind = probe_kind(fs, rel, ctx).await?;
        self.snapshot
            .0
            .lock()
            .expect("resolver snapshot poisoned")
            .meta
            .insert(vp, kind.clone());
        Ok(kind)
    }

    /// A listed file becoming a link or changing its target must invalidate
    /// both the resolution snapshot and the importing node's dynamic edges.
    pub(super) async fn listed_link_target(
        &self,
        fs: &dyn ProjectFs,
        path: &Utf8Path,
        ctx: &BundleContext<'_>,
    ) -> Result<Option<Utf8PathBuf>, BundleError> {
        let kind = self.ensure_meta(fs, path, ctx).await?;
        self.snapshot
            .0
            .lock()
            .expect("resolver snapshot poisoned")
            .probed
            .insert(path.to_owned(), kind.clone());
        Ok(match kind {
            ProbeKind::Symlink {
                is_dir: false,
                canonical,
            } => Some(canonical),
            _ => None,
        })
    }

    /// Pre-hydrate direct candidate metadata for a relative specifier so
    /// `oxc_resolver::resolve_file` succeeds on the first pass without
    /// triggering a cache-wiping retry loop.
    ///
    /// Returns `Some((target, file_probes))` when the relative specifier hits a
    /// direct non-symlink file in exact `ResolveOptions` precedence order, so
    /// callers always receive the complete per-edge probe list even when
    /// `oxc_resolver`'s internal path cache already holds those paths.
    async fn prehydrate_relative(
        &self,
        fs: &dyn ProjectFs,
        importer: &Utf8Path,
        specifier: &str,
        ctx: &BundleContext<'_>,
    ) -> Result<Option<(Utf8PathBuf, Vec<Utf8PathBuf>)>, BundleError> {
        let Some(base) = normalized_relative_target(importer, specifier) else {
            return Ok(None);
        };
        // Also ensure parent directory metadata is present when walking into a new folder.
        if let Some(parent) = base.parent() {
            if !parent.as_str().is_empty() {
                let parent_kind = self.ensure_meta(fs, parent, ctx).await?;
                if matches!(parent_kind, ProbeKind::Symlink { .. }) {
                    return Ok(None);
                }
            }
        }
        let mut probes = Vec::with_capacity(4);
        let kind = self.ensure_meta(fs, &base, ctx).await?;
        if !kind.is_config_or_dir(&base) {
            probes.push(base.clone());
        }
        if matches!(kind, ProbeKind::File) {
            return Ok(Some((base, probes)));
        }
        if !matches!(kind, ProbeKind::Missing) {
            return Ok(None);
        }
        match base.extension() {
            Some("js") => {
                let alt = base.with_extension("ts");
                let k = self.ensure_meta(fs, &alt, ctx).await?;
                if !k.is_config_or_dir(&alt) {
                    probes.push(alt.clone());
                }
                if matches!(k, ProbeKind::File) {
                    return Ok(Some((alt, probes)));
                }
            }
            Some("mjs") => {
                let alt = base.with_extension("mts");
                let k = self.ensure_meta(fs, &alt, ctx).await?;
                if !k.is_config_or_dir(&alt) {
                    probes.push(alt.clone());
                }
                if matches!(k, ProbeKind::File) {
                    return Ok(Some((alt, probes)));
                }
            }
            None => {
                for ext in ["ts", "js", "mts", "mjs", "json"] {
                    let alt = base.with_extension(ext);
                    let k = self.ensure_meta(fs, &alt, ctx).await?;
                    if !k.is_config_or_dir(&alt) {
                        probes.push(alt.clone());
                    }
                    match k {
                        ProbeKind::File => return Ok(Some((alt, probes))),
                        ProbeKind::Symlink { .. } => return Ok(None),
                        _ => {}
                    }
                }
            }
            _ => {}
        }
        Ok(None)
    }

    /// Load what the last `engine` call found missing from the snapshot. Returns
    /// whether there was any, in which case that call must be repeated.
    async fn hydrate_pending(
        &self,
        engine: &ResolverGeneric<SnapshotFs>,
        fs: &dyn ProjectFs,
        ctx: &BundleContext<'_>,
    ) -> Result<bool, BundleError> {
        let (pending_meta, pending_read) = {
            let mut files = self.snapshot.0.lock().expect("resolver snapshot poisoned");
            (
                std::mem::take(&mut files.pending_meta),
                std::mem::take(&mut files.pending_read),
            )
        };
        if pending_meta.is_empty() && pending_read.is_empty() {
            return Ok(false);
        }
        for path in pending_meta {
            let rel = relative(&path).map_err(|e| BundleError::other(e.to_string()))?;
            let kind = probe_kind(fs, &rel, ctx).await?;
            self.snapshot
                .0
                .lock()
                .expect("resolver snapshot poisoned")
                .meta
                .insert(path, kind);
        }
        for path in pending_read {
            let rel = relative(&path).map_err(|e| BundleError::other(e.to_string()))?;
            let kind = self.ensure_meta(fs, &rel, ctx).await?;
            let content = match kind {
                ProbeKind::Missing | ProbeKind::Dir | ProbeKind::Symlink { is_dir: true, .. } => {
                    None
                }
                ProbeKind::File if is_project_config(&rel) => Some(PROJECT_CONFIG.to_vec()),
                ProbeKind::File | ProbeKind::Symlink { is_dir: false, .. } => {
                    if let Some(bytes) = ctx.read_bytes_sync(&rel) {
                        Some(bytes)
                    } else {
                        match fs.read(&rel).await {
                            Ok(bytes) => Some(bytes),
                            Err(salp_fs::FsError::NotFound { .. }) => None,
                            Err(error) => return Err(error.into()),
                        }
                    }
                }
            };
            self.snapshot
                .0
                .lock()
                .expect("resolver snapshot poisoned")
                .contents
                .insert(path, content.map(Arc::from));
        }
        engine.clear_cache();
        Ok(true)
    }

    async fn resolve_with_engine(
        &self,
        engine: &ResolverGeneric<SnapshotFs>,
        fs: &dyn ProjectFs,
        importer: &Utf8Path,
        virtual_importer: &Path,
        specifier: &str,
        ctx: &BundleContext<'_>,
    ) -> Result<(Utf8PathBuf, Vec<Utf8PathBuf>), BundleError> {
        self.snapshot
            .0
            .lock()
            .expect("resolver snapshot poisoned")
            .call_probes
            .clear();
        loop {
            let result = engine.resolve_file(virtual_importer, specifier);
            if !self.hydrate_pending(engine, fs, ctx).await? {
                let call_probes = std::mem::take(
                    &mut self
                        .snapshot
                        .0
                        .lock()
                        .expect("resolver snapshot poisoned")
                        .call_probes,
                );
                return result
                    .map_err(|e| {
                        BundleError::other(format!(
                            "{importer}: cannot resolve `{specifier}`: {}",
                            display_error(&e.to_string(), ROOT)
                        ))
                    })
                    .and_then(|resolved| {
                        relative(resolved.path())
                            .map(|path| (path, call_probes))
                            .map_err(|e| BundleError::other(e.to_string()))
                    });
            }
        }
    }

    pub async fn resolve(
        &self,
        fs: &dyn ProjectFs,
        importer: &Utf8Path,
        specifier: &str,
        ctx: &BundleContext<'_>,
    ) -> Result<(Utf8PathBuf, Vec<Utf8PathBuf>), BundleError> {
        let prehydrated = self
            .prehydrate_relative(fs, importer, specifier, ctx)
            .await?;
        let virtual_importer = virtual_path(importer);

        if let Some((expected, prehydrated_probes)) = prehydrated {
            let importer_dir = importer.parent().unwrap_or(Utf8Path::new(""));
            let target_dir = expected.parent().unwrap_or(Utf8Path::new(""));
            let in_node_modules = expected.components().any(|c| c.as_str() == "node_modules")
                || importer.components().any(|c| c.as_str() == "node_modules");
            // Direct relative-file fast path: when no ancestor has a
            // `tsconfig.json` or symlink and neither side is inside
            // `node_modules`, `prehydrate_relative` already resolved the exact
            // candidate in `ResolveOptions` precedence order—skip `oxc_resolver`.
            let bypass_engine = !in_node_modules
                && !self.dir_needs_engine(fs, importer_dir, ctx).await?
                && (target_dir == importer_dir
                    || !self.dir_needs_engine(fs, target_dir, ctx).await?);
            if bypass_engine {
                let mut files = self.snapshot.0.lock().expect("resolver snapshot poisoned");
                for probe in &prehydrated_probes {
                    if let Some(kind) = files.meta.get(&virtual_path(probe)).cloned() {
                        files.probed.insert(probe.clone(), kind);
                    }
                }
                return Ok((expected, prehydrated_probes));
            }
            let (path, mut call_probes) = self
                .resolve_with_engine(
                    &self.resolver,
                    fs,
                    importer,
                    &virtual_importer,
                    specifier,
                    ctx,
                )
                .await?;
            if path == expected {
                {
                    let mut files = self.snapshot.0.lock().expect("resolver snapshot poisoned");
                    for probe in &prehydrated_probes {
                        if let Some(kind) = files.meta.get(&virtual_path(probe)).cloned() {
                            files.probed.insert(probe.clone(), kind);
                        }
                    }
                }
                for probe in prehydrated_probes {
                    if !call_probes.contains(&probe) {
                        call_probes.push(probe);
                    }
                }
                return Ok((path, call_probes));
            }
        }

        // Non-relative, directory, symlink, or redirected resolution:
        // cache by [`ResolvedEdgeKey`], and on a miss run a fresh
        // `ResolverGeneric` sharing `self.snapshot` (zero extra OS I/O) so its
        // per-edge `call_probes` are never hidden by an earlier caller's cache.
        let tsconfig = loop {
            let found = self.resolver.find_tsconfig(&virtual_importer);
            if !self.hydrate_pending(&self.resolver, fs, ctx).await? {
                break found.map_err(|e| {
                    BundleError::other(format!(
                        "{importer}: cannot resolve `{specifier}`: {}",
                        display_error(&e.to_string(), ROOT)
                    ))
                })?;
            }
        };
        let cache_key = (
            importer.parent().unwrap_or(Utf8Path::new("")).to_owned(),
            tsconfig.map(|tsconfig| tsconfig.path().to_owned()),
            specifier.to_owned(),
        );
        if let Some(cached) = self
            .resolved_cache
            .lock()
            .expect("resolver cache poisoned")
            .get(&cache_key)
            .cloned()
        {
            return Ok(cached);
        }

        let fresh =
            ResolverGeneric::new_with_file_system(self.snapshot.clone(), self.options.clone());
        let (path, mut call_probes) = self
            .resolve_with_engine(&fresh, fs, importer, &virtual_importer, specifier, ctx)
            .await?;
        call_probes.sort();
        call_probes.dedup();
        self.resolved_cache
            .lock()
            .expect("resolver cache poisoned")
            .insert(cache_key, (path.clone(), call_probes.clone()));
        Ok((path, call_probes))
    }

    /// The files a resolution read, with their contents.
    pub(crate) fn consulted(&self) -> BTreeMap<Utf8PathBuf, Arc<[u8]>> {
        let files = self.snapshot.0.lock().expect("resolver snapshot poisoned");
        let read = |path: &Utf8PathBuf| {
            let contents = files.contents.get(&virtual_path(path))?.as_ref()?;
            Some((path.clone(), Arc::clone(contents)))
        };
        files.consulted.iter().filter_map(read).collect()
    }

    pub fn probed(&self) -> BTreeMap<Utf8PathBuf, ProbeKind> {
        self.snapshot
            .0
            .lock()
            .expect("resolver snapshot poisoned")
            .probed
            .clone()
    }
}

// Oxc prints native separators on Windows; normalize before stripping the snapshot root.
fn display_error(message: &str, root: &str) -> String {
    let root = root.replace('\\', "/");
    message
        .replace('\\', "/")
        .replace(&format!("{root}/"), "")
        .replace(&root, ".")
}

#[cfg(test)]
mod tests {
    use camino::Utf8Path;

    #[test]
    fn virtual_root_is_absolute() {
        assert!(std::path::Path::new(super::ROOT).is_absolute());
    }

    #[test]
    fn normalized_relative_target_uses_forward_slashes() {
        assert_eq!(
            super::normalized_relative_target(Utf8Path::new("BP/scripts/sub/a.ts"), "../b/./c.ts")
                .as_deref(),
            Some(Utf8Path::new("BP/scripts/b/c.ts"))
        );
        assert_eq!(
            super::normalized_relative_target(Utf8Path::new("main.ts"), "./dep.ts").as_deref(),
            Some(Utf8Path::new("dep.ts"))
        );
        assert_eq!(
            super::normalized_relative_target(Utf8Path::new("main.ts"), "../escape.ts"),
            None
        );
    }

    #[test]
    fn resolver_diagnostic_strips_virtual_roots_with_native_separators() {
        assert_eq!(
            super::display_error("missing in /salp/BP/scripts", "/salp"),
            "missing in BP/scripts"
        );
        assert_eq!(
            super::display_error(r"missing in C:\salp\BP\scripts", "C:/salp"),
            "missing in BP/scripts"
        );
    }
}
