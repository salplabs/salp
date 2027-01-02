//! Commit encoded build outputs as a transactional effect outside tracked build queries.
//!
//! Query results produce an [`EncodedOutputSet`]. [`commit`] diffs that set
//! against the last committed snapshot, applies the mutation (removals then
//! writes), and rolls back on failure. Builds check their commit permit after
//! reading the previous outputs and before applying the batch.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use camino::{Utf8Path, Utf8PathBuf};
use futures_util::stream::{self, StreamExt};
pub use salp_fs::FileMutationError as CommitError;
use salp_fs::{
    caseless, FileMutation, FileMutationBatch, PathKey, PathMapExt, ProjectFs, SharedSource,
};
use sha2::{Digest, Sha256};

const OUTPUT_IO_PARALLELISM: usize = 16;

/// One encoded artifact ready for disk.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EncodedOutput {
    pub path: Utf8PathBuf,
    pub bytes: Arc<[u8]>,
}

impl EncodedOutput {
    pub fn new(path: impl Into<Utf8PathBuf>, bytes: impl Into<Arc<[u8]>>) -> Self {
        Self {
            path: path.into(),
            bytes: bytes.into(),
        }
    }

    pub fn fingerprint(&self) -> String {
        let mut hasher = Sha256::new();
        hasher.update(self.bytes.as_ref());
        hasher
            .finalize()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect()
    }

    /// Same bytes; a shared allocation answers without reading them.
    fn same_bytes(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.bytes, &other.bytes) || self.bytes == other.bytes
    }
}

/// Full set of outputs for one commit revision.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct EncodedOutputSet {
    pub outputs: BTreeMap<PathKey, EncodedOutput>,
}

impl EncodedOutputSet {
    pub fn insert(&mut self, output: EncodedOutput) {
        self.outputs
            .insert(PathKey::from(output.path.clone()), output);
    }

    pub fn fingerprints(&self) -> BTreeMap<PathKey, String> {
        self.outputs
            .iter()
            .map(|(path, output)| (path.clone(), output.fingerprint()))
            .collect()
    }
}

/// Diff between the previous committed set and a newly encoded set.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct OutputDiff {
    pub write: Vec<Utf8PathBuf>,
    pub remove: Vec<Utf8PathBuf>,
    pub unchanged: Vec<Utf8PathBuf>,
}

impl OutputDiff {
    pub(crate) fn from_sets(previous: &EncodedOutputSet, next: &EncodedOutputSet) -> Self {
        // Equal bytes are what a matching fingerprint stands for; comparing
        // them directly spares hashing every output of both sets.
        let mut write = Vec::new();
        let mut unchanged = Vec::new();
        for (path, output) in &next.outputs {
            match previous.outputs.get(path) {
                Some(previous) if previous.same_bytes(output) => unchanged.push(path.to_path_buf()),
                _ => write.push(path.to_path_buf()),
            }
        }
        let remove = previous
            .outputs
            .keys()
            .filter(|path| !next.outputs.contains_key(*path))
            .map(|path| path.to_path_buf())
            .collect();
        Self {
            write,
            remove,
            unchanged,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.write.is_empty() && self.remove.is_empty()
    }
}

/// Result of a successful commit.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitResult {
    pub diff: OutputDiff,
    pub committed: EncodedOutputSet,
    pub files_pruned: usize,
}

/// Apply a prepare-time write/remove mutation against the live filesystem.
pub async fn commit_pending(
    fs: &dyn ProjectFs,
    writes: Vec<(Utf8PathBuf, SharedSource)>,
    removals: &BTreeSet<PathKey>,
) -> Result<CommitResult, CommitError> {
    let published = publish_pending(
        fs,
        &writes,
        removals,
        &Default::default(),
        &[],
        false,
        || Ok::<_, CommitError>(()),
    )
    .await?;
    let committed = EncodedOutputSet {
        outputs: published
            .affected
            .into_iter()
            .filter_map(|(path, bytes)| {
                let bytes = bytes?;
                Some((
                    path.clone(),
                    EncodedOutput::new(path.into_path_buf(), bytes.shared_bytes()),
                ))
            })
            .collect(),
    };
    Ok(CommitResult {
        diff: published.diff,
        committed,
        files_pruned: published.files_pruned,
    })
}

/// A published pending mutation: every affected path in order with the
/// bytes it now holds when it was written.
pub(crate) struct Published {
    pub(crate) affected: Vec<(PathKey, Option<SharedSource>)>,
    pub(crate) diff: OutputDiff,
    pub(crate) files_pruned: usize,
}

/// [`commit_pending`] over one sorted list of affected paths: the previous
/// bytes are read in that order, and each path is classified in one pass.
/// `respelled` outputs stay as they are but differ from a removed one only in
/// case: on a disk that ignores case the removal takes them along, so they are
/// written back. Folders there get the case of the outputs they hold now.
pub(crate) async fn publish_pending<E: From<CommitError>>(
    fs: &dyn ProjectFs,
    writes: &[(Utf8PathBuf, SharedSource)],
    removals: &BTreeSet<PathKey>,
    clones: &std::collections::BTreeMap<PathKey, crate::build::CloneSource>,
    respelled: &[PathKey],
    rewrite: bool,
    begin_commit: impl FnOnce() -> Result<(), E>,
) -> Result<Published, E> {
    let mut writes = writes
        .iter()
        .map(|(path, bytes)| (PathKey::from(path), bytes.clone()))
        .collect::<Vec<_>>();
    if !writes.windows(2).all(|pair| pair[0].0 < pair[1].0) {
        // A later write of the same path wins.
        writes.sort_by(|left, right| left.0.cmp(&right.0));
        writes.reverse();
        writes.dedup_by(|later, earlier| later.0 == earlier.0);
        writes.reverse();
    }
    // A path both written and removed is written.
    let mut affected = Vec::with_capacity(writes.len() + removals.len());
    let removed_names = if writes.is_empty() {
        BTreeSet::new()
    } else {
        removals.iter().map(|path| caseless(path)).collect()
    };
    let mut removed_folders = BTreeMap::new();
    for folder in folders_of(removals.iter().map(|path| path.as_path())) {
        removed_folders
            .entry(caseless(folder))
            .or_insert_with(Vec::new)
            .push(folder);
    }
    let mut removals = removals.iter().peekable();
    for (path, bytes) in writes {
        while let Some(removed) = removals.next_if(|removed| **removed < path) {
            affected.push((removed.clone(), None));
        }
        removals.next_if(|removed| **removed == path);
        affected.push((path, Some(bytes)));
    }
    affected.extend(removals.map(|removed| (removed.clone(), None)));

    let previous = read_optional_batch(fs, &affected).await?;
    let respelled = respelled
        .iter()
        .map(|path| (path.clone(), None))
        .collect::<Vec<_>>();
    let respelled_bytes = read_optional_batch(fs, &respelled).await?;

    let mut diff = OutputDiff::default();
    let mut originals = Vec::new();
    let mut written = Vec::new();
    for (index, ((path, next), previous)) in affected.iter().zip(previous).enumerate() {
        let changed = match (next, &previous) {
            (Some(next), Some(previous))
                if !rewrite
                    && next.bytes() == previous
                    && (removed_names.is_empty() || !removed_names.contains(&caseless(path))) =>
            {
                diff.unchanged.push(path.to_path_buf());
                false
            }
            (Some(_), _) => {
                diff.write.push(path.to_path_buf());
                written.push(index);
                true
            }
            (None, Some(_)) => {
                diff.remove.push(path.to_path_buf());
                true
            }
            (None, None) => false,
        };
        if let (true, Some(previous)) = (changed, previous) {
            originals.push((path.clone(), previous));
        }
    }
    let kept = respelled
        .iter()
        .zip(&respelled_bytes)
        .filter(|_| !diff.remove.is_empty())
        .filter_map(|((path, _), bytes)| Some((path, bytes.as_ref()?)))
        .collect::<Vec<_>>();
    originals.extend(
        kept.iter()
            .map(|(path, bytes)| ((*path).clone(), (*bytes).clone())),
    );
    // Removals before writes, each in path order.
    let mutations = diff
        .remove
        .iter()
        .map(|path| FileMutation::Remove { path: path.clone() })
        .chain(kept.iter().map(|(path, bytes)| FileMutation::Write {
            path: path.to_path_buf(),
            bytes,
        }))
        .chain(written.iter().map(|&index| {
            let (path, bytes) = &affected[index];
            let bytes = bytes.as_ref().expect("written paths have bytes");
            match clones.get(path) {
                Some(source) => FileMutation::Clone {
                    path: path.to_path_buf(),
                    from: source.from.clone(),
                    length: source.length,
                    modified_ns: source.modified_ns,
                    bytes: bytes.bytes(),
                },
                None => FileMutation::WriteShared {
                    path: path.to_path_buf(),
                    bytes: bytes.clone(),
                },
            }
        }))
        .collect();
    let batch = FileMutationBatch::from_originals(mutations, originals.into_iter().collect());
    begin_commit()?;
    let files_pruned = batch.commit_verified(fs).await?;
    let mut renamed = BTreeSet::new();
    if !removed_folders.is_empty() {
        let current = affected
            .iter()
            .filter(|(_, bytes)| bytes.is_some())
            .map(|(path, _)| path.as_path())
            .chain(respelled.iter().map(|(path, _)| path.as_path()));
        renamed = folders_of(current);
        renamed.retain(|folder| {
            let before = removed_folders.get(&caseless(folder));
            before.is_some_and(|before| before.iter().any(|name| name != folder))
        });
    }
    // Nothing is removed when a whole pack got its name in another case.
    renamed.extend(
        affected
            .iter()
            .filter(|(path, bytes)| bytes.is_some() && crate::cache::is_manifest(path))
            .filter_map(|(path, _)| path.parent())
            .filter(|folder| !folder.as_str().is_empty()),
    );
    // Parents sort before what is in them.
    for folder in renamed {
        // The outputs are complete either way.
        let _ = fs.respell_folder(folder).await;
    }
    Ok(Published {
        affected,
        diff,
        files_pruned,
    })
}

/// Every folder above one of `paths`.
fn folders_of<'a>(paths: impl Iterator<Item = &'a Utf8Path>) -> BTreeSet<&'a Utf8Path> {
    let mut folders = BTreeSet::new();
    for path in paths {
        // What is above a known folder is known as well.
        for folder in path.ancestors().skip(1) {
            if folder.as_str().is_empty() || !folders.insert(folder) {
                break;
            }
        }
    }
    folders
}

/// Apply `next` onto `fs` relative to `previous`, rolling back on failure.
///
/// Independent mutations are published concurrently after capturing live before-images.
pub async fn commit(
    fs: &dyn ProjectFs,
    previous: &EncodedOutputSet,
    next: EncodedOutputSet,
) -> Result<CommitResult, CommitError> {
    commit_inner(fs, previous, next, false).await
}

/// `previous_is_live` means `previous` was just read from `fs` for every mutated
/// path, so its bytes double as rollback before-images and need no second read.
async fn commit_inner(
    fs: &dyn ProjectFs,
    previous: &EncodedOutputSet,
    next: EncodedOutputSet,
    previous_is_live: bool,
) -> Result<CommitResult, CommitError> {
    let diff = OutputDiff::from_sets(previous, &next);
    let mutations: Vec<_> = diff
        .remove
        .iter()
        .map(|path| FileMutation::Remove { path: path.clone() })
        .chain(diff.write.iter().map(|path| {
            FileMutation::WriteShared {
                path: path.clone(),
                bytes: SharedSource::Binary(Arc::clone(
                    &next
                        .outputs
                        .get_path(path)
                        .expect("diff write path must exist in next")
                        .bytes,
                )),
            }
        }))
        .collect();
    let batch = if previous_is_live {
        let originals = diff
            .remove
            .iter()
            .chain(&diff.write)
            .filter_map(|path| {
                previous
                    .outputs
                    .get_path(path)
                    .map(|output| (PathKey::from(path), output.bytes.to_vec()))
            })
            .collect();
        FileMutationBatch::from_originals(mutations, originals)
    } else {
        FileMutationBatch::prepare(fs, mutations).await?
    };
    let files_pruned = batch.commit_verified(fs).await?;
    Ok(CommitResult {
        diff,
        committed: next,
        files_pruned,
    })
}

async fn read_optional_batch(
    fs: &dyn ProjectFs,
    affected: &[(PathKey, Option<SharedSource>)],
) -> Result<Vec<Option<Vec<u8>>>, CommitError> {
    let mut results = vec![None; affected.len()];
    if affected.is_empty() {
        return Ok(results);
    }

    // Probe each unique parent directory with a lightweight `exists` stat
    // instead of listing directory contents. Absent directories skip all child
    // reads (including fresh deep trees with few files per leaf) while rebuilds
    // pay only one `stat` per unique directory rather than a full `read_dir`.
    // Key by raw `&str` instead of `&Utf8Path` to avoid component-walking
    // `Ord` comparisons for every path in large batches.
    let mut by_parent: BTreeMap<&str, (&Utf8Path, Vec<usize>)> = BTreeMap::new();
    let mut has_root_entry = false;
    for (index, (path, _)) in affected.iter().enumerate() {
        let parent = path.as_path().parent().unwrap_or(Utf8Path::new(""));
        if parent.as_str().is_empty() {
            has_root_entry = true;
        } else {
            by_parent
                .entry(parent.as_str())
                .or_insert_with(|| (parent, Vec::new()))
                .1
                .push(index);
        }
    }
    let mut skip = vec![false; affected.len()];
    if !by_parent.is_empty() {
        let probe_dirs: Vec<&Utf8Path> = by_parent.values().map(|(parent, _)| *parent).collect();
        // On fresh cold builds every output typically shares a missing target
        // root (e.g. `target/release`); one probe skips all descendant stats
        // and child reads at once.
        let common_prefix = common_dir_prefix(&probe_dirs);
        if let Some(prefix) = common_prefix.as_deref() {
            if matches!(fs.exists(prefix).await, Ok(false)) {
                if !has_root_entry {
                    return Ok(results);
                }
                for (_, indices) in by_parent.values() {
                    for &index in indices {
                        skip[index] = true;
                    }
                }
            }
        }
        let all_dirs_skipped = by_parent
            .values()
            .next()
            .and_then(|(_, indices)| indices.first())
            .is_some_and(|&first| skip[first]);
        if !all_dirs_skipped {
            let probed: Vec<(&Utf8Path, bool)> = if fs.native_root().is_some() {
                let owned: Vec<Utf8PathBuf> = probe_dirs.iter().map(|p| (*p).to_owned()).collect();
                let metas = fs.metadata_batch(&owned).await?;
                let mut out = Vec::with_capacity(probe_dirs.len());
                for (parent, meta) in probe_dirs.into_iter().zip(metas) {
                    let absent = meta.is_none() && matches!(fs.exists(parent).await, Ok(false));
                    out.push((parent, absent));
                }
                out
            } else {
                stream::iter(probe_dirs.into_iter().map(|parent| async move {
                    let absent = matches!(fs.exists(parent).await, Ok(false));
                    (parent, absent)
                }))
                .buffered(OUTPUT_IO_PARALLELISM)
                .collect::<Vec<_>>()
                .await
            };
            for (parent, absent) in probed {
                if absent {
                    if let Some((_, indices)) = by_parent.get(parent.as_str()) {
                        for &index in indices {
                            skip[index] = true;
                        }
                    }
                }
            }
        }
    }

    let mut read_indices = Vec::new();
    let mut read_paths = Vec::new();
    for (index, (path, _)) in affected.iter().enumerate() {
        if !skip[index] {
            read_indices.push(index);
            read_paths.push(path.to_path_buf());
        }
    }
    if read_paths.is_empty() {
        return Ok(results);
    }
    let reads = fs.read_batch_with_metadata(&read_paths).await?;
    for (index, read) in read_indices.into_iter().zip(reads) {
        match read {
            Ok((bytes, _)) => results[index] = Some(bytes),
            Err(error)
                if error
                    .absent_before_write(
                        fs,
                        &affected[index].0,
                        affected
                            .iter()
                            .filter_map(|(path, bytes)| bytes.is_none().then_some(path.as_path())),
                    )
                    .await => {}
            Err(error) => return Err(error.into()),
        }
    }
    Ok(results)
}

/// Longest non-empty shared directory prefix of `dirs` (if all share at least
/// one leading component), used to short-circuit absent output trees with a
/// single `exists` probe.
fn common_dir_prefix(dirs: &[&Utf8Path]) -> Option<Utf8PathBuf> {
    let first = *dirs.first()?;
    let mut prefix: Vec<_> = first.components().collect();
    for &dir in &dirs[1..] {
        let matched = prefix
            .iter()
            .zip(dir.components())
            .take_while(|(a, b)| *a == b)
            .count();
        prefix.truncate(matched);
        if prefix.is_empty() {
            return None;
        }
    }
    prefix
        .iter()
        .any(|part| matches!(part, camino::Utf8Component::Normal(_)))
        .then(|| prefix.iter().collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use salp_fs::{FsError, MemFs};

    #[test]
    fn diff_compares_bytes_not_allocations() {
        let set = |outputs: &[(&str, &[u8])]| {
            let mut set = EncodedOutputSet::default();
            for (path, bytes) in outputs {
                set.insert(EncodedOutput::new(*path, bytes.to_vec()));
            }
            set
        };
        let previous = set(&[("same", b"1"), ("changed", b"2"), ("gone", b"3")]);
        let next = set(&[("same", b"1"), ("changed", b"4"), ("new", b"5")]);
        let diff = OutputDiff::from_sets(&previous, &next);
        assert_eq!(diff.unchanged, [Utf8PathBuf::from("same")]);
        assert_eq!(diff.write, ["changed", "new"].map(Utf8PathBuf::from));
        assert_eq!(diff.remove, [Utf8PathBuf::from("gone")]);
    }

    #[cfg(feature = "native")]
    #[tokio::test]
    async fn pending_outputs_can_replace_a_file_with_a_directory_and_back() {
        let dir = tempfile::tempdir().unwrap();
        let fs = salp_fs::NativeFs::new(dir.path());
        fs.write(Utf8Path::new("pack/items"), b"old").await.unwrap();
        let child = Utf8Path::new("pack/items/sword.json");
        let writes = vec![(child.into(), "new".into())];
        let result = commit_pending(&fs, writes, &BTreeSet::from([PathKey::from("pack/items")]))
            .await
            .unwrap();
        assert_eq!(result.files_pruned, 1);
        assert_eq!(fs.read(child).await.unwrap(), b"new");

        let file = Utf8Path::new("pack/items");
        let writes = vec![(file.into(), "file".into())];
        let result = commit_pending(&fs, writes, &BTreeSet::from([PathKey::from(child)]))
            .await
            .unwrap();
        assert_eq!(result.files_pruned, 1);
        assert_eq!(fs.read(file).await.unwrap(), b"file");
    }

    #[tokio::test]
    async fn pending_commits_merge_writes_and_removals_in_path_order() {
        let fs = MemFs::with_files([
            ("out/same.json", b"same" as &[u8]),
            ("out/both.json", b"old"),
            ("out/gone.json", b"gone"),
        ]);
        let bytes = |text: &str| SharedSource::from(text);
        let writes = vec![
            ("out/z.json".into(), bytes("first")),
            ("out/same.json".into(), bytes("same")),
            ("out/both.json".into(), bytes("new")),
            ("out/z.json".into(), bytes("last")),
        ];
        let removals = ["out/both.json", "out/gone.json", "out/missing.json"]
            .map(PathKey::from)
            .into();
        let result = commit_pending(&fs, writes, &removals).await.unwrap();
        assert_eq!(
            result.diff.write,
            ["out/both.json", "out/z.json"].map(Utf8PathBuf::from)
        );
        assert_eq!(result.diff.remove, [Utf8PathBuf::from("out/gone.json")]);
        assert_eq!(result.diff.unchanged, [Utf8PathBuf::from("out/same.json")]);
        assert_eq!(result.files_pruned, 1);
        assert_eq!(
            fs.read(Utf8Path::new("out/both.json")).await.unwrap(),
            b"new"
        );
        assert_eq!(fs.read(Utf8Path::new("out/z.json")).await.unwrap(), b"last");
        assert!(!fs.exists(Utf8Path::new("out/gone.json")).await.unwrap());
        assert_eq!(result.committed.outputs.len(), 3);
    }

    #[tokio::test]
    async fn commit_writes_and_removes() {
        let fs = MemFs::with_files([("out/old.json", b"old" as &[u8])]);
        let mut previous = EncodedOutputSet::default();
        previous.insert(EncodedOutput::new(
            "out/old.json",
            Arc::<[u8]>::from(&b"old"[..]),
        ));

        let mut next = EncodedOutputSet::default();
        next.insert(EncodedOutput::new(
            "out/new.json",
            Arc::<[u8]>::from(&b"{\"ok\":true}"[..]),
        ));

        let result = commit(&fs, &previous, next).await.unwrap();
        assert_eq!(result.diff.write, vec![Utf8PathBuf::from("out/new.json")]);
        assert_eq!(result.diff.remove, vec![Utf8PathBuf::from("out/old.json")]);
        assert_eq!(result.files_pruned, 1);
        assert_eq!(
            fs.read(Utf8Path::new("out/new.json")).await.unwrap(),
            b"{\"ok\":true}"
        );
        assert!(fs.read(Utf8Path::new("out/old.json")).await.is_err());
    }

    #[tokio::test]
    async fn commit_pending_rolls_back_partial_mutation() {
        struct FailingFs(MemFs);
        impl ProjectFs for FailingFs {
            salp_fs::delegate_project_fs!(0; read, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir);

            fn write<'a>(
                &'a self,
                path: &'a Utf8Path,
                bytes: &'a [u8],
            ) -> salp_fs::FsFuture<'a, ()> {
                if path == "a.json" {
                    Box::pin(async move {
                        Err(FsError::PermissionDenied {
                            path: path.to_owned(),
                            message: "write denied".into(),
                        })
                    })
                } else {
                    self.0.write(path, bytes)
                }
            }
        }

        let fs = FailingFs(MemFs::with_files([
            ("a.json", b"old-a".as_slice()),
            ("c.json", b"old-c".as_slice()),
            ("d.json", b"old-d".as_slice()),
        ]));
        let writes = vec![
            ("a.json".into(), "new-a".into()),
            ("c.json".into(), "new-c".into()),
        ];
        let removals = BTreeSet::from([PathKey::from("d.json")]);
        let result = commit_pending(&fs, writes, &removals).await;
        let Err(CommitError::Rollback { cause, failures }) = result else {
            panic!("expected rollback error: {result:?}");
        };
        assert!(matches!(
            *cause,
            CommitError::Write {
                source: FsError::PermissionDenied { .. },
                ..
            }
        ));
        assert_eq!(failures.len(), 1);
        assert_eq!(failures[0].0, Utf8Path::new("a.json"));
        assert!(matches!(failures[0].1, FsError::PermissionDenied { .. }));
        assert_eq!(fs.read(Utf8Path::new("c.json")).await.unwrap(), b"old-c");
        assert_eq!(fs.read(Utf8Path::new("d.json")).await.unwrap(), b"old-d");
    }

    #[tokio::test]
    async fn publish_pending_handles_absent_empty_and_populated_large_directories() {
        let writes: Vec<(Utf8PathBuf, SharedSource)> = (0..12)
            .map(|i| {
                (
                    Utf8PathBuf::from(format!("BP/entities/e{i:02}.json")),
                    format!("{{\"id\":{i}}}").into(),
                )
            })
            .collect();

        // 1. Absent directory: all 12 writes applied, none unchanged.
        let fs_absent = MemFs::new();
        let outcome = publish_pending(
            &fs_absent,
            &writes,
            &BTreeSet::new(),
            &BTreeMap::new(),
            &[],
            false,
            || Ok::<_, CommitError>(()),
        )
        .await
        .unwrap();
        assert_eq!(outcome.diff.write.len(), 12);
        assert!(outcome.diff.unchanged.is_empty());

        // 2. Existing empty directory: all 12 writes applied, none unchanged.
        let fs_empty = MemFs::new();
        fs_empty
            .create_dir_all(Utf8Path::new("BP/entities"))
            .await
            .unwrap();
        let outcome = publish_pending(
            &fs_empty,
            &writes,
            &BTreeSet::new(),
            &BTreeMap::new(),
            &[],
            false,
            || Ok::<_, CommitError>(()),
        )
        .await
        .unwrap();
        assert_eq!(outcome.diff.write.len(), 12);
        assert!(outcome.diff.unchanged.is_empty());

        // 3. Populated directory: matching files are unchanged, differing/new are written.
        let fs_populated = MemFs::with_files([
            ("BP/entities/e00.json", b"{\"id\":0}".as_slice()),
            ("BP/entities/e01.json", b"{\"id\":999}".as_slice()),
        ]);
        let outcome = publish_pending(
            &fs_populated,
            &writes,
            &BTreeSet::new(),
            &BTreeMap::new(),
            &[],
            false,
            || Ok::<_, CommitError>(()),
        )
        .await
        .unwrap();
        assert_eq!(
            outcome.diff.unchanged,
            vec![Utf8PathBuf::from("BP/entities/e00.json")]
        );
        assert_eq!(outcome.diff.write.len(), 11);

        // Forced write failure restores populated before-images and removes newly created files.
        struct FailLast(MemFs);
        impl ProjectFs for FailLast {
            salp_fs::delegate_project_fs!(0; read, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir);

            fn write<'a>(
                &'a self,
                path: &'a Utf8Path,
                bytes: &'a [u8],
            ) -> salp_fs::FsFuture<'a, ()> {
                if path == "BP/entities/e11.json" {
                    Box::pin(async move {
                        Err(FsError::PermissionDenied {
                            path: path.to_owned(),
                            message: "forced failure".into(),
                        })
                    })
                } else {
                    self.0.write(path, bytes)
                }
            }
        }
        let fs_rollback = FailLast(MemFs::with_files([
            ("BP/entities/e00.json", b"{\"id\":0}".as_slice()),
            ("BP/entities/e01.json", b"old-e01".as_slice()),
        ]));
        let err = match publish_pending(
            &fs_rollback,
            &writes,
            &BTreeSet::new(),
            &BTreeMap::new(),
            &[],
            false,
            || Ok::<_, CommitError>(()),
        )
        .await
        {
            Ok(_) => panic!("expected write error"),
            Err(err) => err,
        };
        assert!(matches!(err, CommitError::Write { .. }));
        assert_eq!(
            fs_rollback
                .read(Utf8Path::new("BP/entities/e00.json"))
                .await
                .unwrap(),
            b"{\"id\":0}"
        );
        assert_eq!(
            fs_rollback
                .read(Utf8Path::new("BP/entities/e01.json"))
                .await
                .unwrap(),
            b"old-e01"
        );
        assert!(!fs_rollback
            .exists(Utf8Path::new("BP/entities/e02.json"))
            .await
            .unwrap());
    }

    #[test]
    fn common_dir_prefix_handles_shared_disjoint_and_root_paths() {
        assert_eq!(
            common_dir_prefix(&[
                Utf8Path::new("target/release/BP/entities"),
                Utf8Path::new("target/release/RP/textures"),
            ]),
            Some(Utf8PathBuf::from("target/release"))
        );
        assert_eq!(
            common_dir_prefix(&[Utf8Path::new("BP/entities"), Utf8Path::new("RP/textures")]),
            None
        );
        assert_eq!(
            common_dir_prefix(&[Utf8Path::new("/a/b"), Utf8Path::new("/c/d")]),
            None
        );
        assert_eq!(common_dir_prefix(&[]), None);
    }
}
