//! A draft as an ordinary folder, for programs that only know files.
//!
//! The folder lies in the draft's own directory. Unchanged files are copied by
//! the filesystem, which on APFS, Btrfs and XFS shares their blocks. They are
//! never linked to the project, so a program can safely edit its copy.
//!
//! Node finds the project's `node_modules` from here, because the folder lies
//! below the project.

use std::collections::BTreeMap;

use salp_fs::layout::{INTERNAL_DIR, PROJECT_DIR};

use super::*;

const FOLDER: &str = "files";
const FOLDER_RECORD: &str = "files.json";
/// Version control and dependencies, wherever they are.
const NOT_COPIED: [&str; 2] = [".git", "node_modules"];
/// Outputs and worlds: large, and not part of a change. Packs may have folders
/// of these names, so they only count beside the packs.
const NOT_COPIED_AT_ROOT: [&str; 4] = ["target", "dist", "worlds", "backups"];

type Stamp = (u64, Option<String>);
type Record = BTreeMap<String, SyncedFile>;

/// Publish the source, the folder and their shared content identity together.
#[derive(Serialize, Deserialize)]
struct SyncedFile {
    source: Stamp,
    hash: String,
}

impl DraftFs {
    pub async fn has_folder(&self) -> Result<bool, FsError> {
        Ok(self
            .base
            .exists(&self.directory.join(FOLDER_RECORD))
            .await?
            || self.base.exists(&self.directory.join(FOLDER)).await?)
    }

    /// Take edits from the working folder, then publish changed draft files.
    /// No other sync may use the private staging area or advance this record
    /// until publication finishes.
    pub async fn sync_folder(&self) -> Result<(Utf8PathBuf, Vec<String>), FsError> {
        let _sync = self
            .base
            .lock_file(&self.directory.join("sync.lock"))
            .await?;
        let displaced = self.directory.join("displaced");
        if self.base.exists(&displaced).await? {
            return Err(FsError::Other(format!(
                "Recover the previous edit from `{displaced}` before syncing"
            )));
        }
        self.refresh().await?;
        let staging = self.directory.join("staging");
        let folder = self.directory.join(FOLDER);
        let store = salp_cache::CacheStore::new(self.directory.clone());
        let record = store.path(FOLDER_RECORD);
        let unreadable = |reason: &dyn std::fmt::Display| {
            FsError::Other(format!(
            "The sync record `{record}` is missing, damaged or from an older version ({reason}). \
             Both copies are kept: the draft in `{}` and the working files in `{folder}`. \
             Move the working folder and any files.json aside, materialize this draft again, \
             then compare the saved files with the new folder.", self.directory
        ))
        };
        let previous = match self.base.read(&record).await {
            Ok(bytes) => {
                serde_json::from_slice::<Record>(&bytes).map_err(|error| unreadable(&error))?
            }
            Err(FsError::NotFound { .. }) if !self.base.exists(&folder).await? => Record::new(),
            Err(error) => return Err(unreadable(&error)),
        };
        if !previous.is_empty() && !self.base.is_dir(&folder).await? {
            return Err(FsError::Other(format!(
                "The draft folder `{folder}` is missing. Restore it before syncing. No deletions were imported."
            )));
        }
        // On volumes without hard links an interrupted copy may be visible.
        // Its staged source stays in place until the copy has been synced.
        if self.base.exists(&staging).await? {
            for source in self.base.walk_files(&staging).await? {
                let target = folder.join(source.strip_prefix(&staging).map_err(storage)?);
                if self.base.exists(&target).await? {
                    return Err(FsError::Other(format!(
                        "Sync conflict after an interrupted copy. Compare `{target}` with `{source}` and move the staged copy aside before syncing again."
                    )));
                }
            }
        }
        let mut taken = self.take_changes(&folder, &previous).await?;
        let names = taken.keys().cloned().collect();
        let files = folder_files(self, Utf8Path::new("")).await?;
        let sources = self.metadata_batch(&files).await?;
        let mut now = Record::new();
        let mut written = Vec::new();
        let mut copies = Vec::new();
        let mut edits = Vec::new();
        for (path, source) in files.iter().zip(sources) {
            let source = stamp_of(&source.ok_or_else(|| missing(path))?);
            let name = path.as_str().to_owned();
            let synced = if let Some(Some(hash)) = taken.remove(&name) {
                SyncedFile { source, hash }
            } else if let Some(old) = previous
                .get(&name)
                .filter(|old| source.1.is_some() && old.source == source)
            {
                SyncedFile {
                    source,
                    hash: old.hash.clone(),
                }
            } else {
                let target = staging.join(path);
                match self.overlay(path) {
                    Some(Overlay::File(bytes, _)) => edits.push((target.clone(), bytes)),
                    _ => copies.push((path.clone(), target.clone())),
                }
                written.push((name, source, target));
                continue;
            };
            now.insert(name, synced);
        }
        let staged_files = !written.is_empty();
        if staged_files {
            self.base.remove_dir_all(&staging).await?;
        }
        for copied in self.base.copy_batch(&copies).await? {
            copied?;
        }
        let edits: Vec<_> = edits
            .iter()
            .map(|(path, bytes)| (path.as_path(), bytes.as_ref()))
            .collect();
        for edited in self.base.write_batch(&edits).await? {
            edited?;
        }
        // Record the bytes before another program can change them.
        for (name, source, target) in &written {
            let bytes = self.base.read(target).await?;
            now.insert(
                name.clone(),
                SyncedFile {
                    source: source.clone(),
                    hash: salp_cache::hash(&bytes),
                },
            );
        }
        // Remove the old name before the new one for case-only renames.
        for (name, old) in &previous {
            if !now.contains_key(name) && !taken.contains_key(name) {
                self.publish(&folder.join(name), Some(old), None).await?;
            }
        }
        let mut parents = HashSet::new();
        for (name, _, staged) in written {
            let target = folder.join(&name);
            if let Some(parent) = target.parent() {
                if parents.insert(parent.to_owned()) {
                    self.base.create_dir_all(parent).await?;
                }
            }
            self.publish(&target, previous.get(&name), Some(&staged))
                .await?;
        }
        if staged_files {
            self.base.remove_dir_all(&staging).await?;
        }
        store
            .save(self.base.as_ref(), FOLDER_RECORD, &now)
            .await
            .map_err(storage)?;
        Ok((folder, names))
    }

    /// Move the previous version aside before checking it. If an editor
    /// wrote after the scan, leave that edit in place and stop the sync.
    async fn publish(
        &self,
        path: &Utf8Path,
        old: Option<&SyncedFile>,
        staged: Option<&Utf8Path>,
    ) -> Result<(), FsError> {
        let displaced = self.directory.join("displaced");
        if old.is_some() {
            self.base.rename(path, &displaced).await?;
        }
        let published = match staged {
            Some(staged) => self.base.publish_new(staged, path).await,
            None => Ok(()),
        };
        if let Some(old) = old {
            // An open editor handle can still write to the displaced file
            // during publication. Check it immediately before removing it.
            if published.is_err() && !self.base.exists(path).await? {
                self.base.publish_new(&displaced, path).await?;
            } else if salp_cache::hash(&self.base.read(&displaced).await?) == old.hash {
                self.base.remove_file(&displaced).await?;
            } else {
                return Err(FsError::Other(format!(
                    "Sync conflict: `{path}` changed during publication. Recover the edit from `{displaced}`."
                )));
            }
        }
        published
    }

    async fn take_changes(
        &self,
        folder: &Utf8Path,
        record: &Record,
    ) -> Result<BTreeMap<String, Option<String>>, FsError> {
        let files = match folder_files(self.base.as_ref(), folder).await {
            Err(FsError::NotFound { .. }) if record.is_empty() => Vec::new(),
            result => result?,
        };
        let mut found = HashSet::new();
        let mut taken = BTreeMap::new();
        let mut edits = Vec::new();
        // An external editor can preserve both the size and timestamp.
        // Read in bounded batches so only changed bytes need to stay live.
        for batch in files.chunks(KEEP_BATCH) {
            let reads = self.base.read_batch_with_metadata(batch).await?;
            for (file, read) in batch.iter().zip(reads) {
                let (bytes, _) = read?;
                let path = file.strip_prefix(folder).map_err(storage)?;
                let name = path.as_str();
                found.insert(name);
                let hash = salp_cache::hash(&bytes);
                if record.get(name).is_some_and(|old| old.hash == hash) {
                    continue;
                }
                taken.insert(name.to_owned(), Some(hash));
                edits.push((path.to_owned(), Some(bytes)));
            }
        }
        for path in record.keys().filter(|path| !found.contains(path.as_str())) {
            taken.insert(path.clone(), None);
            edits.push((Utf8PathBuf::from(path), None));
        }
        if edits.is_empty() {
            return Ok(taken);
        }
        let mut writing = self.begin_write().await?;
        let mut captured = HashSet::new();
        // An unsynced draft edit may already include newer project bytes.
        // Importing over it would discard both changes before keep runs.
        for (name, change) in &taken {
            if let Some(draft) = writing.state.files.get_path(Utf8Path::new(name)) {
                captured.insert(name);
                let current = draft.now.as_ref().map(|content| &content.hash);
                if current != record.get(name).map(|file| &file.hash) && current != change.as_ref()
                {
                    return Err(FsError::Other(format!(
                        "Both the draft and the draft folder changed `{name}`"
                    )));
                }
            }
        }
        writing.stage(edits).await?;
        for (name, change) in &taken {
            let path = Utf8Path::new(name);
            let file = writing.state.files.get_path(path);
            let conflict = match file {
                // A revert exposes the project again. Never acknowledge a
                // project version the folder has not received.
                None => {
                    self.read_base(path)
                        .await?
                        .as_deref()
                        .map(salp_cache::hash)
                        .as_ref()
                        != change.as_ref()
                }
                Some(file) if !captured.contains(name) => {
                    // A removed directory hides later project additions. They
                    // are absent from the draft base but still compete here.
                    if self.read_state().removes(&PathKey::from(path)) {
                        self.read_base(path)
                            .await?
                            .as_deref()
                            .map(salp_cache::hash)
                            .as_ref()
                            != record.get(name).map(|old| &old.hash)
                    } else {
                        file.base.as_ref().map(|c| &c.hash) != record.get(name).map(|old| &old.hash)
                    }
                }
                // A previous draft edit already captured its base for keep.
                Some(_) => false,
            };
            if conflict {
                return Err(FsError::Other(format!(
                    "Both the project and the draft folder changed `{path}`"
                )));
            }
        }
        self.commit(writing.state).await?;
        Ok(taken)
    }
}

/// The files below `root` that belong in a draft's folder.
async fn folder_files(fs: &dyn ProjectFs, root: &Utf8Path) -> Result<Vec<Utf8PathBuf>, FsError> {
    let entries = fs.read_dir(root).await?;
    let mut files = Vec::new();
    for entry in entries {
        let name = entry.name.as_str();
        if !entry.is_dir {
            files.push(entry.path);
        } else if name.eq_ignore_ascii_case(PROJECT_DIR) {
            // Its internal folder holds the drafts and caches, so it is not even walked.
            for entry in fs.read_dir(&entry.path).await? {
                if !entry.is_dir {
                    files.push(entry.path);
                } else if !NOT_COPIED.contains(&entry.name.as_str())
                    && !in_internal(root, &entry.path)
                {
                    files.extend(fs.walk_files_filtered(&entry.path, &NOT_COPIED).await?);
                }
            }
        } else if !NOT_COPIED.contains(&name) && !NOT_COPIED_AT_ROOT.contains(&name) {
            files.extend(fs.walk_files_filtered(&entry.path, &NOT_COPIED).await?);
        }
    }
    // Projects inside this one have internal folders too.
    files.retain(|file| !in_internal(root, file));
    Ok(files)
}

/// Whether `path` lies in the internal folder of the project at `root` or of a
/// project inside it. Some volumes ignore case, so any spelling counts.
fn in_internal(root: &Utf8Path, path: &Utf8Path) -> bool {
    let names = path
        .strip_prefix(root)
        .unwrap_or(path)
        .components()
        .map(|part| part.as_str())
        .collect::<Vec<_>>();
    let internal = INTERNAL_DIR.split('/').collect::<Vec<_>>();
    names.windows(internal.len()).any(|names| {
        names
            .iter()
            .zip(&internal)
            .all(|(name, internal)| name.eq_ignore_ascii_case(internal))
    })
}

/// Nanoseconds as text: JSON numbers do not hold them.
fn stamp_of(metadata: &FsMetadata) -> (u64, Option<String>) {
    (
        metadata.len,
        metadata.modified_ns.map(|time| time.to_string()),
    )
}
