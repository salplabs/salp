//! Portable publication with recovery after handled filesystem errors.
//!
//! Callers own authorization, conflict checks and durable recovery journals.
//! Dropping the future or terminating the host is not a crash-atomic transaction.

use std::collections::{BTreeMap, BTreeSet, HashSet};

use crate::{PathKey, PathMapExt};
use camino::{Utf8Path, Utf8PathBuf};
use futures_util::stream::{self, StreamExt, TryStreamExt};
use thiserror::Error;

use crate::{FsError, ProjectFs, SharedSource};

/// Cap concurrent FS ops during prepare/commit/verify (matches project input reads).
const MUTATION_PARALLELISM: usize = 16;
/// Up to this many writes in one directory are verified by path, not listing.
const PROBE_WRITES_PER_DIRECTORY: usize = 8;

/// One ordered mutation. Replacement bytes stay borrowed from the domain owner.
pub enum FileMutation<'a> {
    Write {
        path: Utf8PathBuf,
        bytes: &'a [u8],
    },
    /// Like [`Self::Write`], carrying a shared allocation so native batch
    /// writes do not copy the payload before handing it to worker threads.
    WriteShared {
        path: Utf8PathBuf,
        bytes: SharedSource,
    },
    /// Write `bytes` by copying `from`, which holds them, so a filesystem with
    /// copy-on-write clones shares the blocks. Falls back to writing `bytes`
    /// when `from` no longer has the `length` and modification time it was
    /// read with, or when copying fails.
    Clone {
        path: Utf8PathBuf,
        from: Utf8PathBuf,
        length: u64,
        modified_ns: Option<u128>,
        bytes: &'a [u8],
    },
    Remove {
        path: Utf8PathBuf,
    },
}

impl FileMutation<'_> {
    fn path(&self) -> &Utf8Path {
        match self {
            Self::Write { path, .. }
            | Self::WriteShared { path, .. }
            | Self::Clone { path, .. }
            | Self::Remove { path } => path,
        }
    }

    /// Write or clone this mutation's bytes; `None` for a removal.
    async fn write(&self, fs: &dyn ProjectFs) -> Option<Result<(), FsError>> {
        Some(match self {
            Self::Write { path, bytes } => fs.write(path, bytes).await,
            Self::WriteShared { path, bytes } => fs.write(path, bytes.bytes()).await,
            Self::Clone {
                path,
                from,
                length,
                modified_ns,
                bytes,
            } => {
                let unchanged = || async {
                    fs.metadata(from).await.is_ok_and(|found| {
                        !found.is_dir && found.len == *length && found.modified_ns == *modified_ns
                    })
                };
                // A clone needs its target gone; the batch keeps the before-image.
                // The source must still be what the build read after copying,
                // or the copy may hold a newer edit: then write the bytes.
                let cloned = unchanged().await
                    && (!fs.exists(path).await.unwrap_or(true)
                        || fs.remove_file(path).await.is_ok())
                    && fs.copy_file(from, path).await.is_ok()
                    && unchanged().await;
                if cloned {
                    Ok(())
                } else {
                    fs.write(path, bytes).await
                }
            }
            Self::Remove { .. } => return None,
        })
    }
}

#[derive(Debug, Error)]
pub enum FileMutationError {
    #[error("file write failed for {path}: {source}")]
    Write {
        path: Utf8PathBuf,
        #[source]
        source: FsError,
    },
    #[error("file remove failed for {path}: {source}")]
    Remove {
        path: Utf8PathBuf,
        #[source]
        source: FsError,
    },
    #[error("filesystem error: {0}")]
    Fs(#[from] FsError),
    #[error("{cause}; file rollback failed: {}", failures.iter().map(|(path, error)| format!("{path}: {error}")).collect::<Vec<_>>().join("; "))]
    Rollback {
        #[source]
        cause: Box<FileMutationError>,
        failures: Vec<(Utf8PathBuf, FsError)>,
    },
}

/// Compare absolute outputs and relative mutations on the same basis.
/// A folded project root can also match a distinct sibling. Stripping
/// that prefix would give the sibling an empty key.
pub(crate) fn mutation_key(fs: &dyn ProjectFs) -> impl Fn(&Utf8Path) -> String + '_ {
    let root = fs
        .native_root()
        .and_then(Utf8Path::from_path)
        .filter(|root| root.is_absolute());
    move |path| match root {
        Some(root) if path.is_relative() => caseless(&root.join(path)),
        _ => caseless(path),
    }
}

/// Ordered mutations and their before-images. Restores only attempted paths.
pub struct FileMutationBatch<'a> {
    mutations: Vec<FileMutation<'a>>,
    originals: BTreeMap<PathKey, Vec<u8>>,
}

impl<'a> FileMutationBatch<'a> {
    /// Read every before-image before attempting any mutation.
    pub async fn prepare(
        fs: &dyn ProjectFs,
        mutations: Vec<FileMutation<'a>>,
    ) -> Result<Self, FsError> {
        let paths: Vec<Utf8PathBuf> = mutations
            .iter()
            .map(|mutation| mutation.path().to_owned())
            .collect();
        let reads = fs.read_batch_with_metadata(&paths).await?;
        let mut originals = BTreeMap::new();
        for (index, (path, read)) in paths.into_iter().zip(reads).enumerate() {
            match read {
                Ok((bytes, _)) => {
                    originals.insert(PathKey::from(path), bytes);
                }
                Err(error)
                    if error
                        .absent_before_write(
                            fs,
                            &path,
                            mutations[..index].iter().filter_map(|change| match change {
                                FileMutation::Remove { path } => Some(path.as_path()),
                                _ => None,
                            }),
                        )
                        .await => {}
                Err(error) => return Err(error),
            }
        }
        Ok(Self::from_originals(mutations, originals))
    }

    /// Reuse complete originals from conflict preflight; omitted paths were absent.
    pub fn from_originals(
        mutations: Vec<FileMutation<'a>>,
        originals: BTreeMap<PathKey, Vec<u8>>,
    ) -> Self {
        Self {
            mutations,
            originals,
        }
    }

    /// Publish the batch and return the number of existing files removed.
    pub async fn commit(self, fs: &dyn ProjectFs) -> Result<usize, FileMutationError> {
        self.commit_inner(fs, false, false).await
    }

    /// Stop at the first failure without attempting any later files.
    pub async fn commit_in_order(self, fs: &dyn ProjectFs) -> Result<usize, FileMutationError> {
        self.commit_inner(fs, false, true).await
    }

    /// Also read back written paths before accepting the publication.
    pub async fn commit_verified(self, fs: &dyn ProjectFs) -> Result<usize, FileMutationError> {
        self.commit_inner(fs, true, false).await
    }

    async fn commit_inner(
        self,
        fs: &dyn ProjectFs,
        verify: bool,
        in_order: bool,
    ) -> Result<usize, FileMutationError> {
        // Preserve order when mutations target the same file or a parent path,
        // also where a disk that ignores case takes two names for one.
        // Canonical strings compare bytewise; `Utf8Path` compares by component.
        let mixed = self
            .mutations
            .iter()
            .any(|change| change.path().is_absolute());
        let absolute = mutation_key(fs);
        let key = |path: &Utf8Path| {
            if mixed {
                absolute(path)
            } else {
                caseless(path)
            }
        };
        let keys = self
            .mutations
            .iter()
            .map(|mutation| key(mutation.path()))
            .collect::<Vec<_>>();
        let mut paths = HashSet::with_capacity(keys.len());
        if in_order
            || keys.iter().any(|key| !paths.insert(key.as_str()))
            || keys.iter().any(|key| {
                key.match_indices('/')
                    .any(|(index, _)| index > 0 && paths.contains(&key[..index]))
            })
        {
            return self.commit_serial(fs, verify, &keys, key).await;
        }

        // Skip removals whose targets are already absent (parallel exists probes).
        let skip_remove = stream::iter(self.mutations.iter().enumerate().filter_map(
            |(index, mutation)| match mutation {
                FileMutation::Remove { path } => Some((index, path.clone())),
                FileMutation::Write { .. }
                | FileMutation::WriteShared { .. }
                | FileMutation::Clone { .. } => None,
            },
        ))
        .map(|(index, path)| async move {
            let missing = !fs.exists(&path).await?;
            Ok::<_, FileMutationError>((index, missing))
        })
        .buffer_unordered(MUTATION_PARALLELISM)
        .try_collect::<Vec<_>>()
        .await?;
        let skip_remove = skip_remove
            .into_iter()
            .filter_map(|(index, missing)| missing.then_some(index))
            .collect::<BTreeSet<_>>();

        let active: Vec<usize> = (0..self.mutations.len())
            .filter(|index| !skip_remove.contains(index))
            .collect();

        // Apply active mutations concurrently. Writes use a coarse batch so
        // native hosts create unique parents once and avoid per-file tasks.
        // Every submitted path is attempted: on any failure, restore all paths
        // that ran (including the failing one).
        let mut write_indices = Vec::new();
        let mut write_items: Vec<(&Utf8Path, &[u8])> = Vec::new();
        let mut shared_indices = Vec::new();
        let mut shared_items: Vec<(&Utf8Path, SharedSource)> = Vec::new();
        let mut remove_indices = Vec::new();
        // Clones copy from a source on the same volume, one by one.
        let mut clone_indices = Vec::new();
        for &index in &active {
            match &self.mutations[index] {
                FileMutation::Write { path, bytes } => {
                    write_indices.push(index);
                    write_items.push((path.as_path(), *bytes));
                }
                FileMutation::WriteShared { path, bytes } => {
                    shared_indices.push(index);
                    shared_items.push((path.as_path(), bytes.clone()));
                }
                FileMutation::Clone { .. } => clone_indices.push(index),
                FileMutation::Remove { .. } => remove_indices.push(index),
            }
        }

        let mut attempted = Vec::with_capacity(active.len());
        let mut removed = 0usize;
        let mut cause = None;

        // Disjoint writes and removals (verified above) execute concurrently.
        let write_fut = async {
            if write_items.is_empty() {
                None
            } else {
                Some(fs.write_batch(&write_items).await)
            }
        };
        let shared_write_fut = async {
            if shared_items.is_empty() {
                None
            } else {
                Some(fs.write_batch_shared(&shared_items).await)
            }
        };
        let remove_fut = async {
            if remove_indices.is_empty() {
                Vec::new()
            } else {
                stream::iter(remove_indices.into_iter().map(|index| {
                    let path = self.mutations[index].path().to_owned();
                    async move {
                        let result = fs.remove_file(&path).await.map_err(|source| {
                            FileMutationError::Remove {
                                path: path.clone(),
                                source,
                            }
                        });
                        (index, path, result)
                    }
                }))
                .buffer_unordered(MUTATION_PARALLELISM)
                .collect::<Vec<_>>()
                .await
            }
        };
        let clone_fut = async {
            stream::iter(clone_indices.into_iter().map(|index| {
                let mutation = &self.mutations[index];
                async move {
                    let path = mutation.path().to_owned();
                    let result = match mutation.write(fs).await {
                        Some(result) => result.map_err(|source| FileMutationError::Write {
                            path: path.clone(),
                            source,
                        }),
                        None => Ok(()),
                    };
                    (index, path, result)
                }
            }))
            .buffer_unordered(MUTATION_PARALLELISM)
            .collect::<Vec<_>>()
            .await
        };
        let (write_result, shared_write_result, remove_outcomes, clone_outcomes) =
            futures_util::future::join4(write_fut, shared_write_fut, remove_fut, clone_fut).await;

        for (index, path, outcome) in clone_outcomes {
            attempted.push((index, path));
            if let Err(error) = outcome {
                cause.get_or_insert(error);
            }
        }

        for (indices, batch_result) in [
            (write_indices, write_result),
            (shared_indices, shared_write_result),
        ] {
            if let Some(batch_result) = batch_result {
                match batch_result {
                    Ok(write_outcomes) => {
                        for (index, outcome) in indices.into_iter().zip(write_outcomes) {
                            let path = self.mutations[index].path().to_owned();
                            attempted.push((index, path.clone()));
                            if let Err(source) = outcome {
                                if cause.is_none() {
                                    cause = Some(FileMutationError::Write { path, source });
                                }
                            }
                        }
                    }
                    Err(source) => {
                        // A whole-batch error (e.g. a panicked worker task) may
                        // leave sibling tasks' writes on disk; mark every write as
                        // attempted so rollback restores or removes them all.
                        for index in indices {
                            attempted.push((index, self.mutations[index].path().to_owned()));
                        }
                        if cause.is_none() {
                            cause = Some(FileMutationError::Fs(source));
                        }
                    }
                }
            }
        }

        for (index, path, outcome) in remove_outcomes {
            attempted.push((index, path));
            match outcome {
                Ok(()) => removed += 1,
                Err(error) => {
                    if cause.is_none() {
                        cause = Some(error);
                    }
                }
            }
        }

        if let Some(cause) = cause {
            return self.rollback(fs, attempted, cause).await;
        }

        attempted.sort_by_key(|(index, _)| *index);

        if verify {
            let writes: Vec<Utf8PathBuf> = self
                .mutations
                .iter()
                .filter_map(|mutation| match mutation {
                    FileMutation::Write { path, .. }
                    | FileMutation::WriteShared { path, .. }
                    | FileMutation::Clone { path, .. } => Some(path.clone()),
                    FileMutation::Remove { .. } => None,
                })
                .collect();
            if let Err(cause) = verify_written(fs, &writes).await {
                return self.rollback(fs, attempted, cause).await;
            }
        }
        Ok(removed)
    }

    async fn commit_serial(
        self,
        fs: &dyn ProjectFs,
        verify: bool,
        keys: &[String],
        key_for: impl Fn(&Utf8Path) -> String,
    ) -> Result<usize, FileMutationError> {
        let root = fs
            .native_root()
            .and_then(Utf8Path::from_path)
            .filter(|root| root.is_absolute());
        let mut independent = HashSet::new();
        let removes = |change: &FileMutation<'_>| matches!(change, FileMutation::Remove { .. });
        if self.mutations.iter().any(removes) {
            let project = key_for(Utf8Path::new(crate::layout::PROJECT_DIR));
            let internal = key_for(Utf8Path::new(crate::layout::INTERNAL_DIR));
            let mut parents = HashSet::new();
            let mut removals = HashSet::new();
            let mut windows_removals = HashSet::new();
            for (mutation, key) in self.mutations.iter().zip(keys) {
                if matches!(mutation, FileMutation::Remove { .. }) {
                    removals.insert(key.as_str());
                    if cfg!(windows) {
                        let path = mutation.path();
                        let full = root.map_or_else(|| path.to_owned(), |root| root.join(path));
                        windows_removals
                            .insert(crate::canonical_path_str(full.as_str()).to_uppercase());
                    }
                    continue;
                }
                // A folded key can put a separate output below a removed
                // file. Probe the authorized write before removal instead
                // of assuming its ancestors are also authorized outputs.
                let path = mutation.path();
                if path.is_absolute()
                    && key.match_indices('/').any(|(i,_)| removals.contains(&key[..i]))
                    // Windows can return NotFound for a child of a file.
                    // Keep tracking an exact or case-equivalent removal.
                    && !(cfg!(windows) && path.ancestors().skip(1).any(|parent| {
                        windows_removals.contains(&crate::canonical_path_str(parent.as_str()).to_uppercase())
                    }))
                    && fs.exists(path).await.is_ok()
                {
                    independent.insert(path);
                    continue;
                }
                parents.extend(key.match_indices('/').map(|(index, _)| &key[..index]));
            }
            for (mutation, key) in self.mutations.iter().zip(keys) {
                let FileMutation::Remove { path } = mutation else {
                    continue;
                };
                if !parents.contains(key.as_str()) || !self.originals.contains_path(path) {
                    continue;
                }
                // Restoring bytes cannot recreate a link or remove the
                // ignore file automatically created inside salp/.local.
                if fs.is_link(path).await? {
                    return Err(FsError::Other(format!(
                        "cannot replace link `{path}` with an output directory"
                    ))
                    .into());
                }
                if parents.contains(internal.as_str()) && (key == &project || key == &internal) {
                    return Err(FsError::Other(format!(
                        "cannot replace `{path}` with Salp's internal directory"
                    ))
                    .into());
                }
            }
        }
        let mut attempted = Vec::new();
        let mut removed = 0;
        // The emit root can be nested below a relative removal. Its
        // ancestors inside the project are accessible by relative path.
        fn project_path<'p>(root: Option<&Utf8Path>, path: &'p Utf8Path) -> &'p Utf8Path {
            root.and_then(|root| path.strip_prefix(root).ok())
                .unwrap_or(path)
        }
        let mut removed_paths = HashSet::new();
        // The folders above them.
        let mut emptied = HashSet::new();
        let result = async {
            for (mutation, key) in self.mutations.iter().zip(keys) {
                let path = mutation.path();
                let mut missing_parents = 0;
                if matches!(mutation, FileMutation::Remove { .. }) {
                    if !fs.exists(path).await? {
                        continue;
                    }
                    removed_paths.insert(key.as_str());
                    emptied.extend(key.match_indices('/').map(|(end, _)| &key[..end]));
                } else {
                    if emptied.contains(key.as_str()) {
                        self.remove_emptied_folder(fs, keys, key).await;
                    }
                    if let Some(depth) = key
                        .rmatch_indices('/')
                        .enumerate()
                        .filter_map(|(depth, (end, _))| {
                            removed_paths.contains(&key[..end]).then_some(depth)
                        })
                        .last()
                        .filter(|_| !independent.contains(path))
                    {
                        // Distinct Unicode names may share a key. Check as far as
                        // the outermost possible removal, stopping at an existing folder.
                        // The removed file may itself be the allowed emit root.
                        for parent in project_path(root, path).ancestors().skip(1).take(depth + 1) {
                            if parent.as_str().is_empty() || fs.exists(parent).await? {
                                break;
                            }
                            missing_parents += 1;
                        }
                    }
                }
                // A failed write/removal may already have changed its target.
                attempted.push((path, missing_parents));
                match mutation.write(fs).await {
                    Some(written) => written.map_err(|source| FileMutationError::Write {
                        path: path.to_owned(),
                        source,
                    })?,
                    None => {
                        fs.remove_file(path)
                            .await
                            .map_err(|source| FileMutationError::Remove {
                                path: path.to_owned(),
                                source,
                            })?;
                        removed += 1;
                    }
                }
            }
            if verify {
                let writes: Vec<Utf8PathBuf> = self
                    .mutations
                    .iter()
                    .filter_map(|mutation| match mutation {
                        FileMutation::Write { path, .. }
                        | FileMutation::WriteShared { path, .. }
                        | FileMutation::Clone { path, .. } => Some(path.clone()),
                        FileMutation::Remove { .. } => None,
                    })
                    .collect();
                verify_written(fs, &writes).await?;
            }
            Ok(removed)
        }
        .await;
        if let Err(cause) = result {
            let mut failures = Vec::new();
            for (path, missing_parents) in attempted.into_iter().rev() {
                let restored = match self.originals.get_path(path) {
                    Some(bytes) => fs.write(path, bytes).await,
                    None => fs.remove_file(path).await,
                };
                // Reverse creation order, leaving any nonempty directory alone.
                for directory in project_path(root, path)
                    .ancestors()
                    .skip(1)
                    .take(missing_parents)
                {
                    let _ = fs.remove_empty_dir(directory).await;
                }
                if let Err(error) = restored {
                    failures.push((path.to_owned(), error));
                }
            }
            return Err(if failures.is_empty() {
                cause
            } else {
                FileMutationError::Rollback {
                    cause: Box::new(cause),
                    failures,
                }
            });
        }
        result
    }

    /// Removes the folder with this key, whose files were removed, so that a
    /// file can take its place. It stays if it holds anything else.
    async fn remove_emptied_folder(&self, fs: &dyn ProjectFs, keys: &[String], folder: &str) {
        for (mutation, key) in self.mutations.iter().zip(keys) {
            let FileMutation::Remove { path } = mutation else {
                continue;
            };
            if !crate::is_below(key, folder) {
                continue;
            }
            let depth = key[folder.len()..].matches('/').count();
            for parent in path.ancestors().skip(1).take(depth) {
                if fs.remove_empty_dir(parent).await.is_err() {
                    break;
                }
            }
        }
    }

    async fn rollback(
        self,
        fs: &dyn ProjectFs,
        mut attempted: Vec<(usize, Utf8PathBuf)>,
        cause: FileMutationError,
    ) -> Result<usize, FileMutationError> {
        attempted.sort_by_key(|(index, _)| *index);
        attempted.dedup_by(|left, right| left.1 == right.1);
        let mut failures = Vec::new();
        for (_, path) in attempted.into_iter().rev() {
            let restored = match self.originals.get_path(&path) {
                Some(bytes) => fs.write(&path, bytes).await,
                None => fs.remove_file(&path).await,
            };
            if let Err(error) = restored {
                failures.push((path, error));
            }
        }
        Err(if failures.is_empty() {
            cause
        } else {
            FileMutationError::Rollback {
                cause: Box::new(cause),
                failures,
            }
        })
    }
}

/// A key that names of one file share on a disk that ignores case. Now and then
/// other names share it too: how letters beyond ASCII fold depends on the disk,
/// so all of them count as alike.
pub fn caseless(path: &Utf8Path) -> String {
    let path = crate::canonical_path_str(path.as_str());
    let mut key = String::with_capacity(path.len());
    let mut was_ascii = true;
    for byte in path.bytes() {
        if byte.is_ascii() {
            key.push(char::from(byte.to_ascii_lowercase()));
        } else if was_ascii {
            key.push('?');
        }
        was_ascii = byte.is_ascii();
    }
    key
}

/// Fail when a written path is no longer a file. A few writes are probed by
/// path; more share one listing of their parent, so nothing is read back. A name
/// the listing lacks is probed by path before it counts as missing: a
/// case-insensitive volume keeps an existing file's authored spelling.
async fn verify_written(
    fs: &dyn ProjectFs,
    writes: &[Utf8PathBuf],
) -> Result<(), FileMutationError> {
    // Key by raw `&str` instead of `&Utf8Path` to avoid component-walking
    // `Ord` comparisons on every file in large batches.
    let mut by_parent: BTreeMap<&str, (&Utf8Path, Vec<&Utf8Path>)> = BTreeMap::new();
    for path in writes {
        let parent = path.parent().unwrap_or(Utf8Path::new(""));
        by_parent
            .entry(parent.as_str())
            .or_insert_with(|| (parent, Vec::new()))
            .1
            .push(path);
    }
    let mut small_paths = Vec::new();
    let mut large_dirs = Vec::new();
    for (_, (parent, paths)) in by_parent {
        if paths.len() <= PROBE_WRITES_PER_DIRECTORY {
            small_paths.extend(paths);
        } else {
            large_dirs.push((parent, paths));
        }
    }
    if !small_paths.is_empty() {
        if fs.native_root().is_some() {
            // Native `metadata_batch` runs `stat` in coarse blocking chunks
            // without reading file contents.
            let owned: Vec<Utf8PathBuf> = small_paths.iter().map(|p| (*p).to_owned()).collect();
            let metas = fs.metadata_batch(&owned).await?;
            for (path, meta) in small_paths.into_iter().zip(metas) {
                if !matches!(meta, Some(found) if !found.is_dir) {
                    probe_written(fs, path).await?;
                }
            }
        } else {
            stream::iter(small_paths.into_iter().map(|path| probe_written(fs, path)))
                .buffer_unordered(MUTATION_PARALLELISM)
                .try_collect::<Vec<_>>()
                .await?;
        }
    }
    if large_dirs.is_empty() {
        return Ok(());
    }
    stream::iter(large_dirs.into_iter().map(|(parent, paths)| async move {
        let listed = match fs.read_dir(parent).await {
            Ok(entries) => entries,
            Err(FsError::NotFound { .. }) => Vec::new(),
            Err(source) => return Err(FileMutationError::Fs(source)),
        };
        let files: BTreeSet<&str> = listed
            .iter()
            .filter(|entry| !entry.is_dir)
            .map(|entry| entry.name.as_str())
            .collect();
        for path in paths {
            if path.file_name().is_some_and(|name| files.contains(name)) {
                continue;
            }
            probe_written(fs, path).await?;
        }
        Ok(())
    }))
    .buffer_unordered(MUTATION_PARALLELISM)
    .try_collect::<Vec<_>>()
    .await
    .map(|_| ())
}

/// `exists` and `is_dir` are required of every backend, so unlike a default
/// `metadata` they never read the output back.
async fn probe_written(fs: &dyn ProjectFs, path: &Utf8Path) -> Result<(), FileMutationError> {
    let file = match fs.exists(path).await {
        Ok(true) => fs.is_dir(path).await.map(|is_dir| !is_dir),
        other => other,
    };
    match file {
        Ok(true) => Ok(()),
        Ok(false) | Err(FsError::NotFound { .. }) => Err(FileMutationError::Write {
            path: path.to_owned(),
            source: FsError::Write {
                path: path.to_owned(),
                message: "written output missing after commit".into(),
            },
        }),
        Err(source) => Err(FileMutationError::Fs(source)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{DirEntry, FsFuture, MemFs};
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct FaultFs {
        inner: MemFs,
        writes: AtomicUsize,
        removals: AtomicUsize,
        /// Fail primary writes of this path (after a partial write lands).
        fail_write_path: Option<&'static str>,
        /// Fail restore writes that put back this path's original bytes.
        fail_restore_path: Option<&'static str>,
        deny_read: Option<&'static str>,
        /// List names in another case, as a case-insensitive volume may.
        list_uppercase: bool,
    }

    impl FaultFs {
        fn new(
            fail_write_path: Option<&'static str>,
            fail_restore_path: Option<&'static str>,
        ) -> Self {
            Self {
                inner: MemFs::with_files([
                    ("a", b"old a".as_slice()),
                    ("b", b"old b".as_slice()),
                    ("obsolete", b"old obsolete".as_slice()),
                ]),
                writes: AtomicUsize::new(0),
                removals: AtomicUsize::new(0),
                fail_write_path,
                fail_restore_path,
                deny_read: None,
                list_uppercase: false,
            }
        }
    }

    impl ProjectFs for FaultFs {
        fn read<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<u8>> {
            if self.deny_read == Some(path.as_str()) {
                Box::pin(async move {
                    Err(FsError::PermissionDenied {
                        path: path.to_owned(),
                        message: "injected read failure".into(),
                    })
                })
            } else {
                self.inner.read(path)
            }
        }
        fn write<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> FsFuture<'a, ()> {
            Box::pin(async move {
                self.writes.fetch_add(1, Ordering::SeqCst);
                if self.fail_restore_path == Some(path.as_str()) && bytes.starts_with(b"old ") {
                    return Err(FsError::Write {
                        path: path.to_owned(),
                        message: "injected restore failure".into(),
                    });
                }
                if self.fail_write_path == Some(path.as_str()) && !bytes.starts_with(b"old ") {
                    self.inner.write(path, b"partial write").await?;
                    return Err(FsError::Write {
                        path: path.to_owned(),
                        message: "injected partial write".into(),
                    });
                }
                if bytes == b"disappear" {
                    return self.inner.remove_file(path).await;
                }
                self.inner.write(path, bytes).await
            })
        }
        fn remove_file<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
            self.removals.fetch_add(1, Ordering::SeqCst);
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
                let mut entries = self.inner.read_dir(path).await?;
                if self.list_uppercase {
                    for entry in &mut entries {
                        entry.name = entry.name.to_uppercase();
                    }
                }
                Ok(entries)
            })
        }
    }

    fn changes() -> Vec<FileMutation<'static>> {
        vec![
            FileMutation::Remove {
                path: "obsolete".into(),
            },
            FileMutation::Write {
                path: "a".into(),
                bytes: b"new a",
            },
            FileMutation::Write {
                path: "created".into(),
                bytes: b"new file",
            },
            FileMutation::Write {
                path: "b".into(),
                bytes: b"new b",
            },
        ]
    }

    #[cfg(feature = "native")]
    struct TestDirectory(std::path::PathBuf);

    #[cfg(feature = "native")]
    impl TestDirectory {
        fn new(label: &str) -> Self {
            let path = std::env::temp_dir().join(format!("salp-fs-{label}-{}", std::process::id()));
            std::fs::create_dir(&path).unwrap();
            Self(path)
        }
    }

    #[cfg(feature = "native")]
    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[cfg(feature = "native")]
    #[tokio::test]
    async fn unrelated_unicode_removals_do_not_limit_rollback() {
        let root = &TestDirectory::new("unicode").0;
        let fs = crate::NativeFs::new(root);
        let cat = Utf8Path::new("pack/猫");
        let dog = Utf8Path::new("pack/犬/tools");
        fs.write(cat, b"cat").await.unwrap();
        fs.write(dog, b"dog").await.unwrap();
        let child = cat.join("tools/x");
        let batch = FileMutationBatch::prepare(
            &fs,
            vec![
                FileMutation::Remove { path: cat.into() },
                FileMutation::Remove { path: dog.into() },
                FileMutation::Write {
                    path: child.clone(),
                    bytes: b"new",
                },
                FileMutation::Remove { path: child },
            ],
        )
        .await;
        if let Ok(batch) = batch {
            assert!(batch.commit_verified(&fs).await.is_err());
        }
        assert_eq!(fs.read(cat).await.unwrap(), b"cat");
        assert_eq!(fs.read(dog).await.unwrap(), b"dog");
    }

    #[cfg(feature = "native")]
    #[tokio::test]
    async fn rollback_removes_the_new_parents_of_a_path_that_shares_an_emptied_key() {
        let root = &TestDirectory::new("unicode-parents").0;
        let fs = crate::NativeFs::new(root);
        // The names share a key, so `猫/sub` seems to replace the folder `犬/sub`.
        let cat = Utf8Path::new("pack/猫");
        let dog = Utf8Path::new("pack/犬/sub/old");
        fs.write(cat, b"cat").await.unwrap();
        fs.write(dog, b"dog").await.unwrap();
        let blocked = Utf8Path::new("blocked");
        fs.create_dir_all(blocked).await.unwrap();
        let removals = [cat, dog].map(|path| FileMutation::Remove { path: path.into() });
        let writes = [cat.join("sub"), blocked.into()];
        let writes = writes.map(|path| FileMutation::Write {
            path,
            bytes: b"new",
        });
        let originals = [(cat, b"cat"), (dog, b"dog")]
            .map(|(path, bytes)| (PathKey::from(path), bytes.to_vec()));
        let batch = FileMutationBatch::from_originals(
            removals.into_iter().chain(writes).collect(),
            originals.into(),
        );
        batch.commit(&fs).await.unwrap_err();
        assert_eq!(fs.read(cat).await.unwrap(), b"cat");
        assert_eq!(fs.read(dog).await.unwrap(), b"dog");
    }

    #[cfg(all(feature = "native", unix))]
    #[tokio::test]
    async fn a_failed_transition_preserves_the_link_at_the_output_root() {
        let root = &TestDirectory::new("linked").0;
        std::fs::write(root.join("stored"), b"before").unwrap();
        let out = root.join("out");
        std::os::unix::fs::symlink("stored", &out).unwrap();
        let fs = crate::NativeFs::new(root).for_outputs([out.clone()]);
        let path = Utf8Path::from_path(&out).unwrap();
        let batch = FileMutationBatch::prepare(
            &fs,
            vec![
                FileMutation::Remove { path: path.into() },
                FileMutation::Write {
                    path: path.join("x"),
                    bytes: b"new",
                },
                FileMutation::Remove {
                    path: path.join("x"),
                },
            ],
        )
        .await;
        if let Ok(batch) = batch {
            assert!(batch.commit_verified(&fs).await.is_err());
        }
        assert_eq!(
            std::fs::read_link(&out).unwrap(),
            std::path::Path::new("stored")
        );
        assert_eq!(std::fs::read(out).unwrap(), b"before");
    }

    #[cfg(feature = "native")]
    #[tokio::test]
    async fn a_relative_removal_can_precede_an_absolute_child_write() {
        let root = &TestDirectory::new("mixed").0;
        let fs = crate::NativeFs::new(root).for_outputs([root.clone()]);
        let file = Utf8Path::new("pack/items");
        fs.write(file, b"before").await.unwrap();
        let child = Utf8Path::from_path(root).unwrap().join(file).join("x");
        let batch = FileMutationBatch::prepare(
            &fs,
            vec![
                FileMutation::Remove { path: file.into() },
                FileMutation::Write {
                    path: child.clone(),
                    bytes: b"new",
                },
            ],
        )
        .await
        .unwrap();
        assert_eq!(batch.commit_verified(&fs).await.unwrap(), 1);
        assert_eq!(fs.read(&child).await.unwrap(), b"new");
    }

    #[cfg(feature = "native")]
    #[tokio::test]
    async fn absolute_sibling_of_a_unicode_project_survives_rollback() {
        let root = &TestDirectory::new("unicode-root").0;
        let project = root.join("猫");
        std::fs::create_dir(&project).unwrap();
        let output = root.join("犬");
        std::fs::write(&output, b"before").unwrap();
        let fs = crate::NativeFs::new(&project).for_outputs([output.clone()]);
        let path = Utf8Path::from_path(&output).unwrap();
        let batch = FileMutationBatch::prepare(
            &fs,
            vec![
                FileMutation::Remove { path: path.into() },
                FileMutation::Write {
                    path: path.join("x"),
                    bytes: b"new",
                },
                FileMutation::Remove {
                    path: path.join("x"),
                },
            ],
        )
        .await;
        if let Ok(batch) = batch {
            assert!(batch.commit_verified(&fs).await.is_err());
        }
        assert_eq!(std::fs::read(output).unwrap(), b"before");
    }

    #[cfg(feature = "native")]
    #[tokio::test]
    async fn absolute_child_below_a_relative_removal_uses_the_nested_output_root() {
        for verify_failure in [false, true] {
            let root = &TestDirectory::new("nested-output").0;
            let file = Utf8Path::new("pack/items");
            let output = root.join(file).join("sub");
            let child = Utf8Path::from_path(&output).unwrap().join("x");
            let fs = crate::NativeFs::new(root).for_outputs([output]);
            fs.write(file, b"before").await.unwrap();
            let mut edits = vec![
                FileMutation::Remove { path: file.into() },
                FileMutation::Write {
                    path: child.clone(),
                    bytes: b"new",
                },
            ];
            if verify_failure {
                edits.push(FileMutation::Remove {
                    path: child.clone(),
                });
            }
            let batch = FileMutationBatch::prepare(&fs, edits).await.unwrap();
            let result = batch.commit_verified(&fs).await;
            if verify_failure {
                assert!(result.is_err());
                assert_eq!(fs.read(file).await.unwrap(), b"before");
            } else {
                assert_eq!(result.unwrap(), 1);
                assert_eq!(fs.read(&child).await.unwrap(), b"new");
            }
        }
    }

    #[cfg(feature = "native")]
    #[tokio::test]
    async fn unrelated_unicode_output_roots_can_publish_together() {
        let root = &TestDirectory::new("distinct-outputs").0;
        let project = root.join("猫");
        std::fs::create_dir(&project).unwrap();
        let old = root.join("犬");
        let output = root.join("鳥/sub");
        std::fs::write(&old, b"before").unwrap();
        let fs = crate::NativeFs::new(&project).for_outputs([old.clone(), output.clone()]);
        let child = Utf8Path::from_path(&output).unwrap().join("x");
        let batch = FileMutationBatch::prepare(
            &fs,
            vec![
                FileMutation::Remove {
                    path: Utf8Path::from_path(&old).unwrap().into(),
                },
                FileMutation::Write {
                    path: child.clone(),
                    bytes: b"new",
                },
            ],
        )
        .await
        .unwrap();
        assert_eq!(batch.commit_verified(&fs).await.unwrap(), 1);
        assert!(!old.exists());
        assert_eq!(fs.read(&child).await.unwrap(), b"new");
    }

    #[cfg(feature = "native")]
    #[tokio::test]
    async fn rollback_preserves_files_across_absolute_project_aliases() {
        let root = &TestDirectory::new("alias").0;
        let project = root.join("project");
        std::fs::create_dir_all(&project).unwrap();
        let other = root.join("Project");
        if !other.exists() {
            return;
        }
        let fs = crate::NativeFs::new(&project).for_outputs([root.clone()]);
        for name in ["pack/items", "salp/.local"] {
            let file = Utf8Path::from_path(&project).unwrap().join(name);
            let alias = Utf8Path::from_path(&other).unwrap().join(name);
            let child = file.join("x");
            fs.write(&file, b"old").await.unwrap();
            let batch = FileMutationBatch::prepare(
                &fs,
                vec![
                    FileMutation::Remove { path: alias },
                    FileMutation::Write {
                        path: child.clone(),
                        bytes: b"new",
                    },
                    FileMutation::Remove { path: child },
                ],
            )
            .await
            .unwrap();
            assert!(batch.commit_verified(&fs).await.is_err());
            assert_eq!(fs.read(&file).await.unwrap(), b"old");
        }
    }

    #[cfg(feature = "native")]
    #[tokio::test]
    async fn absolute_internal_paths_cannot_replace_the_original_file() {
        let root = &TestDirectory::new("internal").0;
        let fs = crate::NativeFs::new(root).for_outputs([root.clone()]);
        let file = Utf8Path::from_path(root).unwrap().join("salp/.local");
        let child = file.join("state/x");
        fs.write(&file, b"old").await.unwrap();
        let batch = FileMutationBatch::prepare(
            &fs,
            vec![
                FileMutation::Remove { path: file.clone() },
                FileMutation::Write {
                    path: child.clone(),
                    bytes: b"new",
                },
                FileMutation::Remove { path: child },
            ],
        )
        .await
        .unwrap();
        let error = batch.commit_verified(&fs).await.unwrap_err();
        let restored = fs.read(&file).await;
        assert_eq!(restored.unwrap(), b"old");
        assert!(
            matches!(error, FileMutationError::Fs(_)) && error.to_string().contains(file.as_str()),
            "{error}"
        );
    }

    #[cfg(feature = "native")]
    #[tokio::test]
    async fn absolute_emit_root_does_not_probe_its_parent() {
        let root = &TestDirectory::new("emit").0;
        let file = Utf8Path::from_path(root).unwrap().join("out");
        let child = file.join("pack/x");
        let fs = crate::NativeFs::new(root).for_outputs([root.join("out")]);
        fs.write(&file, b"old").await.unwrap();
        let batch = FileMutationBatch::prepare(
            &fs,
            vec![
                FileMutation::Remove { path: file },
                FileMutation::Write {
                    path: child.clone(),
                    bytes: b"new",
                },
            ],
        )
        .await
        .unwrap();
        let result = batch.commit_verified(&fs).await;
        let written = fs.read(&child).await;
        assert_eq!(result.unwrap(), 1);
        assert_eq!(written.unwrap(), b"new");
    }

    #[cfg(feature = "native")]
    #[tokio::test]
    async fn a_native_file_can_become_a_directory_in_one_batch() {
        replace_native_file("pack/items", "same").await;
    }

    #[cfg(feature = "native")]
    #[tokio::test]
    async fn a_removed_parent_can_change_case_on_an_insensitive_disk() {
        replace_native_file("pack/Items", "case").await;
    }

    #[cfg(feature = "native")]
    async fn replace_native_file(name: &str, label: &str) {
        let root = &TestDirectory::new(&format!("replace-{label}")).0;
        let fs = crate::NativeFs::new(root);
        let file = Utf8Path::new(name);
        let child = Utf8Path::new("pack/items/tools/sword.json");
        fs.write(file, b"old").await.unwrap();
        let result = FileMutationBatch::prepare(
            &fs,
            vec![
                FileMutation::Remove { path: file.into() },
                FileMutation::Write {
                    path: child.into(),
                    bytes: b"new",
                },
            ],
        )
        .await;
        let batch = result.unwrap();
        assert_eq!(batch.commit_verified(&fs).await.unwrap(), 1);
        assert_eq!(fs.read(child).await.unwrap(), b"new");
    }

    #[cfg(feature = "native")]
    #[tokio::test]
    async fn a_native_directory_can_become_a_file_unless_it_holds_other_files() {
        for other in [false, true] {
            let root = &TestDirectory::new(&format!("folder-{other}")).0;
            let fs = crate::NativeFs::new(root);
            let folder = Utf8Path::new("pack/items");
            let files = ["pack/items/a/b/1", "pack/items/a/2", "pack/items/c/3"];
            for file in files {
                fs.write(Utf8Path::new(file), b"old").await.unwrap();
            }
            let kept = Utf8Path::new("pack/items/a/kept");
            if other {
                fs.write(kept, b"kept").await.unwrap();
            }
            let mut changes =
                Vec::from(files.map(|path| FileMutation::Remove { path: path.into() }));
            changes.push(FileMutation::Write {
                path: folder.into(),
                bytes: b"new",
            });
            let batch = FileMutationBatch::prepare(&fs, changes).await.unwrap();
            let result = batch.commit_verified(&fs).await;
            if other {
                result.unwrap_err();
                for file in files {
                    assert_eq!(fs.read(Utf8Path::new(file)).await.unwrap(), b"old");
                }
                assert_eq!(fs.read(kept).await.unwrap(), b"kept");
            } else {
                assert_eq!(result.unwrap(), 3);
                assert_eq!(fs.read(folder).await.unwrap(), b"new");
            }
        }
    }

    #[cfg(feature = "native")]
    #[tokio::test]
    async fn a_failed_file_to_directory_transition_restores_the_original() {
        check_rollback("pack/items", "pack/items/tools/sword.json", "plain").await;
    }

    #[cfg(feature = "native")]
    #[tokio::test]
    async fn rollback_matches_a_dot_prefixed_child_to_the_removed_file() {
        check_rollback("pack/items", "./pack/items/tools/sword.json", "dot").await;
    }

    #[cfg(feature = "native")]
    #[tokio::test]
    async fn rollback_matches_a_parent_with_different_case() {
        check_rollback("pack/Items", "pack/items/tools/sword.json", "case").await;
    }

    #[cfg(feature = "native")]
    #[tokio::test]
    async fn rollback_cannot_replace_the_file_at_the_internal_root_with_an_ignore_file() {
        check_rollback("salp/.local", "./salp/.local/state/x", "internal").await;
        check_rollback("salp", "salp/.local/state/x", "salp").await;
    }

    #[tokio::test]
    async fn no_file_system_replaces_the_file_at_the_internal_root() {
        let fs = crate::MemFs::with_files([("salp/.local", "old")]);
        let file = Utf8Path::new("salp/.local");
        let changes = vec![
            FileMutation::Remove { path: file.into() },
            FileMutation::Write {
                path: file.join("x"),
                bytes: b"new",
            },
        ];
        let batch = FileMutationBatch::prepare(&fs, changes).await.unwrap();
        let error = batch.commit(&fs).await.unwrap_err();
        assert!(matches!(error, FileMutationError::Fs(_)), "{error}");
        assert_eq!(fs.read(file).await.unwrap(), b"old");
    }

    #[cfg(feature = "native")]
    async fn check_rollback(name: &str, child: &str, label: &str) {
        let root = &TestDirectory::new(&format!("restore-{label}")).0;
        let fs = crate::NativeFs::new(root);
        let file = Utf8Path::new(name);
        fs.write(file, b"old").await.unwrap();
        fs.create_dir_all(Utf8Path::new("blocked")).await.unwrap();
        let batch = FileMutationBatch::from_originals(
            vec![
                FileMutation::Remove { path: file.into() },
                FileMutation::Write {
                    path: child.into(),
                    bytes: b"new",
                },
                FileMutation::Write {
                    path: "blocked".into(),
                    bytes: b"fail",
                },
            ],
            BTreeMap::from([(PathKey::from(file), b"old".to_vec())]),
        );
        let error = batch.commit(&fs).await.unwrap_err();
        let restored = fs.read(file).await;
        assert_eq!(restored.unwrap(), b"old");
        if crate::layout::is_internal(&crate::canonical_path_str(child)) {
            assert!(
                matches!(error, FileMutationError::Fs(_)) && error.to_string().contains(name),
                "{error}"
            );
        }
    }

    #[tokio::test]
    async fn a_name_changing_only_in_case_is_removed_before_it_is_written() {
        for (old, new) in [
            ("pack/Entities/cow.json", "pack/entities/cow.json"),
            ("pack/Items", "pack/items/sword.json"),
            ("pack/\u{c4}.json", "pack/\u{e4}.json"),
        ] {
            let fs = crate::CaselessFs::default();
            fs.write(Utf8Path::new(old), b"old").await.unwrap();
            let batch = FileMutationBatch::prepare(
                &fs,
                vec![
                    FileMutation::Remove { path: old.into() },
                    FileMutation::Write {
                        path: new.into(),
                        bytes: b"new",
                    },
                ],
            )
            .await
            .unwrap();
            assert_eq!(batch.commit_verified(&fs).await.unwrap(), 1, "{new}");
            assert_eq!(fs.read(Utf8Path::new(new)).await.unwrap(), b"new");
        }
    }

    #[tokio::test]
    async fn partial_write_restores_overwrites_removals_and_new_files() {
        let fs = FaultFs::new(Some("b"), None);
        let failure = FileMutationBatch::prepare(&fs, changes())
            .await
            .unwrap()
            .commit(&fs)
            .await
            .unwrap_err();
        assert!(matches!(failure, FileMutationError::Write { path, .. } if path == "b"));
        for (path, original) in [
            ("a", b"old a".as_slice()),
            ("b", b"old b".as_slice()),
            ("obsolete", b"old obsolete".as_slice()),
        ] {
            assert_eq!(fs.inner.read(Utf8Path::new(path)).await.unwrap(), original);
        }
        assert!(!fs.inner.exists(Utf8Path::new("created")).await.unwrap());
    }

    #[tokio::test]
    async fn recovery_failure_preserves_the_primary_error_and_continues_restoring() {
        let fs = FaultFs::new(Some("b"), Some("b"));
        let failure = FileMutationBatch::prepare(&fs, changes())
            .await
            .unwrap()
            .commit(&fs)
            .await
            .unwrap_err();
        let FileMutationError::Rollback { cause, failures } = failure else {
            panic!("expected rollback failure");
        };
        assert!(cause.to_string().contains("injected partial write"));
        assert_eq!(failures.len(), 1);
        assert_eq!(failures[0].0, Utf8Path::new("b"));
        assert!(failures[0]
            .1
            .to_string()
            .contains("injected restore failure"));
        assert_eq!(fs.inner.read(Utf8Path::new("a")).await.unwrap(), b"old a");
        assert_eq!(
            fs.inner.read(Utf8Path::new("obsolete")).await.unwrap(),
            b"old obsolete"
        );
        assert!(!fs.inner.exists(Utf8Path::new("created")).await.unwrap());
    }

    #[tokio::test]
    async fn failed_new_file_is_removed_even_when_the_write_partially_succeeded() {
        let fs = FaultFs::new(Some("created"), None);
        let failure = FileMutationBatch::prepare(
            &fs,
            vec![FileMutation::Write {
                path: "created".into(),
                bytes: b"new",
            }],
        )
        .await
        .unwrap()
        .commit(&fs)
        .await
        .unwrap_err();
        assert!(matches!(failure, FileMutationError::Write { .. }));
        assert!(!fs.inner.exists(Utf8Path::new("created")).await.unwrap());
    }

    #[tokio::test]
    async fn unreadable_before_image_aborts_before_any_mutation() {
        let mut fs = FaultFs::new(None, None);
        fs.deny_read = Some("b");
        assert!(matches!(
            FileMutationBatch::prepare(&fs, changes()).await,
            Err(FsError::PermissionDenied { .. })
        ));
        assert_eq!(fs.writes.load(Ordering::SeqCst), 0);
        assert_eq!(fs.removals.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn missing_written_file_restores_the_same_batch() {
        let fs = FaultFs::new(None, None);
        let failure = FileMutationBatch::prepare(
            &fs,
            vec![
                FileMutation::Remove {
                    path: "obsolete".into(),
                },
                FileMutation::Write {
                    path: "b".into(),
                    bytes: b"disappear",
                },
            ],
        )
        .await
        .unwrap()
        .commit_verified(&fs)
        .await
        .unwrap_err();
        assert!(
            matches!(failure, FileMutationError::Write { path, source: FsError::Write { message, .. } }
            if path == "b" && message == "written output missing after commit")
        );
        assert_eq!(fs.inner.read(Utf8Path::new("b")).await.unwrap(), b"old b");
        assert_eq!(
            fs.inner.read(Utf8Path::new("obsolete")).await.unwrap(),
            b"old obsolete"
        );
    }

    #[tokio::test]
    async fn verification_lists_directories_without_reading_outputs_back() {
        let mut fs = FaultFs::new(None, None);
        fs.deny_read = Some("a");
        let batch = FileMutationBatch::from_originals(
            vec![
                FileMutation::Write {
                    path: "a".into(),
                    bytes: b"new a",
                },
                FileMutation::Write {
                    path: "pack/entities/cow.json".into(),
                    bytes: b"{}",
                },
            ],
            BTreeMap::from([("a".into(), b"old a".to_vec())]),
        );
        assert_eq!(batch.commit_verified(&fs).await.unwrap(), 0);
        assert_eq!(fs.inner.read(Utf8Path::new("a")).await.unwrap(), b"new a");
        assert_eq!(
            fs.inner
                .read(Utf8Path::new("pack/entities/cow.json"))
                .await
                .unwrap(),
            b"{}"
        );
    }

    #[tokio::test]
    async fn verification_probes_names_a_listing_spells_differently() {
        let mut fs = FaultFs::new(None, None);
        fs.list_uppercase = true;
        let write = |bytes| {
            vec![FileMutation::Write {
                path: "b".into(),
                bytes,
            }]
        };
        let batch = FileMutationBatch::prepare(&fs, write(b"new b"))
            .await
            .unwrap();
        assert_eq!(batch.commit_verified(&fs).await.unwrap(), 0);
        let failure = FileMutationBatch::prepare(&fs, write(b"disappear"))
            .await
            .unwrap()
            .commit_verified(&fs)
            .await
            .unwrap_err();
        assert!(matches!(failure, FileMutationError::Write { path, .. } if path == "b"));
        assert_eq!(fs.inner.read(Utf8Path::new("b")).await.unwrap(), b"new b");
    }

    #[tokio::test]
    async fn validated_originals_are_reused_without_another_read() {
        let mut fs = FaultFs::new(None, None);
        fs.deny_read = Some("a");
        let batch = FileMutationBatch::from_originals(
            vec![
                FileMutation::Write {
                    path: "a".into(),
                    bytes: b"new a",
                },
                FileMutation::Remove {
                    path: "missing".into(),
                },
            ],
            BTreeMap::from([("a".into(), b"old a".to_vec())]),
        );
        assert_eq!(batch.commit(&fs).await.unwrap(), 0);
        assert_eq!(fs.inner.read(Utf8Path::new("a")).await.unwrap(), b"new a");
    }

    #[tokio::test]
    async fn whole_batch_write_error_rolls_back_partial_writes() {
        struct BatchFailFs {
            inner: MemFs,
        }
        impl ProjectFs for BatchFailFs {
            fn read<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<u8>> {
                self.inner.read(path)
            }
            fn write<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> FsFuture<'a, ()> {
                self.inner.write(path, bytes)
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
                self.inner.read_dir(path)
            }

            fn write_batch<'a>(
                &'a self,
                files: &'a [(&'a Utf8Path, &'a [u8])],
            ) -> FsFuture<'a, Vec<Result<(), FsError>>> {
                Box::pin(async move {
                    // Simulate one sibling task writing before another panics.
                    if let Some((first_path, first_bytes)) = files.first() {
                        self.inner.write(first_path, first_bytes).await?;
                    }
                    Err(FsError::Other("blocking task panicked".into()))
                })
            }
        }

        let fs = BatchFailFs {
            inner: MemFs::with_files([
                ("existing.json", b"original".as_slice()),
                ("keep.json", b"keep".as_slice()),
            ]),
        };
        let batch = FileMutationBatch::prepare(
            &fs,
            vec![
                FileMutation::Write {
                    path: "existing.json".into(),
                    bytes: b"overwritten",
                },
                FileMutation::Write {
                    path: "brand_new.json".into(),
                    bytes: b"created",
                },
                FileMutation::Remove {
                    path: "keep.json".into(),
                },
            ],
        )
        .await
        .unwrap();
        let err = batch.commit(&fs).await.unwrap_err();
        assert!(matches!(err, FileMutationError::Fs(FsError::Other(_))));
        assert_eq!(
            fs.inner.read(Utf8Path::new("existing.json")).await.unwrap(),
            b"original"
        );
        assert!(!fs
            .inner
            .exists(Utf8Path::new("brand_new.json"))
            .await
            .unwrap());
        // Removals must not have run after the write batch failed.
        assert_eq!(
            fs.inner.read(Utf8Path::new("keep.json")).await.unwrap(),
            b"keep"
        );
    }

    #[cfg(feature = "native")]
    #[tokio::test]
    async fn native_write_batch_partial_failure_rolls_back_writes() {
        let stamp = std::process::id();
        let dir = std::env::temp_dir().join(format!("salp-fs-mutation-rollback-{stamp}"));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("existing.json"), b"before").unwrap();
        let fs = crate::NativeFs::new(&dir);

        let mut writes = vec![
            FileMutation::Write {
                path: "existing.json".into(),
                bytes: b"after",
            },
            FileMutation::Write {
                path: "blocker/child.json".into(),
                bytes: b"blocked",
            },
        ];
        writes.extend((0..14).map(|index| FileMutation::Write {
            path: format!("fresh/created-{index}.json").into(),
            bytes: b"new",
        }));
        let batch = FileMutationBatch::prepare(&fs, writes).await.unwrap();
        // Place a blocker file after prepare so `write_batch` fails partway through commit.
        std::fs::write(dir.join("blocker"), b"file").unwrap();
        let err = batch.commit(&fs).await.unwrap_err();
        let cause = match &err {
            FileMutationError::Rollback { cause, .. } => cause.as_ref(),
            other => other,
        };
        assert!(
            matches!(cause, FileMutationError::Write { ref path, .. } if path == "blocker/child.json"),
            "unexpected error: {err:?}"
        );
        assert_eq!(std::fs::read(dir.join("existing.json")).unwrap(), b"before");
        for index in 0..14 {
            assert!(!dir.join(format!("fresh/created-{index}.json")).exists());
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn clones_copy_an_unchanged_source_and_write_bytes_otherwise() {
        let fs = crate::MemFs::with_files([("src/a.bin", b"source".as_slice())]);
        let found = fs.metadata(Utf8Path::new("src/a.bin")).await.unwrap();
        let clone = |path: &str, length: u64, bytes: &'static [u8]| FileMutation::Clone {
            path: path.into(),
            from: "src/a.bin".into(),
            length,
            modified_ns: found.modified_ns,
            bytes,
        };
        let batch = FileMutationBatch::prepare(
            &fs,
            vec![
                clone("out/same.bin", found.len, b"source"),
                // The source no longer has the length it was read with.
                clone("out/stale.bin", found.len + 1, b"prepared"),
            ],
        )
        .await
        .unwrap();
        batch.commit_verified(&fs).await.unwrap();
        assert_eq!(
            fs.read(Utf8Path::new("out/same.bin")).await.unwrap(),
            b"source"
        );
        assert_eq!(
            fs.read(Utf8Path::new("out/stale.bin")).await.unwrap(),
            b"prepared"
        );
    }

    #[tokio::test]
    async fn write_shared_commits_and_verifies_on_native_fs() {
        let stamp = std::process::id();
        let dir = std::env::temp_dir().join(format!("salp-fm-shared-{stamp}"));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let fs = crate::NativeFs::new(&dir).for_outputs([std::path::PathBuf::from("out")]);
        let mut mutations: Vec<FileMutation<'_>> = (0..12)
            .map(|i| FileMutation::WriteShared {
                path: format!("out/many/f{i:02}.json").into(),
                bytes: format!("{{\"i\":{i}}}").into(),
            })
            .collect();
        mutations.push(FileMutation::WriteShared {
            path: "out/few/single.json".into(),
            bytes: "{\"single\":true}".into(),
        });
        let batch = FileMutationBatch::prepare(&fs, mutations).await.unwrap();
        batch.commit_verified(&fs).await.unwrap();
        assert_eq!(
            std::fs::read(dir.join("out/many/f11.json")).unwrap(),
            b"{\"i\":11}"
        );
        assert_eq!(
            std::fs::read(dir.join("out/few/single.json")).unwrap(),
            b"{\"single\":true}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
