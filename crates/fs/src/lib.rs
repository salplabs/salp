//! Filesystem abstraction shared by the native CLI and the WASM build.
//!
//! - [`MemFs`] — in-memory store for tests and golden fixtures
//! - [`NativeFs`] — real disk I/O (feature `native`)
//! - Browser File System Access API wiring lives in `salp_wasm` and implements
//!   this same [`ProjectFs`] trait against a directory handle

mod error;
mod file_mutation;
mod host_error;
pub mod layout;
mod mem;
#[cfg(feature = "native")]
mod native;
mod path_key;
mod path_table;
mod path_util;
#[cfg(not(target_arch = "wasm32"))]
mod rename;
mod shared_source;
pub use shared_source::SharedSource;
mod subtree;
#[cfg(any(test, feature = "test-support"))]
mod test_support;

pub use error::FsError;
pub use file_mutation::{caseless, FileMutation, FileMutationBatch, FileMutationError};
pub use host_error::{host_error_from_fs, io_error_code};
pub use mem::MemFs;
#[cfg(feature = "native")]
pub use native::{path_metadata, save_open_file, NativeFs};
pub use path_key::{canonical_path_str, PathKey, PathMapExt, PathSetExt, PathStr};
pub use path_table::{FileId, PathTable};
pub use path_util::{
    has_root_or_prefix, normalize_lexical_path, normalize_pack_path, normalize_path_separators,
    normalize_slashes, project_child, project_path,
};
#[cfg(not(target_arch = "wasm32"))]
pub use rename::rename_exclusive;
pub use subtree::{any_within_sorted, is_below, is_within, remove_subtree, PathSubtreeExt};
#[cfg(any(test, feature = "test-support"))]
pub use test_support::CaselessFs;

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use camino::{Utf8Path, Utf8PathBuf};
use futures_util::stream::{FuturesUnordered, StreamExt};

/// Boxed future used by [`ProjectFs`] async methods.
#[cfg(not(target_arch = "wasm32"))]
pub type FsFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, FsError>> + Send + 'a>>;

/// Browser promises are single-threaded and therefore cannot be `Send`.
#[cfg(target_arch = "wasm32")]
pub type FsFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, FsError>> + 'a>>;

/// Await `calls` in order with a bounded number in flight, the default for
/// batch calls of a backend that answers one call at a time. The calls are
/// boxed up front: a mapping closure inside the stream makes the future fail
/// the `Send` bound for any lifetime.
async fn in_flight<T>(calls: Vec<FsFuture<'_, T>>) -> Vec<Result<T, FsError>> {
    use futures_util::stream::{self, StreamExt};
    const CALLS_IN_FLIGHT: usize = 16;
    stream::iter(calls)
        .buffered(CALLS_IN_FLIGHT)
        .collect()
        .await
}

/// One file of a [`ProjectFs::read_batch_with_metadata`] batch.
pub type FileRead = Result<(Vec<u8>, FsMetadata), FsError>;

/// Where the extensions installed on this computer are.
#[derive(Clone)]
pub struct InstalledExtensions {
    pub fs: Arc<dyn ProjectFs>,
    /// This host runs scripts without a sandbox, so those of a project need
    /// the user's consent.
    pub scripts_need_trust: bool,
}

impl InstalledExtensions {
    /// The extensions in a folder of this computer. Native hosts run scripts
    /// in a sandbox.
    #[cfg(feature = "native")]
    pub fn native(folder: impl Into<std::path::PathBuf>) -> Self {
        Self {
            fs: Arc::new(NativeFs::new(folder)),
            scripts_need_trust: false,
        }
    }
}

impl std::fmt::Debug for InstalledExtensions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("InstalledExtensions")
    }
}

/// One file of a [`ProjectFs::read_shared_sources`] batch.
pub type SharedRead = Result<(SharedSource, FsMetadata), FsError>;

/// Held until dropped. Native filesystems also exclude other processes.
pub struct WriteLock {
    _guard: Box<dyn Send + Sync>,
}

impl WriteLock {
    /// Keep a backend's exclusive write guard alive until this lock is dropped.
    pub fn new(guard: impl Send + Sync + 'static) -> Self {
        Self {
            _guard: Box::new(guard),
        }
    }

    /// Queue writes to this relative path within the current runtime.
    pub async fn virtual_path(path: &Utf8Path) -> Self {
        use futures_util::lock::Mutex;
        use std::collections::BTreeMap;
        use std::sync::Weak;

        static WRITERS: std::sync::Mutex<BTreeMap<PathKey, Weak<Mutex<()>>>> =
            std::sync::Mutex::new(BTreeMap::new());
        let writer = {
            let mut writers = WRITERS.lock().expect("file locks");
            writers.retain(|_, writer| writer.strong_count() > 0);
            let entry = writers.entry(PathKey::from(path.to_owned())).or_default();
            entry.upgrade().unwrap_or_else(|| {
                let writer = Arc::new(Mutex::new(()));
                *entry = Arc::downgrade(&writer);
                writer
            })
        };
        Self::new(writer.lock_owned().await)
    }
}

/// Portable project filesystem.
///
/// Paths are UTF-8 and treated as pack-/project-relative with `/` separators
/// where possible (Minecraft pack layouts are posix-style).
pub trait ProjectFs: Send + Sync {
    /// The installed extensions that this project can use. Wrappers must forward it.
    fn installed_extensions(&self) -> Option<&InstalledExtensions> {
        None
    }

    /// Exclude other writers of the same storage path until the guard drops.
    /// Two virtual views can refer to the same storage. Without a backend
    /// identity, queue writers of the same path across views. Unrelated projects
    /// with the same relative path may wait but must not fail.
    fn lock_file<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, WriteLock> {
        Box::pin(async move { Ok(WriteLock::virtual_path(path).await) })
    }

    /// Read an entire file as bytes.
    fn read<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<u8>>;

    /// Read bytes and metadata for the same read operation. Backends with a
    /// file snapshot can override this to avoid fetching the file twice.
    /// The default preserves the separate metadata/read behavior of existing
    /// filesystem implementations.
    fn read_with_metadata<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, (Vec<u8>, FsMetadata)> {
        Box::pin(async move {
            let metadata = self.metadata(path).await?;
            let bytes = self.read(path).await?;
            Ok((bytes, metadata))
        })
    }

    /// [`Self::read_with_metadata`] for each path, in order. A backend that
    /// pays per call (a blocking task, a message) answers the batch at once;
    /// the default keeps a bounded number of reads in flight. Backends where
    /// `metadata` is expensive should override [`Self::read_with_metadata`] or
    /// this method so batched before-image reads do not read each file twice.
    fn read_batch_with_metadata<'a>(
        &'a self,
        paths: &'a [Utf8PathBuf],
    ) -> FsFuture<'a, Vec<FileRead>> {
        Box::pin(async move {
            let reads = paths
                .iter()
                .map(|path| self.read_with_metadata(path))
                .collect::<Vec<_>>();
            Ok(in_flight(reads).await)
        })
    }

    /// Read a file as an allocation the filesystem shares with other readers
    /// (a workspace source owner), with its metadata. `None` means this
    /// filesystem holds no shared sources; callers then [`Self::read`].
    fn read_shared_source<'a>(
        &'a self,
        _path: &'a Utf8Path,
    ) -> FsFuture<'a, Option<(SharedSource, FsMetadata)>> {
        Box::pin(async { Ok(None) })
    }

    /// [`Self::read_shared_source`] for each path, in order; `None` means
    /// this filesystem holds no shared sources.
    fn read_shared_sources<'a>(
        &'a self,
        _paths: &'a [Utf8PathBuf],
    ) -> FsFuture<'a, Option<Vec<SharedRead>>> {
        Box::pin(async { Ok(None) })
    }

    /// [`Self::read_shared_sources`] for files that source discovery just
    /// listed: it followed their links, so that isn't done again.
    fn read_listed_sources<'a>(
        &'a self,
        paths: &'a [Utf8PathBuf],
    ) -> FsFuture<'a, Option<Vec<SharedRead>>> {
        self.read_shared_sources(paths)
    }

    /// Whether paths differing only in ASCII case name one file here (the
    /// default macOS and Windows volumes). Hosts then spell each file one way.
    fn case_insensitive(&self) -> FsFuture<'_, bool> {
        Box::pin(async { Ok(false) })
    }

    /// Whether two output roots differing only in ASCII case name one folder.
    /// An absolute output can be on a different volume from the project.
    fn same_output_folder<'a>(
        &'a self,
        _left: &'a Utf8Path,
        _right: &'a Utf8Path,
    ) -> FsFuture<'a, bool> {
        self.case_insensitive()
    }

    /// Whether new paths ultimately use native volume naming rules.
    /// An overlay can inherit those rules without allowing direct disk access.
    fn uses_native_names(&self) -> bool {
        self.native_root().is_some()
    }

    /// Whether writing to an existing file can change a different file than its
    /// canonical path, as in a draft over a linked directory.
    fn has_separate_targets(&self) -> bool {
        false
    }

    /// Where a path would land after writing it. Unlike source identity,
    /// this includes missing components and looks through draft overlays.
    fn resolve_target<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Utf8PathBuf> {
        Box::pin(async move {
            for ancestor in path.ancestors() {
                if ancestor.as_str().is_empty() {
                    break;
                }
                match self.canonicalize(ancestor).await {
                    Ok(mut physical) => {
                        if ancestor != path {
                            physical.push(path.strip_prefix(ancestor).expect("ancestor of target"));
                        }
                        return Ok(physical);
                    }
                    Err(FsError::NotFound { .. }) => continue,
                    Err(error) => return Err(error),
                }
            }
            Ok(path.to_owned())
        })
    }

    /// Resolve a source path to its project-relative physical location.
    /// Virtual filesystems keep lexical paths; native hosts resolve package symlinks.
    fn canonicalize<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Utf8PathBuf> {
        Box::pin(async move { Ok(path.to_owned()) })
    }

    /// [`Self::canonicalize`] for each path, in order; `None` where it fails.
    /// A final component that is not a symlink may keep its spelling where
    /// a single call would correct its case on a case-insensitive volume.
    fn canonicalize_batch<'a>(
        &'a self,
        paths: &'a [Utf8PathBuf],
    ) -> FsFuture<'a, Vec<Option<Utf8PathBuf>>> {
        Box::pin(async move {
            let canonical = paths
                .iter()
                .map(|path| self.canonicalize(path))
                .collect::<Vec<_>>();
            Ok(in_flight(canonical)
                .await
                .into_iter()
                .map(Result::ok)
                .collect())
        })
    }

    /// Write bytes, creating parent directories as needed.
    fn write<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> FsFuture<'a, ()>;

    /// [`Self::write`] for what the user saves: once it returns, the system has
    /// the new text on the disk, or the file still has the old one.
    fn save<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> FsFuture<'a, ()> {
        self.write(path, bytes)
    }

    /// Publish a new file or append to an existing one without truncating
    /// its original contents on failure. When present, `original_len` is
    /// the length of the original prefix of `bytes`. The caller supplies
    /// an unused sibling name for backends that stage the write.
    fn write_extended<'a>(
        &'a self,
        path: &'a Utf8Path,
        staging: &'a Utf8Path,
        original_len: Option<usize>,
        bytes: &'a [u8],
    ) -> FsFuture<'a, ()> {
        Box::pin(async move {
            if !self.is_free(staging).await? {
                return Err(FsError::Other(format!(
                    "staging file already exists: {staging}"
                )));
            }
            let result = async {
                self.write(staging, bytes).await?;
                if let Some(len) = original_len {
                    if bytes.get(..len) != Some(self.read(path).await?.as_slice()) {
                        return Err(FsError::Other(format!("{path} changed before writing")));
                    }
                    self.rename(staging, path).await
                } else {
                    self.publish_new(staging, path).await
                }
            }
            .await;
            if result.is_err() {
                let _ = self.remove_file(staging).await;
            }
            result
        })
    }

    /// [`Self::write`] for each `(path, bytes)` pair. Callers must pass unique
    /// target paths because parallel backends may execute entries concurrently;
    /// outcomes are returned in input order and every entry is attempted so
    /// callers can roll back partial batches.
    fn write_batch<'a>(
        &'a self,
        files: &'a [(&'a Utf8Path, &'a [u8])],
    ) -> FsFuture<'a, Vec<Result<(), FsError>>> {
        Box::pin(async move {
            let writes = files
                .iter()
                .map(|(path, bytes)| self.write(path, bytes))
                .collect::<Vec<_>>();
            Ok(in_flight(writes).await)
        })
    }

    /// [`Self::save`] for each pair, with the rules of [`Self::write_batch`].
    fn save_batch<'a>(
        &'a self,
        files: &'a [(&'a Utf8Path, &'a [u8])],
    ) -> FsFuture<'a, Vec<Result<(), FsError>>> {
        Box::pin(async move {
            let saves = files
                .iter()
                .map(|(path, bytes)| self.save(path, bytes))
                .collect();
            Ok(in_flight(saves).await)
        })
    }

    /// Add `bytes` to the end of a file that exists, in one write. Two
    /// processes that append at once both keep what they add. The default
    /// writes the whole file again.
    fn append<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> FsFuture<'a, ()> {
        Box::pin(async move {
            let mut whole = self.read(path).await?;
            whole.extend_from_slice(bytes);
            self.write(path, &whole).await
        })
    }

    /// [`Self::write_batch`] taking shared byte allocations so native backends
    /// can pass buffers directly to blocking workers without copying.
    fn write_batch_shared<'a>(
        &'a self,
        files: &'a [(&'a Utf8Path, SharedSource)],
    ) -> FsFuture<'a, Vec<Result<(), FsError>>> {
        Box::pin(async move {
            let borrowed: Vec<(&Utf8Path, &[u8])> = files
                .iter()
                .map(|(path, bytes)| (*path, bytes.bytes()))
                .collect();
            self.write_batch(&borrowed).await
        })
    }

    /// The folder this filesystem's relative paths start from, for native
    /// backends. Two filesystems with the same root can copy between each
    /// other with [`Self::copy_file`].
    fn native_root(&self) -> Option<&std::path::Path> {
        None
    }

    /// Copy a file without routing its contents through the caller. Native
    /// backends can use OS copy/clone support; virtual backends retain a fallback.
    fn copy_file<'a>(&'a self, from: &'a Utf8Path, to: &'a Utf8Path) -> FsFuture<'a, ()> {
        Box::pin(async move {
            let bytes = self.read(from).await?;
            self.write(to, &bytes).await
        })
    }

    /// [`Self::copy_file`] for each `(from, to)` pair. Like
    /// [`Self::write_batch`], targets must be unique, outcomes are in input
    /// order, and every entry is attempted.
    fn copy_batch<'a>(
        &'a self,
        files: &'a [(Utf8PathBuf, Utf8PathBuf)],
    ) -> FsFuture<'a, Vec<Result<(), FsError>>> {
        Box::pin(async move {
            let copies = files
                .iter()
                .map(|(from, to)| self.copy_file(from, to))
                .collect::<Vec<_>>();
            Ok(in_flight(copies).await)
        })
    }

    /// Atomically replace a file when the backend supports it. The default
    /// returns [`FsError::Unsupported`] so callers can retain a portable write
    /// fallback. Backends should use that variant (or a native I/O error with
    /// [`std::io::ErrorKind::Unsupported`]) when rename is unavailable.
    fn rename<'a>(&'a self, _from: &'a Utf8Path, _to: &'a Utf8Path) -> FsFuture<'a, ()> {
        Box::pin(async {
            Err(FsError::Unsupported {
                operation: "atomic rename",
            })
        })
    }

    /// Move a file, or a folder where the backend can, but never onto anything:
    /// an `AlreadyExists` error says that the new name is taken. Changing only
    /// upper and lower case works on disks that ignore it, too.
    fn publish_new<'a>(&'a self, _from: &'a Utf8Path, _to: &'a Utf8Path) -> FsFuture<'a, ()> {
        Box::pin(async {
            Err(FsError::Unsupported {
                operation: "rename without replacing",
            })
        })
    }

    /// Give an existing folder the upper and lower case `path` ends with. Only
    /// where the disk ignores case can the name differ; elsewhere, for a link, and
    /// where folders can't be renamed, as in browsers, this does nothing.
    fn respell_folder<'a>(&'a self, _path: &'a Utf8Path) -> FsFuture<'a, ()> {
        Box::pin(async { Ok(()) })
    }

    /// Remove a file. Missing files are not an error.
    fn remove_file<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()>;

    /// Create a directory and parents. Existing dirs are ok.
    fn create_dir_all<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()>;

    /// Remove a directory recursively. Missing dirs are not an error.
    fn remove_dir_all<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()>;
    /// Remove one directory only if empty. Rollback must never discard
    /// another writer's entries to make room for a restored file.
    fn remove_empty_dir<'a>(&'a self, _path: &'a Utf8Path) -> FsFuture<'a, ()> {
        Box::pin(async {
            Err(FsError::Unsupported {
                operation: "remove empty directory",
            })
        })
    }

    /// True if a file or directory exists at `path`.
    fn exists<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, bool>;

    /// Whether `path` itself is a link, also when its target doesn't exist.
    /// Virtual filesystems have none; one that wraps another must ask it.
    fn is_link<'a>(&'a self, _path: &'a Utf8Path) -> FsFuture<'a, bool> {
        Box::pin(async { Ok(false) })
    }

    /// Return lightweight metadata. The default implementation is deliberately
    /// conservative so existing external filesystem implementations remain
    /// source-compatible; native/browser backends can override it to avoid a
    /// content read when they expose size and modification information.
    fn metadata<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, FsMetadata> {
        Box::pin(async move {
            let is_dir = self.is_dir(path).await?;
            let len = if is_dir {
                0
            } else {
                self.read(path).await?.len() as u64
            };
            Ok(FsMetadata {
                is_dir,
                len,
                ..FsMetadata::default()
            })
        })
    }

    /// Metadata of each path, in order; `None` where it cannot be read. A
    /// backend that pays per call (a blocking task, a message) answers the
    /// batch at once.
    fn metadata_batch<'a>(
        &'a self,
        paths: &'a [Utf8PathBuf],
    ) -> FsFuture<'a, Vec<Option<FsMetadata>>> {
        Box::pin(async move {
            let metadata = paths
                .iter()
                .map(|path| self.metadata(path))
                .collect::<Vec<_>>();
            Ok(in_flight(metadata)
                .await
                .into_iter()
                .map(Result::ok)
                .collect())
        })
    }

    /// Metadata: whether the path is a directory.
    fn is_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, bool>;

    /// List immediate children (names only, not recursive).
    fn read_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<DirEntry>>;

    /// A listing and whether it may contain links, even broken ones left out
    /// of the listing. Their targets can change without a folder timestamp.
    fn read_dir_with_links<'a>(
        &'a self,
        path: &'a Utf8Path,
    ) -> FsFuture<'a, (Vec<DirEntry>, bool)> {
        Box::pin(async move { Ok((self.read_dir(path).await?, true)) })
    }

    /// Recursively collect all file paths under `root` (files only).
    fn walk_files<'a>(&'a self, root: &'a Utf8Path) -> FsFuture<'a, Vec<Utf8PathBuf>> {
        Box::pin(async move {
            let mut out = Vec::new();
            walk_files_filtered_rec(self, root, &[], &mut out).await?;
            Ok(out)
        })
    }

    /// Recursively collect files while pruning directories whose entry names
    /// are known to be irrelevant. A leading slash anchors a name to the
    /// project root, even when starting the walk in a subtree.
    /// The default implementation keeps custom
    /// filesystem implementations source-compatible; native/browser backends
    /// can override it when they have a cheaper directory walker.
    fn walk_files_filtered<'a>(
        &'a self,
        root: &'a Utf8Path,
        ignored_directory_names: &'a [&'a str],
    ) -> FsFuture<'a, Vec<Utf8PathBuf>> {
        Box::pin(async move {
            let mut out = Vec::new();
            walk_files_filtered_rec(self, root, ignored_directory_names, &mut out).await?;
            Ok(out)
        })
    }

    /// Walk files with their project-relative physical identities. An absent
    /// identity means canonicalization failed (including links outside the
    /// project); the authored path is still retained. Native walkers can reuse
    /// directory identities instead of canonicalizing every ordinary file.
    fn walk_files_with_identity<'a>(
        &'a self,
        root: &'a Utf8Path,
        ignored_directory_names: &'a [&'a str],
    ) -> FsFuture<'a, Walk> {
        Box::pin(async move {
            let paths = self
                .walk_files_filtered(root, ignored_directory_names)
                .await?;
            let physicals = self.canonicalize_batch(&paths).await?;
            let files: Vec<_> = paths
                .into_iter()
                .zip(physicals)
                .map(|(path, physical)| WalkFile { path, physical })
                .collect();
            let is_linked = |file: &&WalkFile| file.physical.as_ref() != Some(&file.path);
            let linked = files.iter().filter(is_linked);
            Ok(Walk {
                links: linked.map(|file| file.path.clone()).collect(),
                files,
                folders: None,
            })
        })
    }
}

/// The files [`ProjectFs::walk_files_with_identity`] found, sorted by path.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Walk {
    pub files: Vec<WalkFile>,
    /// Every folder the walk listed, with its modification time from just
    /// before. While all of them stay, another walk finds the same files.
    /// `None` where that isn't so: some time is unknown, or there is a link,
    /// whose folder keeps its time when something changes behind it.
    pub folders: Option<Vec<(Utf8PathBuf, u128)>>,
    /// The links it met, also broken ones. What changes behind them has
    /// another name.
    pub links: Vec<Utf8PathBuf>,
}

/// An authored file path and its physical location at discovery time.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WalkFile {
    pub path: Utf8PathBuf,
    pub physical: Option<Utf8PathBuf>,
}

/// Portable subset of filesystem metadata used by incremental callers.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct FsMetadata {
    pub is_dir: bool,
    pub len: u64,
    pub modified_ns: Option<u128>,
    /// Where the system tells when anything about the file last changed. No
    /// program can set that, so a copy that keeps its modification time shows here.
    pub version: Option<FileVersion>,
}

/// Tells a file from what was or will be at its path: when it last changed, and
/// its number on the disk, as many files can change in one tick of the clock.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct FileVersion(pub u128);

impl FileVersion {
    /// `number` is 0 where the system tells none.
    pub fn new(time_ns: u128, number: u64) -> Self {
        let time_ns = time_ns.min(u64::MAX.into());
        Self(time_ns << 64 | u128::from(number))
    }

    pub fn time_ns(self) -> u128 {
        self.0 >> 64
    }

    pub fn number(self) -> u64 {
        self.0 as u64
    }

    /// Half the size, for comparing alone. Two versions that differ only in
    /// their time or only in their number still differ.
    pub fn short(self) -> u64 {
        self.time_ns() as u64 ^ self.number().rotate_right(24)
    }
}

impl FsMetadata {
    /// What tells whether a file changed. Programs can set a modification time
    /// back, so it only counts where the system keeps no other.
    pub fn version(&self) -> Option<FileVersion> {
        let modified = || Some(FileVersion::new(self.modified_ns?, 0));
        self.version.or_else(modified)
    }

    /// Whether both describe the same contents.
    pub fn same_contents(&self, other: &Self) -> bool {
        (self.is_dir, self.len, self.version()) == (other.is_dir, other.len, other.version())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DirEntry {
    pub name: String,
    pub path: Utf8PathBuf,
    pub is_dir: bool,
}

/// Prefer exact or ASCII matches. Never expand ß into SS when matching
/// an entry from a virtual host that lists names in lowercase.
pub fn listed_index(entries: &[DirEntry], name: &str) -> Option<usize> {
    entries.iter().position(|e| e.name == name).or_else(|| {
        let mut matches = entries
            .iter()
            .enumerate()
            .filter(|(_, entry)| entry.name.eq_ignore_ascii_case(name));
        if let Some((index, _)) = matches.next() {
            return matches.next().is_none().then_some(index);
        }
        let lower = name.to_lowercase();
        entries.iter().position(|entry| entry.name == lower)
    })
}

/// Directory listings the portable walker keeps in flight.
const WALK_PARALLELISM: usize = 16;

/// A slash-prefixed name matches only a child of the project root.
fn prunes_entry(name: &str, at_root: bool, rules: &[&str]) -> bool {
    rules
        .iter()
        .any(|rule| *rule == name || (at_root && rule.strip_prefix('/') == Some(name)))
}

/// Test directories below a walk start. Explicit dependency walks can start
/// inside node_modules while still pruning nested installations.
pub fn is_pruned_below(root: &Utf8Path, path: &Utf8Path, rules: &[&str]) -> bool {
    let mut at_root = root.as_str().is_empty() || root == ".";
    let below = if at_root {
        path
    } else {
        path.strip_prefix(root).unwrap_or(path)
    };
    below
        .components()
        .filter(|part| part.as_str() != ".")
        .any(|part| {
            let skip = prunes_entry(part.as_str(), at_root, rules);
            at_root = false;
            skip
        })
}

/// Whether any directory along this project-relative path is pruned.
pub fn is_pruned_directory(path: &Utf8Path, rules: &[&str]) -> bool {
    is_pruned_below(Utf8Path::new(""), path, rules)
}

async fn walk_files_filtered_rec(
    fs: &(impl ProjectFs + ?Sized),
    root: &Utf8Path,
    ignored_directory_names: &[&str],
    out: &mut Vec<Utf8PathBuf>,
) -> Result<(), FsError> {
    let metadata = match fs.metadata(root).await {
        Ok(metadata) => metadata,
        Err(FsError::NotFound { .. }) => return Ok(()),
        Err(error) => return Err(error),
    };
    if !metadata.is_dir {
        out.push(root.to_owned());
        return Ok(());
    }

    // Sibling directories are independent, and a browser answers each listing
    // over IPC, so keep a bounded window of them in flight. The result is
    // sorted, so completion order does not matter.
    let mut pending = vec![root.to_owned()];
    let mut listings = FuturesUnordered::new();
    loop {
        while listings.len() < WALK_PARALLELISM {
            let Some(dir) = pending.pop() else { break };
            listings.push(async move { fs.read_dir(&dir).await });
        }
        let Some(listed) = listings.next().await else {
            break;
        };
        let entries = match listed {
            Ok(entries) => entries,
            // Moved or deleted since it was found.
            Err(FsError::NotFound { .. }) => continue,
            Err(error) => return Err(error),
        };
        for entry in entries {
            if entry.is_dir {
                if prunes_entry(
                    &entry.name,
                    entry
                        .path
                        .parent()
                        .is_some_and(|p| p.as_str().is_empty() || p == "."),
                    ignored_directory_names,
                ) {
                    continue;
                }
                pending.push(entry.path);
            } else {
                out.push(entry.path);
            }
        }
    }
    out.sort();
    Ok(())
}

/// Convenience helpers on top of [`ProjectFs`].
pub trait ProjectFsExt: ProjectFs {
    fn read_to_string<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, String> {
        Box::pin(async move {
            let bytes = self.read(path).await?;
            String::from_utf8(bytes).map_err(|e| FsError::InvalidUtf8 {
                path: path.to_owned(),
                source: e.utf8_error(),
            })
        })
    }

    fn write_string<'a>(&'a self, path: &'a Utf8Path, text: &'a str) -> FsFuture<'a, ()> {
        Box::pin(async move { self.write(path, text.as_bytes()).await })
    }

    /// Whether nothing is at `path` yet, so that something new can be made
    /// there. Fails if that would happen outside of the project: [`exists`]
    /// follows links and calls one whose target is missing free, but a write
    /// then makes the target.
    ///
    /// [`exists`]: ProjectFs::exists
    fn is_free<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, bool> {
        Box::pin(async move {
            if self.exists(path).await? {
                return Ok(false);
            }
            for ancestor in path.ancestors() {
                if self.exists(ancestor).await? {
                    if !self.is_dir(ancestor).await? {
                        return Err(FsError::Other(format!(
                            "cannot create `{path}`: `{ancestor}` is not a directory"
                        )));
                    }
                    // Native hosts refuse a directory outside of the project.
                    self.canonicalize(ancestor).await?;
                    break;
                }
                if self.is_link(ancestor).await? {
                    return Err(FsError::Other(format!(
                        "refusing to create `{path}` through the link `{ancestor}`, whose target does not exist"
                    )));
                }
            }
            Ok(true)
        })
    }
}

impl<T: ProjectFs + ?Sized> ProjectFsExt for T {}

/// Read-only authored sources captured by the workspace owner.
pub trait SourceLookup: Send + Sync {
    /// Captured authored paths, including files that exist only in overlays.
    /// Implementations that cannot enumerate sources can keep the empty default.
    fn paths(&self) -> Vec<Utf8PathBuf> {
        Vec::new()
    }
    fn bytes(&self, path: &Utf8Path) -> Option<&[u8]>;
}

impl SourceLookup for std::collections::BTreeMap<PathKey, &[u8]> {
    fn paths(&self) -> Vec<Utf8PathBuf> {
        self.keys().map(|key| key.to_path_buf()).collect()
    }
    fn bytes(&self, path: &Utf8Path) -> Option<&[u8]> {
        self.get_path(path).copied()
    }
}

impl SourceLookup for std::collections::BTreeMap<Utf8PathBuf, &[u8]> {
    fn paths(&self) -> Vec<Utf8PathBuf> {
        self.keys().cloned().collect()
    }
    fn bytes(&self, path: &Utf8Path) -> Option<&[u8]> {
        self.get(path).copied()
    }
}

#[cfg(test)]
mod walk_tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::task::Poll;

    /// Listings of `a` and `c` each finish only once the other has started,
    /// whichever the walker reaches first.
    struct GatedFs {
        inner: MemFs,
        a_started: AtomicBool,
        c_started: AtomicBool,
    }

    impl ProjectFs for GatedFs {
        fn read<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<u8>> {
            self.inner.read(path)
        }
        fn write<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> FsFuture<'a, ()> {
            self.inner.write(path, bytes)
        }
        fn metadata<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, FsMetadata> {
            self.inner.metadata(path)
        }
        fn remove_file<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
            self.inner.remove_file(path)
        }
        fn create_dir_all<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
            self.inner.create_dir_all(path)
        }
        fn remove_dir_all<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
            self.inner.remove_dir_all(path)
        }
        fn exists<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, bool> {
            self.inner.exists(path)
        }
        fn is_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, bool> {
            self.inner.is_dir(path)
        }

        fn read_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<DirEntry>> {
            Box::pin(async move {
                let gate = match path.as_str() {
                    "a" => Some((&self.a_started, &self.c_started)),
                    "c" => Some((&self.c_started, &self.a_started)),
                    _ => None,
                };
                if let Some((started, sibling)) = gate {
                    started.store(true, Ordering::SeqCst);
                    std::future::poll_fn(|cx| {
                        if sibling.load(Ordering::SeqCst) {
                            Poll::Ready(())
                        } else {
                            cx.waker().wake_by_ref();
                            Poll::Pending
                        }
                    })
                    .await;
                }
                if path == "deleted" {
                    return Err(FsError::NotFound { path: path.into() });
                }
                self.inner.read_dir(path).await
            })
        }
    }

    #[tokio::test]
    async fn anchored_rules_use_the_project_root_for_every_walk() {
        let fs = MemFs::with_files([
            ("out/a", ""),
            ("pack/out/b", ""),
            ("pack/ignored/c", ""),
            ("ignored/library/d", ""),
            ("ignored/library/ignored/e", ""),
        ]);
        let rules = ["/out", "ignored"];
        for root in ["", ".", "pack", "pack/out"] {
            let walked = fs
                .walk_files_filtered(Utf8Path::new(root), &rules)
                .await
                .unwrap();
            assert_eq!(walked, ["pack/out/b"], "{root}");
        }
        let installed = Utf8Path::new("ignored/library");
        assert_eq!(
            fs.walk_files_filtered(installed, &rules).await.unwrap(),
            ["ignored/library/d"]
        );
    }

    #[tokio::test]
    async fn a_directory_deleted_during_the_walk_has_no_files() {
        let fs = GatedFs {
            inner: MemFs::with_files([("a.json", b"" as &[u8]), ("deleted/b.json", b"")]),
            a_started: AtomicBool::new(false),
            c_started: AtomicBool::new(false),
        };
        let walk = |root: &'static str| fs.walk_files_filtered(Utf8Path::new(root), &[]);
        assert_eq!(walk("").await.unwrap(), ["a.json"].map(Utf8PathBuf::from));
        assert!(walk("deleted").await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn sibling_directories_are_listed_concurrently_and_returned_sorted() {
        let fs = GatedFs {
            inner: MemFs::with_files([
                ("root.json", b"" as &[u8]),
                ("a/one.json", b""),
                ("a/deep/two.json", b""),
                ("b/three.json", b""),
                ("b/target/skipped.json", b""),
                ("c/four.json", b""),
            ]),
            a_started: AtomicBool::new(false),
            c_started: AtomicBool::new(false),
        };
        // Poll by hand: a walker that lists one directory at a time stays
        // pending on its first gate forever, which should fail the test, not hang it.
        let mut walk = std::pin::pin!(fs.walk_files_filtered(Utf8Path::new(""), &["target"]));
        let mut files = None;
        for _ in 0..64 {
            let polled = std::future::poll_fn(|cx| Poll::Ready(walk.as_mut().poll(cx))).await;
            if let Poll::Ready(result) = polled {
                files = Some(result.unwrap());
                break;
            }
        }
        assert_eq!(
            files.expect("a pending listing must not hold back its siblings"),
            [
                "a/deep/two.json",
                "a/one.json",
                "b/three.json",
                "c/four.json",
                "root.json"
            ]
            .map(Utf8PathBuf::from)
        );
    }
}
