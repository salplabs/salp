use std::path::{Path, PathBuf};

use camino::{Utf8Path, Utf8PathBuf};
use tokio::fs;

use crate::path_util::{project_child, project_path};
use crate::{DirEntry, FileVersion, FsError, FsFuture, FsMetadata, ProjectFs, Walk, WalkFile};

/// Native filesystem rooted at `root`. Relative paths are resolved under it.
///
/// Absolute paths are rejected by default. Call [`NativeFs::for_outputs`]
/// to allow absolute emit targets (for example Minecraft `com.mojang` folders)
/// that must stay outside the project tree for development builds.
#[derive(Debug, Clone)]
pub struct NativeFs {
    root: PathBuf,
    /// Allowed output roots. Mutations refuse links below each root.
    emit_roots: Vec<PathBuf>,
    /// `salp/.local/.gitignore` is known to exist, so writes below `salp/.local` skip
    /// the check. Shared by clones, which have the same root.
    internal_ignored: std::sync::Arc<std::sync::atomic::AtomicBool>,
    extensions: Option<crate::InstalledExtensions>,
}

impl NativeFs {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self {
            root: root.into(),
            emit_roots: Vec::new(),
            internal_ignored: Default::default(),
            extensions: None,
        }
    }

    pub fn with_extensions(mut self, extensions: crate::InstalledExtensions) -> Self {
        self.extensions = Some(extensions);
        self
    }

    /// A filesystem for build outputs under `roots`, relative to the project or
    /// absolute. Absolute paths are allowed below absolute roots, and
    /// writes and removals under any root refuse symlinks and junctions below
    /// it, so outputs never land in sources or outside their target.
    pub fn for_outputs(mut self, roots: impl IntoIterator<Item = PathBuf>) -> Self {
        self.emit_roots = roots
            .into_iter()
            .filter_map(|root| {
                if root.is_absolute() {
                    Some(root)
                } else if crate::has_root_or_prefix(&root) {
                    None
                } else {
                    Some(self.root.join(root))
                }
            })
            .collect();
        self
    }

    pub fn cwd() -> Result<Self, FsError> {
        let cwd = std::env::current_dir()
            .map_err(|e| FsError::from_io(".".into(), "locate working directory", e))?;
        Ok(Self::new(cwd))
    }

    /// Absolute root used to resolve project-relative paths.
    pub fn root(&self) -> &Path {
        &self.root
    }

    fn resolve(&self, path: &Utf8Path) -> Result<PathBuf, FsError> {
        // Relative `..` segments are rejected so explorer/source paths cannot
        // jailbreak. Absolute paths are only allowed under configured emit roots
        // (Minecraft `com.mojang` development packs, CLI `--target`, etc.).
        if path
            .components()
            .any(|component| matches!(component, camino::Utf8Component::ParentDir))
        {
            return Err(FsError::Other(format!(
                "path `{path}` escapes the project directory"
            )));
        }
        if crate::has_root_or_prefix(path.as_std_path()) {
            let absolute = path.as_std_path();
            if absolute.is_absolute()
                && self
                    .emit_roots
                    .iter()
                    .any(|root| absolute.starts_with(root))
            {
                return Ok(absolute.to_path_buf());
            }
            return Err(FsError::Other(format!(
                "path `{path}` escapes the project directory"
            )));
        }
        if path.as_str() == "." || path.as_str().is_empty() {
            Ok(self.root.clone())
        } else {
            Ok(self.root.join(path.as_std_path()))
        }
    }

    /// Before creating `directory`, keep `salp/.local` out of git when `directory`
    /// is inside it. Best effort: a missing ignore file never fails the write.
    ///
    /// Creating `salp/.local` itself is one `mkdir` that usually finds it: when it
    /// does not, `salp/.local` was deleted (perhaps outside Salp, by `git clean`)
    /// and its ignore file with it, so the file is written again.
    async fn prepare_internal(&self, directory: &Path) {
        use std::sync::atomic::Ordering;
        let internal = self.root.join(crate::layout::INTERNAL_DIR);
        if !directory.starts_with(&internal) {
            return;
        }
        match fs::create_dir(&internal).await {
            Ok(()) => self.internal_ignored.store(false, Ordering::Relaxed),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            // `salp` or the project root is missing, and `salp/.local` with it.
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                self.internal_ignored.store(false, Ordering::Relaxed);
                if fs::create_dir_all(&internal).await.is_err() {
                    return;
                }
            }
            // The caller's own create reports it.
            Err(_) => return,
        }
        if self.internal_ignored.load(Ordering::Relaxed) {
            return;
        }
        // `create_new` leaves a file the user edited alone.
        let opened = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(self.root.join(crate::layout::IGNORE_FILE))
            .await;
        let ignored = match opened {
            Ok(mut file) => {
                use tokio::io::AsyncWriteExt;
                file.write_all(crate::layout::IGNORE_CONTENTS.as_bytes())
                    .await
                    .is_ok()
            }
            Err(error) => error.kind() == std::io::ErrorKind::AlreadyExists,
        };
        self.internal_ignored.store(ignored, Ordering::Relaxed);
    }

    /// Check `salp/.local` again after removing `path`, if that took its ignore file.
    fn forget_ignore(&self, path: &Utf8Path) {
        if path == crate::layout::INTERNAL_DIR || path == crate::layout::IGNORE_FILE {
            self.internal_ignored
                .store(false, std::sync::atomic::Ordering::Relaxed);
        }
    }

    /// [`Self::resolve_mut`] reusing verified non-symlink directories and
    /// known-missing prefixes across a batch so deep output trees avoid
    /// repeating `lstat` on every ancestor component of every file.
    fn resolve_mut_cached(
        &self,
        path: &Utf8Path,
        verified_dirs: &mut std::collections::HashSet<PathBuf>,
        missing_prefixes: &mut std::collections::HashSet<PathBuf>,
    ) -> Result<PathBuf, FsError> {
        let full = self.resolve(path)?;
        let Some(root) = self.emit_roots.iter().find(|root| full.starts_with(root)) else {
            return Ok(full);
        };
        let rel = full.strip_prefix(root).expect("full path starts with root");
        let mut components = rel.components().peekable();
        let mut current = root.clone();
        while let Some(part) = components.next() {
            current.push(part);
            let is_leaf = components.peek().is_none();
            if missing_prefixes.contains(&current) {
                break;
            }
            if !is_leaf && verified_dirs.contains(&current) {
                continue;
            }
            match std::fs::symlink_metadata(&current) {
                // Windows reports junctions as links too.
                Ok(metadata) if metadata.file_type().is_symlink() => {
                    return Err(FsError::Other(format!(
                        "refusing to write `{path}` through the link `{}`",
                        current.display()
                    )));
                }
                Ok(metadata) => {
                    if !is_leaf || metadata.is_dir() {
                        verified_dirs.insert(current.clone());
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    missing_prefixes.insert(current);
                    break;
                }
                Err(error) => return Err(FsError::from_io(path.to_owned(), "read", error)),
            }
        }
        Ok(full)
    }

    /// Create each unique parent directory in `parents` once, returning the
    /// set that succeeded so write workers skip redundant `create_dir_all`.
    async fn create_parents_batch(
        &self,
        parents: std::collections::HashSet<PathBuf>,
    ) -> Result<std::sync::Arc<std::collections::HashSet<PathBuf>>, FsError> {
        use std::collections::HashSet;
        use std::sync::Arc;
        if parents.is_empty() {
            return Ok(Arc::new(HashSet::new()));
        }
        let parent_list: Vec<PathBuf> = parents.into_iter().collect();
        // One ignore file covers every parent inside `salp/.local`.
        if let Some(parent) = parent_list
            .iter()
            .find(|parent| parent.starts_with(self.root.join(crate::layout::INTERNAL_DIR)))
        {
            self.prepare_internal(parent).await;
        }
        let parent_outcomes = in_blocking_tasks(parent_list, |parent| {
            (parent.clone(), std::fs::create_dir_all(parent).is_ok())
        })
        .await?;
        let ok: HashSet<PathBuf> = parent_outcomes
            .into_iter()
            .filter_map(|(parent, created)| created.then_some(parent))
            .collect();
        Ok(Arc::new(ok))
    }

    /// Create each unique parent directory once, then write payloads in bounded
    /// coarse blocking chunks instead of spawning two tasks per file. `share`
    /// gives a payload to the task that writes it.
    async fn write_files<B: AsRef<[u8]> + Sync>(
        &self,
        files: &[(&Utf8Path, B)],
        share: impl Fn(&B) -> crate::SharedSource + Send + Sync,
    ) -> Result<Vec<Result<(), FsError>>, FsError> {
        use std::collections::HashSet;
        use std::sync::{atomic::Ordering, Arc};

        const CONCURRENT_TASKS: usize = 4;
        const MIN_ITEMS_PER_CHUNK: usize = 4;
        const MAX_BYTES_PER_CHUNK: usize = 8 * 1024 * 1024;

        let mut results: Vec<Option<Result<(), FsError>>> = Vec::with_capacity(files.len());
        let mut resolved = Vec::with_capacity(files.len());
        let mut parents = HashSet::new();
        let mut verified_dirs = HashSet::new();
        let mut missing_prefixes = HashSet::new();

        for (index, (path, bytes)) in files.iter().enumerate() {
            // Like `write`, never through a link inside a guarded target.
            match self.resolve_mut_cached(path, &mut verified_dirs, &mut missing_prefixes) {
                Ok(full) => {
                    if let Some(parent) = full.parent() {
                        if !parent.as_os_str().is_empty() {
                            parents.insert(parent.to_path_buf());
                        }
                    }
                    resolved.push((index, *path, full, bytes));
                    results.push(None);
                }
                Err(error) => results.push(Some(Err(error))),
            }
        }

        let created_parents = self.create_parents_batch(parents).await?;

        // Partition into bounded-memory chunks so large binary/audio
        // outputs never duplicate the entire batch in RAM at once, while
        // keeping up to `CONCURRENT_TASKS` coarse blocking tasks active.
        let target_items = resolved
            .len()
            .div_ceil(CONCURRENT_TASKS)
            .max(MIN_ITEMS_PER_CHUNK);
        type WriteChunkOutcome = (usize, Result<(), FsError>);
        let mut in_flight: std::collections::VecDeque<
            tokio::task::JoinHandle<Vec<WriteChunkOutcome>>,
        > = std::collections::VecDeque::with_capacity(CONCURRENT_TASKS);
        let mut batch_err: Option<FsError> = None;
        // A write that runs out of space empties the file it replaces, so the
        // rest of the batch is left alone then.
        let full_disk = Arc::new(std::sync::atomic::AtomicBool::new(false));

        let mut cursor = 0usize;
        while cursor < resolved.len() {
            let mut chunk_end = cursor;
            let mut chunk_bytes = 0usize;
            while chunk_end < resolved.len() {
                let file_bytes = resolved[chunk_end].3.as_ref().len();
                if chunk_end > cursor
                    && (chunk_end - cursor >= target_items
                        || chunk_bytes.saturating_add(file_bytes) > MAX_BYTES_PER_CHUNK)
                {
                    break;
                }
                chunk_bytes = chunk_bytes.saturating_add(file_bytes);
                chunk_end += 1;
            }

            let entries: Vec<_> = resolved[cursor..chunk_end]
                .iter()
                .map(|(index, path, full, bytes)| {
                    (*index, (*path).to_owned(), full.clone(), share(bytes))
                })
                .collect();
            cursor = chunk_end;

            let created_parents = Arc::clone(&created_parents);
            let full_disk = Arc::clone(&full_disk);
            in_flight.push_back(tokio::task::spawn_blocking(move || {
                entries
                    .into_iter()
                    .map(|(index, path, full, bytes)| {
                        if let Some(parent) = full.parent() {
                            if !parent.as_os_str().is_empty() && !created_parents.contains(parent) {
                                if let Err(error) = std::fs::create_dir_all(parent) {
                                    return (
                                        index,
                                        Err(FsError::from_io(
                                            path.clone(),
                                            "create directory",
                                            error,
                                        )),
                                    );
                                }
                            }
                        }
                        let result = if full_disk.load(Ordering::Relaxed) {
                            Err(std::io::ErrorKind::StorageFull.into())
                        } else {
                            write_file(&full, bytes.bytes()).map(drop)
                        };
                        if let Err(error) = &result {
                            if error.kind() == std::io::ErrorKind::StorageFull {
                                full_disk.store(true, Ordering::Relaxed);
                            }
                        }
                        let result = result.map_err(|error| FsError::from_io(path, "write", error));
                        (index, result)
                    })
                    .collect()
            }));

            if in_flight.len() >= CONCURRENT_TASKS {
                if let Some(handle) = in_flight.pop_front() {
                    match handle.await {
                        Ok(outcomes) => {
                            for (index, outcome) in outcomes {
                                results[index] = Some(outcome);
                            }
                        }
                        Err(error) if batch_err.is_none() => {
                            batch_err =
                                Some(FsError::Other(format!("filesystem task failed: {error}")));
                        }
                        Err(_) => {}
                    }
                }
            }
        }

        while let Some(handle) = in_flight.pop_front() {
            match handle.await {
                Ok(outcomes) => {
                    for (index, outcome) in outcomes {
                        results[index] = Some(outcome);
                    }
                }
                Err(error) if batch_err.is_none() => {
                    batch_err = Some(FsError::Other(format!("filesystem task failed: {error}")));
                }
                Err(_) => {}
            }
        }
        if let Some(error) = batch_err {
            return Err(error);
        }

        Ok(results
            .into_iter()
            .map(|result| result.expect("every path is written or failed to resolve"))
            .collect())
    }

    /// [`Self::resolve`] for a mutation, refusing links below a guarded root.
    /// The root itself may be a link, such as a relocated `com.mojang`.
    fn resolve_mut(&self, path: &Utf8Path) -> Result<PathBuf, FsError> {
        self.resolve_mut_cached(path, &mut Default::default(), &mut Default::default())
    }

    /// Keep directory I/O on one blocking task. Tokio's per-entry futures add
    /// scheduling overhead even when directory entries carry the file type.
    fn walk_sync(
        &self,
        root: &Utf8Path,
        ignored: &[&str],
        identities: bool,
    ) -> Result<Walk, FsError> {
        let full = self.resolve(root)?;
        let metadata = match std::fs::metadata(&full) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(Walk::default())
            }
            Err(error) => return Err(FsError::from_io(root.to_owned(), "read", error)),
        };
        // Scoped to this walk: do not cache roots across directory replacement
        // or symlink retargeting between workspace refreshes.
        let physical_root = identities
            .then(|| std::fs::canonicalize(&self.root).ok())
            .flatten();
        let identity = |physical: &Path| {
            physical_root
                .as_ref()
                .and_then(|root| physical.strip_prefix(root).ok())
                .and_then(|relative| Utf8PathBuf::from_path_buf(relative.to_owned()).ok())
                .map(project_path)
        };
        if !metadata.is_dir() {
            let file = WalkFile {
                path: root.to_owned(),
                physical: identities
                    .then(|| {
                        std::fs::canonicalize(&full)
                            .ok()
                            .and_then(|physical| identity(&physical))
                    })
                    .flatten(),
            };
            return Ok(Walk {
                files: vec![file],
                folders: None,
                links: Vec::new(),
            });
        }
        let mut files = Vec::new();
        let mut folders = identities.then(Vec::new);
        let mut links = Vec::new();
        let mut level = vec![WalkDirectory {
            path: root.to_owned(),
            physical: None,
            ancestors: Vec::new(),
        }];
        // The directories of one depth are independent, so threads share them.
        // The final sort makes the order they finish in irrelevant.
        while !level.is_empty() {
            let visit = |directory: &WalkDirectory| {
                self.visit_directory(directory, ignored, identities, &identity)
            };
            let visits = if level.len() < WALK_PARALLEL_MIN {
                level.iter().map(visit).collect()
            } else {
                parallel_map(&level, visit)
            };
            let mut next = Vec::new();
            for (directory, visit) in level.iter().zip(visits) {
                let visit = visit?;
                match (&mut folders, visit.modified_ns) {
                    (Some(folders), Some(modified)) => {
                        folders.push((directory.path.clone(), modified));
                    }
                    _ => folders = None,
                }
                files.extend(visit.files);
                links.extend(visit.links);
                next.extend(visit.directories);
            }
            level = next;
        }
        files.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(Walk {
            files,
            folders,
            links,
        })
    }

    /// The files and directories directly in one directory of a walk.
    fn visit_directory(
        &self,
        directory: &WalkDirectory,
        ignored: &[&str],
        identities: bool,
        identity: &impl Fn(&Path) -> Option<Utf8PathBuf>,
    ) -> Result<Visit, FsError> {
        let mut visit = Visit::default();
        let physical = match &directory.physical {
            Some(path) => path.clone(),
            None => match std::fs::canonicalize(self.resolve(&directory.path)?) {
                Ok(path) => path,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(visit),
                Err(error) => {
                    return Err(FsError::from_io(
                        directory.path.clone(),
                        "canonicalize directory",
                        error,
                    ))
                }
            },
        };
        // Linked packages may live outside the project. Keep aliases, but
        // suppress cycles only along this traversal branch.
        if directory.ancestors.contains(&physical) {
            return Ok(visit);
        }
        let mut ancestors = directory.ancestors.clone();
        ancestors.push(physical.clone());
        let directory_identity = identity(&physical);
        let read_error = |error| FsError::from_io(directory.path.clone(), "read directory", error);
        if identities {
            // Before listing, so a change meanwhile gives the folder another time.
            visit.modified_ns = std::fs::metadata(&physical)
                .ok()
                .and_then(|metadata| fs_metadata(&metadata).modified_ns);
        }
        // Sorting names first keeps each directory's output ordered, so the
        // final path sort merges runs instead of comparing full paths for
        // every unordered entry.
        let entries = match std::fs::read_dir(&physical) {
            // Deleted since it was found, as above.
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(visit),
            entries => entries.map_err(read_error)?,
        };
        let mut entries = entries
            .map(|entry| {
                let entry = entry.map_err(read_error)?;
                Ok((entry.file_name(), entry))
            })
            .collect::<Result<Vec<_>, FsError>>()?;
        entries.sort_by(|a, b| a.0.cmp(&b.0));
        for (name, entry) in entries {
            let name = name
                .to_str()
                .ok_or_else(|| FsError::Other("non UTF-8 source path".into()))?;
            let path = project_child(&directory.path, name);
            let kind = entry
                .file_type()
                .map_err(|error| FsError::from_io(path.clone(), "read directory", error))?;
            let is_symlink = kind.is_symlink();
            if is_symlink {
                visit.modified_ns = None;
                visit.links.push(path.clone());
            }
            let is_dir = if is_symlink {
                match std::fs::metadata(entry.path()) {
                    Ok(metadata) => metadata.is_dir(),
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                    Err(error) => return Err(FsError::from_io(path, "read directory", error)),
                }
            } else {
                kind.is_dir()
            };
            if is_dir {
                if !crate::prunes_entry(
                    name,
                    directory.path.as_str().is_empty() || directory.path == ".",
                    ignored,
                ) {
                    visit.directories.push(WalkDirectory {
                        path,
                        physical: (!is_symlink).then(|| physical.join(name)),
                        ancestors: ancestors.clone(),
                    });
                }
            } else {
                let physical = if !identities {
                    None
                } else if is_symlink {
                    // A file link can target generated output even when its
                    // parent directory is authored source.
                    std::fs::canonicalize(entry.path())
                        .ok()
                        .and_then(|path| identity(&path))
                } else {
                    directory_identity
                        .as_ref()
                        .map(|directory| project_child(directory, name))
                };
                visit.files.push(WalkFile { path, physical });
            }
        }
        Ok(visit)
    }

    fn walk<'a>(
        &'a self,
        root: &'a Utf8Path,
        ignored: &'a [&'a str],
        identities: bool,
    ) -> FsFuture<'a, Walk> {
        Box::pin(async move {
            let fs = self.clone();
            let root = root.to_owned();
            let ignored = ignored
                .iter()
                .map(|name| (*name).to_owned())
                .collect::<Vec<_>>();
            tokio::task::spawn_blocking(move || {
                let ignored = ignored.iter().map(String::as_str).collect::<Vec<_>>();
                fs.walk_sync(&root, &ignored, identities)
            })
            .await
            .map_err(|error| FsError::Other(format!("filesystem walk task failed: {error}")))?
        })
    }

    fn to_utf8(path: &Path) -> Result<Utf8PathBuf, FsError> {
        Utf8PathBuf::from_path_buf(path.to_path_buf())
            .map_err(|p| FsError::Other(format!("path is not valid UTF-8: {}", p.display())))
    }
}

/// Levels of a walk with fewer directories are read on one thread, as starting
/// others takes longer.
const WALK_PARALLEL_MIN: usize = 16;

/// A directory a walk has reached but not read.
struct WalkDirectory {
    path: Utf8PathBuf,
    /// Known without a system call below a directory that isn't a link.
    physical: Option<PathBuf>,
    /// The physical directories this one was reached through.
    ancestors: Vec<PathBuf>,
}

/// What one directory of a walk holds.
#[derive(Default)]
struct Visit {
    files: Vec<WalkFile>,
    directories: Vec<WalkDirectory>,
    links: Vec<Utf8PathBuf>,
    /// `None` if the time doesn't tell whether a walk would find the same here.
    modified_ns: Option<u128>,
}

/// Map items on a few threads, keeping their order.
fn parallel_map<T: Sync, R: Send>(items: &[T], map: impl Fn(&T) -> R + Sync) -> Vec<R> {
    let threads = std::thread::available_parallelism().map_or(1, |count| count.get().min(8));
    let chunk = items.len().div_ceil(threads * 4);
    let chunks: Vec<_> = items.chunks(chunk).collect();
    let next = std::sync::atomic::AtomicUsize::new(0);
    let work = || {
        let mut done = Vec::new();
        loop {
            let index = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let Some(items) = chunks.get(index) else {
                return done;
            };
            done.push((index, items.iter().map(&map).collect::<Vec<_>>()));
        }
    };
    let mut done = std::thread::scope(|scope| {
        let others: Vec<_> = (1..threads).map(|_| scope.spawn(work)).collect();
        let mut done = work();
        for other in others {
            done.extend(other.join().expect("a walk thread panicked"));
        }
        done
    });
    done.sort_unstable_by_key(|(index, _)| *index);
    done.into_iter().flat_map(|(_, items)| items).collect()
}

/// Replace what a file has, like `std::fs::write`.
///
/// An existing file isn't emptied first: cutting off what is too long and writing
/// over the rest takes half the time, as the blocks are not freed in between.
fn write_file(path: &Path, bytes: &[u8]) -> std::io::Result<std::fs::File> {
    use std::io::Write;
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        // Emptying an empty file still sets its time.
        .truncate(bytes.is_empty())
        .open(path)?;
    let before = file.metadata()?.len();
    // Cut it before writing: Windows refuses that while another program has the
    // file mapped, and then nothing has changed yet.
    if before > bytes.len() as u64 {
        file.set_len(bytes.len() as u64)?;
    }
    if let Err(error) = file.write_all(bytes) {
        // Never leave a mix of old and new.
        if before > 0 {
            let _ = file.set_len(0);
        }
        return Err(error);
    }
    Ok(file)
}

/// [`write_file`] for what can't be built again: a full disk leaves the old text.
///
/// The end of a longer text needs space for sure, so it comes first. The rest can
/// need some too, as a file may share its blocks with a copy or a snapshot. A file
/// that is replaced instead would lose its links and tags, and give its folder a
/// new time, after which discovery walks the project again.
///
/// `sync` is [`on_disk`] for what the user saves. On a full disk, APFS accepts new
/// text for a file that shares its blocks and drops it later; only `fsync` tells.
/// Tests pass an error here, as that takes a full volume with a cloned file.
fn save_over(
    file: &mut std::fs::File,
    bytes: &[u8],
    mut write: impl FnMut(&mut std::fs::File, &[u8]) -> std::io::Result<()>,
    sync: impl FnOnce(&std::fs::File) -> std::io::Result<()>,
) -> std::io::Result<()> {
    use std::io::{Read, Seek, SeekFrom, Write};
    let mut old = Vec::new();
    file.read_to_end(&mut old)?;
    if old.is_empty() && bytes.is_empty() {
        return file.set_modified(std::time::SystemTime::now());
    }
    let (start, end) = bytes.split_at(bytes.len().min(old.len()));
    let save = || {
        if !end.is_empty() {
            write(file, end)?;
        }
        file.rewind()?;
        write(file, start)?;
        if bytes.len() < old.len() {
            file.set_len(bytes.len() as u64)?;
        }
        sync(file)
    };
    save().inspect_err(|_| {
        // What was written over has blocks of its own by now. Where that ended,
        // this can fail as well, but from there on the old text is still there.
        let _ = file.seek(SeekFrom::Start(0));
        let _ = file.write_all(&old);
        let _ = file.set_len(old.len() as u64);
    })
}

/// [`save_over`] for the file at `path`. A new one that fails is gone again.
fn save_file(
    path: &Path,
    bytes: &[u8],
    write: impl FnMut(&mut std::fs::File, &[u8]) -> std::io::Result<()>,
    sync: impl FnOnce(&std::fs::File) -> std::io::Result<()>,
) -> std::io::Result<()> {
    use std::io::ErrorKind::{AlreadyExists, NotFound};
    let mut existing = std::fs::OpenOptions::new();
    existing.read(true).write(true);
    let mut file = match existing.open(path) {
        Err(error) if error.kind() == NotFound => {
            match existing.clone().create_new(true).open(path) {
                Ok(mut file) => {
                    return save_over(&mut file, bytes, write, sync)
                        .inspect_err(|_| remove_created(&file, path));
                }
                // Another program was faster.
                Err(error) if error.kind() == AlreadyExists => existing.open(path)?,
                Err(error) => return Err(error),
            }
        }
        file => file?,
    };
    save_over(&mut file, bytes, write, sync)
}

/// [`ProjectFs::save`] for a file that is already open, for reading and writing.
pub fn save_open_file(file: &mut std::fs::File, bytes: &[u8]) -> std::io::Result<()> {
    std::io::Seek::rewind(file)?;
    save_over(file, bytes, std::io::Write::write_all, on_disk)
}

/// Wait until the system has given a file's contents to the disk. On macOS,
/// `sync_data` would also wait for the disk to empty its own cache.
fn on_disk(file: &std::fs::File) -> std::io::Result<()> {
    #[cfg(target_os = "macos")]
    let synced = {
        use std::os::fd::AsRawFd;
        unsafe extern "C" {
            fn fsync(file: std::ffi::c_int) -> std::ffi::c_int;
        }
        // SAFETY: the file is open.
        match unsafe { fsync(file.as_raw_fd()) } {
            0 => Ok(()),
            _ => Err(std::io::Error::last_os_error()),
        }
    };
    #[cfg(not(target_os = "macos"))]
    let synced = file.sync_data();
    use std::io::ErrorKind::{InvalidInput, Unsupported};
    // Some network volumes can't tell.
    synced.or_else(|error| match error.kind() {
        InvalidInput | Unsupported => Ok(()),
        _ => Err(error),
    })
}

impl NativeFs {
    fn save_synced<'a>(
        &'a self,
        path: &'a Utf8Path,
        bytes: &'a [u8],
        sync: fn(&std::fs::File) -> std::io::Result<()>,
    ) -> FsFuture<'a, ()> {
        Box::pin(async move {
            let full = self.resolve_mut(path)?;
            if let Some(parent) = full.parent() {
                self.prepare_internal(parent).await;
                fs::create_dir_all(parent)
                    .await
                    .map_err(|e| FsError::from_io(path.to_owned(), "create directory", e))?;
            }
            let bytes = bytes.to_vec();
            tokio::task::spawn_blocking(move || {
                save_file(&full, &bytes, std::io::Write::write_all, sync)
            })
            .await
            .map_err(|error| FsError::Other(format!("filesystem task failed: {error}")))?
            .map_err(|e| FsError::from_io(path.to_owned(), "write", e))
        })
    }
}

impl ProjectFs for NativeFs {
    fn installed_extensions(&self) -> Option<&crate::InstalledExtensions> {
        self.extensions.as_ref()
    }

    fn lock_file<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, crate::WriteLock> {
        Box::pin(async move {
            let full = self.resolve_mut(path)?;
            if let Some(parent) = path.parent() {
                self.create_dir_all(parent).await?;
            }
            let file = fs::OpenOptions::new()
                .create(true)
                .truncate(false)
                .write(true)
                .open(full)
                .await
                .map_err(|error| FsError::from_io(path.to_owned(), "open lock", error))?
                .into_std()
                .await;
            file.try_lock()
                .map_err(|error| FsError::from_io(path.to_owned(), "lock", error.into()))?;
            Ok(crate::WriteLock::new(file))
        })
    }

    /// Try a different spelling of the root. When its name has no ASCII
    /// letters, use an entry inside the project on the same filesystem.
    fn case_insensitive(&self) -> FsFuture<'_, bool> {
        Box::pin(async move {
            let root = fs::canonicalize(&self.root)
                .await
                .map_err(|error| FsError::Other(format!("canonicalize root: {error}")))?;
            let failed = |error| FsError::from_io(".".into(), "detect case sensitivity", error);
            // The name of a mount point belongs to its parent volume.
            // There, compare entries inside the directory instead.
            if let Some(other) = flipped_case(&root) {
                if !is_volume_root(&root).await.map_err(failed)? {
                    return same_entry(&root, &other).await.map_err(failed);
                }
            }
            let mut entries = fs::read_dir(&root).await.map_err(failed)?;
            while let Some(entry) = entries.next_entry().await.map_err(failed)? {
                let path = entry.path();
                let Some(other) = flipped_case(&path) else {
                    continue;
                };
                if !same_entry(&path, &other).await.map_err(failed)? {
                    return Ok(false);
                }
                // Hard links may share an inode but still have separate names.
                // This was the first entry with letters, so the other spelling
                // can only appear later in the listing.
                if !entry.file_type().await.map_err(failed)?.is_dir() {
                    while let Some(next) = entries.next_entry().await.map_err(failed)? {
                        if next.path() == other {
                            return Ok(false);
                        }
                    }
                }
                return Ok(true);
            }
            Err(FsError::Other(
                "no name available to detect case sensitivity".into(),
            ))
        })
    }

    fn same_output_folder<'a>(
        &'a self,
        left: &'a Utf8Path,
        right: &'a Utf8Path,
    ) -> FsFuture<'a, bool> {
        Box::pin(async move {
            let a = self.resolve(left)?;
            let b = self.resolve(right)?;
            let failed = |error| FsError::from_io(left.to_owned(), "compare output folders", error);
            let mut different_child = false;
            for (a, b) in a.ancestors().zip(b.ancestors()) {
                if fs::try_exists(a).await.map_err(failed)? {
                    if a != b && !same_entry(a, b).await.map_err(failed)? {
                        return Ok(false);
                    }
                    // Directory names can alias on the parent volume even
                    // when missing descendants are on a case-sensitive mount.
                    return if different_child {
                        NativeFs::new(a).case_insensitive().await
                    } else {
                        Ok(true)
                    };
                }
                if a != b && fs::try_exists(b).await.map_err(failed)? {
                    return Ok(false);
                }
                different_child |= a.file_name() != b.file_name();
            }
            self.case_insensitive().await
        })
    }

    fn canonicalize<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Utf8PathBuf> {
        Box::pin(async move {
            let root = fs::canonicalize(&self.root)
                .await
                .map_err(|e| FsError::from_io(path.to_owned(), "canonicalize", e))?;
            let physical = fs::canonicalize(self.resolve(path)?)
                .await
                .map_err(|e| FsError::from_io(path.to_owned(), "canonicalize", e))?;
            let relative = physical.strip_prefix(&root).map_err(|_| {
                FsError::Other(format!(
                    "path `{path}` resolves outside the project directory"
                ))
            })?;
            Utf8PathBuf::from_path_buf(relative.to_owned())
                .map(project_path)
                .map_err(|_| FsError::Other("non UTF-8 canonical source path".into()))
        })
    }

    /// The root is resolved once and each directory once per task: a file
    /// that is not a symlink resolves to its resolved directory plus its
    /// name, which one `lstat` confirms, while resolving the full path
    /// walks every component.
    fn canonicalize_batch<'a>(
        &'a self,
        paths: &'a [Utf8PathBuf],
    ) -> FsFuture<'a, Vec<Option<Utf8PathBuf>>> {
        Box::pin(async move {
            let Ok(root) = fs::canonicalize(&self.root).await else {
                return Ok(vec![None; paths.len()]);
            };
            let full = paths.iter().map(|path| self.resolve(path).ok()).collect();
            let directories =
                std::sync::Arc::new(std::sync::Mutex::new(std::collections::HashMap::<
                    PathBuf,
                    Option<PathBuf>,
                >::new()));
            in_blocking_tasks(full, move |full: &Option<PathBuf>| {
                let full = full.as_ref()?;
                let physical = match (full.parent(), full.file_name()) {
                    (Some(parent), Some(name))
                        if !std::fs::symlink_metadata(full)
                            .ok()?
                            .file_type()
                            .is_symlink() =>
                    {
                        let cached = directories.lock().ok()?.get(parent).cloned();
                        let directory = match cached {
                            Some(directory) => directory,
                            None => {
                                let directory = std::fs::canonicalize(parent).ok();
                                directories
                                    .lock()
                                    .ok()?
                                    .insert(parent.to_owned(), directory.clone());
                                directory
                            }
                        };
                        directory?.join(name)
                    }
                    _ => std::fs::canonicalize(full).ok()?,
                };
                let relative = physical.strip_prefix(&root).ok()?;
                Utf8PathBuf::from_path_buf(relative.to_owned())
                    .ok()
                    .map(project_path)
            })
            .await
        })
    }
    fn read<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<u8>> {
        Box::pin(async move {
            let full = self.resolve(path)?;
            fs::read(&full)
                .await
                .map_err(|error| FsError::from_io(path.to_owned(), "read", error))
        })
    }

    fn read_with_metadata<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, (Vec<u8>, FsMetadata)> {
        Box::pin(async move {
            let full = self.resolve(path)?;
            let relative = path.to_owned();
            // One blocking task and one open file, rather than separately
            // scheduling metadata(path) and read(path). Both results describe
            // the same opened file even if its directory entry is replaced.
            tokio::task::spawn_blocking(move || {
                read_file_with_metadata(&full)
                    .map_err(|error| FsError::from_io(relative, "read", error))
            })
            .await
            .map_err(|error| FsError::Other(format!("read `{path}` task failed: {error}")))?
        })
    }

    /// A few blocking tasks for the whole batch instead of one per file.
    fn read_batch_with_metadata<'a>(
        &'a self,
        paths: &'a [Utf8PathBuf],
    ) -> FsFuture<'a, Vec<crate::FileRead>> {
        Box::pin(async move {
            let filesystem = self.clone();
            in_blocking_tasks(paths.to_vec(), move |path| {
                let full = filesystem.resolve(path)?;
                read_file_with_metadata(&full)
                    .map_err(|error| FsError::from_io(path.clone(), "read", error))
            })
            .await
        })
    }

    fn write<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> FsFuture<'a, ()> {
        self.save_synced(path, bytes, |_| Ok(()))
    }

    fn save<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> FsFuture<'a, ()> {
        self.save_synced(path, bytes, on_disk)
    }

    fn append<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> FsFuture<'a, ()> {
        Box::pin(async move {
            let full = self.resolve_mut(path)?;
            let bytes = bytes.to_vec();
            tokio::task::spawn_blocking(move || {
                use std::io::Write;
                let mut file = std::fs::OpenOptions::new().append(true).open(full)?;
                file.write_all(&bytes)
            })
            .await
            .map_err(|error| FsError::Other(format!("filesystem task failed: {error}")))?
            .map_err(|e| FsError::from_io(path.to_owned(), "append", e))
        })
    }

    fn write_extended<'a>(
        &'a self,
        path: &'a Utf8Path,
        staging: &'a Utf8Path,
        original_len: Option<usize>,
        bytes: &'a [u8],
    ) -> FsFuture<'a, ()> {
        Box::pin(async move {
            let target = self.resolve_mut(path)?;
            let temp = self.resolve_mut(staging)?;
            let bytes = bytes.to_vec();
            tokio::task::spawn_blocking(move || {
                use std::io::{Read, Write};
                if let Some(len) = original_len {
                    // Append through the original handle so ACLs, ownership
                    // and extended attributes stay with the file.
                    let mut file = std::fs::OpenOptions::new()
                        .read(true)
                        .append(true)
                        .open(target)?;
                    file.try_lock()?;
                    let mut current = Vec::new();
                    file.read_to_end(&mut current)?;
                    if bytes.get(..len) != Some(current.as_slice()) {
                        return Err(std::io::Error::other("file changed before append"));
                    }
                    if let Err(error) = file.write_all(&bytes[len..]) {
                        file.set_len(len as u64)?;
                        return Err(error);
                    }
                    return Ok(());
                }
                let mut file = std::fs::File::create_new(&temp)?;
                let result = (|| {
                    file.write_all(&bytes)?;
                    drop(file);
                    publish_file(&temp, &target, |a, b| std::fs::hard_link(a, b))
                })();
                let _ = std::fs::remove_file(temp);
                result
            })
            .await
            .map_err(|error| FsError::Other(format!("filesystem task failed: {error}")))?
            .map_err(|error| FsError::from_io(path.to_owned(), "extend file", error))
        })
    }

    /// One copy of each payload, made when its chunk is written.
    fn write_batch<'a>(
        &'a self,
        files: &'a [(&'a Utf8Path, &'a [u8])],
    ) -> FsFuture<'a, Vec<Result<(), FsError>>> {
        Box::pin(self.write_files(files, |bytes| {
            crate::SharedSource::Binary(std::sync::Arc::from(*bytes))
        }))
    }

    fn write_batch_shared<'a>(
        &'a self,
        files: &'a [(&'a Utf8Path, crate::SharedSource)],
    ) -> FsFuture<'a, Vec<Result<(), FsError>>> {
        Box::pin(self.write_files(files, crate::SharedSource::clone))
    }

    fn native_root(&self) -> Option<&std::path::Path> {
        Some(&self.root)
    }

    fn copy_file<'a>(&'a self, from: &'a Utf8Path, to: &'a Utf8Path) -> FsFuture<'a, ()> {
        Box::pin(async move {
            let source = self.resolve(from)?;
            let target = self.resolve_mut(to)?;
            if let Some(parent) = target.parent() {
                self.prepare_internal(parent).await;
                fs::create_dir_all(parent)
                    .await
                    .map_err(|error| FsError::from_io(to.to_owned(), "create directory", error))?;
            }
            let to = to.to_owned();
            tokio::task::spawn_blocking(move || copy_native(&source, &target, &to))
                .await
                .map_err(|error| FsError::Other(format!("filesystem task failed: {error}")))?
        })
    }

    /// Create each parent directory once, then copy in a few blocking tasks.
    fn copy_batch<'a>(
        &'a self,
        files: &'a [(Utf8PathBuf, Utf8PathBuf)],
    ) -> FsFuture<'a, Vec<Result<(), FsError>>> {
        Box::pin(async move {
            let mut results = Vec::with_capacity(files.len());
            let mut copies = Vec::with_capacity(files.len());
            for (from, to) in files {
                let paths = self
                    .resolve(from)
                    .and_then(|source| Ok((source, self.resolve_mut(to)?)));
                results.push(match paths {
                    Ok((source, target)) => {
                        copies.push((source, target, to.clone()));
                        Ok(())
                    }
                    Err(error) => Err(error),
                });
            }
            let parents: std::collections::BTreeSet<_> = copies
                .iter()
                .filter_map(|(_, target, _)| Some(target.parent()?.to_owned()))
                .collect();
            // One ignore file covers every parent inside `salp/.local`.
            let internal = self.root.join(crate::layout::INTERNAL_DIR);
            if let Some(parent) = parents.iter().find(|parent| parent.starts_with(&internal)) {
                self.prepare_internal(parent).await;
            }
            in_blocking_tasks(parents.into_iter().collect(), |parent: &PathBuf| {
                // A copy into a folder that cannot be made reports it.
                let _ = std::fs::create_dir_all(parent);
            })
            .await?;
            let copied = in_blocking_tasks(copies, |(source, target, to)| {
                copy_native(source, target, to)
            })
            .await?;
            let resolved = results.iter_mut().filter(|result| result.is_ok());
            for (result, copied) in resolved.zip(copied) {
                *result = copied;
            }
            Ok(results)
        })
    }

    fn rename<'a>(&'a self, from: &'a Utf8Path, to: &'a Utf8Path) -> FsFuture<'a, ()> {
        Box::pin(async move {
            fs::rename(self.resolve_mut(from)?, self.resolve_mut(to)?)
                .await
                .map_err(|error| rename_error(from, to, error))
        })
    }

    fn publish_new<'a>(&'a self, from: &'a Utf8Path, to: &'a Utf8Path) -> FsFuture<'a, ()> {
        Box::pin(async move {
            let source = self.resolve_mut(from)?;
            let target = self.resolve_mut(to)?;
            tokio::task::spawn_blocking(move || rename_new(&source, &target))
                .await
                .map_err(|error| FsError::Other(format!("filesystem task failed: {error}")))?
                .map_err(|error| rename_error(from, to, error))
        })
    }

    fn respell_folder<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        Box::pin(async move {
            let full = self.resolve_mut(path)?;
            tokio::task::spawn_blocking(move || respell_folder(&full))
                .await
                .map_err(|error| FsError::Other(format!("filesystem task failed: {error}")))?
                .map_err(|error| FsError::from_io(path.to_owned(), "rename", error))
        })
    }

    fn remove_file<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        Box::pin(async move {
            self.forget_ignore(path);
            let full = self.resolve_mut(path)?;
            match fs::remove_file(&full).await {
                Ok(()) => Ok(()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(e) => Err(FsError::from_io(path.to_owned(), "remove", e)),
            }
        })
    }

    fn create_dir_all<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        Box::pin(async move {
            let full = self.resolve_mut(path)?;
            self.prepare_internal(&full).await;
            fs::create_dir_all(&full)
                .await
                .map_err(|e| FsError::from_io(path.to_owned(), "create directory", e))
        })
    }

    fn remove_empty_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        Box::pin(async move {
            let full = self.resolve_mut(path)?;
            fs::remove_dir(full)
                .await
                .map_err(|error| FsError::from_io(path.to_owned(), "remove empty directory", error))
        })
    }

    fn remove_dir_all<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        Box::pin(async move {
            self.forget_ignore(path);
            let full = self.resolve_mut(path)?;
            let removed = tokio::task::spawn_blocking(move || remove_folder(&full))
                .await
                .map_err(|error| FsError::Other(format!("filesystem task failed: {error}")))?;
            match removed {
                Ok(()) => Ok(()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(e) => Err(FsError::from_io(path.to_owned(), "remove", e)),
            }
        })
    }

    fn exists<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, bool> {
        Box::pin(async move {
            let full = self.resolve(path)?;
            fs::try_exists(&full)
                .await
                .map_err(|error| FsError::from_io(path.to_owned(), "read", error))
        })
    }

    fn is_link<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, bool> {
        Box::pin(async move {
            match fs::symlink_metadata(self.resolve(path)?).await {
                // Windows reports junctions as links too.
                Ok(metadata) => Ok(metadata.file_type().is_symlink()),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
                Err(error) => Err(FsError::from_io(path.to_owned(), "read", error)),
            }
        })
    }

    fn metadata<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, FsMetadata> {
        Box::pin(async move {
            let full = self.resolve(path)?;
            tokio::task::spawn_blocking(move || path_metadata(&full))
                .await
                .map_err(|error| FsError::Other(format!("filesystem task failed: {error}")))?
                .map_err(|e| FsError::from_io(path.to_owned(), "read", e))
        })
    }

    /// A few blocking tasks for the whole batch instead of one per path.
    fn metadata_batch<'a>(
        &'a self,
        paths: &'a [Utf8PathBuf],
    ) -> FsFuture<'a, Vec<Option<FsMetadata>>> {
        Box::pin(async move {
            let full = paths.iter().map(|path| self.resolve(path).ok()).collect();
            in_blocking_tasks(full, |path| path_metadata(path.as_ref()?).ok()).await
        })
    }

    fn is_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, bool> {
        Box::pin(async move {
            let full = self.resolve(path)?;
            match fs::metadata(&full).await {
                Ok(meta) => Ok(meta.is_dir()),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
                Err(error) => Err(FsError::from_io(path.to_owned(), "read", error)),
            }
        })
    }

    fn walk_files<'a>(&'a self, root: &'a Utf8Path) -> FsFuture<'a, Vec<Utf8PathBuf>> {
        self.walk_files_filtered(root, &[])
    }

    fn walk_files_filtered<'a>(
        &'a self,
        root: &'a Utf8Path,
        ignored_directory_names: &'a [&'a str],
    ) -> FsFuture<'a, Vec<Utf8PathBuf>> {
        Box::pin(async move {
            Ok(self
                .walk(root, ignored_directory_names, false)
                .await?
                .files
                .into_iter()
                .map(|file| file.path)
                .collect())
        })
    }

    fn walk_files_with_identity<'a>(
        &'a self,
        root: &'a Utf8Path,
        ignored_directory_names: &'a [&'a str],
    ) -> FsFuture<'a, Walk> {
        self.walk(root, ignored_directory_names, true)
    }

    fn read_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<DirEntry>> {
        Box::pin(async move { Ok(self.read_dir_with_links(path).await?.0) })
    }

    fn read_dir_with_links<'a>(
        &'a self,
        path: &'a Utf8Path,
    ) -> FsFuture<'a, (Vec<DirEntry>, bool)> {
        Box::pin(async move {
            let full = self.resolve(path)?;
            let rel = path.to_owned();
            // Keep directory iteration on one blocking task rather than
            // spawning two blocking tasks per entry (`next_entry` + `file_type`).
            tokio::task::spawn_blocking(move || {
                let mut links = false;
                let mut entries = Vec::new();
                for entry in std::fs::read_dir(&full)
                    .map_err(|e| FsError::from_io(rel.clone(), "read directory", e))?
                {
                    let entry =
                        entry.map_err(|e| FsError::from_io(rel.clone(), "read directory", e))?;
                    let name = entry.file_name();
                    let name = name.to_string_lossy().into_owned();
                    let file_type = entry
                        .file_type()
                        .map_err(|e| FsError::from_io(rel.clone(), "read directory", e))?;
                    let is_dir = if file_type.is_symlink() {
                        links = true;
                        match std::fs::metadata(entry.path()) {
                            Ok(metadata) => metadata.is_dir(),
                            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                            Err(error) => {
                                return Err(FsError::from_io(
                                    rel.join(&name),
                                    "read directory",
                                    error,
                                ));
                            }
                        }
                    } else {
                        file_type.is_dir()
                    };
                    let child = project_child(&rel, &name);
                    let _ = Self::to_utf8(&entry.path())?;
                    entries.push(DirEntry {
                        name,
                        path: child,
                        is_dir,
                    });
                }
                entries.sort_by(|a, b| a.name.cmp(&b.name));
                Ok((entries, links))
            })
            .await
            .map_err(|error| FsError::Other(format!("read directory task failed: {error}")))?
        })
    }
}

/// Bytes and metadata from one open file, so both describe the same file even
/// if its directory entry is replaced in between.
fn read_file_with_metadata(full: &Path) -> std::io::Result<(Vec<u8>, FsMetadata)> {
    use std::io::Read;
    let file = std::fs::File::open(full)?;
    let metadata = file_metadata(&file)?;
    let mut bytes = Vec::new();
    // Reserve one extra byte so `read_to_end`'s trailing EOF probe never
    // reallocates and copies the entire buffer at `len == capacity`.
    bytes.try_reserve_exact((metadata.len.min(8 * 1024 * 1024) as usize).saturating_add(1))?;
    file.take(u64::MAX).read_to_end(&mut bytes)?;
    Ok((bytes, metadata))
}

/// [`std::fs::remove_dir_all`], with the folders below `path` removed on several
/// threads. More than four made it slower on APFS.
fn remove_folder(path: &Path) -> std::io::Result<()> {
    const THREADS: usize = 4;
    const ENOUGH: usize = 32;
    let folders_in = |folder: &Path| {
        let entries = std::fs::read_dir(folder).into_iter().flatten().flatten();
        // Links, and what cannot be read, are left to the last call.
        entries
            .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
            .map(|entry| entry.path())
            .collect::<Vec<_>>()
    };
    // `path` itself may be a link, which is not followed.
    let mut folders = match std::fs::symlink_metadata(path)?.is_dir() {
        true => folders_in(path),
        false => Vec::new(),
    };
    while folders.len() < ENOUGH {
        let split: Vec<_> = folders
            .iter()
            .flat_map(|folder| match folders_in(folder) {
                below if below.is_empty() => vec![folder.clone()],
                below => below,
            })
            .collect();
        if split.len() <= folders.len() {
            break;
        }
        folders = split;
    }
    if folders.len() > 1 {
        let next = std::sync::atomic::AtomicUsize::new(0);
        std::thread::scope(|scope| {
            for _ in 0..THREADS.min(folders.len()) {
                scope.spawn(|| loop {
                    let index = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    let Some(folder) = folders.get(index) else {
                        break;
                    };
                    // The last call tries again and reports what stays.
                    let _ = std::fs::remove_dir_all(folder);
                });
            }
        });
    }
    std::fs::remove_dir_all(path)
}

/// See [`ProjectFs::respell_folder`].
fn respell_folder(path: &Path) -> std::io::Result<()> {
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
        return Ok(());
    };
    match std::fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_dir() => {}
        Ok(_) => return Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    }
    // Resolved paths are spelled as on disk.
    let found = std::fs::canonicalize(path)?;
    let differs = found
        .file_name()
        .and_then(|found| found.to_str())
        .is_some_and(|found| found != name && found.to_lowercase() == name.to_lowercase());
    if differs {
        std::fs::rename(&found, found.with_file_name(name))?;
    }
    Ok(())
}

fn rename_error(from: &Utf8Path, to: &Utf8Path, error: std::io::Error) -> FsError {
    FsError::Io {
        path: from.to_owned(),
        operation: "rename",
        kind: error.kind(),
        message: format!("to `{to}`: {error}"),
    }
}

/// See [`ProjectFs::publish_new`].
fn rename_new(from: &Path, to: &Path) -> std::io::Result<()> {
    use std::io::ErrorKind;
    let renamed = match crate::rename_exclusive(from, to) {
        Err(error)
            if matches!(
                error.kind(),
                ErrorKind::Unsupported | ErrorKind::InvalidInput
            ) =>
        {
            rename_new_in_steps(from, to)
        }
        result => result,
    };
    // A disk that ignores case may call the new spelling taken, by the file
    // itself. Windows just renames it.
    #[cfg(unix)]
    if renamed
        .as_ref()
        .is_err_and(|error| error.kind() == ErrorKind::AlreadyExists)
        && same_file(
            &std::fs::symlink_metadata(from)?,
            &std::fs::symlink_metadata(to)?,
        )
        && !is_listed(to)?
    {
        return std::fs::rename(from, to);
    }
    renamed
}

/// Whether the folder of `path` has an entry with exactly this name. One that is
/// only found has another spelling. Hard links have a name each.
#[cfg(unix)]
fn is_listed(path: &Path) -> std::io::Result<bool> {
    let (Some(folder), Some(name)) = (path.parent(), path.file_name()) else {
        return Ok(true);
    };
    for entry in std::fs::read_dir(folder)? {
        if entry?.file_name() == name {
            return Ok(true);
        }
    }
    Ok(false)
}

/// [`rename_new`] for FAT and network volumes that can't do it at once. A name
/// is claimed by creating it, so nothing is replaced here either.
fn rename_new_in_steps(from: &Path, to: &Path) -> std::io::Result<()> {
    if !std::fs::symlink_metadata(from)?.is_dir() {
        publish_file(from, to, |a, b| std::fs::hard_link(a, b))?;
        return std::fs::remove_file(from);
    }
    std::fs::create_dir(to)?;
    // This fails once the new folder isn't empty any more.
    std::fs::rename(from, to).inspect_err(|_| {
        let _ = std::fs::remove_dir(to);
    })
}

fn publish_file(
    source: &Path,
    target: &Path,
    link: impl FnOnce(&Path, &Path) -> std::io::Result<()>,
) -> std::io::Result<()> {
    match link(source, target) {
        // FAT volumes can report EPERM on Unix or ERROR_INVALID_FUNCTION
        // on Windows when hard links aren't implemented.
        Err(error)
            if error.kind() == std::io::ErrorKind::Unsupported
                || error.raw_os_error() == Some(1) => {}
        result => return result,
    }
    let mut input = std::fs::File::open(source)?;
    let mut output = std::fs::File::create_new(target)?;
    let result = std::io::copy(&mut input, &mut output).and_then(|_| output.sync_all());
    result.inspect_err(|_| remove_created(&output, target))
}

/// Remove a file we created and couldn't finish, unless another program has
/// put its own in that place.
fn remove_created(file: &std::fs::File, path: &Path) {
    if let (Ok(ours), Ok(visible)) = (file.metadata(), std::fs::symlink_metadata(path)) {
        if same_file(&ours, &visible) {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// Copy `source` to `target`, whose folder exists. Errors name `to`.
fn copy_native(source: &Path, target: &Path, to: &Utf8Path) -> Result<(), FsError> {
    let failed = |error| FsError::from_io(to.to_owned(), "copy", error);
    // Copying opens the target empty, which would be the source as well.
    // Windows refuses that by itself, which is checked below.
    #[cfg(unix)]
    if let (Ok(a), Ok(b)) = (std::fs::metadata(source), std::fs::metadata(target)) {
        if same_file(&a, &b) {
            return Ok(());
        }
    }
    if let Err(error) = std::fs::copy(source, target) {
        // ERROR_SHARING_VIOLATION: the file is open as the source already.
        #[cfg(windows)]
        if error.raw_os_error() == Some(32)
            && same_file(
                &std::fs::metadata(source).map_err(failed)?,
                &std::fs::metadata(target).map_err(failed)?,
            )
        {
            return Ok(());
        }
        return Err(failed(error));
    }
    // A copy keeps the source's permissions; like a written file, it must stay
    // writable so later builds can replace or remove it.
    let permissions = std::fs::metadata(target).map_err(failed)?.permissions();
    if permissions.readonly() {
        std::fs::set_permissions(target, writable(permissions)).map_err(failed)?;
    }
    Ok(())
}

/// Run `work` on every item on a few blocking threads, keeping the order.
/// Spawning a blocking task per file costs more than the read itself for
/// small files; more than four threads made reads slower on APFS.
async fn in_blocking_tasks<I, T>(
    items: Vec<I>,
    work: impl Fn(&I) -> T + Clone + Send + 'static,
) -> Result<Vec<T>, FsError>
where
    I: Send + 'static,
    T: Send + 'static,
{
    const TASKS: usize = 4;
    const MIN_ITEMS_PER_TASK: usize = 8;
    let chunk = items.len().div_ceil(TASKS).max(MIN_ITEMS_PER_TASK);
    let mut items = items.into_iter();
    let mut handles = Vec::new();
    loop {
        let batch = items.by_ref().take(chunk).collect::<Vec<_>>();
        if batch.is_empty() {
            break;
        }
        let work = work.clone();
        handles.push(tokio::task::spawn_blocking(move || {
            batch.iter().map(&work).collect::<Vec<_>>()
        }));
    }
    let mut results = Vec::new();
    for handle in handles {
        results.extend(
            handle
                .await
                .map_err(|error| FsError::Other(format!("filesystem task failed: {error}")))?,
        );
    }
    Ok(results)
}

fn fs_metadata(metadata: &std::fs::Metadata) -> FsMetadata {
    FsMetadata {
        is_dir: metadata.is_dir(),
        len: metadata.len(),
        modified_ns: metadata
            .modified()
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|duration| duration.as_nanos()),
        #[cfg(unix)]
        version: {
            use std::os::unix::fs::MetadataExt;
            let seconds = u128::try_from(metadata.ctime()).ok();
            seconds.map(|seconds| {
                let time_ns = seconds * 1_000_000_000 + metadata.ctime_nsec() as u128;
                FileVersion::new(time_ns, metadata.ino())
            })
        },
        #[cfg(not(unix))]
        version: None,
    }
}

/// What a [`NativeFs`] tells about a file, for any path of this computer.
#[cfg(not(windows))]
pub fn path_metadata(path: &Path) -> std::io::Result<FsMetadata> {
    std::fs::metadata(path).map(|metadata| fs_metadata(&metadata))
}

#[cfg(not(windows))]
fn file_metadata(file: &std::fs::File) -> std::io::Result<FsMetadata> {
    file.metadata().map(|metadata| fs_metadata(&metadata))
}

/// What a [`NativeFs`] tells about a file, for any path of this computer. Opens
/// it as `std::fs::metadata` does, which can't tell the `version`.
#[cfg(windows)]
pub fn path_metadata(path: &Path) -> std::io::Result<FsMetadata> {
    use std::os::windows::fs::OpenOptionsExt;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    let mut options = std::fs::OpenOptions::new();
    let options = options.access_mode(0);
    file_metadata(
        &options
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(path)?,
    )
}

#[cfg(windows)]
fn file_metadata(file: &std::fs::File) -> std::io::Result<FsMetadata> {
    use std::os::windows::io::AsRawHandle;

    /// `FILE_BASIC_INFO`: times in 100 ns since 1601.
    #[repr(C)]
    #[derive(Default)]
    struct BasicInfo {
        created: i64,
        accessed: i64,
        written: i64,
        changed: i64,
        attributes: u32,
    }
    const FILE_BASIC_INFO_CLASS: i32 = 0;
    const UNIX_EPOCH: i64 = 116_444_736_000_000_000;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetFileInformationByHandleEx(
            file: *mut std::ffi::c_void,
            class: i32,
            info: *mut BasicInfo,
            size: u32,
        ) -> i32;
    }

    let mut info = BasicInfo::default();
    let size = std::mem::size_of::<BasicInfo>() as u32;
    // SAFETY: the handle is open, and `info` has the layout and size of its class.
    let found = unsafe {
        GetFileInformationByHandleEx(file.as_raw_handle(), FILE_BASIC_INFO_CLASS, &mut info, size)
    };
    // FAT keeps no such time.
    let changed = (found != 0 && info.changed > UNIX_EPOCH).then(|| info.changed - UNIX_EPOCH);
    Ok(FsMetadata {
        version: changed.map(|time| FileVersion::new(time as u128 * 100, 0)),
        ..fs_metadata(&file.metadata()?)
    })
}

#[cfg(unix)]
async fn is_volume_root(root: &Path) -> std::io::Result<bool> {
    use std::os::unix::fs::MetadataExt;
    let Some(parent) = root.parent() else {
        return Ok(true);
    };
    Ok(fs::metadata(root).await?.dev() != fs::metadata(parent).await?.dev())
}

#[cfg(not(unix))]
async fn is_volume_root(_root: &Path) -> std::io::Result<bool> {
    Ok(false)
}

fn flipped_case(path: &Path) -> Option<PathBuf> {
    let name = path.file_name()?.to_str()?;
    let flipped = name
        .chars()
        .map(|c| match c {
            'a'..='z' => c.to_ascii_uppercase(),
            'A'..='Z' => c.to_ascii_lowercase(),
            _ => c,
        })
        .collect::<String>();
    (flipped != name).then(|| path.with_file_name(flipped))
}

async fn same_entry(path: &Path, other: &Path) -> std::io::Result<bool> {
    let alternate = fs::symlink_metadata(other).await;
    // Check the original last: a disappearing entry is not evidence that
    // different spellings name different files.
    let original = fs::symlink_metadata(path).await?;
    match alternate {
        Ok(other) => Ok(same_file(&original, &other)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

#[cfg(unix)]
fn same_file(a: &std::fs::Metadata, b: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    a.dev() == b.dev() && a.ino() == b.ino()
}

/// Without inode numbers, a second directory with the flipped name on a
/// case-sensitive volume is told apart by its creation time.
#[cfg(not(unix))]
fn same_file(a: &std::fs::Metadata, b: &std::fs::Metadata) -> bool {
    a.created().ok() == b.created().ok() && a.modified().ok() == b.modified().ok()
}

/// `permissions` with the owner allowed to write.
fn writable(permissions: std::fs::Permissions) -> std::fs::Permissions {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::Permissions::from_mode(permissions.mode() | 0o200)
    }
    #[cfg(not(unix))]
    {
        let mut permissions = permissions;
        #[expect(
            clippy::permissions_set_readonly_false,
            reason = "the file only becomes writable for everyone on Unix"
        )]
        permissions.set_readonly(false);
        permissions
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn publishing_without_hard_links_never_overwrites_another_writer() {
        use std::io::ErrorKind;
        let root = std::env::temp_dir().join(format!("salp-fs-publish-{}", std::process::id()));
        std::fs::create_dir(&root).unwrap();
        let source = root.join("staged");
        let target = root.join("visible");
        std::fs::write(&source, b"complete").unwrap();
        let unsupported = |_: &Path, _: &Path| Err(ErrorKind::Unsupported.into());
        let published = publish_file(&source, &target, unsupported);
        let copied = std::fs::read(&target);
        std::fs::write(&target, b"someone else").unwrap();
        let collision = publish_file(&source, &target, unsupported);
        let retained = std::fs::read(&target).unwrap();
        std::fs::remove_dir_all(&root).unwrap();
        published.unwrap();
        assert_eq!(copied.unwrap(), b"complete");
        assert_eq!(collision.unwrap_err().kind(), ErrorKind::AlreadyExists);
        assert_eq!(retained, b"someone else");
    }

    #[test]
    fn a_save_on_a_full_disk_keeps_the_old_text() {
        use std::io::Write;
        let path = std::env::temp_dir().join(format!("salp-fs-full-{}", std::process::id()));
        let full = || std::io::Error::from(std::io::ErrorKind::StorageFull);
        let mut results = Vec::new();
        for (new, writes) in [("new text", 1), ("new", 1), ("a longer new text", 2)] {
            // The last round has enough space.
            for space in 0..=writes + 1 {
                let enough = space > writes;
                std::fs::write(&path, b"old text").unwrap();
                let mut done = 0;
                let write = |file: &mut std::fs::File, part: &[u8]| {
                    done += 1;
                    if done > space {
                        file.write_all(&part[..2])?;
                        return Err(full());
                    }
                    file.write_all(part)
                };
                // The round before the last only finds out at the end.
                let sync = |_: &std::fs::File| if enough { Ok(()) } else { Err(full()) };
                let saved = save_file(&path, new.as_bytes(), write, sync);
                let text = std::fs::read_to_string(&path).unwrap();
                results.push((saved.is_ok(), text, enough, new));
            }
        }
        std::fs::remove_file(&path).unwrap();
        for (saved, text, enough, new) in results {
            let expected = if enough { new } else { "old text" };
            assert_eq!((saved, text.as_str()), (enough, expected), "{new}");
        }
    }

    #[test]
    fn a_new_file_that_fails_is_gone() {
        let path = std::env::temp_dir().join(format!("salp-fs-new-{}", std::process::id()));
        let half = |file: &mut std::fs::File, part: &[u8]| {
            std::io::Write::write_all(file, &part[..2])?;
            Err(std::io::ErrorKind::StorageFull.into())
        };
        let saved = save_file(&path, b"new text", half, on_disk);
        assert!(saved.is_err());
        assert!(!path.exists());
    }

    /// Unless another program has put its own there.
    #[cfg(unix)]
    #[test]
    fn a_new_file_that_fails_leaves_what_replaced_it() {
        let path = std::env::temp_dir().join(format!("salp-fs-taken-{}", std::process::id()));
        let replaced = |_: &std::fs::File| {
            std::fs::remove_file(&path)?;
            std::fs::write(&path, b"theirs")?;
            Err(std::io::ErrorKind::StorageFull.into())
        };
        let saved = save_file(&path, b"ours", std::io::Write::write_all, replaced);
        let text = std::fs::read(&path);
        let _ = std::fs::remove_file(&path);
        assert!(saved.is_err());
        assert_eq!(text.unwrap(), b"theirs");
    }

    /// Without the old text, a save that fails could not bring it back.
    #[cfg(unix)]
    #[test]
    fn a_file_that_cannot_be_read_is_not_saved() {
        use std::os::unix::fs::PermissionsExt;
        let path = std::env::temp_dir().join(format!("salp-fs-blind-{}", std::process::id()));
        std::fs::write(&path, b"old text").unwrap();
        let mode = |mode| {
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(mode)).unwrap();
        };
        mode(0o200);
        let saved = save_file(&path, b"new", std::io::Write::write_all, on_disk);
        mode(0o600);
        let text = std::fs::read(&path).unwrap();
        std::fs::remove_file(&path).unwrap();
        assert!(saved.is_err());
        assert_eq!(text, b"old text");
    }

    #[test]
    fn renaming_to_a_new_name_never_replaces_anything() {
        type Rename = fn(&Path, &Path) -> std::io::Result<()>;
        for (name, rename) in [
            ("once", rename_new as Rename),
            ("steps", rename_new_in_steps as Rename),
        ] {
            let root =
                std::env::temp_dir().join(format!("salp-fs-rename-{name}-{}", std::process::id()));
            let at = |path: &str| root.join(path);
            std::fs::create_dir_all(at("folder")).unwrap();
            std::fs::create_dir(at("empty")).unwrap();
            std::fs::write(at("a"), b"a").unwrap();
            std::fs::write(at("folder/b"), b"b").unwrap();
            std::fs::hard_link(at("a"), at("folder/link")).unwrap();
            let mut taken = vec![
                ("a", "folder/b"),
                ("a", "empty"),
                ("folder", "a"),
                ("folder", "empty"),
            ];
            // Windows only removes the old name of a file that has both.
            if cfg!(unix) {
                taken.push(("a", "folder/link"));
            }
            let refused: Vec<_> = taken
                .into_iter()
                .map(|(from, to)| rename(&at(from), &at(to)).map_err(|error| error.kind()))
                .collect();
            let kept = [std::fs::read(at("a")), std::fs::read(at("folder/b"))];
            let moved =
                [("a", "c"), ("folder", "new")].map(|(from, to)| rename(&at(from), &at(to)));
            let found = [std::fs::read(at("c")), std::fs::read(at("new/b"))];
            let left = at("a").exists() || at("folder").exists();
            std::fs::remove_dir_all(&root).unwrap();
            assert_eq!(
                refused,
                vec![Err(std::io::ErrorKind::AlreadyExists); refused.len()],
                "{name}"
            );
            assert_eq!(kept.map(Result::unwrap), [b"a", b"b"], "{name}");
            assert!(moved.iter().all(Result::is_ok), "{name}: {moved:?}");
            assert_eq!(found.map(Result::unwrap), [b"a", b"b"], "{name}");
            assert!(!left, "{name}");
        }
    }

    #[tokio::test]
    async fn case_insensitivity_matches_the_volume() {
        let parent = std::env::temp_dir().join(format!("salp-fs-case-{}", std::process::id()));
        let root = parent.join("Project");
        std::fs::create_dir_all(&root).unwrap();
        // The volume answers for itself: a flipped spelling opens the root
        // only where case is ignored.
        let expected = parent.join("pROJECT").exists();
        assert_eq!(
            NativeFs::new(&root).case_insensitive().await.unwrap(),
            expected
        );
        // A second directory with the flipped name is another file.
        if !expected {
            std::fs::create_dir_all(parent.join("pROJECT")).unwrap();
            assert!(!NativeFs::new(&root).case_insensitive().await.unwrap());
        }
        std::fs::remove_dir_all(parent).unwrap();
    }

    #[tokio::test]
    async fn numeric_root_distinguishes_hard_links_from_case_aliases() {
        let parent = std::env::temp_dir().join(format!("salp-fs-links-{}", std::process::id()));
        let root = parent.join("2026");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("a"), b"original").unwrap();
        let ignores_case = root.join("A").exists();
        if !ignores_case {
            std::fs::hard_link(root.join("a"), root.join("A")).unwrap();
        }
        let result = NativeFs::new(&root).case_insensitive().await;
        std::fs::remove_dir_all(parent).unwrap();
        assert_eq!(result.unwrap(), ignores_case);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_unreadable_numeric_root_does_not_imply_case_sensitivity() {
        use std::os::unix::fs::PermissionsExt;

        let parent = std::env::temp_dir().join(format!("salp-fs-probe-{}", std::process::id()));
        let root = parent.join("2026");
        std::fs::create_dir_all(root.join("BP")).unwrap();
        let permissions = std::fs::metadata(&root).unwrap().permissions();
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o100)).unwrap();
        let unreadable = std::fs::read_dir(&root).is_err();
        let result = NativeFs::new(&root).case_insensitive().await;
        std::fs::set_permissions(&root, permissions).unwrap();
        std::fs::remove_dir_all(parent).unwrap();
        if unreadable {
            assert!(matches!(result, Err(FsError::PermissionDenied { .. })));
        }
    }

    #[tokio::test]
    async fn respelling_a_folder_changes_only_its_name() {
        let root = std::env::temp_dir().join(format!("salp-fs-Respell-{}", std::process::id()));
        let fs = NativeFs::new(&root);
        let old = Utf8Path::new("out/Entities/Mobs/cow.json");
        fs.write(old, b"[]").await.unwrap();
        let ignores_case = fs.case_insensitive().await.unwrap();
        for folder in ["out/entities", "out/entities/mobs", "out/missing", "out"] {
            fs.respell_folder(Utf8Path::new(folder)).await.unwrap();
        }
        // It isn't there under the new name where case matters.
        let expected = if ignores_case {
            "out/entities/mobs/cow.json"
        } else {
            old.as_str()
        };
        let files = fs.walk_files(Utf8Path::new("out")).await.unwrap();
        assert_eq!(files, [Utf8PathBuf::from(expected)]);

        // Nor is what a link points to renamed.
        #[cfg(unix)]
        {
            std::fs::create_dir_all(root.join("else/LINK")).unwrap();
            std::os::unix::fs::symlink(root.join("else/LINK"), root.join("out/Link")).unwrap();
            fs.respell_folder(Utf8Path::new("out/link")).await.unwrap();
            let entry = std::fs::read_dir(root.join("else")).unwrap().next();
            assert_eq!(entry.unwrap().unwrap().file_name(), "LINK");
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn native_file_copy_preserves_source_and_confines_both_paths() {
        let root = std::env::temp_dir().join(format!("salp-fs-copy-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let fs = NativeFs::new(&root);
        fs.write(Utf8Path::new("source.bin"), &[0, 255, 2])
            .await
            .unwrap();
        fs.copy_file(
            Utf8Path::new("source.bin"),
            Utf8Path::new("nested/copy.bin"),
        )
        .await
        .unwrap();
        fs.write(Utf8Path::new("nested/copy.bin"), b"edited")
            .await
            .unwrap();
        assert_eq!(
            fs.read(Utf8Path::new("source.bin")).await.unwrap(),
            vec![0, 255, 2]
        );
        assert!(fs
            .copy_file(Utf8Path::new("../outside"), Utf8Path::new("copy"))
            .await
            .is_err());
        assert!(fs
            .copy_file(Utf8Path::new("source.bin"), Utf8Path::new("../outside"))
            .await
            .is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn copying_a_file_onto_itself_keeps_it() {
        let root = std::env::temp_dir().join(format!("salp-fs-self-copy-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("a.bin"), b"kept").unwrap();
        std::fs::hard_link(root.join("a.bin"), root.join("b.bin")).unwrap();
        let fs = NativeFs::new(&root);
        for target in ["a.bin", "./a.bin", "b.bin"] {
            fs.copy_file(Utf8Path::new("a.bin"), Utf8Path::new(target))
                .await
                .unwrap();
            assert_eq!(std::fs::read(root.join("a.bin")).unwrap(), b"kept");
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn writing_over_a_file_leaves_nothing_of_it() {
        let root = std::env::temp_dir().join(format!("salp-fs-overwrite-{}", std::process::id()));
        let fs = NativeFs::new(&root);
        let path = Utf8Path::new("a/file");
        for bytes in ["long content", "short", "", "longer again", "same length!"] {
            fs.write(path, bytes.as_bytes()).await.unwrap();
            assert_eq!(fs.read(path).await.unwrap(), bytes.as_bytes());
        }
        for bytes in ["cut", "", "and grown"] {
            for result in fs.write_batch(&[(path, bytes.as_bytes())]).await.unwrap() {
                result.unwrap();
            }
            assert_eq!(fs.read(path).await.unwrap(), bytes.as_bytes());
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    /// Enough directories on two levels for the threads to share them.
    #[test]
    fn a_directory_deleted_during_a_walk_is_empty() {
        let root = std::env::temp_dir().join(format!("salp-fs-gone-{}", std::process::id()));
        let gone = WalkDirectory {
            path: "gone".into(),
            physical: Some(root.join("gone")),
            ancestors: Vec::new(),
        };
        let visited = NativeFs::new(&root).visit_directory(&gone, &[], false, &|_| None);
        let visit = visited.unwrap();
        assert!(visit.files.is_empty() && visit.directories.is_empty());
    }

    #[tokio::test]
    async fn walks_of_many_directories_stay_in_order() {
        let root = std::env::temp_dir().join(format!("salp-fs-wide-{}", std::process::id()));
        let mut expected = Vec::new();
        for outer in 0..40 {
            for inner in ["a", "b", "ignored"] {
                let directory = Utf8PathBuf::from(format!("{outer}/{inner}"));
                std::fs::create_dir_all(root.join(&directory)).unwrap();
                for name in ["x.json", "y.json"] {
                    std::fs::write(root.join(directory.join(name)), b"").unwrap();
                    if inner != "ignored" {
                        expected.push(directory.join(name));
                    }
                }
            }
        }
        expected.sort();
        let fs = NativeFs::new(&root);
        let paths = fs
            .walk_files_filtered(Utf8Path::new(""), &["ignored"])
            .await
            .unwrap();
        assert_eq!(paths, expected);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn the_ignore_file_returns_with_a_removed_project() {
        let root =
            std::env::temp_dir().join(format!("salp-fs-removed-root-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let fs = NativeFs::new(&root);
        for _ in 0..2 {
            fs.write(Utf8Path::new("salp/.local/cache/a"), b"a")
                .await
                .unwrap();
            assert!(root.join(crate::layout::IGNORE_FILE).exists());
            std::fs::remove_dir_all(&root).unwrap();
        }
    }

    #[tokio::test]
    async fn combined_reads_preserve_bytes_metadata_errors_and_path_rules() {
        let root = std::env::temp_dir().join(format!("salp-fs-snapshot-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let fs = NativeFs::new(&root);
        let path = Utf8Path::new("source.json");
        let large = vec![0x5a; 8 * 1024 * 1024 + 1];
        for bytes in [b"".as_slice(), b"{}", b"\xff\0more bytes", large.as_slice()] {
            std::fs::write(root.join(path), bytes).unwrap();
            let (read, metadata) = fs.read_with_metadata(path).await.unwrap();
            assert_eq!(read, bytes);
            assert_eq!(metadata, fs.metadata(path).await.unwrap());
            assert_eq!(metadata.len, read.len() as u64);
            assert!(!metadata.is_dir);
        }
        assert!(matches!(
            fs.read_with_metadata(Utf8Path::new("missing.json")).await,
            Err(FsError::NotFound { .. })
        ));
        assert!(fs
            .read_with_metadata(Utf8Path::new("../outside.json"))
            .await
            .is_err());
        assert!(fs.read_with_metadata(Utf8Path::new(".")).await.is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    /// Batches answer like the single calls they replace, in order,
    /// including failures, files reached through symlinks and more paths
    /// than one blocking task takes.
    #[cfg(unix)]
    #[tokio::test]
    async fn batches_answer_like_single_calls() {
        let root = std::env::temp_dir().join(format!("salp-fs-batch-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("pack/nested")).unwrap();
        std::fs::create_dir_all(root.join("target/out")).unwrap();
        std::fs::write(root.join("target/out/built.json"), b"built").unwrap();
        std::os::unix::fs::symlink(root.join("target/out"), root.join("pack/linked_dir")).unwrap();
        std::os::unix::fs::symlink(
            root.join("target/out/built.json"),
            root.join("pack/linked_file.json"),
        )
        .unwrap();
        let mut paths = (0..150)
            .map(|index| {
                let path = Utf8PathBuf::from(format!("pack/nested/{index}.json"));
                std::fs::write(root.join(&path), index.to_string()).unwrap();
                path
            })
            .collect::<Vec<_>>();
        paths.extend(
            [
                "pack/linked_dir/built.json",
                "pack/linked_file.json",
                "pack/missing.json",
                "../outside.json",
            ]
            .map(Utf8PathBuf::from),
        );
        let fs = NativeFs::new(&root);

        let canonical = fs.canonicalize_batch(&paths).await.unwrap();
        let metadata = fs.metadata_batch(&paths).await.unwrap();
        let reads = fs.read_batch_with_metadata(&paths).await.unwrap();
        assert_eq!(canonical.len(), paths.len());
        for (index, path) in paths.iter().enumerate() {
            assert_eq!(canonical[index], fs.canonicalize(path).await.ok(), "{path}");
            assert_eq!(metadata[index], fs.metadata(path).await.ok(), "{path}");
            match (&reads[index], fs.read_with_metadata(path).await) {
                (Ok(batch), Ok(single)) => assert_eq!(*batch, single, "{path}"),
                (Err(_), Err(_)) => {}
                (batch, single) => panic!("{path}: {batch:?} vs {single:?}"),
            }
        }
        // Both aliases resolve into the output folder they point at.
        assert_eq!(
            canonical[150..152],
            [
                Some("target/out/built.json".into()),
                Some("target/out/built.json".into())
            ]
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn native_fs_reports_missing_and_wrong_kind_paths_without_data_loss() {
        use salp_protocol::{ErrorCode, HostError};
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root =
            std::env::temp_dir().join(format!("salp-fs-kind-{}-{stamp}", std::process::id()));
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("file.json"), b"retained").unwrap();
        std::fs::create_dir(root.join("directory")).unwrap();
        let fs = NativeFs::new(&root);
        let missing: HostError = fs
            .metadata(Utf8Path::new("missing"))
            .await
            .unwrap_err()
            .into();
        assert_eq!(missing.code, ErrorCode::NotFound);
        assert_eq!(missing.paths, ["missing"]);
        let wrong_dir: HostError = fs
            .read_dir(Utf8Path::new("file.json"))
            .await
            .unwrap_err()
            .into();
        assert_eq!(wrong_dir.code, ErrorCode::InvalidInput);
        assert_eq!(wrong_dir.paths, ["file.json"]);
        let wrong_file: HostError = fs
            .write(Utf8Path::new("directory"), b"replacement")
            .await
            .unwrap_err()
            .into();
        // Windows reports a write targeting an existing directory as access
        // denied; preserve the observed OS kind rather than parsing its text.
        #[cfg(windows)]
        assert_eq!(wrong_file.code, ErrorCode::PermissionDenied);
        #[cfg(not(windows))]
        assert_eq!(wrong_file.code, ErrorCode::InvalidInput);
        assert_eq!(wrong_file.paths, ["directory"]);
        assert_eq!(std::fs::read(root.join("file.json")).unwrap(), b"retained");
        assert!(root.join("directory").is_dir());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn native_walk_keeps_link_aliases_and_external_packages_without_cycles() {
        use std::os::unix::fs::symlink;
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let temporary =
            std::env::temp_dir().join(format!("salp-native-walk-{}-{stamp}", std::process::id()));
        let project = temporary.join("project");
        let external = temporary.join("external");
        std::fs::create_dir_all(project.join("BP/scripts")).unwrap();
        std::fs::create_dir_all(project.join("node_modules/.pnpm/ignored")).unwrap();
        std::fs::create_dir_all(&external).unwrap();
        std::fs::write(
            project.join("BP/scripts/main.ts"),
            "export const value = 1;",
        )
        .unwrap();
        std::fs::write(
            project.join("node_modules/.pnpm/ignored/index.d.ts"),
            "ignored",
        )
        .unwrap();
        std::fs::write(external.join("index.d.ts"), "export const value: number;").unwrap();
        symlink(project.join("BP/scripts"), project.join("BP/alias")).unwrap();
        symlink(project.join("BP/scripts"), project.join("BP/scripts/cycle")).unwrap();
        symlink(project.join("missing"), project.join("BP/broken")).unwrap();
        symlink(&external, project.join("node_modules/first")).unwrap();
        symlink(&external, project.join("node_modules/second")).unwrap();
        let fs = NativeFs::new(&project);
        let paths = fs
            .walk_files_filtered(Utf8Path::new(""), &[".pnpm"])
            .await
            .unwrap();
        assert_eq!(
            paths,
            [
                "BP/alias/main.ts",
                "BP/scripts/main.ts",
                "node_modules/first/index.d.ts",
                "node_modules/second/index.d.ts"
            ]
            .map(Utf8PathBuf::from)
        );
        let walk = fs
            .walk_files_with_identity(Utf8Path::new(""), &[".pnpm"])
            .await
            .unwrap();
        // Nothing tells when a folder behind a link changes.
        assert_eq!(walk.folders, None);
        let files = walk.files;
        assert_eq!(
            files.iter().map(|file| &file.path).collect::<Vec<_>>(),
            paths.iter().collect::<Vec<_>>()
        );
        for file in files {
            assert_eq!(file.physical, fs.canonicalize(&file.path).await.ok());
        }
        assert!(fs
            .canonicalize(Utf8Path::new("node_modules/first/index.d.ts"))
            .await
            .is_err());
        assert_eq!(
            fs.canonicalize(Utf8Path::new("BP/alias/main.ts"))
                .await
                .unwrap(),
            Utf8Path::new("BP/scripts/main.ts")
        );
        std::fs::remove_dir_all(temporary).unwrap();
    }

    #[tokio::test]
    async fn identity_walk_handles_file_roots_missing_paths_and_path_rules() {
        let root = std::env::temp_dir().join(format!("salp-fs-identity-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("source.json"), b"{}").unwrap();
        let fs = NativeFs::new(&root);
        let path = Utf8Path::new("source.json");
        assert_eq!(
            fs.walk_files_with_identity(path, &[]).await.unwrap().files,
            [WalkFile {
                path: path.to_owned(),
                physical: Some(path.to_owned()),
            }]
        );
        assert!(fs
            .walk_files_with_identity(Utf8Path::new("missing"), &[])
            .await
            .unwrap()
            .files
            .is_empty());
        assert!(fs
            .walk_files_with_identity(Utf8Path::new("../outside"), &[])
            .await
            .is_err());
        let absolute = Utf8PathBuf::from_path_buf(root.join(path)).unwrap();
        assert!(fs.walk_files_with_identity(&absolute, &[]).await.is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn rejects_parent_and_unallowlisted_absolute_paths() {
        let fs = NativeFs::new("/tmp/salp-test");
        #[cfg(windows)]
        for path in [r"\outside", "/outside", "C:outside", "C:/outside"] {
            let path = Utf8Path::new(path);
            assert!(fs.resolve(path).is_err(), "{path}");
            assert!(fs.resolve_mut(path).is_err(), "{path}");
        }
        assert!(fs.resolve(Utf8Path::new("../outside")).is_err());
        assert!(fs.resolve(Utf8Path::new("pack/../outside")).is_err());
        assert!(fs.resolve(Utf8Path::new("pack/file.json")).is_ok());
        assert!(fs
            .resolve(Utf8Path::new(
                "/tmp/com.mojang/development_behavior_packs/BP/a.json"
            ))
            .is_err());
    }

    #[tokio::test]
    #[cfg(unix)]
    async fn output_writes_never_pass_through_links_below_their_root() {
        let dir = std::env::temp_dir().join(format!("salp-fs-guard-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let root = dir.join("project");
        let outside = dir.join("outside");
        let linked_root = dir.join("linked-mojang");
        std::fs::create_dir_all(root.join("BP/scripts")).unwrap();
        std::fs::create_dir_all(root.join("out/BP")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::os::unix::fs::symlink(root.join("BP/scripts"), root.join("out/BP/scripts")).unwrap();
        std::os::unix::fs::symlink(&outside, &linked_root).unwrap();
        let fs = NativeFs::new(&root).for_outputs([PathBuf::from("out"), linked_root.clone()]);
        for path in ["out/BP/scripts/main.js", "out/BP/scripts"] {
            let error = fs.write(Utf8Path::new(path), b"x").await.unwrap_err();
            assert!(error.to_string().contains("through the link"), "{error}");
        }
        assert!(fs
            .remove_dir_all(Utf8Path::new("out/BP/scripts"))
            .await
            .is_err());
        assert!(!root.join("BP/scripts/main.js").exists());
        // A linked target root is where the user put it, so it is written.
        let inside = Utf8PathBuf::from_path_buf(linked_root.join("BP/a.json")).unwrap();
        fs.write(&inside, b"ok").await.unwrap();
        assert_eq!(std::fs::read(outside.join("BP/a.json")).unwrap(), b"ok");
        // Sources stay writable through links.
        NativeFs::new(&root)
            .write(Utf8Path::new("out/BP/scripts/main.js"), b"source")
            .await
            .unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn allows_absolute_paths_under_emit_roots() {
        let root = Utf8PathBuf::from_path_buf(std::env::temp_dir()).unwrap();
        let emit = root.join("com.mojang/development_behavior_packs");
        let fs = NativeFs::new(root.join("salp-test")).for_outputs([emit.as_std_path().to_owned()]);
        let absolute = emit.join("BP/a.json");
        assert_eq!(fs.resolve(&absolute).unwrap(), absolute.as_std_path());
        assert!(fs.resolve(&root.join("other/escape.json")).is_err());
    }

    #[tokio::test]
    async fn writes_absolute_output_paths_with_emit_roots() {
        let stamp = std::process::id();
        let project = std::env::temp_dir().join(format!("salp-fs-project-{stamp}"));
        let external = std::env::temp_dir().join(format!(
            "salp-fs-comjang-{stamp}/development_behavior_packs/BP"
        ));
        let _ = std::fs::remove_dir_all(&project);
        let _ = std::fs::remove_dir_all(external.parent().unwrap().parent().unwrap());
        std::fs::create_dir_all(&project).unwrap();
        let emit_root = external.parent().unwrap().to_path_buf();
        let fs = NativeFs::new(&project).for_outputs([emit_root]);
        let target =
            Utf8PathBuf::from_path_buf(external.join("animation_controllers/demo.json")).unwrap();
        fs.write(&target, b"{\"ok\":true}\n").await.unwrap();
        assert_eq!(
            std::fs::read_to_string(external.join("animation_controllers/demo.json")).unwrap(),
            "{\"ok\":true}\n"
        );
        let _ = std::fs::remove_dir_all(&project);
        let _ = std::fs::remove_dir_all(external.parent().unwrap().parent().unwrap());
    }

    #[tokio::test]
    async fn creating_the_internal_directory_keeps_it_out_of_git() {
        let stamp = std::process::id();
        let project = std::env::temp_dir().join(format!("salp-fs-ignore-{stamp}"));
        let _ = std::fs::remove_dir_all(&project);
        std::fs::create_dir_all(&project).unwrap();
        let fs = NativeFs::new(&project);
        let ignore = project.join(crate::layout::IGNORE_FILE);

        fs.write(Utf8Path::new("BP/a.json"), b"{}").await.unwrap();
        assert!(!ignore.exists(), "only `salp/.local` gets an ignore file");

        fs.write(Utf8Path::new("salp/.local/cache/db/a.json"), b"{}")
            .await
            .unwrap();
        assert_eq!(
            std::fs::read_to_string(&ignore).unwrap(),
            crate::layout::IGNORE_CONTENTS
        );

        // A user's edit survives; recreating the folder restores the file.
        std::fs::write(&ignore, "*\n!keep\n").unwrap();
        fs.create_dir_all(Utf8Path::new("salp/.local/trash"))
            .await
            .unwrap();
        assert_eq!(std::fs::read_to_string(&ignore).unwrap(), "*\n!keep\n");
        fs.remove_dir_all(Utf8Path::new("salp/.local"))
            .await
            .unwrap();
        fs.write(Utf8Path::new("salp/.local/cache/a"), b"a")
            .await
            .unwrap();
        assert!(ignore.exists());
        // Removed outside Salp, as `git clean -fdX` would.
        std::fs::remove_dir_all(project.join("salp/.local")).unwrap();
        let files: Vec<(&Utf8Path, &[u8])> = vec![(Utf8Path::new("salp/.local/cache/b"), b"b")];
        fs.write_batch(&files).await.unwrap();
        assert!(ignore.exists());
        let _ = std::fs::remove_dir_all(&project);
    }

    #[tokio::test]
    async fn rejects_absolute_writes_without_emit_roots() {
        let stamp = std::process::id();
        let project = std::env::temp_dir().join(format!("salp-fs-jail-{stamp}"));
        let external = std::env::temp_dir().join(format!("salp-fs-escape-{stamp}/a.json"));
        let _ = std::fs::remove_dir_all(&project);
        std::fs::create_dir_all(&project).unwrap();
        let fs = NativeFs::new(&project);
        let target = Utf8PathBuf::from_path_buf(external).unwrap();
        assert!(fs.write(&target, b"nope\n").await.is_err());
        let _ = std::fs::remove_dir_all(&project);
    }

    #[tokio::test]
    async fn copy_batch_makes_folders_and_reports_each_failure() {
        let dir = std::env::temp_dir().join(format!("salp-fs-copy-batch-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let fs = NativeFs::new(&dir);
        for index in 0..40 {
            let path = Utf8PathBuf::from(format!("from/{}/{index}.txt", index % 7));
            fs.write(&path, index.to_string().as_bytes()).await.unwrap();
        }
        let mut files: Vec<_> = (0..40)
            .map(|index| {
                let name = format!("{}/{index}.txt", index % 7);
                (
                    Utf8PathBuf::from(format!("from/{name}")),
                    Utf8PathBuf::from(format!("to/a/{name}")),
                )
            })
            .collect();
        files.insert(3, ("missing.txt".into(), "to/missing.txt".into()));
        files.insert(9, ("from/0/0.txt".into(), "../outside.txt".into()));
        let copied = fs.copy_batch(&files).await.unwrap();
        for (index, ((from, to), copied)) in files.iter().zip(copied).enumerate() {
            assert_eq!(copied.is_err(), [3, 9].contains(&index), "{to}");
            if copied.is_ok() {
                assert_eq!(fs.read(from).await.unwrap(), fs.read(to).await.unwrap());
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn removing_a_folder_leaves_what_its_links_point_to() {
        let dir = std::env::temp_dir().join(format!("salp-fs-remove-links-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let fs = NativeFs::new(&dir);
        fs.write(Utf8Path::new("kept/deep/a.txt"), b"a")
            .await
            .unwrap();
        for index in 0..60 {
            let path = format!("gone/{}/{}/f.txt", index % 5, index);
            fs.write(Utf8Path::new(&path), b"x").await.unwrap();
        }
        let kept = dir.join("kept");
        for link in ["gone/link", "gone/1/link", "gone/1/1/link", "itself"] {
            std::os::unix::fs::symlink(&kept, dir.join(link)).unwrap();
        }
        fs.remove_dir_all(Utf8Path::new("gone")).await.unwrap();
        assert!(!dir.join("gone").exists());
        // As `std::fs::remove_dir_all` does, only the link goes, if anything.
        let _ = fs.remove_dir_all(Utf8Path::new("itself")).await;
        assert!(kept.join("deep/a.txt").exists());
        fs.remove_dir_all(Utf8Path::new("gone")).await.unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn write_batch_creates_nested_parents_and_reports_partial_failures() {
        let stamp = std::process::id();
        let dir = std::env::temp_dir().join(format!("salp-fs-write-batch-{stamp}"));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let fs = NativeFs::new(&dir);
        std::fs::write(dir.join("blocker"), b"file").unwrap();

        let files: Vec<(&Utf8Path, &[u8])> = vec![
            (Utf8Path::new("BP/entities/a.json"), b"{\"a\":1}"),
            (Utf8Path::new("BP/entities/b.json"), b"{\"b\":2}"),
            (Utf8Path::new("blocker/child.json"), b"fail"),
            (Utf8Path::new("../escape.json"), b"fail"),
            (Utf8Path::new("RP/texts/en_US.lang"), b"k=v\n"),
        ];
        let outcomes = fs.write_batch(&files).await.unwrap();
        assert_eq!(outcomes.len(), 5);
        assert!(outcomes[0].is_ok());
        assert!(outcomes[1].is_ok());
        assert!(outcomes[2].is_err());
        assert!(outcomes[3].is_err());
        assert!(outcomes[4].is_ok());
        assert_eq!(
            std::fs::read(dir.join("BP/entities/a.json")).unwrap(),
            b"{\"a\":1}"
        );
        assert_eq!(
            std::fs::read(dir.join("BP/entities/b.json")).unwrap(),
            b"{\"b\":2}"
        );
        assert_eq!(
            std::fs::read(dir.join("RP/texts/en_US.lang")).unwrap(),
            b"k=v\n"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn write_batch_spans_multiple_tasks_and_supports_absolute_emit_roots() {
        let stamp = std::process::id();
        let project = std::env::temp_dir().join(format!("salp-fs-write-batch-multi-{stamp}"));
        let external = std::env::temp_dir().join(format!(
            "salp-fs-write-batch-emit-{stamp}/development_behavior_packs/BP"
        ));
        let _ = std::fs::remove_dir_all(&project);
        let _ = std::fs::remove_dir_all(external.parent().unwrap().parent().unwrap());
        std::fs::create_dir_all(&project).unwrap();
        let emit_root = external.parent().unwrap().to_path_buf();
        let fs = NativeFs::new(&project).for_outputs([emit_root]);

        let mut owned: Vec<(Utf8PathBuf, Vec<u8>)> = (0..96)
            .map(|i| {
                (
                    Utf8PathBuf::from(format!("BP/dir_{}/file_{i:03}.json", i % 8)),
                    format!("{{\"i\":{i}}}").into_bytes(),
                )
            })
            .collect();
        let external_target =
            Utf8PathBuf::from_path_buf(external.join("entities/ext.json")).unwrap();
        owned.push((external_target.clone(), b"{\"ext\":true}".to_vec()));

        let refs: Vec<(&Utf8Path, &[u8])> = owned
            .iter()
            .map(|(path, bytes)| (path.as_path(), bytes.as_slice()))
            .collect();
        let outcomes = fs.write_batch(&refs).await.unwrap();
        assert_eq!(outcomes.len(), 97);
        assert!(outcomes.iter().all(Result::is_ok));
        assert_eq!(
            std::fs::read(project.join("BP/dir_7/file_095.json")).unwrap(),
            b"{\"i\":95}"
        );
        assert_eq!(
            std::fs::read(external.join("entities/ext.json")).unwrap(),
            b"{\"ext\":true}"
        );
        let _ = std::fs::remove_dir_all(&project);
        let _ = std::fs::remove_dir_all(external.parent().unwrap().parent().unwrap());
    }

    #[tokio::test]
    async fn write_batch_shared_caches_verified_parents_and_refuses_symlinks() {
        let stamp = std::process::id();
        let dir = std::env::temp_dir().join(format!("salp-fs-write-shared-{stamp}"));
        let outside = std::env::temp_dir().join(format!("salp-fs-write-shared-out-{stamp}"));
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&outside);
        std::fs::create_dir_all(dir.join("out/BP/entities")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, dir.join("out/BP/linked")).unwrap();

        let fs = NativeFs::new(&dir).for_outputs([PathBuf::from("out")]);
        #[cfg_attr(not(unix), allow(unused_mut))]
        let mut owned: Vec<(Utf8PathBuf, crate::SharedSource)> = vec![
            (
                Utf8PathBuf::from("out/BP/entities/a.json"),
                "{\"a\":1}".into(),
            ),
            (
                Utf8PathBuf::from("out/BP/entities/b.json"),
                "{\"b\":2}".into(),
            ),
            (Utf8PathBuf::from("out/RP/textures/new/t.png"), "png".into()),
        ];
        #[cfg(unix)]
        owned.push((Utf8PathBuf::from("out/BP/linked/escape.json"), "bad".into()));

        let refs: Vec<(&Utf8Path, crate::SharedSource)> = owned
            .iter()
            .map(|(p, b)| (p.as_path(), b.clone()))
            .collect();
        let outcomes = fs.write_batch_shared(&refs).await.unwrap();
        assert!(outcomes[0].is_ok());
        assert!(outcomes[1].is_ok());
        assert!(outcomes[2].is_ok());
        #[cfg(unix)]
        assert!(outcomes[3].is_err());

        let listed = fs.read_dir(Utf8Path::new("out/BP/entities")).await.unwrap();
        let names: Vec<&str> = listed.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, ["a.json", "b.json"]);

        // Also verify `copy_file` produces a readable, writable copy.
        fs.copy_file(
            Utf8Path::new("out/BP/entities/a.json"),
            Utf8Path::new("out/BP/entities/a-copy.json"),
        )
        .await
        .unwrap();
        assert_eq!(
            std::fs::read(dir.join("out/BP/entities/a-copy.json")).unwrap(),
            b"{\"a\":1}"
        );

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&outside);
    }

    /// Fails on Windows when a path is joined with a backslash.
    #[tokio::test]
    async fn listed_paths_are_separated_by_slashes() {
        let root = std::env::temp_dir().join(format!("salp-fs-slashes-{}", std::process::id()));
        std::fs::create_dir_all(root.join("salp/extensions/hello")).unwrap();
        std::fs::write(root.join("salp/extensions/hello/manifest.json"), b"{}").unwrap();
        let fs = NativeFs::new(&root);
        let manifest = "salp/extensions/hello/manifest.json";

        let entries = fs.read_dir(Utf8Path::new("salp/extensions")).await.unwrap();
        assert_eq!(entries[0].path.as_str(), "salp/extensions/hello");
        for walked in ["", "salp", "salp/extensions"] {
            let files = fs.walk_files(Utf8Path::new(walked)).await.unwrap();
            let files: Vec<_> = files.iter().map(|path| path.as_str()).collect();
            assert_eq!(files, [manifest]);
        }
        let files = fs.walk_files_with_identity(Utf8Path::new(""), &[]).await;
        let physical = files.unwrap().files[0].physical.clone().unwrap();
        assert_eq!(physical.as_str(), manifest);
        let paths = [Utf8PathBuf::from(manifest)];
        let canonical = fs.canonicalize(&paths[0]).await.unwrap();
        assert_eq!(canonical.as_str(), manifest);
        let canonical = fs.canonicalize_batch(&paths).await.unwrap();
        assert_eq!(canonical[0].as_ref().unwrap().as_str(), manifest);
        std::fs::remove_dir_all(root).unwrap();
    }
}
