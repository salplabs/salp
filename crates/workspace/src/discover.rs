//! File discovery and ignored roots.

use std::borrow::Cow;

use camino::{Utf8Path, Utf8PathBuf};
use globset::{Glob, GlobSet, GlobSetBuilder};
use ignore::gitignore::{Gitignore, GitignoreBuilder};
use salp_fs::{
    canonical_path_str, normalize_pack_path, normalize_slashes, FsError, PathStr, ProjectFs,
    ProjectFsExt, Walk, WalkFile,
};
use thiserror::Error;

use salp_project_config::extension::ExtensionLoaders;
use salp_project_config::output::project_output_roots;
use salp_project_config::pack_paths::is_under_pack;
use salp_project_config::{LoaderConfig, ProjectConfig};

#[derive(Debug, Error)]
pub enum DiscoverError {
    #[error(transparent)]
    Fs(#[from] FsError),
    #[error("invalid glob `{pattern}`: {message}")]
    Glob { pattern: String, message: String },
}

/// Only the project's own tool and output folders are reserved. Inside
/// packs, both names are valid namespaces. See [salp_fs::is_pruned_directory].
const PROJECT_PRUNE_RULES: &[&str] = &["/salp", "/target", ".git", "node_modules"];

/// Dash/bridge. compiler output folder. Skipped only for Dash-managed projects.
const DASH_OUTPUT_ROOT_NAME: &str = "builds";

/// Operating-system metadata files that must not become pack inputs.
pub(crate) const IGNORED_METADATA_NAMES: &[&str] = &[
    ".DS_Store",
    ".AppleDouble",
    ".LSOverride",
    // Where macOS puts file attributes in the ZIP archives it makes.
    "__MACOSX",
    "Thumbs.db",
    "ehthumbs.db",
    "Desktop.ini",
];

/// Pack roots and output rules from one version of the project config.
#[derive(Debug, Default, Clone)]
pub struct PackSources {
    roots: Vec<Utf8PathBuf>,
    dash_output: bool,
    outputs: Vec<Utf8PathBuf>,
}

impl PackSources {
    pub fn new(config: &ProjectConfig) -> Self {
        Self {
            roots: config.packs.values().map(Utf8PathBuf::from).collect(),
            dash_output: config.has_dash_compiler(),
            outputs: output_roots(Some(config)),
        }
    }

    /// Configured roots in pack order, with their original spelling.
    pub fn roots(&self) -> &[Utf8PathBuf] {
        &self.roots
    }

    /// Whether a directory change here can affect an entire pack.
    pub fn has_root_under(&self, directory: &Utf8Path) -> bool {
        self.roots.iter().any(|root| root.starts_with(directory))
    }

    /// Directory rules for project walks, independent of the starting folder.
    pub fn prune_rules(&self) -> Vec<&'static str> {
        let mut rules = PROJECT_PRUNE_RULES.to_vec();
        if self.dash_output {
            rules.push(DASH_OUTPUT_ROOT_NAME);
        }
        rules
    }

    fn is_output(&self, path: &Utf8Path) -> bool {
        self.outputs.iter().any(|root| path.starts_with(root))
    }

    /// Config-level admission, without the project's `.gitignore`.
    pub fn contains(&self, path: &Utf8Path) -> bool {
        let normalized = canonical_path_str(path.as_str());
        let path = Utf8Path::new(&normalized);
        !path.has_root()
            && path.as_str().as_bytes().get(1) != Some(&b':')
            && self
                .roots
                .iter()
                .any(|root| is_under_pack(path.as_str(), root.as_str()))
            && !ignored_source(path, self.dash_output)
            && !self.is_output(path)
    }
}

/// Project-wide ignore policy. Every walk that admits project files (packs,
/// search, scripts, watched changes, build rescans) consults this one value,
/// then layers its own scope on top; no scope may admit a path it excludes.
///
/// - Dash/bridge. output (`builds/`) only when the config has a `compiler` key.
/// - Project-root `.gitignore` patterns, except installed `node_modules`,
///   which are commonly ignored but still supply script declarations.
#[derive(Debug, Default, Clone)]
pub struct ProjectIgnore {
    packs: PackSources,
    gitignore: ProjectGitignore,
}

impl ProjectIgnore {
    /// Config rules only, for synchronous callers without filesystem access.
    pub fn from_config(config: Option<&ProjectConfig>) -> Self {
        Self {
            packs: config.map(PackSources::new).unwrap_or_default(),
            gitignore: ProjectGitignore::default(),
        }
    }

    /// Config rules plus the project-root `.gitignore`.
    pub async fn load(fs: &(impl ProjectFs + ?Sized), config: Option<&ProjectConfig>) -> Self {
        Self {
            gitignore: ProjectGitignore::load(fs).await,
            ..Self::from_config(config)
        }
    }

    /// Load for a root whose `config.json` the caller has not parsed.
    pub(crate) async fn load_project(fs: &(impl ProjectFs + ?Sized)) -> Self {
        let config = Self::load_project_config(fs).await;
        Self::load(fs, config.as_ref()).await
    }

    pub(crate) async fn load_project_config(
        fs: &(impl ProjectFs + ?Sized),
    ) -> Option<ProjectConfig> {
        let path = Utf8Path::new("config.json");
        match fs.exists(path).await {
            Ok(true) => fs
                .read_to_string(path)
                .await
                .ok()
                .and_then(|source| salp_project_config::parse_project_config(&source).ok()),
            _ => None,
        }
    }

    /// Pack rules without filesystem exclusions.
    pub fn pack_sources(&self) -> &PackSources {
        &self.packs
    }

    /// Pack membership including the loaded `.gitignore` rules. Pack sources
    /// already exclude `node_modules`, so the dependency exception never applies.
    pub fn is_pack_source_path(&self, path: &Utf8Path) -> bool {
        self.packs.contains(path) && !self.gitignore.is_ignored(path)
    }

    /// Fingerprint of the `.gitignore` rules this policy was loaded with.
    pub fn rules_key(&self) -> &str {
        &self.gitignore.rules
    }

    /// Directory rules shared by pack, search, script and watch walks.
    pub fn prune_rules(&self) -> Vec<&'static str> {
        self.packs.prune_rules()
    }

    /// Whether this project-relative path is generated or ignored output.
    pub fn excludes(&self, path: &Utf8Path) -> bool {
        self.excludes_with(path, true)
    }

    fn excludes_with(&self, path: &Utf8Path, include_gitignore: bool) -> bool {
        if !self.packs.dash_output && (!include_gitignore || self.gitignore.matcher.is_none()) {
            return false;
        }
        let mut dependency = false;
        for part in path.components() {
            match part.as_str() {
                DASH_OUTPUT_ROOT_NAME if self.packs.dash_output => return true,
                "node_modules" => dependency = true,
                _ => {}
            }
        }
        include_gitignore && !dependency && self.gitignore.is_ignored(path)
    }
}

/// Project-root `.gitignore` patterns.
#[derive(Debug, Default, Clone)]
struct ProjectGitignore {
    matcher: Option<Gitignore>,
    /// Fingerprint of the rules read; empty without a `.gitignore`.
    rules: String,
}

impl ProjectGitignore {
    /// Load the project-root `.gitignore`, if present and well-formed.
    async fn load(fs: &(impl ProjectFs + ?Sized)) -> Self {
        // Avoid a content read when the optional ignore file is absent.
        let path = Utf8Path::new(".gitignore");
        if !fs.exists(path).await.unwrap_or(false) {
            return Self::default();
        }
        let Ok(contents) = fs.read_to_string(path).await else {
            return Self::default();
        };
        let mut builder = GitignoreBuilder::new("");
        for line in contents.lines() {
            let _ = builder.add_line(None, line);
        }
        Self {
            matcher: builder.build().ok(),
            rules: salp_cache::hash(contents.as_bytes()),
        }
    }

    /// Whether `.gitignore` excludes this project-relative path.
    fn is_ignored(&self, path: &Utf8Path) -> bool {
        let Some(matcher) = &self.matcher else {
            return false;
        };
        // The matcher asserts paths are under its root; physical identities
        // outside the project are never project-ignored.
        if salp_fs::has_root_or_prefix(path.as_std_path()) {
            return false;
        }
        matcher
            .matched_path_or_any_parents(path.as_std_path(), false)
            .is_ignore()
    }
}

/// Discover pack-relative file paths for a project.
///
/// Paths are canonical (forward slashes, no empty or `.` segments) and in
/// [`salp_fs::PathKey`] order, which for canonical paths is component order.
pub async fn discover_pack_files(
    fs: &(impl ProjectFs + ?Sized),
    config: &ProjectConfig,
) -> Result<Vec<Utf8PathBuf>, DiscoverError> {
    let excluded = SourceExclusions::new(fs, Some(config)).await;
    discover_pack_files_with_exclusions(fs, config, &excluded).await
}

/// Discover authored project files with the same exclusions as a pack build.
pub use discover_pack_files as discover_source_files;

/// `path` in canonical form; canonical paths are kept without copying.
fn canonical_path(path: Utf8PathBuf) -> Utf8PathBuf {
    match canonical_path_str(path.as_str()) {
        Cow::Borrowed(_) => path,
        Cow::Owned(canonical) => Utf8PathBuf::from(canonical),
    }
}

/// Reuse the exclusions loaded for the current build and its incremental updates.
pub async fn discover_pack_files_with_exclusions(
    fs: &(impl ProjectFs + ?Sized),
    config: &ProjectConfig,
    excluded: &SourceExclusions,
) -> Result<Vec<Utf8PathBuf>, DiscoverError> {
    let pruned = excluded.ignore().prune_rules();
    let mut exclusions = excluded
        .lexical
        .iter()
        .chain(&excluded.physical)
        .map(|path| path.as_str())
        .collect::<Vec<_>>();
    // Callers that write elsewhere, as a check that builds in memory does,
    // share the remembered walk.
    if packs_are_no_links(fs, config).await {
        exclusions.retain(|output| overlaps_pack(output, config));
    }
    let key = walk_key(config, excluded.ignore(), &pruned, &exclusions);
    remembered_walk(fs, "pack-files", &key, async {
        walk_source_files(fs, config, excluded, &pruned).await
    })
    .await
}

/// Whether every pack root is where its path says. Links inside one are no
/// concern here: a walk that finds any isn't remembered.
async fn packs_are_no_links(fs: &(impl ProjectFs + ?Sized), config: &ProjectConfig) -> bool {
    for root in config.packs.values() {
        let root = canonical_path_str(root.trim_end_matches('/'));
        let root = Utf8Path::new(root.as_ref());
        if !matches!(fs.canonicalize(root).await, Ok(physical) if physical == root) {
            return false;
        }
    }
    true
}

/// Whether the folder `output` is in a pack or holds one, in any case.
fn overlaps_pack(output: &str, config: &ProjectConfig) -> bool {
    let output = canonical_path_str(output).to_lowercase();
    config.packs.values().any(|root| {
        let root = canonical_path_str(root.trim_end_matches('/')).to_lowercase();
        // A pack at the project root holds everything.
        root.is_empty()
            || root == "."
            || salp_fs::is_within(&output, &root)
            || salp_fs::is_within(&root, &output)
    })
}

/// The pack files found, and the folders to look at to know they still are all;
/// see [`salp_fs::Walk::folders`].
#[derive(Default)]
struct PackWalk {
    files: Vec<Utf8PathBuf>,
    folders: Option<Vec<(Utf8PathBuf, u128)>>,
}

async fn walk_source_files(
    fs: &(impl ProjectFs + ?Sized),
    config: &ProjectConfig,
    excluded: &SourceExclusions,
    pruned: &[&str],
) -> Result<PackWalk, DiscoverError> {
    let excluded_ref = excluded;
    let pruned_ref = pruned;
    let per_pack = try_join_all(config.packs.values().map(|pack_path| async move {
        let root = Utf8Path::new(pack_path);
        if salp_fs::is_pruned_directory(root, pruned_ref) {
            return Ok::<_, DiscoverError>(PackWalk {
                files: Vec::new(),
                folders: Some(Vec::new()),
            });
        }
        if !fs.exists(root).await? {
            return Ok(PackWalk::default());
        }
        let walk = fs.walk_files_with_identity(root, pruned_ref).await?;
        let mut pack_files = Vec::new();
        for file in walk.files {
            if !has_ignored_component(&file.path) && !excluded_ref.contains_file(&file) {
                pack_files.push(canonical_path(file.path));
            }
        }
        Ok(PackWalk {
            files: pack_files,
            folders: walk.folders,
        })
    }))
    .await?;
    let total = per_pack.iter().map(|pack| pack.files.len()).sum();
    let mut files = Vec::with_capacity(total);
    let mut folders = Some(Vec::new());
    for pack in per_pack {
        files.extend(pack.files);
        folders = folders.zip(pack.folders).map(|(mut all, folders)| {
            all.extend(folders);
            all
        });
    }
    files.sort_by(|left, right| PathStr::new(left.as_str()).cmp(PathStr::new(right.as_str())));
    files.dedup();
    Ok(PackWalk { files, folders })
}

/// Drive two futures concurrently without adding a `futures-util` dependency to
/// `salp_workspace` (preserves `Cargo.lock` and works on both native and wasm).
struct Join2<A: std::future::Future, B: std::future::Future> {
    a: Option<std::pin::Pin<Box<A>>>,
    b: Option<std::pin::Pin<Box<B>>>,
    a_out: Option<A::Output>,
    b_out: Option<B::Output>,
}

impl<A: std::future::Future, B: std::future::Future> std::future::Future for Join2<A, B>
where
    A::Output: Unpin,
    B::Output: Unpin,
{
    type Output = (A::Output, B::Output);

    fn poll(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Self::Output> {
        let this = self.get_mut();
        if let Some(a) = this.a.as_mut() {
            if let std::task::Poll::Ready(out) = a.as_mut().poll(cx) {
                this.a = None;
                this.a_out = Some(out);
            }
        }
        if let Some(b) = this.b.as_mut() {
            if let std::task::Poll::Ready(out) = b.as_mut().poll(cx) {
                this.b = None;
                this.b_out = Some(out);
            }
        }
        if this.a.is_none() && this.b.is_none() {
            std::task::Poll::Ready((
                this.a_out.take().expect("a output"),
                this.b_out.take().expect("b output"),
            ))
        } else {
            std::task::Poll::Pending
        }
    }
}

fn join2<A: std::future::Future, B: std::future::Future>(a: A, b: B) -> Join2<A, B> {
    Join2 {
        a: Some(Box::pin(a)),
        b: Some(Box::pin(b)),
        a_out: None,
        b_out: None,
    }
}

enum TrySlot<F, T> {
    Pending(std::pin::Pin<Box<F>>),
    Ready(T),
}

/// Drive a small set of fallible futures concurrently; returns the first error
/// in completion order (not necessarily input order) and drops remaining futures.
struct TryJoinAll<F, T> {
    slots: Vec<TrySlot<F, T>>,
}

impl<F, T, E> std::future::Future for TryJoinAll<F, T>
where
    F: std::future::Future<Output = Result<T, E>>,
    T: Unpin,
{
    type Output = Result<Vec<T>, E>;

    fn poll(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Self::Output> {
        let this = self.get_mut();
        let mut all_ready = true;
        for slot in &mut this.slots {
            if let TrySlot::Pending(future) = slot {
                match future.as_mut().poll(cx) {
                    std::task::Poll::Ready(Ok(value)) => *slot = TrySlot::Ready(value),
                    std::task::Poll::Ready(Err(error)) => {
                        this.slots.clear();
                        return std::task::Poll::Ready(Err(error));
                    }
                    std::task::Poll::Pending => all_ready = false,
                }
            }
        }
        if !all_ready {
            return std::task::Poll::Pending;
        }
        let values = std::mem::take(&mut this.slots)
            .into_iter()
            .map(|slot| match slot {
                TrySlot::Ready(value) => value,
                TrySlot::Pending(_) => unreachable!("checked all ready"),
            })
            .collect();
        std::task::Poll::Ready(Ok(values))
    }
}

fn try_join_all<I, F, T, E>(futures: I) -> TryJoinAll<F, T>
where
    I: IntoIterator<Item = F>,
    F: std::future::Future<Output = Result<T, E>>,
{
    TryJoinAll {
        slots: futures
            .into_iter()
            .map(|future| TrySlot::Pending(Box::pin(future)))
            .collect(),
    }
}

/// A discovery's result with the folders it went through. Adding, removing or
/// renaming an entry changes its folder's modification time, so while every
/// folder matches and the walk used the same rules, the next discovery returns
/// the same files without listing a folder. Editing a file changes neither.
#[derive(serde::Serialize, serde::Deserialize)]
struct WalkRecord {
    key: String,
    folders: Vec<(String, u128)>,
    files: Vec<String>,
}

const WALK_RECORD_VERSION: u8 = 3;
/// Folders modified this close to a walk may change again within their
/// timestamp's granularity, so they aren't trusted until a later walk.
const RACY_MARGIN_NS: u128 = 2_000_000_000;

/// What decides a discovery's result besides the folders: pack roots, the
/// `.gitignore` rules the walk filters with, pruned names and exclusions. The
/// rules are those actually read, so an edit racing the read can't be
/// remembered under the new file's rules.
fn walk_key(
    config: &ProjectConfig,
    ignore: &ProjectIgnore,
    pruned: &[&str],
    exclusions: &[&str],
) -> String {
    let mut key = String::new();
    key.push_str(ignore.rules_key());
    key.push('\n');
    for (id, root) in &config.packs {
        key.push_str(id);
        key.push('=');
        key.push_str(root);
        key.push('\n');
    }
    key.push_str(&pruned.join(","));
    key.push('\n');
    key.push_str(&exclusions.join(","));
    key
}

/// The project cache of remembered walks.
pub(crate) const WALK_RECORDS: &str = "discovery";

fn walk_record_path(name: &str) -> Utf8PathBuf {
    Utf8Path::new(salp_cache::PROJECT_CACHE_ROOT)
        .join(WALK_RECORDS)
        .join(format!("{name}.json"))
}

/// `walk`'s files, or those of the last walk when nothing it depends on changed.
async fn remembered_walk(
    fs: &(impl ProjectFs + ?Sized),
    name: &str,
    key: &str,
    walk: impl std::future::Future<Output = Result<PackWalk, DiscoverError>>,
) -> Result<Vec<Utf8PathBuf>, DiscoverError> {
    let path = walk_record_path(name);
    let record = fs
        .read(&path)
        .await
        .ok()
        .and_then(|bytes| serde_json::from_slice::<(u8, WalkRecord)>(&bytes).ok())
        .filter(|(version, record)| *version == WALK_RECORD_VERSION && record.key == key)
        .map(|(_, record)| record);
    if let Some(record) = record {
        // One-shot build snapshots use the pack walk's strict order directly.
        // A damaged record must fall back to discovery, just like a stale one.
        if (name != "pack-files" || ordered_pack_paths(&record.files))
            && folders_unchanged(fs, &record).await
        {
            return Ok(record.files.into_iter().map(Utf8PathBuf::from).collect());
        }
    }
    let started = now_ns();
    let PackWalk { files, folders } = walk.await?;
    if let (Some(started), Some(folders)) = (started, folders) {
        let settled = folders
            .iter()
            .all(|(_, modified)| modified.saturating_add(RACY_MARGIN_NS) < started);
        if settled && folder_times_follow_entries(fs).await {
            let record = WalkRecord {
                key: key.to_owned(),
                folders: folders
                    .into_iter()
                    .map(|(path, modified)| (canonical_path(path).into_string(), modified))
                    .collect(),
                files: files.iter().map(|path| path.to_string()).collect(),
            };
            if let Ok(bytes) = serde_json::to_vec(&(WALK_RECORD_VERSION, record)) {
                let _ = fs.write(&path, &bytes).await;
            }
        }
    }
    Ok(files)
}

fn ordered_pack_paths(files: &[String]) -> bool {
    let mut previous = None;
    for file in files {
        if !matches!(canonical_path_str(file), Cow::Borrowed(_)) {
            return false;
        }
        let key = PathStr::new(file);
        if previous.is_some_and(|last| last >= key) {
            return false;
        }
        previous = Some(key);
    }
    true
}

/// Whether adding an entry to a folder changes the folder's modification time
/// where this project's files live, which a remembered walk relies on. FAT and
/// exFAT volumes, and some network mounts, don't. A folder in the cache gets
/// an entry and loses it again; one whose time stays put fails the probe, as
/// does one changed within the same timestamp tick, which a later walk retries.
pub async fn folder_times_follow_entries(fs: &(impl ProjectFs + ?Sized)) -> bool {
    let folder = walk_record_path("probe").with_extension("");
    let entry = folder.join(format!("entry-{}", std::process::id()));
    if fs.create_dir_all(&folder).await.is_err() {
        return false;
    }
    let modified = || async {
        fs.metadata(&folder)
            .await
            .ok()
            .and_then(|found| found.modified_ns)
    };
    let before = modified().await;
    let added = fs.write(&entry, b"").await.is_ok();
    let after = modified().await;
    let _ = fs.remove_file(&entry).await;
    added && before.is_some() && after.is_some() && before != after
}

async fn folders_unchanged(fs: &(impl ProjectFs + ?Sized), record: &WalkRecord) -> bool {
    let paths = record
        .folders
        .iter()
        .map(|(path, _)| Utf8PathBuf::from(path))
        .collect::<Vec<_>>();
    let Ok(found) = fs.metadata_batch(&paths).await else {
        return false;
    };
    found
        .iter()
        .zip(&record.folders)
        .all(|(found, (_, modified))| {
            found
                .as_ref()
                .is_some_and(|found| found.is_dir && found.modified_ns == Some(*modified))
        })
}

/// Wall-clock nanoseconds, where the host has a clock files are stamped by.
fn now_ns() -> Option<u128> {
    #[cfg(not(target_arch = "wasm32"))]
    return std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .map(|elapsed| elapsed.as_nanos());
    #[cfg(target_arch = "wasm32")]
    None
}

/// Recover the spelling used by a walk. Prefer an exact match at every
/// level so distinct output and source directories stay distinct.
async fn listed_root(fs: &(impl ProjectFs + ?Sized), root: &Utf8Path) -> Option<Utf8PathBuf> {
    let mut path = Utf8PathBuf::new();
    for part in root.iter() {
        let entries = fs.read_dir(&path).await.ok()?;
        let entry = &entries[salp_fs::listed_index(&entries, part)?];
        if !entry.is_dir {
            return None;
        }
        path = salp_fs::project_child(&path, &entry.name);
    }
    (path != root).then_some(path)
}

/// Shared authored-source exclusions for pack and script capture. Physical
/// identities also reject aliases into generated output without forbidding
/// linked dependency packages outside the project.
#[derive(Clone, Default)]
pub struct SourceExclusions {
    lexical: Vec<Utf8PathBuf>,
    physical: Vec<Utf8PathBuf>,
    ignore: ProjectIgnore,
}

fn output_roots(config: Option<&ProjectConfig>) -> Vec<Utf8PathBuf> {
    let mut roots: Vec<_> = SourceExclusions::DEFAULT_ROOTS
        .into_iter()
        .map(Utf8PathBuf::from)
        .collect();
    if let Some(config) = config {
        roots.extend(project_output_roots(config));
    }
    normalized_outputs(roots)
}

fn normalized_outputs(roots: Vec<Utf8PathBuf>) -> Vec<Utf8PathBuf> {
    let mut lexical = roots
        .into_iter()
        .filter_map(|root| {
            let root = Utf8PathBuf::from(normalize_pack_path(root.as_str()));
            if salp_fs::has_root_or_prefix(root.as_std_path())
                || root
                    .components()
                    .any(|part| matches!(part, camino::Utf8Component::ParentDir))
            {
                return None;
            }
            let root = salp_fs::normalize_lexical_path(&root);
            // Store slash-normalized roots once, including on Windows,
            // rather than normalizing each root for every source file.
            (!root.as_str().is_empty() && root != Utf8Path::new("."))
                .then(|| Utf8PathBuf::from(normalize_slashes(root.as_str())))
        })
        .collect::<Vec<_>>();
    lexical.sort();
    lexical.dedup();
    lexical
}

impl SourceExclusions {
    const DEFAULT_ROOTS: [&'static str; 2] = ["target", salp_fs::layout::INTERNAL_DIR];

    pub fn from_config(config: Option<&ProjectConfig>) -> Self {
        let ignore = ProjectIgnore::from_config(config);
        let lexical = match config {
            Some(_) => ignore.packs.outputs.clone(),
            None => output_roots(None),
        };
        Self {
            lexical,
            physical: Vec::new(),
            ignore,
        }
    }

    /// Config exclusions plus the project-root `.gitignore`.
    pub async fn new(fs: &(impl ProjectFs + ?Sized), config: Option<&ProjectConfig>) -> Self {
        Self::with_outputs(fs, config, Vec::new()).await
    }

    /// Include destinations selected for one build (for example a CLI override).
    pub async fn with_outputs(
        fs: &(impl ProjectFs + ?Sized),
        config: Option<&ProjectConfig>,
        outputs: Vec<Utf8PathBuf>,
    ) -> Self {
        let mut exclusions = Self::from_config(config);
        if !outputs.is_empty() {
            let native = fs.native_root().and_then(Utf8Path::from_path);
            exclusions
                .lexical
                .extend(outputs.into_iter().filter_map(|root| {
                    if root.is_absolute() {
                        Some(root.strip_prefix(native?).ok()?.to_owned())
                    } else {
                        Some(root)
                    }
                }));
            exclusions.lexical = normalized_outputs(exclusions.lexical);
            exclusions
                .ignore
                .packs
                .outputs
                .clone_from(&exclusions.lexical);
        }
        // Use per-root `canonicalize` (not `canonicalize_batch`) so plain
        // directories have their on-disk case normalized on case-insensitive
        // volumes, while still overlapping with `.gitignore` loading.
        let lexical = &exclusions.lexical;
        let (gitignore, physical) = join2(ProjectGitignore::load(fs), async move {
            let mut resolved = Vec::with_capacity(lexical.len());
            for root in lexical {
                if let Ok(path) = fs.resolve_target(root).await {
                    resolved.push(path);
                }
            }
            resolved
        })
        .await;
        exclusions.ignore.gitignore = gitignore;
        exclusions.physical = physical;
        exclusions
    }

    fn under_output<'a>(path: &Utf8Path, mut roots: impl Iterator<Item = &'a str>) -> bool {
        let normalized = if path.as_str().contains('\\') {
            Cow::Owned(normalize_slashes(path.as_str()))
        } else {
            Cow::Borrowed(path.as_str())
        };
        roots.any(|root| salp_fs::is_within(&normalized, root))
    }

    /// Synchronous saves use config rules alone. A loaded policy already
    /// has those output roots, but its .gitignore must not hide an open file.
    pub(crate) fn excludes_save(
        loaded: Option<&Self>,
        config: Option<&ProjectConfig>,
        path: &Utf8Path,
    ) -> bool {
        match (loaded, config) {
            (_, None) => Self::under_output(path, Self::DEFAULT_ROOTS.into_iter()),
            (Some(policy), Some(_)) => {
                policy.under_lexical_root(path) || policy.ignore.excludes_with(path, false)
            }
            (None, Some(_)) => Self::from_config(config).contains_path(path),
        }
    }

    fn under_lexical_root(&self, path: &Utf8Path) -> bool {
        Self::under_output(path, self.lexical.iter().map(|root| root.as_str()))
    }

    pub fn contains_path(&self, path: &Utf8Path) -> bool {
        self.under_lexical_root(path) || self.ignore.excludes(path)
    }

    /// Replacing this folder with a link can redirect an output root.
    pub(crate) fn has_output_under(&self, path: &Utf8Path) -> bool {
        self.lexical
            .iter()
            .chain(&self.physical)
            .any(|root| Self::alias_under(root, path, true))
    }

    /// Virtual walks can use a different spelling even when the host
    /// provides no volume rule. Only search needs these extra listings.
    pub(crate) async fn include_listed_outputs(&mut self, fs: &(impl ProjectFs + ?Sized)) {
        if fs.uses_native_names() || fs.case_insensitive().await.unwrap_or(false) {
            return;
        }
        let mut aliases = Vec::new();
        for root in &self.lexical {
            if fs.is_dir(root).await.unwrap_or(false) {
                if let Some(listed) = listed_root(fs, root).await {
                    aliases.push(listed);
                }
            }
        }
        self.lexical.extend(aliases);
    }

    /// The project-wide Dash rule still applies when a build selected
    /// another configuration for its output directories.
    pub(crate) fn include_project_ignore(&mut self, config: &ProjectConfig) {
        self.ignore.packs.dash_output |= config.has_dash_compiler();
    }

    /// The project-wide policy these exclusions extend.
    pub fn ignore(&self) -> &ProjectIgnore {
        &self.ignore
    }

    pub async fn contains(&self, fs: &(impl ProjectFs + ?Sized), path: &Utf8Path) -> bool {
        if self.contains_path(path) {
            return true;
        }
        fs.canonicalize(path)
            .await
            .ok()
            .is_some_and(|path| self.contains_physical(&path))
    }

    /// An unsaved document may not exist yet. Resolve the closest existing
    /// directory so an alias into a generated directory stays excluded.
    pub async fn contains_overlay(&self, fs: &(impl ProjectFs + ?Sized), path: &Utf8Path) -> bool {
        if self.contains_path(path) {
            return true;
        }
        let physical = fs.resolve_target(path).await.ok();
        self.contains_target(fs, path, physical.as_deref()).await
    }

    /// Whether an existing file reported by the watcher is excluded. Its path
    /// is already canonical, so it is only resolved if writes can go to a
    /// different file.
    pub async fn contains_watched(&self, fs: &(impl ProjectFs + ?Sized), path: &Utf8Path) -> bool {
        if fs.has_separate_targets() {
            return self.contains_overlay(fs, path).await;
        }
        self.contains_target(fs, path, Some(path)).await
    }

    async fn contains_target(
        &self,
        fs: &(impl ProjectFs + ?Sized),
        path: &Utf8Path,
        physical: Option<&Utf8Path>,
    ) -> bool {
        if physical.is_some_and(|path| self.contains_physical(path)) {
            return true;
        }
        // A missing suffix has no on-disk spelling. Only probe the volume
        // when a case difference could change the result.
        self.output_alias(path, physical, fs.uses_native_names())
            && fs.case_insensitive().await.unwrap_or(false)
    }

    /// Virtual walks can retain a caller's spelling even on a host that
    /// declares ASCII case-insensitive lookup.
    pub fn contains_search_file(
        &self,
        file: &WalkFile,
        insensitive: Option<&dyn ProjectFs>,
    ) -> bool {
        self.contains_file(file)
            || insensitive.is_some_and(|fs| {
                self.output_alias(&file.path, file.physical.as_deref(), fs.uses_native_names())
            })
    }

    fn alias_under(path: &Utf8Path, root: &Utf8Path, native: bool) -> bool {
        let mut parts = path.iter();
        root.iter().all(|part| {
            parts.next().is_some_and(|name| {
                name.eq_ignore_ascii_case(part)
                    || (native
                        && (!name.is_ascii() || !part.is_ascii())
                        && name.to_lowercase() == part.to_lowercase())
            })
        })
    }

    fn output_alias(&self, path: &Utf8Path, physical: Option<&Utf8Path>, native: bool) -> bool {
        self.lexical
            .iter()
            .any(|root| Self::alias_under(path, root, native))
            || physical.is_some_and(|path| {
                self.physical
                    .iter()
                    .chain(&self.lexical)
                    .any(|root| Self::alias_under(path, root, native))
            })
    }

    /// [`Self::contains`] for a file whose physical path its walk found.
    pub fn contains_file(&self, file: &WalkFile) -> bool {
        self.contains_path(&file.path)
            || (file.physical.as_ref()).is_some_and(|path| self.contains_physical(path))
    }

    /// [`Self::contains`] for each path, resolving the ones not excluded
    /// lexically in one batch.
    pub(crate) async fn contains_batch(
        &self,
        fs: &(impl ProjectFs + ?Sized),
        paths: &[Utf8PathBuf],
    ) -> Vec<bool> {
        let mut excluded = paths
            .iter()
            .map(|path| self.contains_path(path))
            .collect::<Vec<_>>();
        let unresolved = (0..paths.len())
            .filter(|&index| !excluded[index])
            .collect::<Vec<_>>();
        let unresolved_paths = selected_paths(paths, &unresolved);
        let physical = fs
            .canonicalize_batch(&unresolved_paths)
            .await
            .unwrap_or_default();
        for (&index, physical) in unresolved.iter().zip(physical) {
            excluded[index] = physical.is_some_and(|path| self.contains_physical(&path));
        }
        excluded
    }

    fn contains_physical(&self, path: &Utf8Path) -> bool {
        self.contains_path(path) || self.physical.iter().any(|root| path.starts_with(root))
    }
}

/// Batch indices are a sorted subset. The common all-files batch already
/// has the exact slice the host needs.
pub(crate) fn selected_paths<'a>(
    paths: &'a [Utf8PathBuf],
    indices: &[usize],
) -> Cow<'a, [Utf8PathBuf]> {
    if indices.len() == paths.len() {
        Cow::Borrowed(paths)
    } else {
        Cow::Owned(indices.iter().map(|&i| paths[i].clone()).collect())
    }
}

/// Enumerate searchable files, and where they physically are, without reading
/// contents.
pub async fn discover_search_files(fs: &(impl ProjectFs + ?Sized)) -> Result<Walk, FsError> {
    let ignore = ProjectIgnore::load_project(fs).await;
    discover_search_files_with_ignore(fs, &ignore).await
}

/// Search with the same ignore rules used to filter unsaved documents.
pub async fn discover_search_files_with_ignore(
    fs: &(impl ProjectFs + ?Sized),
    ignore: &ProjectIgnore,
) -> Result<Walk, FsError> {
    let mut walk = fs
        .walk_files_with_identity(Utf8Path::new(""), &ignore.prune_rules())
        .await?;
    let is_searched = |path: &Utf8Path| !has_ignored_component(path) && !ignore.excludes(path);
    walk.files.retain(|file| is_searched(&file.path));
    walk.links.retain(|link| is_searched(link));
    Ok(walk)
}

/// Whether a path belongs to authored project-wide search (including binary files).
pub fn is_search_source_path(path: &Utf8Path) -> bool {
    !has_ignored_component(path)
}

/// Pack assets that are never text.
const BINARY_ASSETS: [&str; 10] = [
    "png",
    "jpg",
    "jpeg",
    "tga",
    "webp",
    "ogg",
    "fsb",
    "wav",
    "mp3",
    "mcstructure",
];

/// Archives, world databases, programs and other media, never text either.
#[rustfmt::skip]
const BINARY_FILES: &[&str] = &[
    "mcaddon", "mcpack", "mcworld", "mctemplate", "brproject", "zip", "7z", "rar", "gz",
    "ldb", "wasm", "exe", "dll",
    "gif", "bmp", "ico", "psd", "aseprite", "mp4", "pdf", "ttf", "otf", "woff", "woff2",
];

/// Whether the name of a file says that it holds no text. Such files are often
/// most of a project's size, so a text search does not read them.
pub fn is_binary_path(path: &Utf8Path) -> bool {
    path.extension().is_some_and(|extension| {
        let mut known = BINARY_ASSETS.iter().chain(BINARY_FILES);
        known.any(|binary| extension.eq_ignore_ascii_case(binary))
    })
}

/// Fixed tool, VCS and OS-metadata names, independent of project config.
fn has_ignored_component(path: &Utf8Path) -> bool {
    ignored_source(path, false)
}

fn ignored_source(path: &Utf8Path, dash_output: bool) -> bool {
    salp_fs::is_pruned_directory(path, PROJECT_PRUNE_RULES)
        || path.components().any(|c| {
            let name = c.as_str();
            (dash_output && name == DASH_OUTPUT_ROOT_NAME) || is_os_metadata(name)
        })
}

/// Whether an operating system left a file or folder of this name behind:
/// never part of a project.
pub fn is_os_metadata(name: &str) -> bool {
    IGNORED_METADATA_NAMES.contains(&name) || name.starts_with("._")
}

/// Compile include/exclude globs for loader matching.
pub fn compile_globs(patterns: &[String]) -> Result<GlobSet, DiscoverError> {
    let mut builder = GlobSetBuilder::new();
    for pattern in patterns {
        let glob = Glob::new(pattern).map_err(|e| DiscoverError::Glob {
            pattern: pattern.clone(),
            message: e.to_string(),
        })?;
        builder.add(glob);
    }
    builder.build().map_err(|e| DiscoverError::Glob {
        pattern: "*".into(),
        message: e.to_string(),
    })
}

/// How project tooling treats a discovered pack file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkspacePathKind {
    /// JSON / Molang / lang / scripts — read full UTF-8 source for indexing.
    Text,
    /// Assets whose content requirements depend on the index.
    Asset,
    /// Irrelevant pack junk (caches, OS metadata leftovers, etc.).
    Skip,
}

/// The files that the project's extensions read, from their manifests; no
/// guest is loaded.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ExtensionFiles {
    /// File name endings of their languages, beyond the built-in and bundled ones.
    suffixes: Vec<String>,
    /// What their loaders read, the bundled ones included.
    pub loaders: ExtensionLoaders,
}

impl ExtensionFiles {
    pub async fn load(fs: &dyn ProjectFs) -> Self {
        ExtensionManifests::load(fs).await.files
    }

    /// From files already read, as `(path, text)`; only manifests count.
    pub fn from_manifests<'a>(files: impl IntoIterator<Item = (&'a str, &'a str)>) -> Self {
        use salp_project_config::extension::{manifest_id, ExtensionManifest};

        let manifests = files.into_iter().filter_map(|(path, source)| {
            let id = manifest_id(path)?;
            ExtensionManifest::parse(source, id).ok()
        });
        Self::of(manifests.collect::<Vec<_>>().iter())
    }

    fn of<'a>(
        manifests: impl Iterator<Item = &'a salp_project_config::extension::ExtensionManifest>,
    ) -> Self {
        let mut loaders = ExtensionLoaders::default();
        for manifest in salp_bundled_extensions::manifests() {
            loaders.add(manifest);
        }
        let mut suffixes: Vec<String> = manifests
            .inspect(|manifest| loaders.add(manifest))
            .flat_map(|manifest| &manifest.contributes.languages)
            .filter(|language| language.path.is_some())
            .flat_map(|language| &language.extensions)
            .map(|suffix| suffix.to_ascii_lowercase())
            .collect();
        suffixes.sort_unstable();
        suffixes.dedup();
        Self { suffixes, loaders }
    }

    pub fn matches(&self, path: &str) -> bool {
        self.suffixes.iter().any(|suffix| {
            path.len() >= suffix.len()
                && path.is_char_boundary(path.len() - suffix.len())
                && path[path.len() - suffix.len()..].eq_ignore_ascii_case(suffix)
        })
    }
}

/// The loaders `config.json` names, to find files that only the project's own
/// loaders read.
#[derive(Debug, Clone, Default)]
pub struct ProjectLoaders {
    loaders: Vec<ProjectLoader>,
    config: Vec<LoaderConfig>,
}

/// Equal ones read the same files.
impl PartialEq for ProjectLoaders {
    fn eq(&self, other: &Self) -> bool {
        self.config == other.config
    }
}

#[derive(Debug, Clone)]
struct ProjectLoader {
    /// Neither built in nor bundled.
    own: bool,
    include: GlobSet,
    exclude: GlobSet,
}

impl ProjectLoaders {
    /// A loader whose globs are invalid stops the build and matches nothing.
    pub fn new(config: &ProjectConfig, extensions: &ExtensionFiles) -> Self {
        let own = |name: &str| {
            salp_project_config::builtins::BuiltinLoader::from_name(name).is_none()
                && !salp_bundled_extensions::is_loader(name)
        };
        let loaders = config.loaders(&extensions.loaders);
        if !loaders.iter().any(|loader| own(&loader.name)) {
            return Self::default();
        }
        Self {
            loaders: loaders
                .iter()
                .filter_map(|loader| {
                    Some(ProjectLoader {
                        own: own(&loader.name),
                        include: compile_globs(&loader.include).ok()?,
                        exclude: compile_globs(loader.exclude.as_deref().unwrap_or_default())
                            .ok()?,
                    })
                })
                .collect(),
            config: loaders,
        }
    }

    /// Project languages take precedence. A custom loader can also consume
    /// a file with no registered language.
    pub fn classify(&self, path: &Utf8Path, languages: &ExtensionFiles) -> WorkspacePathKind {
        if languages.matches(path.as_str()) {
            return WorkspacePathKind::Text;
        }
        match classify_workspace_path(path) {
            WorkspacePathKind::Skip if self.matches(path) => WorkspacePathKind::Text,
            kind => kind,
        }
    }

    /// Whether what `path` defines is known only after a build, because one
    /// of the project's own loaders reads a file type Salp does not know.
    pub fn reads(&self, path: &Utf8Path) -> bool {
        !self.loaders.is_empty()
            && classify_workspace_path(path) == WorkspacePathKind::Skip
            && self.matches(path)
    }

    fn matches(&self, path: &Utf8Path) -> bool {
        // Builds use the first loader that matches.
        self.loaders
            .iter()
            .find(|loader| loader.include.is_match(path) && !loader.exclude.is_match(path))
            .is_some_and(|loader| loader.own)
    }
}

/// The manifest texts and contributions from one workspace observation.
#[derive(Debug)]
pub struct ExtensionManifests {
    pub entries: Vec<CapturedExtensionManifest>,
    pub files: ExtensionFiles,
    /// Whether the extension folder could be listed; if not, `entries` is empty.
    listed: bool,
}

#[derive(Debug)]
pub struct CapturedExtensionManifest {
    pub path: Utf8PathBuf,
    pub source: Result<salp_revision::Revision, salp_fs::FsError>,
    /// What [`ExtensionManifest::parse_project`] made of `source`.
    ///
    /// [`ExtensionManifest::parse_project`]: salp_project_config::extension::ExtensionManifest::parse_project
    pub manifest: Result<Option<salp_project_config::extension::ExtensionManifest>, String>,
}

impl CapturedExtensionManifest {
    /// The languages of a valid manifest, each with the path of its guest.
    pub fn languages(
        &self,
    ) -> Vec<(
        &salp_project_config::extension::LanguageContribution,
        Utf8PathBuf,
    )> {
        let root = self.path.parent().expect("manifest directory");
        let manifest = self.manifest.iter().flatten();
        manifest
            .flat_map(|manifest| &manifest.contributes.languages)
            .filter_map(|language| {
                let guest = language.path.as_deref()?.trim_start_matches("./");
                let path = salp_fs::project_child(root, guest);
                Some((language, path))
            })
            .collect()
    }
}

impl ExtensionManifests {
    /// The sorted ids of every installed extension, the bundled ones and those
    /// with an invalid manifest included. `None` when they could not be listed.
    pub fn installed(&self) -> Option<Vec<String>> {
        use salp_project_config::extension::manifest_id;

        let project = self.entries.iter().filter_map(|entry| {
            let id = manifest_id(entry.path.as_str())?;
            Some(id.to_owned())
        });
        let mut ids: Vec<String> = salp_bundled_extensions::extension_ids()
            .map(str::to_owned)
            .chain(project)
            .collect();
        ids.sort_unstable();
        ids.dedup();
        self.listed.then_some(ids)
    }

    /// The check rules in every valid manifest of the project, sorted by their
    /// ids such as `todo/no-todo`, with their descriptions. Bundled extensions
    /// have none.
    pub fn rules(&self) -> Vec<(String, Option<String>)> {
        let manifests = self
            .entries
            .iter()
            .flat_map(|it| it.manifest.iter().flatten());
        let mut rules: Vec<_> = manifests
            .flat_map(|manifest| {
                let rules = manifest.contributes.rules.iter();
                rules.map(|rule| {
                    let id = format!("{}/{}", manifest.id, rule.name);
                    (id, rule.description.clone())
                })
            })
            .collect();
        rules.sort_unstable();
        rules.dedup_by(|a, b| a.0 == b.0);
        rules
    }

    /// Identifies the project's manifests and their text, for cache keys.
    /// Empty without any. The guests they name are not part of it.
    pub fn fingerprint(&self) -> String {
        if !self.listed {
            return "<err>".into();
        }
        let mut parts: Vec<(&str, &str)> = self
            .entries
            .iter()
            .map(|entry| {
                let body = match &entry.source {
                    Ok(text) => text.as_ref(),
                    Err(_) => "<err>",
                };
                (entry.path.as_str(), body)
            })
            .collect();
        parts.sort_unstable();
        let mut out = String::new();
        for (path, body) in parts {
            out.push_str(path);
            out.push('\0');
            out.push_str(body);
            out.push('\0');
        }
        out
    }

    pub async fn load(fs: &dyn ProjectFs) -> Self {
        Self::capture(fs, None).await
    }

    /// Read through the source owner when building a workspace snapshot.
    pub async fn capture(fs: &dyn ProjectFs, sources: Option<&crate::WorkspaceSources>) -> Self {
        use crate::SourceContent;
        use salp_project_config::extension::{project_manifests, ExtensionManifest};

        use futures_util::{stream, StreamExt};
        let manifests = project_manifests(fs).await;
        let listed = manifests.is_ok();
        let entries: Vec<_> = stream::iter(manifests.unwrap_or_default())
            .map(|(_, path)| async move {
                let source = match sources {
                    Some(sources) => sources.read_shared(fs, &path).await,
                    None => fs.read(&path).await.map(SourceContent::from),
                }
                .and_then(|source| match source {
                    SourceContent::Text(text) => Ok(text),
                    SourceContent::Binary(bytes) => std::str::from_utf8(&bytes)
                        .map(salp_revision::Revision::from)
                        .map_err(|source| salp_fs::FsError::InvalidUtf8 {
                            path: path.clone(),
                            source,
                        }),
                });
                // Deleted since it was listed.
                if matches!(source, Err(salp_fs::FsError::NotFound { .. })) {
                    return None;
                }
                let manifest = source
                    .as_deref()
                    .map_err(|error| error.to_string())
                    .and_then(|source| ExtensionManifest::parse_project(&path, source));
                Some(CapturedExtensionManifest {
                    path,
                    source,
                    manifest,
                })
            })
            .buffered(8)
            .filter_map(std::future::ready)
            .collect()
            .await;
        Self {
            files: ExtensionFiles::of(
                entries
                    .iter()
                    .flat_map(|entry| entry.manifest.iter().flatten()),
            ),
            entries,
            listed,
        }
    }
}

/// Built-in and bundled file types. Use [`ProjectLoaders::classify`] for a project.
pub fn classify_workspace_path(path: &Utf8Path) -> WorkspacePathKind {
    let Some(extension) = path.extension() else {
        return WorkspacePathKind::Skip;
    };
    if salp_bundled_extensions::is_language_path(path.as_str()) {
        return WorkspacePathKind::Text;
    }
    let lower;
    let extension = if extension.bytes().any(|byte| byte.is_ascii_uppercase()) {
        lower = extension.to_ascii_lowercase();
        lower.as_str()
    } else {
        extension
    };
    match extension {
        // Parsed / referenced by the Bedrock project index and LSP features.
        "json" | "jsonc" | "material" | "lang" | "molang" | "mcfunction" | "js" | "ts" | "mjs"
        | "cjs" | "mts" | "cts" | "jsx" | "tsx" => WorkspacePathKind::Text,
        // Path-only entries for dynamic schema enums (textures, sounds, …).
        extension if BINARY_ASSETS.contains(&extension) => WorkspacePathKind::Asset,
        // Blockbench projects may define geometry and animations, which
        // reference checks take into account by path alone.
        "bbmodel" => WorkspacePathKind::Asset,
        _ => WorkspacePathKind::Skip,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use salp_fs::MemFs;
    use salp_project_config::parse_project_config;

    #[tokio::test]
    async fn malformed_pack_walk_order_requires_rediscovery() {
        let config = parse_project_config(r#"{"name":"t","packs":{"behaviorPack":"BP"}}"#).unwrap();
        let fs = MemFs::with_files([("BP/current.json", "{}")]);
        let ignore = ProjectIgnore::from_config(Some(&config));
        let key = walk_key(&config, &ignore, &ignore.prune_rules(), &[]);
        for files in [
            vec!["BP/z.json".into(), "BP/a.json".into()],
            vec!["BP/a.json".into(), "BP/a.json".into()],
            vec!["BP/./a.json".into()],
        ] {
            let record = WalkRecord {
                key: key.clone(),
                folders: Vec::new(),
                files,
            };
            let bytes = serde_json::to_vec(&(WALK_RECORD_VERSION, record)).unwrap();
            fs.write(&walk_record_path("pack-files"), &bytes)
                .await
                .unwrap();
            assert_eq!(
                discover_pack_files(&fs, &config).await.unwrap(),
                ["BP/current.json"]
            );
        }
    }

    #[test]
    fn only_unknown_file_types_of_own_loaders_need_a_build() {
        let config = |loaders: &str| {
            let source = format!(
                r#"{{"name":"t","packs":{{"behaviorPack":"BP"}},"salp":{{"build":{{"loaders":[{loaders}]}}}}}}"#
            );
            ProjectLoaders::new(
                &parse_project_config(&source).unwrap(),
                &ExtensionFiles::default(),
            )
        };
        const GEM: &str = r#"{"name":"gem","include":["BP/**"],"exclude":["BP/old/**"]}"#;
        let loaders = config(GEM);
        assert!(loaders.reads("BP/items/ruby.gem".into()));
        for path in [
            "BP/old/ruby.gem",
            "RP/ruby.gem",
            "BP/items/ruby.json",
            "BP/items/ruby.yaml",
            "BP/items/ruby.png",
        ] {
            assert!(!loaders.reads(path.into()), "{path}");
        }
        let first = format!(r#"{{"name":"bytes","include":["**/*.gem"]}},{GEM}"#);
        assert!(!config(&first).reads("BP/items/ruby.gem".into()));
        let bundled = r#"{"name":"yaml","include":["BP/**"]}"#;
        assert!(!config(bundled).reads("BP/items/ruby.gem".into()));
    }

    #[tokio::test]
    async fn discovers_pack_files() {
        let fs = MemFs::with_files([
            ("BP/entities/foo.json", b"{}".as_slice()),
            ("BP/salp/cache/x", b"source".as_slice()),
            ("BP/.DS_Store", b"metadata".as_slice()),
            ("BP/entities/._foo.json", b"metadata".as_slice()),
            ("RP/textures/Thumbs.db", b"metadata".as_slice()),
            ("RP/textures/a.png", b"xx".as_slice()),
        ]);
        let config = parse_project_config(
            r#"{
            "name": "t",
            "packs": { "behaviorPack": "BP", "resourcePack": "RP" },
            "salp": {}
        }"#,
        )
        .unwrap();
        let files = discover_pack_files(&fs, &config).await.unwrap();
        assert_eq!(
            files,
            vec![
                Utf8PathBuf::from("BP/entities/foo.json"),
                Utf8PathBuf::from("BP/salp/cache/x"),
                Utf8PathBuf::from("RP/textures/a.png"),
            ]
        );
    }

    async fn search_paths(fs: &MemFs) -> Vec<Utf8PathBuf> {
        let walk = discover_search_files(fs).await.unwrap();
        walk.files.into_iter().map(|file| file.path).collect()
    }

    #[tokio::test]
    async fn only_project_root_salp_and_target_are_reserved() {
        let fs = MemFs::with_files([
            ("entities/foo.json", b"{}".as_slice()),
            ("BP/structures/salp/tower.mcstructure", b"binary".as_slice()),
            ("BP/target/a.json", b"{}".as_slice()),
            ("BP/salp/.git/config", b"no".as_slice()),
            ("BP/target/node_modules/library/a.json", b"no".as_slice()),
            (".git/config", b"no".as_slice()),
            ("node_modules/library/a.json", b"no".as_slice()),
            ("target/a.json", b"no".as_slice()),
            ("salp/a.json", b"no".as_slice()),
            ("salp/.local/cache/build/release.json", b"{}".as_slice()),
            ("salp/.local/trash/1/payload.json", b"{}".as_slice()),
        ]);
        let config = parse_project_config(r#"{"name":"t","packs":{"behaviorPack":"."}}"#).unwrap();
        let expected = [
            "BP/structures/salp/tower.mcstructure",
            "BP/target/a.json",
            "entities/foo.json",
        ]
        .map(Utf8PathBuf::from);
        assert_eq!(discover_source_files(&fs, &config).await.unwrap(), expected);
        assert_eq!(discover_pack_files(&fs, &config).await.unwrap(), expected);
        assert_eq!(search_paths(&fs).await, expected);
    }

    #[tokio::test]
    async fn skips_bridge_builds_for_dash_projects_without_gitignore() {
        let fs = MemFs::with_files([
            (
                "config.json",
                br#"{"name":"t","packs":{"behaviorPack":"BP","resourcePack":"RP"},"compiler":{"plugins":[]}}"#
                    .as_slice(),
            ),
            ("BP/entities/source.json", b"{}".as_slice()),
            ("BP/builds/dist/entities/generated.json", b"generated".as_slice()),
            ("builds/dist/BP/entities/generated.json", b"generated".as_slice()),
            ("RP/textures/source.png", b"source".as_slice()),
        ]);
        let config = parse_project_config(
            r#"{
            "name": "t",
            "packs": { "behaviorPack": "BP", "resourcePack": "RP" },
            "compiler": { "plugins": [] },
            "salp": {}
        }"#,
        )
        .unwrap();
        assert!(config.has_dash_compiler());
        let files = discover_pack_files(&fs, &config).await.unwrap();
        assert_eq!(
            files,
            vec![
                Utf8PathBuf::from("BP/entities/source.json"),
                Utf8PathBuf::from("RP/textures/source.png"),
            ]
        );
        let search = search_paths(&fs).await;
        assert_eq!(
            search,
            vec![
                Utf8PathBuf::from("BP/entities/source.json"),
                Utf8PathBuf::from("RP/textures/source.png"),
                Utf8PathBuf::from("config.json"),
            ]
        );
    }

    #[tokio::test]
    async fn keeps_builds_for_non_dash_projects() {
        let fs = MemFs::with_files([
            ("BP/entities/source.json", b"{}".as_slice()),
            ("BP/builds/keep.json", b"{}".as_slice()),
            ("RP/textures/source.png", b"source".as_slice()),
        ]);
        let config = parse_project_config(
            r#"{
            "name": "t",
            "packs": { "behaviorPack": "BP", "resourcePack": "RP" },
            "salp": {}
        }"#,
        )
        .unwrap();
        let files = discover_pack_files(&fs, &config).await.unwrap();
        assert_eq!(
            files,
            vec![
                Utf8PathBuf::from("BP/builds/keep.json"),
                Utf8PathBuf::from("BP/entities/source.json"),
                Utf8PathBuf::from("RP/textures/source.png"),
            ]
        );
    }

    #[tokio::test]
    async fn respects_root_gitignore_patterns() {
        let fs = MemFs::with_files([
            (".gitignore", b"scratch/\n*.tmp\n".as_slice()),
            ("BP/entities/keep.json", b"{}".as_slice()),
            ("BP/entities/drop.tmp", b"tmp".as_slice()),
            ("BP/scratch/secret.json", b"no".as_slice()),
            ("RP/textures/keep.png", b"xx".as_slice()),
        ]);
        let config = parse_project_config(
            r#"{
            "name": "t",
            "packs": { "behaviorPack": "BP", "resourcePack": "RP" },
            "salp": {}
        }"#,
        )
        .unwrap();
        let files = discover_pack_files(&fs, &config).await.unwrap();
        assert_eq!(
            files,
            vec![
                Utf8PathBuf::from("BP/entities/keep.json"),
                Utf8PathBuf::from("RP/textures/keep.png"),
            ]
        );
    }

    #[tokio::test]
    async fn source_exclusions_cover_dash_builds_and_gitignore() {
        let fs = MemFs::with_files([(".gitignore", b"node_modules\nout/\n".as_slice())]);
        let config = parse_project_config(
            r#"{"name":"t","packs":{"behaviorPack":"BP"},"compiler":{"plugins":[]}}"#,
        )
        .unwrap();
        let excluded = SourceExclusions::new(&fs, Some(&config)).await;
        assert!(excluded.contains_path(Utf8Path::new("builds/dist/demo BP/entities/a.json")));
        assert!(excluded.contains_path(Utf8Path::new("out/a.json")));
        assert!(!excluded.contains_path(Utf8Path::new("BP/entities/a.json")));
        assert!(!excluded.contains_path(Utf8Path::new("node_modules/pkg/index.d.ts")));
        assert!(!excluded.contains_path(Utf8Path::new("/outside/out/a.json")));
        // Synchronous config-only exclusions still drop Dash output.
        assert!(SourceExclusions::from_config(Some(&config))
            .contains_path(Utf8Path::new("builds/dev/BP/a.json")));
    }

    #[test]
    fn source_exclusion_roots_are_normalized_and_match_component_boundaries() {
        let config = parse_project_config(r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{"profiles":{"release":{"target":"./BP\\out/./"}}}}"#).unwrap();
        let excluded = SourceExclusions::from_config(Some(&config));
        for path in [
            "BP/out",
            "BP/out/a.json",
            r"BP\out\a.json",
            "target/a.json",
            "salp/.local/cache/a.json",
        ] {
            assert!(excluded.contains_path(Utf8Path::new(path)), "{path}");
        }
        for path in [
            "BP/output/a.json",
            "BP/outside",
            "targets/a.json",
            "salp/cache/a.json",
            "salp/extensions/a.json",
            "BP/authored.json",
        ] {
            assert!(!excluded.contains_path(Utf8Path::new(path)), "{path}");
        }
    }

    #[tokio::test]
    async fn excludes_configured_outputs_inside_pack_roots() {
        let fs = MemFs::with_files([
            ("BP/entities/source.json", b"{}".as_slice()),
            ("BP/generated/source.json", b"generated".as_slice()),
            ("BP/release/generated.json", b"generated".as_slice()),
            ("RP/textures/source.png", b"source".as_slice()),
            ("RP/generated/texture.png", b"generated".as_slice()),
        ]);
        let config = parse_project_config(
            r#"{
            "name": "t",
            "packs": { "behaviorPack": "BP", "resourcePack": "RP" },
            "salp": {
                "profiles": {
                    "development": { "target": { "behaviorPack": "BP/generated", "resourcePack": "RP/generated" } },
                    "release": { "target": { "behaviorPack": "BP/release", "resourcePack": "RP/release" } }
                }
            }
        }"#,
        )
        .unwrap();
        let files = discover_source_files(&fs, &config).await.unwrap();
        assert_eq!(discover_pack_files(&fs, &config).await.unwrap(), files);
        assert!(!PackSources::new(&config).contains(Utf8Path::new("BP/generated/source.json")));
        assert_eq!(
            files,
            vec![
                Utf8PathBuf::from("BP/entities/source.json"),
                Utf8PathBuf::from("RP/textures/source.png"),
            ]
        );
    }

    #[cfg(feature = "native")]
    #[tokio::test]
    async fn discovered_pack_files_are_canonical_and_in_path_key_order() {
        use salp_fs::NativeFs;

        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let project = std::env::temp_dir().join(format!(
            "salp-discover-order-{}-{stamp}",
            std::process::id()
        ));
        for file in [
            "BP/nested/a/b.json",
            "BP/nested/a-b.json",
            "BP/nested/a.json",
        ] {
            let path = project.join(file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, b"{}").unwrap();
        }
        let native = NativeFs::new(&project);
        // Roots keep spellings that config normalization does not touch.
        let config = parse_project_config(
            r#"{"name":"t","packs":{"behaviorPack":"BP//nested/","alias":"BP/./nested"}}"#,
        )
        .unwrap();
        let files = discover_pack_files(&native, &config).await.unwrap();
        std::fs::remove_dir_all(&project).unwrap();
        // `/` ranks below every other byte, as component order requires.
        assert_eq!(
            files,
            [
                "BP/nested/a/b.json",
                "BP/nested/a-b.json",
                "BP/nested/a.json"
            ]
            .map(Utf8PathBuf::from)
        );
    }

    #[cfg(all(unix, feature = "native"))]
    #[tokio::test]
    async fn native_source_discovery_preserves_physical_exclusions_and_refreshes_links() {
        use salp_fs::NativeFs;
        use std::{fs, os::unix::fs::symlink};

        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temporary =
            std::env::temp_dir().join(format!("salp-discover-{}-{stamp}", std::process::id()));
        let project = temporary.join("project");
        let outside = temporary.join("outside");
        for dir in [
            "BP/authored",
            "target/release/BP",
            "generated",
            "ignored",
            "BP/target",
            "BP/builds",
        ] {
            fs::create_dir_all(project.join(dir)).unwrap();
            fs::write(project.join(dir).join("a.json"), b"{}").unwrap();
        }
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("external.json"), b"{}").unwrap();
        fs::write(project.join(".gitignore"), "ignored/\n").unwrap();
        symlink(project.join("target"), project.join("BP/compiled")).unwrap();
        symlink(project.join("generated"), project.join("output")).unwrap();
        symlink(project.join("generated"), project.join("BP/output-dir")).unwrap();
        symlink(
            project.join("generated/a.json"),
            project.join("BP/output-file.json"),
        )
        .unwrap();
        symlink(
            project.join("ignored/a.json"),
            project.join("BP/ignored-file.json"),
        )
        .unwrap();
        symlink(project.join("BP/authored"), project.join("BP/alias")).unwrap();
        symlink(
            project.join("BP/authored"),
            project.join("BP/authored/cycle"),
        )
        .unwrap();
        symlink(project.join("missing"), project.join("BP/broken")).unwrap();
        symlink(&outside, project.join("BP/external")).unwrap();
        symlink(
            outside.join("external.json"),
            project.join("BP/external-file.json"),
        )
        .unwrap();
        // The project root itself can also be a symlink.
        let root = temporary.join("linked-project");
        symlink(&project, &root).unwrap();
        let native = NativeFs::new(&root);
        let config = parse_project_config(r#"{"name":"t","packs":{"behaviorPack":"BP","duplicate":"BP","missing":"missing"},"compiler":{"plugins":[]},"salp":{"profiles":{"release":{"target":"output"}}}}"#).unwrap();
        let expected = [
            "BP/alias/a.json",
            "BP/authored/a.json",
            "BP/external/external.json",
            "BP/external-file.json",
            "BP/target/a.json",
        ]
        .map(Utf8PathBuf::from);
        let files = discover_source_files(&native, &config).await.unwrap();
        assert_eq!(files, expected);
        assert_eq!(
            discover_pack_files(&native, &config).await.unwrap(),
            expected
        );
        let excluded = SourceExclusions::new(&native, Some(&config)).await;
        // What a walk found out about its files answers as resolving each does.
        for file in discover_search_files(&native).await.unwrap().files {
            let resolved = excluded.contains(&native, &file.path).await;
            assert_eq!(excluded.contains_file(&file), resolved, "{file:?}");
        }

        fs::remove_file(project.join("BP/output-file.json")).unwrap();
        symlink(
            project.join("BP/authored/a.json"),
            project.join("BP/output-file.json"),
        )
        .unwrap();
        fs::remove_file(project.join("BP/output-dir")).unwrap();
        symlink(project.join("BP/authored"), project.join("BP/output-dir")).unwrap();
        let files = discover_source_files(&native, &config).await.unwrap();
        assert!(files.contains(&"BP/output-file.json".into()));
        assert!(files.contains(&"BP/output-dir/a.json".into()));
        fs::remove_dir_all(temporary).unwrap();
    }

    #[cfg(feature = "native")]
    #[tokio::test]
    async fn native_source_exclusions_match_case_variant_target_directory() {
        use salp_fs::NativeFs;
        use std::fs;
        use std::time::{SystemTime, UNIX_EPOCH};

        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root =
            std::env::temp_dir().join(format!("salp-discover-case-{}-{stamp}", std::process::id()));
        fs::create_dir_all(root.join("BP/bp_out")).unwrap();
        fs::write(root.join("BP/authored.json"), b"{}").unwrap();
        fs::write(root.join("BP/bp_out/generated.json"), b"{}").unwrap();

        let native = NativeFs::new(&root);
        if native.case_insensitive().await.unwrap() {
            // Config names `BP/BP_Out`, while the directory on disk is `BP/bp_out`.
            let config = parse_project_config(
                r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{"profiles":{"release":{"target":"BP/BP_Out"}}}}"#,
            )
            .unwrap();
            let files = discover_source_files(&native, &config).await.unwrap();
            assert_eq!(files, vec![Utf8PathBuf::from("BP/authored.json")]);
        }

        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn discover_handles_multiple_missing_duplicate_and_failing_packs() {
        let fs = MemFs::with_files([
            ("RP/textures/z.png", b"".as_slice()),
            ("BP/entities/a.json", b"{}".as_slice()),
            ("BP/entities/b.json", b"{}".as_slice()),
        ]);
        let config = parse_project_config(
            r#"{"name":"t","packs":{"resourcePack":"RP","behaviorPack":"BP","dup":"BP","missing":"WT"}}"#,
        )
        .unwrap();
        let expected = vec![
            Utf8PathBuf::from("BP/entities/a.json"),
            Utf8PathBuf::from("BP/entities/b.json"),
            Utf8PathBuf::from("RP/textures/z.png"),
        ];
        assert_eq!(discover_pack_files(&fs, &config).await.unwrap(), expected);
        assert_eq!(discover_source_files(&fs, &config).await.unwrap(), expected);

        struct FailingPackFs(MemFs);
        impl ProjectFs for FailingPackFs {
            fn read<'a>(&'a self, path: &'a Utf8Path) -> salp_fs::FsFuture<'a, Vec<u8>> {
                self.0.read(path)
            }
            fn write<'a>(
                &'a self,
                path: &'a Utf8Path,
                bytes: &'a [u8],
            ) -> salp_fs::FsFuture<'a, ()> {
                self.0.write(path, bytes)
            }
            fn remove_file<'a>(&'a self, path: &'a Utf8Path) -> salp_fs::FsFuture<'a, ()> {
                self.0.remove_file(path)
            }
            fn create_dir_all<'a>(&'a self, path: &'a Utf8Path) -> salp_fs::FsFuture<'a, ()> {
                self.0.create_dir_all(path)
            }
            fn remove_dir_all<'a>(&'a self, path: &'a Utf8Path) -> salp_fs::FsFuture<'a, ()> {
                self.0.remove_dir_all(path)
            }
            fn is_dir<'a>(&'a self, path: &'a Utf8Path) -> salp_fs::FsFuture<'a, bool> {
                self.0.is_dir(path)
            }
            fn read_dir<'a>(
                &'a self,
                path: &'a Utf8Path,
            ) -> salp_fs::FsFuture<'a, Vec<salp_fs::DirEntry>> {
                self.0.read_dir(path)
            }

            fn exists<'a>(&'a self, path: &'a Utf8Path) -> salp_fs::FsFuture<'a, bool> {
                if path == "RP" {
                    Box::pin(async move {
                        Err(salp_fs::FsError::PermissionDenied {
                            path: path.to_owned(),
                            message: "denied".into(),
                        })
                    })
                } else {
                    self.0.exists(path)
                }
            }
        }
        let failing = FailingPackFs(fs);
        assert!(discover_pack_files(&failing, &config).await.is_err());
        assert!(discover_source_files(&failing, &config).await.is_err());
    }

    /// Native filesystem that counts folder listings.
    struct Listings {
        inner: salp_fs::NativeFs,
        count: std::sync::atomic::AtomicUsize,
    }

    impl ProjectFs for Listings {
        salp_fs::delegate_project_fs!(inner; read, write, metadata, remove_file, create_dir_all, remove_dir_all, exists, is_dir);

        fn read_dir<'a>(
            &'a self,
            path: &'a Utf8Path,
        ) -> salp_fs::FsFuture<'a, Vec<salp_fs::DirEntry>> {
            self.count
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            self.inner.read_dir(path)
        }

        /// The walk lists each of its folders once.
        fn walk_files_with_identity<'a>(
            &'a self,
            root: &'a Utf8Path,
            ignored: &'a [&'a str],
        ) -> salp_fs::FsFuture<'a, salp_fs::Walk> {
            Box::pin(async move {
                let walk = self.inner.walk_files_with_identity(root, ignored).await?;
                let folders = walk.folders.as_ref().map_or(0, Vec::len);
                self.count
                    .fetch_add(folders, std::sync::atomic::Ordering::Relaxed);
                Ok(walk)
            })
        }
    }

    // On coarse clocks the probe folder and its first entry can get the
    // same timestamp. Start it a tick behind before expecting a record.
    fn age_probe(project: &std::path::Path) {
        let probe = project.join(walk_record_path("probe").with_extension("").as_str());
        std::fs::create_dir_all(&probe).unwrap();
        age(&probe);
    }

    fn age(path: &std::path::Path) {
        let old = std::time::SystemTime::now() - std::time::Duration::from_secs(60);
        if path.is_symlink() {
            return;
        }
        if path.is_dir() {
            for entry in std::fs::read_dir(path).unwrap() {
                age(&entry.unwrap().path());
            }
        }
        let mut options = std::fs::File::options();
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            const FILE_WRITE_ATTRIBUTES: u32 = 0x100;
            const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
            options
                .access_mode(FILE_WRITE_ATTRIBUTES)
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS);
        }
        #[cfg(not(windows))]
        options.read(true);
        options.open(path).unwrap().set_modified(old).unwrap();
    }

    #[tokio::test]
    async fn discovery_remembers_unchanged_folders_for_builds_and_checks() {
        let project = std::env::temp_dir().join(format!(
            "salp-discover-remembered-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(project.join("BP/entities")).unwrap();
        std::fs::create_dir_all(project.join("BP/empty")).unwrap();
        std::fs::write(project.join("BP/entities/a.json"), b"{}").unwrap();
        age(&project.join("BP"));
        let config = parse_project_config(r#"{"name":"t","packs":{"behaviorPack":"BP"}}"#).unwrap();
        let fs = Listings {
            inner: salp_fs::NativeFs::new(&project),
            count: Default::default(),
        };
        let listed = |fs: &Listings| fs.count.swap(0, std::sync::atomic::Ordering::Relaxed);
        age_probe(&project);
        discover_pack_files(&fs, &config).await.unwrap();
        // The packs' three folders, each once.
        assert_eq!(listed(&fs), 3);
        for _ in 0..2 {
            let packs = discover_pack_files(&fs, &config).await.unwrap();
            let sources = discover_source_files(&fs, &config).await.unwrap();
            assert_eq!(packs, ["BP/entities/a.json"]);
            assert_eq!(sources, packs);
        }
        // The first round walked; the second listed no folder.
        listed(&fs);
        discover_pack_files(&fs, &config).await.unwrap();
        discover_source_files(&fs, &config).await.unwrap();
        assert_eq!(listed(&fs), 0);

        // A file added to an empty folder changes that folder.
        std::fs::write(project.join("BP/empty/b.json"), b"{}").unwrap();
        assert_eq!(
            discover_pack_files(&fs, &config).await.unwrap(),
            ["BP/empty/b.json", "BP/entities/a.json"]
        );
        // A changed `.gitignore` changes which files count.
        std::fs::write(project.join(".gitignore"), b"BP/entities/\n").unwrap();
        assert_eq!(
            discover_source_files(&fs, &config).await.unwrap(),
            ["BP/empty/b.json"]
        );
        // A walk is remembered under the rules it filtered with, so rules
        // loaded before an edit never answer for the edited file.
        let stale = ProjectIgnore::from_config(Some(&config));
        assert_ne!(
            walk_key(&config, &stale, &[], &[]),
            walk_key(
                &config,
                &ProjectIgnore::load(&fs, Some(&config)).await,
                &[],
                &[]
            )
        );

        // A link to a folder that doesn't exist yet keeps the walk from being
        // remembered, so the folder's files appear once it does.
        #[cfg(unix)]
        {
            std::fs::remove_file(project.join(".gitignore")).unwrap();
            let shared = project.with_extension("shared");
            std::os::unix::fs::symlink(&shared, project.join("BP/shared")).unwrap();
            age(&project.join("BP"));
            let native = salp_fs::NativeFs::new(&project);
            age_probe(&project);
            discover_pack_files(&native, &config).await.unwrap();
            std::fs::create_dir_all(&shared).unwrap();
            std::fs::write(shared.join("c.json"), b"{}").unwrap();
            let found = discover_pack_files(&native, &config).await.unwrap();
            std::fs::remove_dir_all(&shared).unwrap();
            assert!(
                found.contains(&Utf8PathBuf::from("BP/shared/c.json")),
                "{found:?}"
            );
        }
        std::fs::remove_dir_all(&project).unwrap();
    }

    #[cfg(feature = "native")]
    #[tokio::test]
    async fn a_draft_and_its_project_never_share_a_remembered_walk() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("BP/entities")).unwrap();
        std::fs::write(dir.path().join("BP/entities/a.json"), b"{}").unwrap();
        age(&dir.path().join("BP"));
        let config = parse_project_config(r#"{"name":"t","packs":{"behaviorPack":"BP"}}"#).unwrap();
        let project: std::sync::Arc<dyn ProjectFs> =
            std::sync::Arc::new(salp_fs::NativeFs::new(dir.path()));
        let draft = std::sync::Arc::new(crate::draft::DraftFs::new(project.clone(), "a"));
        draft.create("Test", None).await.unwrap();
        let added = Utf8Path::new("BP/entities/b.json");
        draft.write(added, b"{}").await.unwrap();
        let sources = std::sync::Arc::new(crate::WorkspaceSources::default());
        let session = sources.filesystem(draft.clone());
        age_probe(dir.path());
        for _ in 0..2 {
            let files = discover_pack_files(project.as_ref(), &config)
                .await
                .unwrap();
            assert_eq!(files, ["BP/entities/a.json"]);
            for fs in [session.as_ref(), draft.as_ref()] {
                let files = discover_pack_files(fs, &config).await.unwrap();
                assert_eq!(files, ["BP/entities/a.json", "BP/entities/b.json"]);
            }
        }
    }

    #[cfg(feature = "native")]
    #[tokio::test]
    async fn outputs_outside_the_packs_share_a_remembered_walk() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("BP/entities");
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join("a.json"), b"{}").unwrap();
        age(&dir.path().join("BP"));
        let config = parse_project_config(r#"{"name":"t","packs":{"behaviorPack":"BP"}}"#).unwrap();
        let fs = salp_fs::NativeFs::new(dir.path());
        let discover = async |outputs: &[&str]| {
            age_probe(dir.path());
            let outputs = outputs.iter().map(Utf8PathBuf::from).collect();
            let excluded = SourceExclusions::with_outputs(&fs, Some(&config), outputs).await;
            let files = discover_pack_files_with_exclusions(&fs, &config, &excluded)
                .await
                .unwrap();
            let record = dir.path().join(walk_record_path("pack-files").as_str());
            (files, std::fs::read_to_string(record).unwrap())
        };
        let (files, record) = discover(&[]).await;
        assert_eq!(files, ["BP/entities/a.json"]);
        assert_eq!(discover(&["elsewhere"]).await, (files, record.clone()));
        for inside in ["BP/entities", "bp/other"] {
            let (files, other) = discover(&[inside]).await;
            assert_eq!(files.is_empty(), inside == "BP/entities", "{inside}");
            assert_ne!(other, record, "{inside}");
        }
    }

    /// Native filesystem whose folders keep one modification time, as on FAT.
    struct FrozenFolders(salp_fs::NativeFs);

    impl ProjectFs for FrozenFolders {
        salp_fs::delegate_project_fs!(0; read, write, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir);

        fn metadata<'a>(
            &'a self,
            path: &'a Utf8Path,
        ) -> salp_fs::FsFuture<'a, salp_fs::FsMetadata> {
            Box::pin(async move {
                let mut found = self.0.metadata(path).await?;
                if found.is_dir {
                    found.modified_ns = Some(1);
                }
                Ok(found)
            })
        }

        fn walk_files_with_identity<'a>(
            &'a self,
            root: &'a Utf8Path,
            ignored: &'a [&'a str],
        ) -> salp_fs::FsFuture<'a, salp_fs::Walk> {
            Box::pin(async move {
                let mut walk = self.0.walk_files_with_identity(root, ignored).await?;
                for (_, modified) in walk.folders.iter_mut().flatten() {
                    *modified = 1;
                }
                Ok(walk)
            })
        }
    }

    #[tokio::test]
    async fn walks_aren_t_remembered_where_folder_times_stand_still() {
        let project = std::env::temp_dir().join(format!(
            "salp-discover-frozen-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(project.join("BP/entities")).unwrap();
        std::fs::write(project.join("BP/entities/a.json"), b"{}").unwrap();
        let config = parse_project_config(r#"{"name":"t","packs":{"behaviorPack":"BP"}}"#).unwrap();
        let fs = FrozenFolders(salp_fs::NativeFs::new(&project));
        assert_eq!(
            discover_pack_files(&fs, &config).await.unwrap(),
            ["BP/entities/a.json"]
        );
        let remembered = project
            .join(walk_record_path("pack-files").as_str())
            .exists();
        std::fs::remove_dir_all(&project).unwrap();
        assert!(!remembered);
    }

    #[test]
    fn native_pack_separators_are_recognized() {
        let config = parse_project_config(r#"{"name":"t","packs":{"behaviorPack":"BP"}}"#).unwrap();
        let ignore = ProjectIgnore::from_config(Some(&config));
        let path = Utf8Path::new(r"BP\entities\foo.json");
        assert!(PackSources::new(&config).contains(path));
        assert!(ignore.is_pack_source_path(path));
    }

    #[test]
    fn root_pack_accepts_project_relative_sources() {
        let config = parse_project_config(r#"{"name":"t","packs":{"behaviorPack":"."}}"#).unwrap();
        let ignore = ProjectIgnore::from_config(Some(&config));
        for (path, expected) in [
            ("entities/foo.json", true),
            ("../entities/foo.json", false),
            ("/entities/foo.json", false),
            (r"\entities\foo.json", false),
            (r"C:\entities\foo.json", false),
            ("C:entities/foo.json", false),
            ("salp/.local/cache/foo.json", false),
        ] {
            let path = Utf8Path::new(path);
            assert_eq!(PackSources::new(&config).contains(path), expected, "{path}");
            assert_eq!(ignore.is_pack_source_path(path), expected, "{path}");
        }
    }
}
