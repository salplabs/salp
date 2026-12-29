//! Source identity shared by build, index and language query groups.
//!
//! [`SourceFile`] is the one Salsa input per resource identity in a database.
//! [`SourceInputs`] owns those identities for one host: the saved (disk) and
//! overlay lanes of every path, resolved into the input's effective text
//! through one update path; [`GeneratedInputs`] owns those of generated
//! text. [`json_parse`] is the one JSON parse per source
//! revision that build, index and language queries read. The crate has no
//! Bedrock, build, filesystem, or transport dependency, so any engine database
//! can compose it.

mod artifacts;
pub use salp_json::Revision;
mod database;
mod json;

pub use artifacts::{
    ArtifactStore, EffectiveOutput, EffectiveOutputs, ExpectedOutputs, OutputProvenance,
    OutputState, SharedArtifacts, SourceChanges,
};
pub use database::Database;
pub use json::{json_document, json_parse, JsonParse, ParseBase, ParseOptions};

use std::collections::BTreeMap;
use std::sync::Arc;

use salsa::{Durability, Setter};

/// Durability of text an editor types into: every keystroke changes it.
pub const EDITOR_DURABILITY: Durability = Durability::LOW;

/// Durability of every other input in a host's database: saved text, project
/// configuration, catalogs and options. They change on saves, file events
/// and reloads, so a keystroke leaves results that read only these shallowly
/// valid, and Salsa skips re-checking every other file's queries.
pub const PROJECT_DURABILITY: Durability = Durability::MEDIUM;

/// Durability of an input holding these lanes.
fn lane_durability<T>(overlay: &Option<T>) -> Durability {
    if overlay.is_some() {
        EDITOR_DURABILITY
    } else {
        PROJECT_DURABILITY
    }
}

/// A new input holding saved or generated text.
fn project_file<Db>(db: &Db, path: String, text: Arc<str>, overlay: bool) -> SourceFile
where
    Db: ?Sized + salsa::Database,
{
    SourceFile::builder(path, text.into(), overlay)
        .durability(PROJECT_DURABILITY)
        .new(db)
}

/// Effective text for a source path in one database.
#[salsa::input(debug, constructor = from_revision)]
pub struct SourceFile {
    pub path: String,
    pub revision: Revision,
    /// The text is unsaved: an overlay that differs from the saved text.
    pub overlay: bool,
    /// The previous revision's parse, set by an editor writing a change, so
    /// [`json_parse`] can splice the change instead of parsing in full.
    /// Cleared by any other content change; at most one revision is kept.
    #[default]
    pub parse_base: Option<ParseBase>,
    /// Saved bytes of a binary file whose contents are indexed (a
    /// `.mcstructure`); `None` for text and for path-only assets. Binary
    /// files have no overlay: editors write them to disk.
    #[default]
    pub bytes: Option<Arc<[u8]>>,
}

impl SourceFile {
    pub fn new<Db: ?Sized + salsa::Database>(
        db: &Db,
        path: String,
        text: Arc<str>,
        overlay: bool,
    ) -> Self {
        Self::from_revision(db, path, text.into(), overlay)
    }
    /// Contiguous access for parsers and consumers of complete files.
    pub fn content<Db: ?Sized + salsa::Database>(self, db: &Db) -> &Arc<str> {
        self.revision(db)
    }
    pub fn set_content<Db: ?Sized + salsa::Database>(
        self,
        db: &mut Db,
    ) -> impl Setter<FieldTy = Arc<str>> + '_ {
        ContentSetter(self.set_revision(db))
    }
}
struct ContentSetter<S>(S);
impl<S: Setter<FieldTy = Revision>> Setter for ContentSetter<S> {
    type FieldTy = Arc<str>;
    fn with_durability(self, d: Durability) -> Self {
        Self(self.0.with_durability(d))
    }
    fn to(self, value: Self::FieldTy) -> Self::FieldTy {
        Arc::clone(&self.0.to(value.into()))
    }
}

/// How one update changed the inputs of a [`SourceInputs`] owner.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SourceUpdate {
    /// An input's effective text was set.
    pub content: bool,
    /// Only an input's unsaved flag was set (saving or reverting equal text).
    pub unsaved: bool,
    /// A path became or stopped being a member.
    pub membership: bool,
}

impl SourceUpdate {
    /// Whether readers of the effective text or the members must refresh.
    pub fn changed(self) -> bool {
        self.content || self.membership
    }

    fn merge(&mut self, other: Self) {
        self.content |= other.content;
        self.unsaved |= other.unsaved;
        self.membership |= other.membership;
    }
}

#[derive(Debug)]
struct Entry {
    file: SourceFile,
    disk: Option<Arc<str>>,
    overlay: Option<Revision>,
    /// The effective text is published into `file` (overlay, else disk).
    member: bool,
}

impl Entry {
    fn effective(&self) -> Option<&Arc<str>> {
        self.overlay.as_deref().or(self.disk.as_ref())
    }

    fn unsaved(&self) -> bool {
        self.overlay
            .as_ref()
            .is_some_and(|text| self.disk.as_ref().is_none_or(|disk| text != disk))
    }
}

/// The inputs of one file in a complete snapshot.
#[derive(Default)]
pub struct SourceLanes {
    pub disk: Option<Arc<str>>,
    pub overlay: Option<Arc<str>>,
    pub bytes: Option<Arc<[u8]>>,
}

/// One [`SourceFile`] per path, with its disk and overlay lanes.
///
/// A path is a member while either lane has text; its input then holds the
/// overlay, else the disk text. A path whose lanes both clear keeps its input
/// (and last text) as a retained identity, so re-adding it, or a reader that
/// still holds the handle, reuses the same input. Text is shared by `Arc`;
/// a lane update equal to the current text keeps the existing allocation, so
/// unchanged sources keep one backing per heap. Setters run only for an
/// actual change, so equal updates never start a Salsa revision.
#[derive(Debug, Default)]
pub struct SourceInputs {
    entries: BTreeMap<String, Entry>,
    members: usize,
    /// Inputs [`Self::sync_effective`] released, emptied, for new paths.
    free: Vec<SourceFile>,
}

impl SourceInputs {
    pub fn new() -> Self {
        Self::default()
    }

    /// The member input at `path`.
    pub fn file(&self, path: &str) -> Option<SourceFile> {
        self.entries
            .get(path)
            .filter(|entry| entry.member)
            .map(|entry| entry.file)
    }

    /// The input at `path`, including a retained identity that is no longer a member.
    pub fn retained(&self, path: &str) -> Option<SourceFile> {
        self.entries.get(path).map(|entry| entry.file)
    }

    /// The path of an input spelled like `path` except for ASCII case.
    pub fn spelled_ignoring_case(&self, path: &str) -> Option<&str> {
        self.entries
            .keys()
            .find(|held| held.eq_ignore_ascii_case(path))
            .map(String::as_str)
    }

    pub fn contains(&self, path: &str) -> bool {
        self.file(path).is_some()
    }

    /// Effective text: the overlay, else the disk text.
    pub fn effective(&self, path: &str) -> Option<&Arc<str>> {
        self.entries.get(path)?.effective()
    }

    pub fn disk(&self, path: &str) -> Option<&Arc<str>> {
        self.entries.get(path)?.disk.as_ref()
    }

    pub fn overlay(&self, path: &str) -> Option<&Arc<str>> {
        self.entries.get(path)?.overlay.as_deref()
    }

    pub fn len(&self) -> usize {
        self.members
    }

    pub fn is_empty(&self) -> bool {
        self.members == 0
    }

    /// Member paths and inputs in path order.
    pub fn members(&self) -> impl Iterator<Item = (&str, SourceFile)> + '_ {
        self.entries
            .iter()
            .filter(|(_, entry)| entry.member)
            .map(|(path, entry)| (path.as_str(), entry.file))
    }

    /// Seek directly to a directory's descendants, including nested files.
    pub fn members_under(&self, directory: &str) -> Vec<String> {
        let prefix = format!("{directory}/");
        self.entries
            .range::<str, _>((
                std::ops::Bound::Included(prefix.as_str()),
                std::ops::Bound::Unbounded,
            ))
            .take_while(|(path, _)| path.starts_with(&prefix))
            .filter(|(_, entry)| entry.member)
            .map(|(path, _)| path.clone())
            .collect()
    }

    /// Member inputs in path order, for a membership input.
    pub fn member_files(&self) -> Vec<SourceFile> {
        let mut files = Vec::with_capacity(self.members);
        files.extend(self.members().map(|(_, file)| file));
        files
    }

    /// Set the saved text of `path`; `None` removes it from disk.
    pub fn set_disk<Db>(&mut self, db: &mut Db, path: &str, text: Option<Arc<str>>) -> SourceUpdate
    where
        Db: ?Sized + salsa::Database,
    {
        self.update(db, path, |disk, _| *disk = text)
    }

    /// Set the saved bytes of member `path`; equal bytes start no revision.
    /// A path that is not a member keeps none.
    pub fn set_bytes<Db>(
        &mut self,
        db: &mut Db,
        path: &str,
        bytes: Option<Arc<[u8]>>,
    ) -> SourceUpdate
    where
        Db: ?Sized + salsa::Database,
    {
        let Some(file) = self.file(path) else {
            return SourceUpdate::default();
        };
        if !write_bytes(db, file, bytes) {
            return SourceUpdate::default();
        }
        SourceUpdate {
            content: true,
            ..SourceUpdate::default()
        }
    }

    /// Set both lanes of `path` at once.
    pub fn set_lanes<Db>(
        &mut self,
        db: &mut Db,
        path: &str,
        disk: Option<Arc<str>>,
        overlay: Option<Arc<str>>,
    ) -> SourceUpdate
    where
        Db: ?Sized + salsa::Database,
    {
        if disk.is_none() && overlay.is_none() {
            return self.remove(db, path);
        }
        self.update(db, path, |lane_disk, lane_overlay| {
            *lane_disk = disk;
            *lane_overlay = overlay.map(Revision::from);
        })
    }

    /// Every path with text in either lane, as `(path, disk, overlay)`, in
    /// path order.
    pub fn lanes(&self) -> impl Iterator<Item = (&str, Option<&Arc<str>>, Option<&Arc<str>>)> + '_ {
        self.entries
            .iter()
            .filter(|(_, entry)| entry.member)
            .map(|(path, entry)| (path.as_str(), entry.disk.as_ref(), entry.overlay.as_deref()))
    }

    /// Set or clear the editor overlay of `path`.
    pub fn set_overlay<Db>(
        &mut self,
        db: &mut Db,
        path: &str,
        text: Option<Arc<str>>,
    ) -> SourceUpdate
    where
        Db: ?Sized + salsa::Database,
    {
        self.update(db, path, |_, overlay| *overlay = text.map(Revision::from))
    }

    /// Closing the last editor of an unsaved file ends its lifetime. Unlike
    /// removal by a watcher, no reader needs the previous bytes in its slot.
    pub fn close_editor<Db: ?Sized + salsa::Database>(
        &mut self,
        db: &mut Db,
        path: &str,
    ) -> SourceUpdate {
        let update = self.set_overlay(db, path, None);
        if update.membership {
            let file = self.retained(path).expect("retained editor input");
            file.set_revision(db).to("".into());
            set_parse_base(db, file, None);
        }
        update
    }

    /// [`Self::set_overlay`] for an editor change, with the parse of the
    /// text it replaces so the new revision's parse can splice the change.
    pub fn set_overlay_after<Db>(
        &mut self,
        db: &mut Db,
        path: &str,
        text: Arc<str>,
        base: Option<ParseBase>,
    ) -> SourceUpdate
    where
        Db: ?Sized + salsa::Database,
    {
        self.set_revision_after(db, path, text.into(), base)
    }

    pub fn set_revision_after<Db: ?Sized + salsa::Database>(
        &mut self,
        db: &mut Db,
        path: &str,
        text: Revision,
        base: Option<ParseBase>,
    ) -> SourceUpdate {
        let update = self.update(db, path, |_, overlay| *overlay = Some(text));
        if update.content {
            if let Some(file) = self.retained(path) {
                write_parse_base(db, file, base, Some(EDITOR_DURABILITY));
            }
        }
        update
    }

    /// Drop both lanes of `path`; its input stays retained for reuse.
    pub fn remove<Db>(&mut self, db: &mut Db, path: &str) -> SourceUpdate
    where
        Db: ?Sized + salsa::Database,
    {
        if !self.entries.contains_key(path) {
            return SourceUpdate::default();
        }
        self.update(db, path, |disk, overlay| {
            *disk = None;
            *overlay = None;
        })
    }

    /// Make the members exactly these effective `(path, text, overlay)` rows.
    ///
    /// Rows are merged with the path-ordered entries in one walk; a repeated
    /// path keeps its last row. Build outputs have no reader holding their
    /// identity, and Salsa never drops an input, so an absent member's input
    /// is emptied and taken by the next new path instead of being retained:
    /// the inputs stay bounded by the outputs published per pass (about twice
    /// that when every path changes). Emptying frees the text; memoized
    /// results stay until the input is reused.
    pub fn sync_effective<Db>(
        &mut self,
        db: &mut Db,
        rows: impl IntoIterator<Item = (String, Arc<str>, bool)>,
    ) -> SourceUpdate
    where
        Db: ?Sized + salsa::Database,
    {
        let rows = rows
            .into_iter()
            .map(|(path, text, overlay)| (path, (text, overlay)));
        let mut rows = rows.into_iter().collect::<Vec<_>>();
        // The sort is stable; dedup keeps the last row of a repeated path.
        rows.sort_by(|left, right| left.0.cmp(&right.0));
        rows.dedup_by(|later, kept| {
            let same = later.0 == kept.0;
            if same {
                std::mem::swap(later, kept);
            }
            same
        });
        let update = self.merge(db, rows, false, |disk, row| {
            let (disk, overlay) = match row {
                Some((text, true)) => (disk.cloned(), Some(text)),
                Some((text, false)) => (Some(text), None),
                None => (None, None),
            };
            SourceLanes {
                disk,
                overlay,
                bytes: None,
            }
        });
        let free = &mut self.free;
        self.entries.retain(|_, entry| {
            if entry.member {
                return true;
            }
            entry
                .file
                .set_content(db)
                .with_durability(PROJECT_DURABILITY)
                .to(Arc::from(""));
            set_parse_base(db, entry.file, None);
            free.push(entry.file);
            false
        });
        update
    }

    /// Install unique, path-ordered snapshot rows. Absent paths lose both
    /// lanes but retain their identity. Binary data follows the same merge.
    pub fn sync_lanes<Db>(
        &mut self,
        db: &mut Db,
        rows: impl IntoIterator<Item = (String, SourceLanes)>,
    ) -> SourceUpdate
    where
        Db: ?Sized + salsa::Database,
    {
        self.merge(db, rows, true, |_, row| row.unwrap_or_default())
    }

    fn merge<Db, R>(
        &mut self,
        db: &mut Db,
        rows: impl IntoIterator<Item = (String, R)>,
        sync_bytes: bool,
        resolve: impl Fn(Option<&Arc<str>>, Option<R>) -> SourceLanes,
    ) -> SourceUpdate
    where
        Db: ?Sized + salsa::Database,
    {
        let mut update = SourceUpdate::default();
        let mut rows = rows.into_iter().peekable();
        let mut added = Vec::new();
        for (path, entry) in &mut self.entries {
            while let Some(row) = rows.next_if(|row| row.0 < *path) {
                added.push(row);
            }
            let row = rows.next_if(|row| row.0 == *path).map(|(_, row)| row);
            let lanes = resolve(entry.disk.as_ref(), row);
            update.merge(apply(
                db,
                &mut self.members,
                entry,
                lanes.disk,
                lanes.overlay.map(Revision::from),
            ));
            if sync_bytes && entry.member {
                update.content |= write_bytes(db, entry.file, lanes.bytes);
            }
        }
        // Cold installation can bulk-load the ordered map, consuming each
        // path once without looking it up in a tree that starts empty.
        let new = added.into_iter().chain(rows).filter_map(|(path, row)| {
            let lanes = resolve(None, Some(row));
            let entry = Self::new_entry(db, &mut self.free, &path, lanes)?;
            Some((path, entry))
        });
        if self.entries.is_empty() {
            self.entries = new.collect();
            self.members = self.entries.len();
            update.membership = self.members != 0;
        } else {
            for (path, entry) in new {
                self.entries.insert(path, entry);
                self.members += 1;
                update.membership = true;
            }
        }
        update
    }

    /// The input for `path`, retained without membership when it is new.
    /// Hosts that read sources outside the member set (script imports) reuse
    /// it, and a later lane update makes it a member without a new identity.
    pub fn retain<Db>(&mut self, db: &mut Db, path: &str, text: &str) -> SourceFile
    where
        Db: ?Sized + salsa::Database,
    {
        if let Some(entry) = self.entries.get(path) {
            if entry.file.content(db).as_ref() != text {
                entry
                    .file
                    .set_content(db)
                    .with_durability(lane_durability(&entry.overlay))
                    .to(text.into());
            }
            return entry.file;
        }
        let file = project_file(db, path.to_owned(), text.into(), false);
        self.entries.insert(
            path.to_owned(),
            Entry {
                file,
                disk: None,
                overlay: None,
                member: false,
            },
        );
        file
    }

    fn update<Db>(
        &mut self,
        db: &mut Db,
        path: &str,
        change: impl FnOnce(&mut Option<Arc<str>>, &mut Option<Revision>),
    ) -> SourceUpdate
    where
        Db: ?Sized + salsa::Database,
    {
        if let Some(entry) = self.entries.get_mut(path) {
            let (mut disk, mut overlay) = (entry.disk.clone(), entry.overlay.clone());
            change(&mut disk, &mut overlay);
            return apply(db, &mut self.members, entry, disk, overlay);
        }
        let (mut disk, mut overlay) = (None, None);
        change(&mut disk, &mut overlay);
        let Some(entry) = Self::new_entry(
            db,
            &mut self.free,
            path,
            SourceLanes {
                disk,
                overlay: overlay.map(|r| Arc::clone(&r)),
                bytes: None,
            },
        ) else {
            return SourceUpdate::default();
        };
        self.entries.insert(path.to_owned(), entry);
        self.members += 1;
        SourceUpdate {
            membership: true,
            ..SourceUpdate::default()
        }
    }

    fn new_entry<Db: ?Sized + salsa::Database>(
        db: &mut Db,
        free: &mut Vec<SourceFile>,
        path: &str,
        lanes: SourceLanes,
    ) -> Option<Entry> {
        let SourceLanes {
            disk,
            overlay,
            bytes,
        } = lanes;
        let text = overlay.as_ref().or(disk.as_ref())?;
        let durability = lane_durability(&overlay);
        let file = match free.pop() {
            Some(file) => {
                reuse(db, file, path, Arc::clone(text), durability);
                let unsaved = unsaved(&disk, &overlay);
                if *file.overlay(db) != unsaved {
                    file.set_overlay(db).with_durability(durability).to(unsaved);
                }
                write_bytes(db, file, bytes);
                file
            }
            None => SourceFile::builder(
                path.to_owned(),
                Arc::clone(text).into(),
                unsaved(&disk, &overlay),
            )
            .bytes(bytes)
            .durability(durability)
            .new(db),
        };
        Some(Entry {
            file,
            disk,
            overlay: overlay.map(Revision::from),
            member: true,
        })
    }
}

/// One input per path a hook currently generates, kept across builds so an
/// unchanged file keeps its identity and loaded result. Salsa never drops an
/// input, so one released by a path no hook emits any more is emptied and
/// taken by the next new path. Emptying frees the text; the input's memoized
/// results stay until it is reused. Release runs after a pass, so a set that
/// renames every file each pass holds about twice its size.
#[derive(Default)]
pub struct GeneratedInputs {
    live: std::collections::HashMap<String, SourceFile>,
    free: Vec<SourceFile>,
}

impl GeneratedInputs {
    /// The input holding `text` at `path`; the same text again keeps its
    /// identity and starts no revision.
    pub fn source<Db>(&mut self, db: &mut Db, path: &str, text: &str) -> SourceFile
    where
        Db: ?Sized + salsa::Database,
    {
        if let Some(&file) = self.live.get(path) {
            if file.content(db).as_ref() != text {
                file.set_content(db)
                    .with_durability(PROJECT_DURABILITY)
                    .to(text.into());
            }
            return file;
        }
        let file = match self.free.pop() {
            Some(file) => {
                reuse(db, file, path, text.into(), PROJECT_DURABILITY);
                file
            }
            None => project_file(db, path.to_owned(), text.into(), false),
        };
        self.live.insert(path.to_owned(), file);
        file
    }

    /// Free the inputs of paths `live` rejects for the next new paths.
    pub fn release<Db>(&mut self, db: &mut Db, live: impl Fn(&str) -> bool)
    where
        Db: ?Sized + salsa::Database,
    {
        let free = &mut self.free;
        self.live.retain(|path, file| {
            if live(path) {
                return true;
            }
            // Drop the text; the next path sets its own.
            file.set_content(db)
                .with_durability(PROJECT_DURABILITY)
                .to(Arc::from(""));
            free.push(*file);
            false
        });
    }
}

/// Give a released input `path` and `text`, setting only what changed.
fn reuse<Db>(db: &mut Db, file: SourceFile, path: &str, text: Arc<str>, durability: Durability)
where
    Db: ?Sized + salsa::Database,
{
    if file.path(db) != path {
        file.set_path(db)
            .with_durability(durability)
            .to(path.to_owned());
    }
    if *file.content(db) != text {
        file.set_content(db).with_durability(durability).to(text);
    }
    write_bytes(db, file, None);
}

/// Set an input's bytes only when they differ (pointer first, then bytes).
fn write_bytes<Db>(db: &mut Db, file: SourceFile, bytes: Option<Arc<[u8]>>) -> bool
where
    Db: ?Sized + salsa::Database,
{
    let same = match (file.bytes(db), &bytes) {
        (None, None) => true,
        (Some(held), Some(next)) => Arc::ptr_eq(held, next) || held == next,
        _ => false,
    };
    if !same {
        file.set_bytes(db)
            .with_durability(PROJECT_DURABILITY)
            .to(bytes);
    }
    !same
}

/// Set the parse base only when it changes, so clearing an empty base
/// starts no revision. The base keeps the durability it was written with.
pub fn set_parse_base<Db>(db: &mut Db, file: SourceFile, base: Option<ParseBase>)
where
    Db: ?Sized + salsa::Database,
{
    write_parse_base(db, file, base, None);
}

fn write_parse_base<Db>(
    db: &mut Db,
    file: SourceFile,
    base: Option<ParseBase>,
    durability: Option<Durability>,
) where
    Db: ?Sized + salsa::Database,
{
    if file.parse_base(db).is_some() || base.is_some() {
        let setter = file.set_parse_base(db);
        match durability {
            Some(durability) => setter.with_durability(durability).to(base),
            None => setter.to(base),
        };
    }
}

/// An overlay equal to the saved text is not unsaved, so opening a document
/// on its saved text writes nothing.
fn unsaved(disk: &Option<Arc<str>>, overlay: &Option<Arc<str>>) -> bool {
    match (overlay, disk) {
        (Some(overlay), Some(disk)) => !Arc::ptr_eq(overlay, disk) && overlay != disk,
        (overlay, _) => overlay.is_some(),
    }
}

/// The one place lanes resolve into the input. Equal text keeps the existing
/// allocation (pointer first, then bytes), so neither a setter nor a copy runs.
fn apply<Db>(
    db: &mut Db,
    members: &mut usize,
    entry: &mut Entry,
    mut disk: Option<Arc<str>>,
    mut overlay: Option<Revision>,
) -> SourceUpdate
where
    Db: ?Sized + salsa::Database,
{
    let current = entry.file.revision(db);
    if disk.as_ref().is_some_and(|text| current == text) {
        disk = Some(Arc::clone(current));
    }
    if overlay.as_ref() == Some(current) {
        overlay = Some(current.clone());
    }
    entry.disk = disk;
    entry.overlay = overlay;
    let mut update = SourceUpdate::default();
    let member = entry.overlay.is_some() || entry.disk.is_some();
    if member != entry.member {
        entry.member = member;
        if member {
            *members += 1;
        } else {
            *members -= 1;
        }
        update.membership = true;
    }
    let Some(text) = entry
        .overlay
        .clone()
        .or_else(|| entry.disk.clone().map(Revision::from))
    else {
        // A removed file's bytes must not reappear when its path returns.
        write_bytes(db, entry.file, None);
        return update;
    };
    let durability = lane_durability(&entry.overlay);
    if !text.same(current) {
        entry
            .file
            .set_revision(db)
            .with_durability(durability)
            .to(text);
        // A base parse belongs to the text it parsed; an editor change sets
        // the new one right after this.
        set_parse_base(db, entry.file, None);
        update.content = true;
    }
    let overlay = entry.unsaved();
    if *entry.file.overlay(db) != overlay {
        entry
            .file
            .set_overlay(db)
            .with_durability(durability)
            .to(overlay);
        update.unsaved = true;
    }
    update
}

#[cfg(test)]
mod tests {
    use super::*;

    #[salsa::db]
    #[derive(Clone, Default)]
    struct Db {
        storage: salsa::Storage<Self>,
    }
    #[salsa::db]
    impl salsa::Database for Db {}

    fn text(value: &str) -> Option<Arc<str>> {
        Some(Arc::from(value))
    }

    #[test]
    fn snapshot_reseed_updates_bytes_without_crossing_directory_boundaries() {
        let mut db = Db::default();
        let mut inputs = SourceInputs::new();
        let rows = |bytes: Option<Arc<[u8]>>| {
            ["BP/a", "BP/a/b", "BP/a/b/c", "BP/aa/d"].map(|p| {
                (
                    p.to_string(),
                    SourceLanes {
                        disk: text(""),
                        overlay: None,
                        bytes: bytes.clone(),
                    },
                )
            })
        };
        inputs.sync_lanes(&mut db, rows(Some(Arc::from([1u8]))));
        assert_eq!(inputs.members_under("BP/a"), ["BP/a/b", "BP/a/b/c"]);
        let file = inputs.file("BP/a/b").unwrap();
        assert_eq!(file.bytes(&db).as_deref(), Some(&[1u8][..]));
        assert!(!inputs
            .sync_lanes(&mut db, rows(Some(Arc::from([1u8]))))
            .changed());
        assert!(inputs.sync_lanes(&mut db, rows(None)).content);
        assert!(file.bytes(&db).is_none());
        assert_eq!(inputs.file("BP/a/b"), Some(file));
    }

    #[test]
    fn binary_bytes_belong_to_members_and_clear_with_their_path() {
        let mut db = Db::default();
        let mut inputs = SourceInputs::new();
        let path = "BP/structures/house.mcstructure";
        let bytes: Arc<[u8]> = Arc::from(&[1u8, 2, 3][..]);
        // Bytes need a member: the host's path stub comes first.
        assert!(!inputs
            .set_bytes(&mut db, path, Some(Arc::clone(&bytes)))
            .changed());
        inputs.set_disk(&mut db, path, text(""));
        let file = inputs.file(path).unwrap();
        assert!(
            inputs
                .set_bytes(&mut db, path, Some(Arc::clone(&bytes)))
                .content
        );
        assert_eq!(file.bytes(&db).as_deref(), Some(&[1u8, 2, 3][..]));
        // Equal bytes in a new allocation start no revision.
        assert!(!inputs
            .set_bytes(&mut db, path, Some(Arc::from(&[1u8, 2, 3][..])))
            .changed());
        // A removed path drops its bytes, so a returning stub has none.
        inputs.remove(&mut db, path);
        inputs.set_disk(&mut db, path, text(""));
        assert_eq!(inputs.file(path), Some(file));
        assert!(file.bytes(&db).is_none());
    }

    #[test]
    fn overlays_resolve_over_disk_and_revert_through_one_input() {
        let mut db = Db::default();
        let mut inputs = SourceInputs::new();
        let added = inputs.set_disk(&mut db, "BP/a.json", text("disk"));
        assert!(added.membership);
        let file = inputs.file("BP/a.json").unwrap();
        let disk = Arc::clone(file.content(&db));

        assert!(
            inputs
                .set_overlay(&mut db, "BP/a.json", text("draft"))
                .content
        );
        assert_eq!(inputs.file("BP/a.json"), Some(file));
        assert_eq!(file.content(&db).as_ref(), "draft");
        assert!(*file.overlay(&db));

        // Saving the draft moves the disk lane and clears only the flag.
        let saved = Arc::clone(file.content(&db));
        let update = inputs.set_disk(&mut db, "BP/a.json", Some(Arc::clone(&saved)));
        assert!(!update.changed() && update.unsaved);
        assert!(!*file.overlay(&db));

        // Closing without saving reverts to the disk allocation.
        inputs.set_disk(&mut db, "BP/a.json", Some(disk));
        assert!(*file.overlay(&db));
        let reverted = inputs.set_overlay(&mut db, "BP/a.json", None);
        assert!(reverted.content && !reverted.membership);
        assert_eq!(file.content(&db).as_ref(), "disk");
        assert!(!*file.overlay(&db));
    }

    #[test]
    fn equal_text_keeps_the_existing_allocation_without_a_setter() {
        let mut db = Db::default();
        let mut inputs = SourceInputs::new();
        inputs.set_disk(&mut db, "a", text("{}"));
        let file = inputs.file("a").unwrap();
        let backing = file.content(&db).as_ptr();
        let revision = salsa::plumbing::current_revision(&db);
        assert!(!inputs.set_disk(&mut db, "a", text("{}")).changed());
        assert_eq!(salsa::plumbing::current_revision(&db), revision);
        assert_eq!(inputs.disk("a").unwrap().as_ptr(), backing);
        assert_eq!(file.content(&db).as_ptr(), backing);
    }

    #[test]
    fn closing_an_unsaved_file_releases_its_backing() {
        let mut db = Db::default();
        let mut inputs = SourceInputs::new();
        let source: Arc<str> = "a".repeat(8192).into();
        let held = Arc::downgrade(&source);
        inputs.set_overlay(&mut db, "new", Some(source));
        let file = inputs.file("new").unwrap();
        inputs.close_editor(&mut db, "new");
        assert!(held.upgrade().is_none());
        assert_eq!(inputs.retained("new"), Some(file));
    }

    #[test]
    fn removal_retains_identity_for_readers_and_readdition() {
        let mut db = Db::default();
        let mut inputs = SourceInputs::new();
        inputs.set_disk(&mut db, "a", text("one"));
        inputs.set_overlay(&mut db, "a", text("draft"));
        let file = inputs.file("a").unwrap();
        let removed = inputs.remove(&mut db, "a");
        assert!(removed.membership);
        assert!(inputs.file("a").is_none());
        assert!(inputs.is_empty());
        assert_eq!(inputs.retained("a"), Some(file));
        assert_eq!(file.content(&db).as_ref(), "draft");

        let readded = inputs.set_disk(&mut db, "a", text("two"));
        assert!(readded.membership && readded.content);
        assert_eq!(inputs.file("a"), Some(file));
        assert_eq!(file.content(&db).as_ref(), "two");
        assert!(!*file.overlay(&db));
        assert_eq!(inputs.len(), 1);
    }

    #[test]
    fn sync_merges_in_one_walk_and_keeps_untouched_identities() {
        let mut db = Db::default();
        let mut inputs = SourceInputs::new();
        let rows = |n: usize| (0..n).map(|i| (format!("{i:04}"), Arc::<str>::from("{}"), false));
        inputs.sync_effective(&mut db, rows(100));
        let peer = inputs.file("0099").unwrap();
        let backing = peer.content(&db).as_ptr();
        let update = inputs.sync_effective(
            &mut db,
            rows(99)
                .chain([("0099".to_owned(), Arc::from("{}"), false)])
                .chain([("0050".to_owned(), Arc::from("{\"x\":1}"), true)])
                .chain([("new".to_owned(), Arc::from("{}"), false)]),
        );
        assert!(update.content && update.membership);
        assert_eq!(inputs.len(), 101);
        assert_eq!(inputs.file("0099"), Some(peer));
        assert_eq!(peer.content(&db).as_ptr(), backing);
        assert!(*inputs.file("0050").unwrap().overlay(&db));

        let shrink = inputs.sync_effective(&mut db, rows(1));
        assert!(shrink.membership);
        assert_eq!(inputs.member_files(), vec![inputs.file("0000").unwrap()]);
        // Released outputs are emptied and reused instead of retained.
        assert_eq!(inputs.retained("0099"), None);
        assert_eq!(inputs.len(), 1);
        assert_eq!(peer.content(&db).as_ref(), "");
        inputs.sync_effective(
            &mut db,
            rows(1).chain([("later".to_owned(), Arc::from("[]"), false)]),
        );
        let later = inputs.file("later").unwrap();
        // The 100 released inputs, less the one `later` took.
        assert_eq!(inputs.free.len(), 99);
        assert_eq!(later.path(&db), "later");
        assert_eq!(later.content(&db).as_ref(), "[]");
    }

    #[test]
    fn retained_inputs_join_membership_without_a_new_identity() {
        let mut db = Db::default();
        let mut inputs = SourceInputs::new();
        let script = inputs.retain(&mut db, "lib.ts", "export {}");
        assert!(inputs.file("lib.ts").is_none());
        assert!(
            inputs
                .set_disk(&mut db, "lib.ts", text("export {}"))
                .membership
        );
        assert_eq!(inputs.file("lib.ts"), Some(script));
    }

    #[test]
    fn generated_inputs_grow_with_the_files_generated_at_once() {
        let mut db = Db::default();
        let mut inputs = GeneratedInputs::default();
        let first = inputs.source(&mut db, "BP/a.json", "{}");
        assert_eq!(inputs.source(&mut db, "BP/a.json", "{}"), first);
        for round in 0..10 {
            let path = format!("BP/gen-{round}.json");
            let file = inputs.source(&mut db, &path, "{\"v\":1}");
            inputs.release(&mut db, |live| live == path);
            // The first round frees `BP/a.json`'s input; later rounds reuse it.
            assert_eq!((inputs.live.len(), inputs.free.len()), (1, 1), "{round}");
            assert_eq!(file.path(&db), &path);
        }
        let reused = inputs.source(&mut db, "BP/b.json", "[]");
        assert_eq!(reused.path(&db), "BP/b.json");
        assert_eq!(reused.content(&db).as_ref(), "[]");
        assert_eq!((inputs.live.len(), inputs.free.len()), (2, 0));
    }

    #[salsa::tracked]
    fn text_len(db: &dyn salsa::Database, file: SourceFile) -> usize {
        file.content(db).len()
    }

    /// Reads `text_len`, so a deep check also validates that memo.
    #[salsa::tracked]
    fn text_len_twice(db: &dyn salsa::Database, file: SourceFile) -> usize {
        2 * *text_len(db, file)
    }

    #[test]
    fn typing_leaves_other_files_shallowly_valid() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let checks = Arc::new(AtomicUsize::new(0));
        let observed = Arc::clone(&checks);
        let mut db = Database::with_events(Box::new(move |event| {
            if matches!(
                event.kind,
                salsa::EventKind::DidValidateMemoizedValue { .. }
                    | salsa::EventKind::WillExecute { .. }
            ) {
                observed.fetch_add(1, Ordering::Relaxed);
            }
        }));
        let mut inputs = SourceInputs::new();
        inputs.set_disk(&mut db, "BP/a.json", text("a"));
        inputs.set_disk(&mut db, "BP/b.json", text("b"));
        let other = inputs.file("BP/b.json").unwrap();
        let read = |db: &Database| {
            checks.store(0, Ordering::Relaxed);
            assert_eq!(*text_len_twice(db, other), 2);
            checks.load(Ordering::Relaxed)
        };
        read(&db);
        // The first keystroke moves the file from saved to editor text; the
        // ones after it change editor text only.
        inputs.set_overlay(&mut db, "BP/a.json", text("draft"));
        read(&db);
        for draft in ["draft 2", "draft 3"] {
            inputs.set_overlay(&mut db, "BP/a.json", text(draft));
            assert_eq!(read(&db), 1, "only the memo read is checked");
        }
        // Saved text changing elsewhere still re-checks every file.
        inputs.set_overlay(&mut db, "BP/a.json", None);
        inputs.set_disk(&mut db, "BP/a.json", text("saved"));
        assert_eq!(read(&db), 2, "its dependency is checked too");
    }
}
