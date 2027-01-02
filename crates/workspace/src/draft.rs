//! Drafts: a project with uncommitted changes laid over it.
//!
//! A [`DraftFs`] reads like a whole copy of the project but holds only the
//! files that differ, so a draft costs its changes and nothing else. Files it
//! does not change are read from the project, and Salp's own `salp/.local` folder is
//! shared, so a draft hits the caches the project filled.
//!
//! Every change is stored below `salp/.local/drafts/<id>` before it is visible:
//! contents by hash, then one manifest naming them. Another process opening
//! the same draft reads the same state, and a crash leaves the previous one.
//!
//! [`DraftFs::keep`] merges a draft into the project, file by file against the
//! contents the draft started from.
//!
//! The project below a draft may itself be a draft: a draft stacked on another
//! starts from that one's files and is kept into it. All of them are stored
//! side by side, since `salp/.local` is the project's at every level.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};

use camino::{Utf8Path, Utf8PathBuf};
use futures_util::lock::Mutex;
use salp_fs::layout::{is_internal, DRAFTS_DIR, TYPES_DIR};
use salp_fs::{
    is_within, project_child, DirEntry, FsError, FsFuture, FsMetadata, PathKey, PathMapExt,
    PathSubtreeExt, ProjectFs, Walk, WalkFile,
};
use serde::{Deserialize, Serialize};

use crate::merge::{merge_lang, merge_text};

const MANIFEST: &str = "draft.json";
const BLOBS: &str = "blobs";
const MANIFEST_VERSION: u8 = 1;
/// Oldest checkpoints are dropped beyond this many.
const CHECKPOINTS: usize = 100;
/// Files `keep` writes to disk at once. It stops after a batch with a failure.
const KEEP_BATCH: usize = 64;

/// A file to write, its new bytes, and what the project has there.
type KeptFile = (PathKey, Vec<u8>, Option<Vec<u8>>);

/// Splits the address of a draft, `<project root>/salp/.local/drafts/<id>`, into its
/// project root and id. A draft is addressed like a project root, so every
/// request that takes a root also takes a draft.
pub fn split_draft_root(root: &str) -> Option<(&str, &str)> {
    let id_at = root.rfind(['/', '\\'])? + 1;
    let id = &root[id_at..];
    let parent = &root[..id_at - 1];
    let base_len = parent.len().checked_sub(DRAFTS_DIR.len())?;
    let same = parent
        .get(base_len..)?
        .chars()
        .map(|c| if c == '\\' { '/' } else { c })
        .eq(DRAFTS_DIR.chars());
    let base = parent.get(..base_len)?;
    let base = base.strip_suffix(['/', '\\'])?;
    (same && !base.is_empty() && valid_draft_id(id)).then_some((base, id))
}

/// The address of draft `id` of the project at `root`.
pub fn draft_root(root: &str, id: &str) -> String {
    format!("{}/{DRAFTS_DIR}/{id}", root.trim_end_matches(['/', '\\']))
}

/// Draft ids name a snake_case folder, like every other Salp folder.
pub fn valid_draft_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && !id.starts_with('_')
        && id
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
}

/// A draft's stored summary.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftInfo {
    pub id: String,
    pub title: String,
    /// The draft this one is stacked on; `None` for one over the project.
    pub over: Option<String>,
    pub created_ms: u64,
    pub updated_ms: u64,
    /// Files that differ from what the draft started from.
    pub files: usize,
}

/// One changed file: its contents where the draft started, and now. `None`
/// means the file does not exist.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DraftChange {
    pub path: String,
    /// The same while both sides are.
    pub revision: String,
    pub before: Option<Arc<[u8]>>,
    pub after: Option<Arc<[u8]>>,
}

fn draft_text(bytes: &[u8]) -> Option<&str> {
    std::str::from_utf8(bytes)
        .ok()
        .filter(|text| !text.contains('\0'))
}

impl DraftChange {
    /// Text on both sides, where the file exists.
    pub fn is_text(&self) -> bool {
        [&self.before, &self.after]
            .into_iter()
            .flatten()
            .all(|bytes| draft_text(bytes).is_some())
    }

    /// Lines added and removed; none for binary files.
    pub fn line_counts(&self) -> (usize, usize) {
        if !self.is_text() {
            return (0, 0);
        }
        let text = |bytes: &'_ Option<Arc<[u8]>>| {
            let bytes = bytes.as_deref().unwrap_or_default();
            String::from_utf8_lossy(bytes).into_owned()
        };
        crate::merge::line_counts(&text(&self.before), &text(&self.after))
    }
}

/// Which contents win where draft and project changed the same lines.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DraftSide {
    Draft,
    Project,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DraftConflict {
    pub path: String,
    pub reason: String,
}

/// What [`DraftFs::keep`] did. Conflicting files stay in the draft.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DraftKept {
    pub written: Vec<String>,
    pub deleted: Vec<String>,
    pub conflicts: Vec<DraftConflict>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Content {
    bytes: Arc<[u8]>,
    hash: String,
}

impl Content {
    fn new(bytes: &[u8]) -> Self {
        Self {
            hash: salp_cache::hash(bytes),
            bytes: Arc::from(bytes),
        }
    }
}

#[derive(Debug, Clone)]
struct DraftFile {
    /// Original spelling of a rename on an insensitive volume. The file
    /// might no longer be on disk when the draft is reopened and kept.
    replaces: Option<PathKey>,
    base: Option<Content>,
    now: Option<Content>,
    modified_ns: u128,
}

/// The files a draft removes, by every name that another spelling of them has too.
#[derive(Default)]
struct Removals {
    names: HashMap<String, Vec<PathKey>>,
    /// Whether two spellings can differ by more than the case of ASCII letters.
    unicode: bool,
}

/// A file to write or delete: its path, its new content and the current one.
type PlannedWrite = (PathKey, Option<Vec<u8>>, Option<Vec<u8>>);

/// Files that a draft writes under one spelling and removes under others.
#[derive(Default)]
struct Respelled {
    /// The new names by the old ones.
    renames: HashMap<PathKey, PathKey>,
    /// Further removals of a renamed file, each with its new name.
    repeated: Vec<(PathKey, PathKey)>,
    /// Edited files that the draft removed in another version.
    competing: Vec<(PathKey, Vec<PathKey>)>,
    /// Files that a parent draft takes as two edits. It has to get their content
    /// even if it has the same under the name that goes.
    apart: HashSet<PathKey>,
}

#[derive(Debug, Clone, Default)]
struct State {
    loaded: bool,
    info: DraftInfo,
    revision: u64,
    files: BTreeMap<PathKey, DraftFile>,
    /// Directories removed from the draft; a file written below one brings it back.
    removed_dirs: BTreeSet<PathKey>,
    created_dirs: BTreeSet<PathKey>,
    checkpoints: Vec<StoredCheckpoint>,
    /// Hashes already stored as blobs.
    stored: HashSet<String>,
    /// Those the last change left without a use. The next one deletes them, so
    /// another process still reading the previous manifest finds its blobs.
    unused: HashSet<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredFile {
    path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    replaces: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    base: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    now: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredCheckpoint {
    id: String,
    // A replacement can have the same name and files but different folders.
    revision: u64,
    // Empty directories live only for this open draft.
    #[serde(skip)]
    created_dirs: BTreeSet<PathKey>,
    files: Vec<StoredFile>,
    removed_dirs: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    version: u8,
    revision: u64,
    title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    over: Option<String>,
    created_ms: u64,
    updated_ms: u64,
    files: Vec<StoredFile>,
    removed_dirs: Vec<String>,
    checkpoints: Vec<StoredCheckpoint>,
}

/// A project filesystem with one draft's changes on top.
pub struct DraftFs {
    base: Arc<dyn ProjectFs>,
    id: String,
    directory: Utf8PathBuf,
    state: RwLock<State>,
    /// Serializes changes: each stores its blobs and manifest before it shows.
    writing: Mutex<()>,
    /// Another process may have changed the draft; look before the next read.
    expired: AtomicBool,
    now_ms: fn() -> u64,
}

/// A draft held for one read-modify-write operation. Reads here use the
/// loaded view without trying to acquire the write lock again on expiration.
pub struct DraftWrite<'a> {
    draft: &'a DraftFs,
    state: State,
    _writing: DraftLock<'a>,
}

struct DraftLock<'a> {
    _storage: salp_fs::WriteLock,
    _local: futures_util::lock::MutexGuard<'a, ()>,
}

impl DraftWrite<'_> {
    /// The stored base of the draft being edited.
    pub fn over(&self) -> Option<&str> {
        self.state.info.over.as_deref()
    }

    pub async fn read(&self, path: &Utf8Path) -> Result<Vec<u8>, FsError> {
        draft_key(path)?;
        self.draft.read_loaded(path).await
    }

    /// Like [`DraftFs::apply`].
    pub async fn apply(
        mut self,
        edits: Vec<(Utf8PathBuf, Option<Vec<u8>>)>,
    ) -> Result<(), FsError> {
        self.stage(edits).await?;
        self.draft.commit(self.state).await
    }

    async fn stage(
        &mut self,
        mut edits: Vec<(Utf8PathBuf, Option<Vec<u8>>)>,
    ) -> Result<(), FsError> {
        // Removals come first: set looks for one under another spelling.
        for written in [false, true] {
            for (path, bytes) in &mut edits {
                if bytes.is_some() == written {
                    let key = draft_key(path)?;
                    let bytes = bytes.take();
                    self.draft
                        .set(&mut self.state, key, bytes.as_deref())
                        .await?;
                }
            }
        }
        Ok(())
    }
}

impl std::fmt::Debug for DraftFs {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DraftFs")
            .field("id", &self.id)
            .finish_non_exhaustive()
    }
}

fn clock() -> u64 {
    web_time::SystemTime::now()
        .duration_since(web_time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as u64)
}

fn missing(path: &Utf8Path) -> FsError {
    FsError::NotFound {
        path: path.to_owned(),
    }
}

fn storage(error: impl std::fmt::Display) -> FsError {
    FsError::Other(format!("draft could not be stored: {error}"))
}

impl DraftFs {
    /// A handle to draft `id` of `base`. It loads on first use; reads of a
    /// draft that was never created fail with [`FsError::NotFound`].
    pub fn new(base: Arc<dyn ProjectFs>, id: impl Into<String>) -> Self {
        let id = id.into();
        Self {
            directory: Utf8Path::new(DRAFTS_DIR).join(&id),
            base,
            id,
            state: RwLock::default(),
            writing: Mutex::new(()),
            expired: AtomicBool::new(false),
            now_ms: clock,
        }
    }

    pub fn base(&self) -> &Arc<dyn ProjectFs> {
        &self.base
    }

    /// Every stored draft of `base`, newest change first.
    pub async fn list(base: &Arc<dyn ProjectFs>) -> Result<Vec<DraftInfo>, FsError> {
        let entries = match base.read_dir(Utf8Path::new(DRAFTS_DIR)).await {
            Ok(entries) => entries,
            Err(FsError::NotFound { .. }) => return Ok(Vec::new()),
            Err(error) => return Err(error),
        };
        let mut drafts = Vec::new();
        for entry in entries {
            if !entry.is_dir || !valid_draft_id(&entry.name) {
                continue;
            }
            let path = entry.path.join(MANIFEST);
            // A folder without a readable manifest is a draft being created or
            // removed, or not one of this version; the others still show.
            let manifest = match read_manifest(base.as_ref(), &path).await {
                Ok(Some(manifest)) => manifest,
                Ok(None) | Err(FsError::Other(_)) => continue,
                Err(error) => return Err(error),
            };
            drafts.push(manifest.info(&entry.name));
        }
        drafts.sort_by(|a, b| {
            b.updated_ms
                .cmp(&a.updated_ms)
                .then_with(|| a.id.cmp(&b.id))
        });
        Ok(drafts)
    }

    /// Create the draft unless it exists, and load it. `over` names the draft
    /// that is this one's base. A draft never moves to another base: the
    /// contents it started from would be wrong there.
    pub async fn create(&self, title: &str, over: Option<&str>) -> Result<DraftInfo, FsError> {
        let _writing = self.lock().await?;
        if self.reload().await? {
            let info = &self.read_state().info;
            if info.over.as_deref() != over {
                return Err(FsError::Other(match &info.over {
                    Some(over) => format!("draft `{}` is part of draft `{over}`", self.id),
                    None => format!("draft `{}` is not part of another draft", self.id),
                }));
            }
        } else {
            let now = (self.now_ms)();
            let state = State {
                loaded: true,
                info: DraftInfo {
                    id: self.id.clone(),
                    title: title.to_owned(),
                    over: over.map(str::to_owned),
                    created_ms: now,
                    updated_ms: now,
                    files: 0,
                },
                ..State::default()
            };
            self.commit(state).await?;
        }
        Ok(self.read_state().info.clone())
    }

    pub async fn info(&self) -> Result<DraftInfo, FsError> {
        self.ready().await?;
        Ok(self.read_state().info.clone())
    }

    /// Changes whenever the draft's files do.
    pub fn revision(&self) -> u64 {
        self.read_state().revision
    }

    /// Pick up changes another process stored.
    pub async fn refresh(&self) -> Result<(), FsError> {
        let _writing = self.writing.lock().await;
        match self.reload().await? {
            true => Ok(()),
            false => Err(missing(&self.directory)),
        }
    }

    /// Files that differ from where the draft started, by path.
    pub async fn changes(&self) -> Result<Vec<DraftChange>, FsError> {
        self.ready().await?;
        Ok(self
            .read_state()
            .files
            .iter()
            .map(|(path, file)| change(path, &file.base, &file.now))
            .collect())
    }

    /// Write (`Some`) or delete (`None`) files as one change: either all of
    /// them are stored or none is. `edits` has one entry per file.
    pub async fn apply(&self, edits: Vec<(Utf8PathBuf, Option<Vec<u8>>)>) -> Result<(), FsError> {
        self.begin_write().await?.apply(edits).await
    }

    /// Check preconditions and apply edits under the same lock as other writes.
    pub async fn begin_write(&self) -> Result<DraftWrite<'_>, FsError> {
        let writing = self.lock().await?;
        let state = self.current().await?;
        Ok(DraftWrite {
            draft: self,
            state,
            _writing: writing,
        })
    }

    /// Remember the current files under `id`, replacing an earlier checkpoint
    /// of that name. It costs one manifest entry per changed file.
    pub async fn checkpoint(&self, id: &str) -> Result<(), FsError> {
        let _writing = self.lock().await?;
        let mut state = self.current().await?;
        state.checkpoints.retain(|checkpoint| checkpoint.id != id);
        if state.checkpoints.len() >= CHECKPOINTS {
            state.checkpoints.remove(0);
        }
        state.checkpoints.push(StoredCheckpoint {
            id: id.to_owned(),
            revision: state.revision + 1,
            created_dirs: state.created_dirs.clone(),
            files: stored_files(&state.files),
            removed_dirs: stored_dirs(&state.removed_dirs),
        });
        self.commit(state).await
    }

    pub async fn checkpoints(&self) -> Result<Vec<String>, FsError> {
        self.ready().await?;
        Ok(self
            .read_state()
            .checkpoints
            .iter()
            .map(|checkpoint| checkpoint.id.clone())
            .collect())
    }

    /// The files that changed since checkpoint `id`, as they were then and now.
    pub async fn changes_since(&self, id: &str) -> Result<Vec<DraftChange>, FsError> {
        self.ready().await?;
        let state = self.read_state().clone();
        let then = self.checkpoint_files(&state, id).await?;
        let paths = then
            .keys()
            .chain(state.files.keys())
            .cloned()
            .collect::<BTreeSet<_>>();
        let mut changes = Vec::new();
        for path in paths {
            let (old, new) = (then.get(&path), state.files.get(&path));
            let before = match old {
                Some(file) => file.now.clone(),
                // Not changed then: what the change started from.
                None => new.and_then(|file| file.base.clone()),
            };
            let after = match new {
                Some(file) => file.now.clone(),
                // Kept or discarded since: the project's file shows.
                None => self.read_base(&path).await?.as_deref().map(Content::new),
            };
            if before != after {
                changes.push(change(&path, &before, &after));
            }
        }
        Ok(changes)
    }

    /// Return to checkpoint `id`, dropping it and every later one. Files kept
    /// in the project since then are changed back in the draft only.
    pub async fn restore(&self, id: &str) -> Result<(), FsError> {
        let _writing = self.lock().await?;
        let mut state = self.current().await?;
        let position = state
            .checkpoints
            .iter()
            .position(|checkpoint| checkpoint.id == id)
            .ok_or_else(|| FsError::NotFound {
                path: format!("checkpoint {id}").into(),
            })?;
        let files = self.checkpoint_files(&state, id).await?;
        state.removed_dirs = state.checkpoints[position]
            .removed_dirs
            .iter()
            .map(|path| PathKey::from(path.as_str()))
            .collect();
        state.created_dirs = std::mem::take(&mut state.checkpoints[position].created_dirs);
        state.files = files;
        state.checkpoints.truncate(position);
        self.commit(state).await
    }

    /// Drop the draft's changes to `paths`, or all of them.
    pub async fn discard(&self, paths: Option<&[String]>) -> Result<(), FsError> {
        let _writing = self.lock().await?;
        let mut state = self.current().await?;
        match paths {
            None => {
                state.files.clear();
                state.removed_dirs.clear();
                state.created_dirs.clear();
            }
            Some(paths) => {
                for path in paths {
                    let key = PathKey::from(path.as_str());
                    if let Some(DraftFile { base: Some(_), .. }) = state.files.remove(&key) {
                        state.show_project(&key);
                    }
                }
            }
        }
        self.commit(state).await
    }

    /// Merge changes into the project: `paths`, or all of them. A file both
    /// sides changed is merged by lines; one that cannot be stays in the draft
    /// as a conflict unless `prefer` decides it.
    pub async fn keep(
        &self,
        paths: Option<&[String]>,
        prefer: Option<DraftSide>,
    ) -> Result<DraftKept, FsError> {
        // Virtual projects can share the same relative lock paths. Two
        // stacks with opposite names must not each take a child lock and
        // then wait for the other child's path when writing their parents.
        let _stack = if !self.base.uses_native_names() && self.info().await?.over.is_some() {
            Some(salp_fs::WriteLock::virtual_path(Utf8Path::new(DRAFTS_DIR)).await)
        } else {
            None
        };
        let _writing = self.lock().await?;
        let mut state = self.current().await?;
        let mut selected = state
            .files
            .keys()
            .filter(|path| {
                paths.is_none_or(|paths| paths.iter().any(|wanted| wanted == path.as_str()))
            })
            .cloned()
            .collect::<BTreeSet<_>>();
        let stacked = state.info.over.is_some();
        let Respelled {
            renames,
            repeated,
            competing,
            apart,
        } = self.respelled(&state, &selected, prefer).await?;
        for (old, new) in &renames {
            selected.remove(new);
            selected.insert(old.clone());
        }
        for (old, _) in &repeated {
            selected.remove(old);
        }
        // A parent can edit a file under another spelling. Only an edit
        // at the exact source is already included in the child's merge.
        if let Some(parent) = state.info.over.as_deref().filter(|_| !renames.is_empty()) {
            if !valid_draft_id(parent) {
                return Err(FsError::Other(format!("invalid draft id `{parent}`")));
            }
            let manifest = Utf8Path::new(DRAFTS_DIR).join(parent).join(MANIFEST);
            let parent = read_manifest(self.base.as_ref(), &manifest)
                .await?
                .ok_or_else(|| missing(&manifest))?;
            // Look through overlays so the volume can resolve Unicode
            // aliases. Missing components can still differ by ASCII case.
            let unicode = renames.values().any(|path| !path.as_str().is_ascii())
                || parent.files.iter().any(|file| !file.path.is_ascii());
            let target = async |path: &Utf8Path| -> Result<String, FsError> {
                if unicode {
                    Ok(self
                        .base
                        .resolve_target(path)
                        .await?
                        .as_str()
                        .to_ascii_lowercase())
                } else {
                    Ok(path.as_str().to_ascii_lowercase())
                }
            };
            let mut destinations = HashMap::new();
            for (old, new) in &renames {
                destinations.insert(target(new).await?, old.as_str());
            }
            // The source of a parent rename the child is undoing has no
            // new bytes to lose. Check only the parent's live edits.
            for file in parent.files.iter().filter(|file| file.now.is_some()) {
                let path = draft_key(Utf8Path::new(&file.path))?;
                // An unrelated parent edit may now be blocked by a file
                // or link. Its name still participates in the spelling check.
                let key = target(&path)
                    .await
                    .unwrap_or_else(|_| path.as_str().to_ascii_lowercase());
                if destinations
                    .get(&key)
                    .is_some_and(|source| *source != file.path)
                {
                    return Err(FsError::Other(format!(
                        "The parent draft also changed `{}`. Resolve the parent edit before keeping this rename.", file.path
                    )));
                }
            }
        }
        // Decide every file before writing the first, so a conflict found late
        // does not follow writes made on a stale view of the project.
        let mut kept = DraftKept::default();
        state.settle_competing(competing, prefer, &mut selected, &mut kept);
        let selected_paths: Vec<_> = selected
            .iter()
            .map(|path| path.as_path().to_owned())
            .collect();
        let found = self.base.read_batch_with_metadata(&selected_paths).await?;
        let (writes, respelled) =
            state.decide(selected, found, &renames, &apart, prefer, &mut kept)?;
        let mut failure = None;
        let mut done = Vec::new();
        let mut contents = Vec::new();
        for (path, outcome, current) in writes {
            match outcome {
                Some(bytes) => contents.push((path, bytes, current)),
                None if failure.is_some() => {}
                // A parent draft takes a rename as the two edits it is made of.
                None => match self
                    .clear_name(&path, renames.get(&path).filter(|_| !stacked))
                    .await
                {
                    Ok(()) => {
                        kept.deleted.push(path.as_str().to_owned());
                        done.push(path);
                    }
                    Err(error) => failure = Some(error),
                },
            }
        }
        // Two paths can be one file: through a link, or as the disk may ignore
        // case or how an accent is written. Those that may be are written after
        // all others and one by one, if none of those writes changed their file.
        // So the first stays and the rest remain in the draft.
        // A parent draft holds each path on its own and sorts that out later. It
        // captures the base of every sibling in one edit, and splitting that edit
        // could expose a previously hidden project file.
        let mut targets = vec![None; contents.len()];
        if failure.is_none() && !stacked {
            match self.write_targets(&contents).await {
                Ok(found) => targets = found,
                Err(error) => failure = Some(error),
            }
        }
        let mut names = HashMap::new();
        let mut alone = Vec::new();
        let mut unknown = Vec::new();
        let mut together = Vec::new();
        for (content, target) in contents.into_iter().zip(targets) {
            match target.as_deref().map(caseless_ascii) {
                Some(name) if name.is_ascii() && !names.contains_key(&name) => {
                    names.insert(name, content.0.clone());
                    together.push(content);
                }
                _ if stacked => together.push(content),
                Some(_) => alone.push(content),
                None => unknown.push(content),
            }
        }
        // The others may create the folder that a link leads to.
        alone.extend(unknown);
        let batch_size = if stacked {
            together.len().max(1)
        } else {
            KEEP_BATCH
        };
        // A delete above may have taken such a file under its other spelling.
        let mut before = Vec::new();
        for (path, ..) in &alone {
            if failure.is_some() {
                break;
            }
            match self.read_base(path).await {
                Ok(found) => before.push(found),
                Err(error) => failure = Some(error),
            }
        }
        let batches = together
            .chunks(batch_size)
            .map(|batch| (batch, None))
            .chain(alone.chunks(1).zip(before.iter().map(Some)));
        let mut written_alone: Vec<PathKey> = Vec::new();
        let mut alone_targets = HashMap::new();
        for (contents, before) in batches {
            if failure.is_some() {
                break;
            }
            if let Some(before) = before {
                let path = &contents[0].0;
                let found = match self.read_base(path).await {
                    Ok(found) => found,
                    Err(error) => {
                        failure = Some(error);
                        break;
                    }
                };
                if found != *before {
                    for other in written_alone.drain(..) {
                        if let Ok(target) = self.base.canonicalize(&other).await {
                            alone_targets.entry(target).or_insert(other);
                        }
                    }
                    let mut other = None;
                    if let Ok(target) = self.base.canonicalize(path).await {
                        other = alone_targets.get(&target);
                        if let Some(namesake) = names.get(&caseless_ascii(&target)) {
                            if matches!(self.base.canonicalize(namesake).await, Ok(found) if found == target)
                            {
                                other = Some(namesake);
                            }
                        }
                    }
                    kept.conflicts.push(DraftConflict {
                        path: path.as_str().to_owned(),
                        reason: match other {
                            Some(other) => format!("`{other}` is the same file on this disk."),
                            None => "The project changed this file too.".into(),
                        },
                    });
                    continue;
                }
                written_alone.push(path.clone());
            }
            let batch: Vec<_> = contents
                .iter()
                .map(|(path, bytes, _)| (path.as_path(), bytes.as_ref()))
                .collect();
            let written = match self.base.save_batch(&batch).await {
                Ok(written) => written,
                Err(error) => {
                    failure = Some(error);
                    break;
                }
            };
            for ((path, ..), written) in contents.iter().zip(written) {
                match written {
                    Ok(()) => {
                        kept.written.push(path.as_str().to_owned());
                        done.push(path.clone());
                    }
                    Err(error) => {
                        failure.get_or_insert(error);
                    }
                }
            }
        }
        if failure.is_some() && !kept.deleted.is_empty() {
            // A file deleted under one spelling and not written under the other
            // stays as it was, while the draft keeps the change.
            let reached: HashSet<_> = done.iter().cloned().collect();
            for (path, _, current) in together.iter().chain(&alone) {
                let (Some(current), false) = (current, reached.contains(path)) else {
                    continue;
                };
                let old = respelled.get(path);
                let restored = match self.read_base(path).await {
                    Ok(None) => self.base.save(old.unwrap_or(path), current).await,
                    Ok(Some(_)) => match old.filter(|old| reached.contains(*old)) {
                        Some(old) => self.base.rename(path, old).await,
                        None => continue,
                    },
                    Err(error) => Err(error),
                };
                if restored.is_ok() {
                    // Keeping again starts from the same names.
                    done.retain(|done| done != old.unwrap_or(path));
                }
            }
        }
        kept.conflicts.sort_by(|a, b| a.path.cmp(&b.path));
        // If both spellings were missing, the volume can only confirm
        // Unicode aliases now. A later Keep must not delete this addition.
        let removals = match paths {
            Some(_) => self.removals(&state).await?,
            None => Removals::default(),
        };
        let mut finished = Vec::new();
        for path in done {
            let file = state.files.remove(&path);
            if file.is_some_and(|file| file.base.is_none()) {
                let removed = self.removals_of(&removals, &path).await?;
                finished.extend(removed.into_iter().cloned());
            }
            finished.push(path);
        }
        // Nothing is left to do for what the draft decided together.
        for (old, new) in repeated {
            if !state.files.contains_key(&new) {
                finished.push(old);
            }
        }
        for path in finished {
            state.drop_change(&path);
        }
        // Empty directories are local to the open draft. Once all files
        // are kept, an empty project directory must be visible again.
        if paths.is_none() && state.files.is_empty() {
            state.removed_dirs.clear();
            state.created_dirs.clear();
        }
        // Record what reached the project even when a later write failed.
        self.commit(state).await?;
        failure.map_or(Ok(kept), Err)
    }

    /// Remove the draft and everything stored for it.
    pub async fn delete(&self) -> Result<(), FsError> {
        let _writing = self.lock().await?;
        self.base.remove_dir_all(&self.directory).await?;
        *self.write_state() = State::default();
        Ok(())
    }

    fn read_state(&self) -> std::sync::RwLockReadGuard<'_, State> {
        self.state.read().unwrap_or_else(|error| error.into_inner())
    }

    fn write_state(&self) -> std::sync::RwLockWriteGuard<'_, State> {
        self.state
            .write()
            .unwrap_or_else(|error| error.into_inner())
    }

    /// Read the stored draft again before the next use. Hosts call this once
    /// per request, so handles in other processes or workers stay in step.
    pub fn expire(&self) {
        self.expired.store(true, Ordering::Release);
    }

    async fn ready(&self) -> Result<(), FsError> {
        if !self.expired.swap(false, Ordering::AcqRel) && self.read_state().loaded {
            return Ok(());
        }
        self.refresh().await
    }

    async fn lock(&self) -> Result<DraftLock<'_>, FsError> {
        if !valid_draft_id(&self.id) {
            return Err(FsError::Other(format!("invalid draft id `{}`", self.id)));
        }
        let local = self.writing.lock().await;
        // A manifest is replaced on every save. Its lock must survive that
        // replacement and deletion of the draft directory.
        let path = self.directory.with_extension("lock");
        let storage = self.base.lock_file(&path).await?;
        Ok(DraftLock {
            _storage: storage,
            _local: local,
        })
    }

    /// The latest stored state, for a change made while holding `writing`.
    async fn current(&self) -> Result<State, FsError> {
        if !self.reload().await? {
            return Err(missing(&self.directory));
        }
        Ok(self.read_state().clone())
    }

    /// Load the manifest when it differs from the loaded one. `false` when the
    /// draft does not exist.
    async fn reload(&self) -> Result<bool, FsError> {
        let Some(mut manifest) =
            read_manifest(self.base.as_ref(), &self.directory.join(MANIFEST)).await?
        else {
            *self.write_state() = State::default();
            return Ok(false);
        };
        let previous = {
            let state = self.read_state();
            // A draft made anew under the same id counts its revisions from the start.
            if state.loaded
                && state.revision == manifest.revision
                && state.info.created_ms == manifest.created_ms
            {
                return Ok(true);
            }
            state.clone()
        };
        // A refresh reads the persisted files, but empty folders belong
        // to this handle. Retain them only for unchanged checkpoints.
        if previous.info.created_ms == manifest.created_ms {
            for old in previous.checkpoints {
                if let Some(checkpoint) = manifest
                    .checkpoints
                    .iter_mut()
                    .find(|saved| saved.id == old.id && saved.revision == old.revision)
                {
                    checkpoint.created_dirs = old.created_dirs;
                }
            }
        }
        let known = contents(&previous.files);
        let files = self.load_files(&manifest.files, &known).await?;
        let stored = manifest.hashes();
        *self.write_state() = State {
            loaded: true,
            info: manifest.info(&self.id),
            revision: manifest.revision,
            files,
            removed_dirs: manifest
                .removed_dirs
                .iter()
                .map(|path| PathKey::from(path.as_str()))
                .collect(),
            created_dirs: previous
                .created_dirs
                .into_iter()
                .filter(|dir| {
                    !manifest
                        .removed_dirs
                        .iter()
                        .any(|root| is_within(dir.as_str(), root))
                })
                .collect(),
            checkpoints: manifest.checkpoints,
            stored,
            unused: previous.unused,
        };
        Ok(true)
    }

    async fn load_files(
        &self,
        stored: &[StoredFile],
        known: &HashMap<String, Arc<[u8]>>,
    ) -> Result<BTreeMap<PathKey, DraftFile>, FsError> {
        let mut files = BTreeMap::new();
        for file in stored {
            files.insert(
                draft_key(Utf8Path::new(&file.path))?,
                DraftFile {
                    replaces: file
                        .replaces
                        .as_deref()
                        .map(|old| draft_key(Utf8Path::new(old)))
                        .transpose()?,
                    base: self.load_content(file.base.as_deref(), known).await?,
                    now: self.load_content(file.now.as_deref(), known).await?,
                    modified_ns: self.stamp(),
                },
            );
        }
        Ok(files)
    }

    async fn load_content(
        &self,
        hash: Option<&str>,
        known: &HashMap<String, Arc<[u8]>>,
    ) -> Result<Option<Content>, FsError> {
        let Some(hash) = hash else { return Ok(None) };
        let bytes = match known.get(hash) {
            Some(bytes) => Arc::clone(bytes),
            None => Arc::from(self.base.read(&self.blob(hash)).await?),
        };
        Ok(Some(Content {
            bytes,
            hash: hash.to_owned(),
        }))
    }

    async fn checkpoint_files(
        &self,
        state: &State,
        id: &str,
    ) -> Result<BTreeMap<PathKey, DraftFile>, FsError> {
        let checkpoint = state
            .checkpoints
            .iter()
            .find(|checkpoint| checkpoint.id == id)
            .ok_or_else(|| FsError::NotFound {
                path: format!("checkpoint {id}").into(),
            })?;
        self.load_files(&checkpoint.files, &contents(&state.files))
            .await
    }

    fn blob(&self, hash: &str) -> Utf8PathBuf {
        self.directory.join(BLOBS).join(hash)
    }

    fn stamp(&self) -> u128 {
        u128::from((self.now_ms)()) * 1_000_000
    }

    async fn read_loaded(&self, path: &Utf8Path) -> Result<Vec<u8>, FsError> {
        match self.overlay(path) {
            Some(Overlay::File(bytes, _)) => Ok(bytes.to_vec()),
            Some(Overlay::Removed) => Err(missing(path)),
            Some(Overlay::Directory) | None => self.base.read(path).await,
        }
    }

    async fn metadata_loaded(&self, path: &Utf8Path) -> Result<FsMetadata, FsError> {
        match self.overlay(path) {
            Some(Overlay::File(bytes, modified_ns)) => Ok(file_metadata(&bytes, modified_ns)),
            Some(Overlay::Directory) => Ok(directory_metadata()),
            Some(Overlay::Removed) => Err(missing(path)),
            None => self.base.metadata(path).await,
        }
    }

    async fn read_base(&self, path: &Utf8Path) -> Result<Option<Vec<u8>>, FsError> {
        match self.base.read(path).await {
            Ok(bytes) => Ok(Some(bytes)),
            Err(FsError::NotFound { .. }) => Ok(None),
            Err(error) => Err(error),
        }
    }

    /// Remove `old`, or move it when `new` is another spelling of the same file.
    /// Moved, it has its old text until the new one is saved.
    async fn clear_name(&self, old: &PathKey, new: Option<&PathKey>) -> Result<(), FsError> {
        if let Some(new) = new {
            match self.base.rename(old, new).await {
                Err(FsError::Unsupported { .. }) => {}
                moved => return moved,
            }
        }
        self.base.remove_file(old).await
    }

    async fn existing_spelling(&self, path: &PathKey) -> Result<Option<Utf8PathBuf>, FsError> {
        match self.base.canonicalize(path).await {
            Ok(path) => Ok(Some(path)),
            Err(
                FsError::NotFound { .. }
                | FsError::Io {
                    kind: std::io::ErrorKind::NotADirectory,
                    ..
                },
            ) => Ok(None),
            Err(error) => Err(error),
        }
    }

    /// Distinct Unicode names may uppercase to the same spelling. Let
    /// the volume decide while either spelling exists.
    async fn same_spelling_target(&self, old: &PathKey, new: &PathKey) -> Result<bool, FsError> {
        if old.as_str().eq_ignore_ascii_case(new.as_str()) {
            return Ok(true);
        }
        if old.as_str().is_ascii() && new.as_str().is_ascii() {
            return Ok(false);
        }
        match (
            self.existing_spelling(old).await?,
            self.existing_spelling(new).await?,
        ) {
            (Some(left), Some(right)) if left == right => {
                match (self.base.is_link(old).await?, self.base.is_link(new).await?) {
                    (false, false) => Ok(true),
                    (true, true) => Err(FsError::Other(format!(
                        "Cannot distinguish links `{old}` and `{new}` to the same file"
                    ))),
                    _ => Ok(false),
                }
            }
            _ => Ok(false),
        }
    }

    /// Where on disk each of `contents` lands, if that can be told. The case and
    /// the accents of the last names may be the draft's.
    async fn write_targets(
        &self,
        contents: &[KeptFile],
    ) -> Result<Vec<Option<Utf8PathBuf>>, FsError> {
        let paths: Vec<_> = contents
            .iter()
            .map(|(path, ..)| path.as_path().to_owned())
            .collect();
        let mut targets = self.base.canonicalize_batch(&paths).await?;
        // New files have no location yet, but their folders do.
        let mut folders = HashMap::new();
        for (path, target) in paths.iter().zip(&mut targets) {
            let (None, Some(folder), Some(name)) = (&target, path.parent(), path.file_name())
            else {
                continue;
            };
            if !folders.contains_key(folder) {
                let mut found = self.base.resolve_target(folder).await.ok();
                for missing in folder.ancestors() {
                    if self.base.exists(missing).await.unwrap_or(true) {
                        break;
                    }
                    if self.base.is_link(missing).await.unwrap_or(true) {
                        found = None;
                        break;
                    }
                }
                folders.insert(folder, found);
            }
            // Nobody can tell where a link leads whose file or folder doesn't
            // exist yet.
            if !self.base.is_link(path).await.unwrap_or(true) {
                *target = folders[folder]
                    .as_deref()
                    .map(|folder| project_child(folder, name));
            }
        }
        Ok(targets)
    }

    /// The removed file that `key` is another spelling of.
    async fn replaced_path(
        &self,
        state: &State,
        key: &PathKey,
    ) -> Result<Option<PathKey>, FsError> {
        let removed = |file: &DraftFile| file.now.is_none();
        if state.files.values().any(removed) && self.base.case_insensitive().await? {
            for (path, file) in &state.files {
                if removed(file) && self.same_spelling_target(path, key).await? {
                    return Ok(Some(path.clone()));
                }
            }
        }
        Ok(None)
    }

    /// What [`Self::removals_of`] needs to find the removed files that many others
    /// are another spelling of.
    async fn removals(&self, state: &State) -> Result<Removals, FsError> {
        let mut found = Removals::default();
        let removed: Vec<_> = state
            .files
            .iter()
            .filter(|(_, file)| file.now.is_none())
            .map(|(path, _)| path.clone())
            .collect();
        if removed.is_empty() || !self.base.case_insensitive().await? {
            return Ok(found);
        }
        found.unicode = state.files.keys().any(|path| !path.as_str().is_ascii());
        for path in removed {
            for name in self.names_of(&path, found.unicode).await? {
                found.names.entry(name).or_default().push(path.clone());
            }
        }
        Ok(found)
    }

    /// What every other spelling of `path` has in common with it.
    async fn names_of(&self, path: &PathKey, unicode: bool) -> Result<Vec<String>, FsError> {
        let mut names = vec![caseless_ascii(path)];
        if unicode {
            let existing = self.existing_spelling(path).await?;
            names.extend(existing.map(Utf8PathBuf::into_string));
        }
        Ok(names)
    }

    /// Finds the `selected` files that the draft writes under one spelling and
    /// removes under others.
    async fn respelled(
        &self,
        state: &State,
        selected: &BTreeSet<PathKey>,
        prefer: Option<DraftSide>,
    ) -> Result<Respelled, FsError> {
        let stacked = state.info.over.is_some();
        let removals = self.removals(state).await?;
        let mut found = Respelled::default();
        for (path, file) in &state.files {
            if !selected.contains(path) || file.now.is_none() {
                continue;
            }
            // An addition and removal may have been staged independently,
            // including another rename after the original disappeared.
            let mut removed = self.removals_of(&removals, path).await?;
            // A draft can have moved to a volume with different naming rules.
            // Only trust a recorded pair that the volume doesn't confirm when
            // neither name exists.
            if let Some(old) = &file.replaces {
                if state.files.get(old).is_some_and(|file| file.now.is_none())
                    && !removed.contains(&old)
                    && self.base.case_insensitive().await?
                    && !self.base.exists(old).await?
                    && !self.base.exists(path).await?
                {
                    removed.push(old);
                }
            }
            let Some((first, others)) = removed.split_first() else {
                continue;
            };
            // If the project changed between two of the edits, neither knows
            // what the other one is about.
            let base = file.base.as_ref().or(state.files[*first].base.as_ref());
            if prefer != Some(DraftSide::Draft)
                && removed
                    .iter()
                    .any(|old| state.files[*old].base.as_ref() != base)
            {
                let removed = removed.into_iter().cloned().collect();
                found.competing.push((path.clone(), removed));
                continue;
            }
            if stacked && file.base.is_some() {
                found.apart.insert(path.clone());
                continue;
            }
            for old in others {
                found.repeated.push(((*old).clone(), path.clone()));
            }
            let old = (*first).clone();
            if found.renames.insert(old, path.clone()).is_some() {
                return Err(FsError::Other(format!(
                    "multiple replacements for `{first}`"
                )));
            }
        }
        Ok(found)
    }

    /// The removed files that `key` is another spelling of.
    async fn removals_of<'a>(
        &self,
        removals: &'a Removals,
        key: &PathKey,
    ) -> Result<Vec<&'a PathKey>, FsError> {
        let mut found = Vec::new();
        for name in self.names_of(key, removals.unicode).await? {
            for path in removals.names.get(&name).into_iter().flatten() {
                if !found.contains(&path) && self.same_spelling_target(path, key).await? {
                    found.push(path);
                }
            }
        }
        Ok(found)
    }

    async fn set(
        &self,
        state: &mut State,
        key: PathKey,
        bytes: Option<&[u8]>,
    ) -> Result<(), FsError> {
        let (base, replaces) = match state.files.get(&key) {
            Some(file) => (file.base.clone(), file.replaces.clone()),
            // Read the directory view from before this batch. Restoring
            // another file can already have cleared the marker in state.
            None if self.read_state().removes(&key) => (None, None),
            None => match self.read_base(&key).await? {
                Some(bytes) => match self.replaced_path(state, &key).await? {
                    Some(old) => (None, Some(old)),
                    None => (Some(Content::new(&bytes)), None),
                },
                None => (None, None),
            },
        };
        let now = bytes.map(Content::new);
        // Edited back to where it started: the project's file shows again.
        if base == now {
            state.files.remove(&key);
            if now.is_some() {
                state.show_project(&key);
            }
            return Ok(());
        }
        state.files.insert(
            key,
            DraftFile {
                replaces,
                base,
                now,
                modified_ns: self.stamp(),
            },
        );
        Ok(())
    }

    /// Store `state`, then show it.
    async fn commit(&self, mut state: State) -> Result<(), FsError> {
        state.revision += 1;
        state.info.files = state.files.len();
        state.info.updated_ms = (self.now_ms)();
        let mut fresh = Vec::new();
        for file in state.files.values() {
            for content in file.base.iter().chain(&file.now) {
                if state.stored.insert(content.hash.clone()) {
                    fresh.push((self.blob(&content.hash), Arc::clone(&content.bytes)));
                }
            }
        }
        let batch = fresh
            .iter()
            .map(|(path, bytes)| (path.as_path(), bytes.as_ref()))
            .collect::<Vec<_>>();
        for result in self.base.write_batch(&batch).await? {
            result?;
        }
        let manifest = Manifest {
            version: MANIFEST_VERSION,
            revision: state.revision,
            title: state.info.title.clone(),
            over: state.info.over.clone(),
            created_ms: state.info.created_ms,
            updated_ms: state.info.updated_ms,
            files: stored_files(&state.files),
            removed_dirs: stored_dirs(&state.removed_dirs),
            checkpoints: state.checkpoints.clone(),
        };
        salp_cache::CacheStore::new(self.directory.clone())
            .save(self.base.as_ref(), MANIFEST, &manifest)
            .await
            .map_err(storage)?;
        let used = manifest.hashes();
        let leftover = std::mem::take(&mut state.unused);
        for hash in leftover.difference(&used) {
            state.stored.remove(hash);
            // The change is stored; a blob that stays only takes space.
            let _ = self.base.remove_file(&self.blob(hash)).await;
        }
        state.unused = state.stored.difference(&used).cloned().collect();
        *self.write_state() = state;
        Ok(())
    }

    /// What the draft says about `path`; `None` leaves it to the project.
    fn overlay(&self, path: &Utf8Path) -> Option<Overlay> {
        let state = self.read_state();
        if let Some(file) = state.files.get_path(path) {
            return Some(match &file.now {
                Some(content) => Overlay::File(Arc::clone(&content.bytes), file.modified_ns),
                None => Overlay::Removed,
            });
        }
        let key = PathKey::from(path.to_owned());
        if state.created_dirs.contains(&key) || state.has_live_below(&key) {
            return Some(Overlay::Directory);
        }
        state.removes(&key).then_some(Overlay::Removed)
    }
}

enum Overlay {
    File(Arc<[u8]>, u128),
    Directory,
    Removed,
}

impl State {
    fn create_directory(&mut self, path: &Utf8Path) {
        let mut current = path;
        while !is_project_root(current) {
            self.created_dirs.insert(PathKey::from(current.to_owned()));
            match current.parent() {
                Some(parent) => current = parent,
                None => break,
            }
        }
    }

    fn below<'a>(&'a self, root: &'a str) -> impl Iterator<Item = (&'a PathKey, &'a DraftFile)> {
        self.files
            .iter()
            .filter(move |(path, _)| path.as_str() != root && is_within(path.as_str(), root))
    }

    fn has_live_below(&self, root: &PathKey) -> bool {
        self.files.any_below(root.as_str())
            && self
                .below(root.as_str())
                .any(|(_, file)| file.now.is_some())
    }

    /// The project's file at `path` counts again, so no directory above it is
    /// removed as a whole. Files deleted with one keep their own entries.
    fn show_project(&mut self, path: &PathKey) {
        self.removed_dirs
            .retain(|root| !is_within(path.as_str(), root.as_str()));
    }

    /// Remove the draft's change to `path`, so the project's file counts again.
    fn drop_change(&mut self, path: &PathKey) {
        self.files.remove(path);
        self.show_project(path);
    }

    /// Resolve files that the draft edited under one spelling and deleted under
    /// another. Without `prefer`, each is a conflict and stays in the draft.
    fn settle_competing(
        &mut self,
        competing: Vec<(PathKey, Vec<PathKey>)>,
        prefer: Option<DraftSide>,
        selected: &mut BTreeSet<PathKey>,
        kept: &mut DraftKept,
    ) {
        for (new, olds) in competing {
            if prefer.is_none() {
                kept.conflicts.push(DraftConflict {
                    path: new.as_str().to_owned(),
                    reason: format!(
                        "`{}` is the same file on this disk, and the draft deleted another version of it.",
                        olds[0]
                    ),
                });
            }
            for path in olds.into_iter().chain([new]) {
                selected.remove(&path);
                if prefer.is_some() {
                    self.drop_change(&path);
                }
            }
        }
    }

    /// Decide what to write for the `selected` files. `found` is their content
    /// in the project, in the same order. Files that need no write leave the
    /// draft, and conflicts stay in it. Also returns the old path of each
    /// renamed file.
    fn decide(
        &mut self,
        selected: BTreeSet<PathKey>,
        found: Vec<Result<(Vec<u8>, FsMetadata), FsError>>,
        renames: &HashMap<PathKey, PathKey>,
        apart: &HashSet<PathKey>,
        prefer: Option<DraftSide>,
        kept: &mut DraftKept,
    ) -> Result<(Vec<PlannedWrite>, HashMap<PathKey, PathKey>), FsError> {
        let mut writes = Vec::new();
        let mut respelled = HashMap::new();
        for (path, found) in selected.into_iter().zip(found) {
            let file = &self.files[&path];
            let current = match found {
                Ok((bytes, _)) => Some(bytes),
                Err(FsError::NotFound { .. }) => None,
                Err(error) => return Err(error),
            };
            let rename = renames.get(&path).cloned();
            let outcome = match resolve(path.as_str(), file, current.as_deref(), prefer) {
                Ok(None) if current.is_some() && apart.contains(&path) => Some(current.clone()),
                Ok(outcome) => outcome,
                Err(reason) => {
                    kept.conflicts.push(DraftConflict {
                        path: rename.unwrap_or(path).as_str().to_owned(),
                        reason,
                    });
                    continue;
                }
            };
            if let Some(new) = rename {
                if outcome.is_some() || current.is_none() {
                    let replacement = self.files[&new].now.as_ref().expect("rename destination");
                    respelled.insert(new.clone(), path.clone());
                    writes.push((new, Some(replacement.bytes.to_vec()), current.clone()));
                } else {
                    // The user chose the project's version of the original.
                    self.drop_change(&new);
                }
            }
            if let Some(outcome) = outcome {
                writes.push((path, outcome, current));
            } else {
                self.drop_change(&path);
            }
        }
        Ok((writes, respelled))
    }

    /// Whether `path` lies in a directory removed from the draft. Salp's own
    /// folder is the project's, even when the draft removed `salp` around it.
    fn removes(&self, path: &PathKey) -> bool {
        !self.removed_dirs.is_empty()
            && !is_internal(path.as_str())
            && self
                .removed_dirs
                .iter()
                .any(|root| is_within(path.as_str(), root.as_str()))
    }
}

impl Manifest {
    /// The blobs that the draft and its checkpoints use.
    fn hashes(&self) -> HashSet<String> {
        let checkpoints = self.checkpoints.iter().map(|checkpoint| &checkpoint.files);
        let mut hashes = HashSet::new();
        for files in std::iter::once(&self.files).chain(checkpoints) {
            for file in files {
                hashes.extend(file.base.iter().chain(&file.now).cloned());
            }
        }
        hashes
    }

    fn info(&self, id: &str) -> DraftInfo {
        DraftInfo {
            id: id.to_owned(),
            title: self.title.clone(),
            over: self.over.clone(),
            created_ms: self.created_ms,
            updated_ms: self.updated_ms,
            files: self.files.len(),
        }
    }
}

async fn read_manifest(fs: &dyn ProjectFs, path: &Utf8Path) -> Result<Option<Manifest>, FsError> {
    let bytes = match fs.read(path).await {
        Ok(bytes) => bytes,
        Err(FsError::NotFound { .. }) => return Ok(None),
        Err(error) => return Err(error),
    };
    let manifest = serde_json::from_slice::<Manifest>(&bytes)
        .map_err(|error| FsError::Other(format!("`{path}` is not a draft: {error}")))?;
    if manifest.version != MANIFEST_VERSION {
        return Err(FsError::Other(format!(
            "`{path}` was written by another version of Salp"
        )));
    }
    Ok(Some(manifest))
}

fn contents(files: &BTreeMap<PathKey, DraftFile>) -> HashMap<String, Arc<[u8]>> {
    files
        .values()
        .flat_map(|file| file.base.iter().chain(&file.now))
        .map(|content| (content.hash.clone(), Arc::clone(&content.bytes)))
        .collect()
}

fn stored_files(files: &BTreeMap<PathKey, DraftFile>) -> Vec<StoredFile> {
    files
        .iter()
        .map(|(path, file)| StoredFile {
            path: path.as_str().to_owned(),
            replaces: file.replaces.as_ref().map(|path| path.as_str().to_owned()),
            base: file.base.as_ref().map(|content| content.hash.clone()),
            now: file.now.as_ref().map(|content| content.hash.clone()),
        })
        .collect()
}

/// `path` where case and the kind of slash don't count.
fn caseless_ascii(path: &Utf8Path) -> String {
    path.as_str().to_ascii_lowercase().replace('\\', "/")
}

fn stored_dirs(dirs: &BTreeSet<PathKey>) -> Vec<String> {
    dirs.iter().map(|path| path.as_str().to_owned()).collect()
}

fn change(path: &PathKey, before: &Option<Content>, after: &Option<Content>) -> DraftChange {
    let bytes = |content: &Option<Content>| content.as_ref().map(|c| Arc::clone(&c.bytes));
    let hash =
        |content: &Option<Content>| content.as_ref().map_or(String::new(), |c| c.hash.clone());
    DraftChange {
        path: path.as_str().to_owned(),
        revision: format!("{}-{}", hash(before), hash(after)),
        before: bytes(before),
        after: bytes(after),
    }
}

/// A draft holds project-relative files outside `salp/.local`.
fn draft_key(path: &Utf8Path) -> Result<PathKey, FsError> {
    let key = PathKey::from(path.to_owned());
    let text = key.as_str();
    if text.is_empty()
        || text == "."
        || salp_fs::has_root_or_prefix(key.as_std_path())
        || text.split('/').any(|part| part == "..")
        || is_internal(text)
    {
        return Err(FsError::Other(format!(
            "`{path}` is not a file a draft can change"
        )));
    }
    Ok(key)
}

/// The contents a kept file gets: `Ok(None)` when the project has them
/// already, `Ok(Some(None))` to delete it.
#[allow(clippy::option_option)]
fn resolve(
    path: &str,
    file: &DraftFile,
    current: Option<&[u8]>,
    prefer: Option<DraftSide>,
) -> Result<Option<Option<Vec<u8>>>, String> {
    let base = file.base.as_ref().map(|content| content.bytes.as_ref());
    let now = file.now.as_ref().map(|content| content.bytes.as_ref());
    if current == now {
        return Ok(None);
    }
    if current == base {
        return Ok(Some(now.map(<[u8]>::to_vec)));
    }
    let reason = match (current, now) {
        (Some(current), Some(now)) if base.is_none() && (current.is_empty() || now.is_empty()) => {
            "The project added this file too."
        }
        (Some(current), Some(now)) => {
            let sides = (
                draft_text(base.unwrap_or_default()),
                draft_text(now),
                draft_text(current),
            );
            if let (Some(base), Some(now), Some(current)) = sides {
                let merge = match path.ends_with(".lang") {
                    true => merge_lang,
                    false => merge_text,
                };
                if let Some(merged) = merge(base, now, current, prefer) {
                    return Ok((merged.as_bytes() != current.as_bytes())
                        .then(|| Some(merged.into_bytes())));
                }
                "The project changed the same lines."
            } else {
                "The project changed this file too."
            }
        }
        (None, _) => "The project deleted this file.",
        (_, None) => "The project changed this file after the draft deleted it.",
    };
    match prefer {
        Some(DraftSide::Draft) => Ok(Some(now.map(<[u8]>::to_vec))),
        Some(DraftSide::Project) => Ok(None),
        None => Err(reason.to_owned()),
    }
}

/// What Salp derives from the project's own files: caches of its folder listing
/// and the types of its scripts. A draft has other files, so it neither trusts
/// nor replaces them; every other cache is keyed by content.
fn describes_project(path: &Utf8Path) -> bool {
    if path.starts_with(TYPES_DIR) {
        return true;
    }
    let Ok(cache) = path.strip_prefix(salp_cache::PROJECT_CACHE_ROOT) else {
        return false;
    };
    cache.starts_with(crate::discover::WALK_RECORDS)
        || cache
            .file_name()
            .is_some_and(|name| name.contains(salp_cache::LSP_SNAPSHOT_NAME))
}

fn is_project_root(path: &Utf8Path) -> bool {
    path.as_str().is_empty() || path.as_str() == "."
}

impl DraftFs {
    /// Move a file or folder. Only `replace` lets a file take the place of
    /// another one, or a folder that of an empty one.
    async fn rename_path(
        &self,
        from: &Utf8Path,
        to: &Utf8Path,
        replace: bool,
    ) -> Result<(), FsError> {
        if describes_project(to) {
            return Ok(());
        }
        match (is_internal(from.as_str()), is_internal(to.as_str())) {
            (true, true) if replace => return self.base.rename(from, to).await,
            (true, true) => return self.base.publish_new(from, to).await,
            (false, false) => {}
            _ => {
                return Err(FsError::Other(
                    "a draft cannot move files in or out of `salp/.local`".into(),
                ))
            }
        }
        let source = draft_key(from)?;
        let destination = draft_key(to)?;
        let mut writing = self.begin_write().await?;
        let directory = self.metadata_loaded(&source).await?.is_dir;
        if source == destination {
            return Ok(());
        }
        if directory
            && (destination.starts_with(source.as_path())
                || source.starts_with(destination.as_path()))
        {
            return Err(FsError::Other(format!(
                "cannot move overlapping directories `{source}` and `{destination}`"
            )));
        }
        // Check under the same lock as the move. Another handle can
        // have populated the destination since the explorer listed it.
        if directory || !replace {
            match self.metadata_loaded(&destination).await {
                Err(FsError::NotFound { .. }) => {}
                Err(error) => return Err(error),
                Ok(found) => {
                    // A draft edit at another spelling is independent
                    // even when both names refer to one project folder.
                    let same = self.overlay(&destination).is_none()
                        && self.base.case_insensitive().await?
                        && self.same_spelling_target(&source, &destination).await?;
                    if !same
                        && (!replace
                            || !found.is_dir
                            || !self.read_dir_loaded(&destination).await?.is_empty())
                    {
                        return Err(FsError::Io {
                            path: source.into_path_buf(),
                            operation: "rename",
                            kind: std::io::ErrorKind::AlreadyExists,
                            message: format!("`{destination}` already exists"),
                        });
                    }
                }
            }
        }
        // A file walk alone cannot see empty inherited directories.
        let mut files = Vec::new();
        if directory {
            let mut pending = vec![source.as_path().to_owned()];
            while let Some(dir) = pending.pop() {
                let mut entries = self.read_dir_loaded(&dir).await?;
                entries.retain(|entry| !is_internal(entry.path.as_str()));
                if entries.is_empty() {
                    let below = dir.strip_prefix(source.as_path()).expect("below source");
                    writing.state.create_directory(&destination.join(below));
                }
                for entry in entries {
                    if entry.is_dir {
                        if self.base.is_link(&entry.path).await? {
                            return Err(FsError::Other(format!(
                                "cannot move a linked directory `{}`",
                                entry.path
                            )));
                        }
                        pending.push(entry.path);
                    } else {
                        files.push(entry.path);
                    }
                }
            }
            if files.is_empty() {
                // Moving an empty project directory back has no file
                // edits that would otherwise clear its removal marker.
                writing.state.removed_dirs.remove(&destination);
            }
        } else {
            files.push(source.as_path().to_owned());
        }
        let mut replacements = Vec::new();
        let mut edits = Vec::with_capacity(files.len() * 2);
        for file in files {
            let bytes = writing.read(&file).await?;
            let below = file
                .strip_prefix(source.as_path())
                .unwrap_or(Utf8Path::new(""));
            let target = match below.as_str().is_empty() {
                true => destination.as_path().to_owned(),
                false => destination.join(below),
            };
            // If the original disappeared, the volume can no longer resolve
            // Unicode aliases. Carry the first rename through this move.
            if let Some(old) = writing
                .state
                .files
                .get_path(&file)
                .and_then(|entry| entry.replaces.clone())
            {
                replacements.push((draft_key(&target)?, old));
            }
            edits.push((file, None));
            edits.push((target, Some(bytes)));
        }
        writing.stage(edits).await?;
        if directory {
            self.hide_directory(&mut writing.state, source).await?;
        }
        for (path, old) in replacements {
            if let Some(file) = writing.state.files.get_mut(&path) {
                if file.base.is_none() && file.replaces.is_none() {
                    file.replaces = Some(old);
                }
            }
        }
        self.commit(writing.state).await
    }
}

impl ProjectFs for DraftFs {
    fn read<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<u8>> {
        Box::pin(async move {
            if describes_project(path) {
                return Err(missing(path));
            }
            if is_internal(path.as_str()) {
                return self.base.read(path).await;
            }
            self.ready().await?;
            self.read_loaded(path).await
        })
    }

    fn read_with_metadata<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, (Vec<u8>, FsMetadata)> {
        Box::pin(async move {
            if describes_project(path) {
                return Err(missing(path));
            }
            if is_internal(path.as_str()) {
                return self.base.read_with_metadata(path).await;
            }
            self.ready().await?;
            match self.overlay(path) {
                Some(Overlay::File(bytes, modified_ns)) => {
                    let metadata = file_metadata(&bytes, modified_ns);
                    Ok((bytes.to_vec(), metadata))
                }
                Some(Overlay::Removed) => Err(missing(path)),
                Some(Overlay::Directory) | None => self.base.read_with_metadata(path).await,
            }
        })
    }

    /// Unchanged files go to the project as one batch.
    fn read_batch_with_metadata<'a>(
        &'a self,
        paths: &'a [Utf8PathBuf],
    ) -> FsFuture<'a, Vec<salp_fs::FileRead>> {
        Box::pin(async move {
            self.ready().await?;
            let mut results = Vec::with_capacity(paths.len());
            let mut inherited = Vec::new();
            for path in paths {
                results.push(match self.overlay(path) {
                    Some(Overlay::File(bytes, modified_ns)) => {
                        let metadata = file_metadata(&bytes, modified_ns);
                        Some(Ok((bytes.to_vec(), metadata)))
                    }
                    Some(Overlay::Removed) => Some(Err(missing(path))),
                    Some(Overlay::Directory) | None => {
                        inherited.push(path.clone());
                        None
                    }
                });
            }
            let mut base = self
                .base
                .read_batch_with_metadata(&inherited)
                .await?
                .into_iter();
            Ok(results
                .into_iter()
                .map(|result| result.unwrap_or_else(|| base.next().expect("one read per path")))
                .collect())
        })
    }

    fn lock_file<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, salp_fs::WriteLock> {
        Box::pin(async move {
            let lock = self.base.lock_file(path).await?;
            // A child is starting a change. Its next inherited read must see
            // edits another handle saved in this parent since the last one.
            self.expire();
            Ok(lock)
        })
    }

    fn case_insensitive(&self) -> FsFuture<'_, bool> {
        self.base.case_insensitive()
    }

    fn uses_native_names(&self) -> bool {
        self.base.uses_native_names()
    }

    fn has_separate_targets(&self) -> bool {
        true
    }

    fn resolve_target<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Utf8PathBuf> {
        self.base.resolve_target(path)
    }

    fn canonicalize<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Utf8PathBuf> {
        Box::pin(async move {
            self.ready().await?;
            match self.overlay(path) {
                Some(Overlay::File(..) | Overlay::Directory) => Ok(path.to_owned()),
                Some(Overlay::Removed) => Err(missing(path)),
                None => self.base.canonicalize(path).await,
            }
        })
    }

    fn canonicalize_batch<'a>(
        &'a self,
        paths: &'a [Utf8PathBuf],
    ) -> FsFuture<'a, Vec<Option<Utf8PathBuf>>> {
        Box::pin(async move {
            self.ready().await?;
            let mut resolved = self.base.canonicalize_batch(paths).await?;
            for (path, resolved) in paths.iter().zip(&mut resolved) {
                match self.overlay(path) {
                    Some(Overlay::File(..) | Overlay::Directory) => {
                        *resolved = Some(path.clone());
                    }
                    Some(Overlay::Removed) => *resolved = None,
                    None => {}
                }
            }
            Ok(resolved)
        })
    }

    /// Files the draft leaves alone are copied by the project's filesystem.
    fn copy_file<'a>(&'a self, from: &'a Utf8Path, to: &'a Utf8Path) -> FsFuture<'a, ()> {
        Box::pin(async move {
            self.ready().await?;
            if is_internal(to.as_str()) && self.overlay(from).is_none() {
                return self.base.copy_file(from, to).await;
            }
            let bytes = self.read(from).await?;
            self.write(to, &bytes).await
        })
    }

    fn write<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> FsFuture<'a, ()> {
        Box::pin(async move {
            if describes_project(path) {
                return Ok(());
            }
            if is_internal(path.as_str()) {
                return self.base.write(path, bytes).await;
            }
            self.apply(vec![(path.to_owned(), Some(bytes.to_vec()))])
                .await
        })
    }

    fn write_extended<'a>(
        &'a self,
        path: &'a Utf8Path,
        staging: &'a Utf8Path,
        original_len: Option<usize>,
        bytes: &'a [u8],
    ) -> FsFuture<'a, ()> {
        if is_internal(path.as_str()) {
            return self.base.write_extended(path, staging, original_len, bytes);
        }
        Box::pin(async move {
            let writing = self.begin_write().await?;
            match (original_len, writing.read(path).await) {
                (None, Err(FsError::NotFound { .. })) => {}
                (Some(len), Ok(current)) if bytes.get(..len) == Some(current.as_slice()) => {}
                (_, Err(error)) => return Err(error),
                _ => return Err(FsError::Other(format!("{path} changed before writing"))),
            }
            writing
                .apply(vec![(path.to_owned(), Some(bytes.to_vec()))])
                .await
        })
    }

    fn write_batch<'a>(
        &'a self,
        files: &'a [(&'a Utf8Path, &'a [u8])],
    ) -> FsFuture<'a, Vec<Result<(), FsError>>> {
        Box::pin(async move {
            // An empty blob batch must not take the parent draft's lock.
            if files.is_empty() {
                return Ok(Vec::new());
            }
            if files.iter().any(|(path, _)| is_internal(path.as_str())) {
                let mut results = Vec::with_capacity(files.len());
                for (path, bytes) in files {
                    results.push(self.write(path, bytes).await);
                }
                return Ok(results);
            }
            let edits = files
                .iter()
                .map(|(path, bytes)| ((*path).to_owned(), Some(bytes.to_vec())))
                .collect::<Vec<_>>();
            self.apply(edits).await?;
            Ok(files.iter().map(|_| Ok(())).collect())
        })
    }

    /// One edit as well. Keeping this draft is what reaches the user's files.
    fn save_batch<'a>(
        &'a self,
        files: &'a [(&'a Utf8Path, &'a [u8])],
    ) -> FsFuture<'a, Vec<Result<(), FsError>>> {
        self.write_batch(files)
    }

    fn publish_new<'a>(&'a self, from: &'a Utf8Path, to: &'a Utf8Path) -> FsFuture<'a, ()> {
        Box::pin(self.rename_path(from, to, false))
    }

    fn rename<'a>(&'a self, from: &'a Utf8Path, to: &'a Utf8Path) -> FsFuture<'a, ()> {
        Box::pin(self.rename_path(from, to, true))
    }

    fn remove_file<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        Box::pin(async move {
            if describes_project(path) {
                return Ok(());
            }
            if is_internal(path.as_str()) {
                return self.base.remove_file(path).await;
            }
            self.apply(vec![(path.to_owned(), None)]).await
        })
    }

    fn create_dir_all<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        Box::pin(async move {
            if is_internal(path.as_str()) {
                return self.base.create_dir_all(path).await;
            }
            self.ready().await?;
            // Empty folders are not part of a change, as in Git: this one
            // exists while the draft is open and becomes real with its first file.
            let mut state = self.write_state();
            state.create_directory(path);
            Ok(())
        })
    }

    /// Only for a folder this draft created. If anything lies in it by now, it
    /// goes on existing through that.
    fn remove_empty_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        Box::pin(async move {
            if is_internal(path.as_str()) {
                return self.base.remove_empty_dir(path).await;
            }
            let folder = PathKey::from(path.to_owned());
            self.write_state().created_dirs.remove(&folder);
            Ok(())
        })
    }

    fn remove_dir_all<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        Box::pin(async move {
            if is_internal(path.as_str()) {
                return self.base.remove_dir_all(path).await;
            }
            let root = draft_key(path)?;
            let files = self.own_files(path).await?;
            let _writing = self.lock().await?;
            let mut state = self.current().await?;
            for file in files {
                self.set(&mut state, draft_key(&file)?, None).await?;
            }
            self.hide_directory(&mut state, root).await?;
            self.commit(state).await
        })
    }

    fn exists<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, bool> {
        Box::pin(async move {
            if is_internal(path.as_str()) || is_project_root(path) {
                return self.base.exists(path).await;
            }
            self.ready().await?;
            match self.overlay(path) {
                Some(Overlay::File(..) | Overlay::Directory) => Ok(true),
                Some(Overlay::Removed) => Ok(false),
                None => self.base.exists(path).await,
            }
        })
    }

    fn is_link<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, bool> {
        Box::pin(async move {
            self.ready().await?;
            match self.overlay(path) {
                Some(Overlay::File(..) | Overlay::Directory) => Ok(false),
                // Applying the draft writes to the project, where a link is still there.
                Some(Overlay::Removed) | None => self.base.is_link(path).await,
            }
        })
    }

    fn metadata<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, FsMetadata> {
        Box::pin(async move {
            if is_internal(path.as_str()) || is_project_root(path) {
                return self.base.metadata(path).await;
            }
            self.ready().await?;
            self.metadata_loaded(path).await
        })
    }

    fn metadata_batch<'a>(
        &'a self,
        paths: &'a [Utf8PathBuf],
    ) -> FsFuture<'a, Vec<Option<FsMetadata>>> {
        Box::pin(async move {
            self.ready().await?;
            let mut found = self.base.metadata_batch(paths).await?;
            for (path, found) in paths.iter().zip(&mut found) {
                match self.overlay(path) {
                    Some(Overlay::File(bytes, modified_ns)) => {
                        *found = Some(file_metadata(&bytes, modified_ns));
                    }
                    Some(Overlay::Removed) => *found = None,
                    Some(Overlay::Directory)
                        if !found.as_ref().is_some_and(|found| found.is_dir) =>
                    {
                        *found = Some(directory_metadata());
                    }
                    Some(Overlay::Directory) | None => {}
                }
            }
            Ok(found)
        })
    }

    fn is_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, bool> {
        Box::pin(async move {
            if is_internal(path.as_str()) || is_project_root(path) {
                return self.base.is_dir(path).await;
            }
            self.ready().await?;
            match self.overlay(path) {
                Some(Overlay::Directory) => Ok(true),
                Some(Overlay::File(..) | Overlay::Removed) => Ok(false),
                None => self.base.is_dir(path).await,
            }
        })
    }

    fn read_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<DirEntry>> {
        Box::pin(async move {
            if is_internal(path.as_str()) {
                return self.base.read_dir(path).await;
            }
            self.ready().await?;
            self.read_dir_loaded(path).await
        })
    }

    fn walk_files_filtered<'a>(
        &'a self,
        root: &'a Utf8Path,
        ignored: &'a [&'a str],
    ) -> FsFuture<'a, Vec<Utf8PathBuf>> {
        Box::pin(async move {
            if is_internal(root.as_str()) {
                return self.base.walk_files_filtered(root, ignored).await;
            }
            self.ready().await?;
            let mut files = self.base.walk_files_filtered(root, ignored).await?;
            let fresh = self.overlay_walk(root, ignored, &mut files, |path| path);
            if !fresh.is_empty() {
                files.extend(fresh);
                files.sort();
            }
            Ok(files)
        })
    }

    fn walk_files<'a>(&'a self, root: &'a Utf8Path) -> FsFuture<'a, Vec<Utf8PathBuf>> {
        self.walk_files_filtered(root, &[])
    }

    fn walk_files_with_identity<'a>(
        &'a self,
        root: &'a Utf8Path,
        ignored: &'a [&'a str],
    ) -> FsFuture<'a, Walk> {
        Box::pin(async move {
            if is_internal(root.as_str()) {
                return self.base.walk_files_with_identity(root, ignored).await;
            }
            self.ready().await?;
            let walk = self.base.walk_files_with_identity(root, ignored).await?;
            let mut files = walk.files;
            let fresh = self.overlay_walk(root, ignored, &mut files, |file| &file.path);
            if !fresh.is_empty() {
                // A draft's new files can live under a link to generated output.
                // Resolve once per new parent, without probing inherited files.
                let mut parents = HashMap::new();
                for path in fresh {
                    let parent = path.parent().expect("draft file has a parent");
                    let physical = match parents.entry(parent.to_owned()) {
                        std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
                        std::collections::hash_map::Entry::Vacant(entry) => {
                            entry.insert(self.base.resolve_target(parent).await.ok())
                        }
                    };
                    let physical = physical
                        .as_ref()
                        .map(|dir| dir.join(path.file_name().unwrap()));
                    files.push(WalkFile { path, physical });
                }
                files.sort_by(|a, b| a.path.cmp(&b.path));
            }
            // The draft's own files don't change the times of the project's folders.
            Ok(Walk {
                files,
                folders: None,
                links: walk.links,
            })
        })
    }
}

impl DraftFs {
    async fn read_dir_loaded(&self, path: &Utf8Path) -> Result<Vec<DirEntry>, FsError> {
        let overlay = match is_project_root(path) {
            true => None,
            false => self.overlay(path),
        };
        if matches!(overlay, Some(Overlay::Removed)) {
            return Err(missing(path));
        }
        let mut entries = match self.base.read_dir(path).await {
            Ok(entries) => entries,
            // A folder only the draft has.
            Err(FsError::NotFound { .. }) if matches!(overlay, Some(Overlay::Directory)) => {
                Vec::new()
            }
            Err(error) => return Err(error),
        };
        let root = match is_project_root(path) {
            true => PathKey::from(""),
            false => PathKey::from(path.to_owned()),
        };
        let state = self.read_state();
        entries.retain(|entry| {
            let key = PathKey::from(entry.path.clone());
            match state.files.get(&key) {
                Some(file) => file.now.is_some(),
                None => !state.removes(&key) || state.has_live_below(&key),
            }
        });
        let mut names = entries
            .iter()
            .map(|entry| entry.name.clone())
            .collect::<HashSet<_>>();
        let live = state
            .below(root.as_str())
            .filter(|(_, file)| file.now.is_some())
            .map(|(key, _)| (key, false));
        let dirs = state
            .created_dirs
            .iter()
            .filter(|dir| dir.as_str() != root.as_str())
            .filter(|dir| is_within(dir.as_str(), root.as_str()))
            .map(|dir| (dir, true));
        for (key, directory) in live.chain(dirs) {
            let below = key.as_str()[root.as_str().len()..].trim_start_matches('/');
            let (name, nested) = match below.split_once('/') {
                Some((name, _)) => (name, true),
                None => (below, false),
            };
            if names.insert(name.to_owned()) {
                entries.push(DirEntry {
                    name: name.to_owned(),
                    path: project_child(&root, name),
                    is_dir: nested || directory,
                });
            }
        }
        entries.sort_by(|a, b| a.name.cmp(&b.name));
        Ok(entries)
    }

    async fn hide_directory(&self, state: &mut State, root: PathKey) -> Result<(), FsError> {
        state
            .created_dirs
            .retain(|dir| !is_within(dir.as_str(), root.as_str()));
        if self.base.is_dir(&root).await? {
            state.removed_dirs.insert(root);
        }
        Ok(())
    }

    /// The files below `root` that a draft can change: moving or removing
    /// `salp` leaves the project's `salp/.local` where it is.
    async fn own_files(&self, root: &Utf8Path) -> Result<Vec<Utf8PathBuf>, FsError> {
        let mut files = self.walk_files(root).await?;
        files.retain(|file| !is_internal(file.as_str()));
        Ok(files)
    }

    /// Remove draft deletions from the project walk and return the new paths.
    fn overlay_walk<T>(
        &self,
        root: &Utf8Path,
        ignored: &[&str],
        files: &mut Vec<T>,
        path_of: impl Fn(&T) -> &Utf8PathBuf,
    ) -> Vec<Utf8PathBuf> {
        let state = self.read_state();
        if state.files.is_empty() && state.removed_dirs.is_empty() {
            return Vec::new();
        }
        // Changed files the project has too: few, unlike the files of a project.
        let mut known = BTreeSet::new();
        files.retain(|file| match state.files.get_path(path_of(file)) {
            Some(change) => {
                known.insert(PathKey::from(path_of(file).clone()));
                change.now.is_some()
            }
            None => {
                state.removed_dirs.is_empty()
                    || !state.removes(&PathKey::from(path_of(file).clone()))
            }
        });
        let root = match is_project_root(root) {
            true => PathKey::from(""),
            false => PathKey::from(root.to_owned()),
        };
        state
            .files
            .iter()
            .filter(|(path, file)| file.now.is_some() && !known.contains(*path))
            .filter(|(path, _)| is_within(path.as_str(), root.as_str()))
            .filter(|(path, _)| {
                !salp_fs::is_pruned_below(
                    &root,
                    path.parent().unwrap_or(Utf8Path::new("")),
                    ignored,
                )
            })
            .map(|(path, _)| path.to_path_buf())
            .collect()
    }
}

fn directory_metadata() -> FsMetadata {
    FsMetadata {
        is_dir: true,
        ..FsMetadata::default()
    }
}

fn file_metadata(bytes: &[u8], modified_ns: u128) -> FsMetadata {
    FsMetadata {
        is_dir: false,
        len: bytes.len() as u64,
        modified_ns: Some(modified_ns),
        version: None,
    }
}

mod folder;
#[cfg(test)]
mod tests;
