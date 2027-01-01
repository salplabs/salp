//! Source identity shared by the build, index and language engines.
//!
//! [`SourceFile`] is the one handle per resource identity in a [`Database`].
//! [`SourceInputs`] owns those identities for one host: the saved (disk) and
//! overlay lanes of every path, resolved into the input's effective text
//! through one update path; [`GeneratedInputs`] owns those of generated
//! text. [`json_parse`] is the one parse of an open JSON file, which the
//! editor and the index share. Builds share the texts, not the parses. The
//! crate has no Bedrock, build, filesystem, or transport dependency, so any
//! engine database can compose it.

mod artifacts;
mod database;
mod json;
mod path;
mod sparse;

pub use artifacts::{
    ArtifactStore, EffectiveOutput, EffectiveOutputs, ExpectedOutputs, OutputList,
    OutputProvenance, OutputState, SourceChanges,
};
pub use database::{set_parse_base, Database, SourceFile};
pub use json::{json_parse, json_read, last_valid_json, JsonParse, ParseBase};

use std::collections::BTreeMap;
use std::sync::Arc;

use path::SourcePath;
use salp_revision::Revision;
use sparse::Sparse;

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

/// Which lanes of a path have text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Held {
    Neither,
    Disk,
    Overlay,
    Both,
}

/// A path has one text unless an editor covers its saved one, so that is all
/// an entry holds. The covered text is in [`SourceInputs::covered`].
#[derive(Debug)]
struct Entry {
    file: SourceFile,
    held: Held,
    /// The effective text, published into `file`: the overlay, else the disk
    /// text. Empty when neither lane has any.
    text: Revision,
}

/// The saved text of the files whose overlay hides it.
type Covered = Sparse<SourceFile, Revision>;

impl Entry {
    fn member(&self) -> bool {
        self.held != Held::Neither
    }

    fn effective(&self) -> Option<&Revision> {
        self.member().then_some(&self.text)
    }

    fn disk<'a>(&'a self, covered: &'a Covered) -> Option<&'a Revision> {
        match self.held {
            Held::Disk => Some(&self.text),
            Held::Both => covered.get(self.file)?.as_ref(),
            Held::Neither | Held::Overlay => None,
        }
    }

    fn overlay(&self) -> Option<&Revision> {
        matches!(self.held, Held::Overlay | Held::Both).then_some(&self.text)
    }

    /// Hold these lanes and return the effective text.
    fn set(
        &mut self,
        covered: &mut Covered,
        disk: Option<Revision>,
        overlay: Option<Revision>,
    ) -> Option<&Revision> {
        let (held, text, hidden) = match (disk, overlay) {
            (None, None) => (Held::Neither, Revision::default(), None),
            (Some(disk), None) => (Held::Disk, disk, None),
            (None, Some(overlay)) => (Held::Overlay, overlay, None),
            (disk, Some(overlay)) => (Held::Both, overlay, disk),
        };
        self.held = held;
        self.text = text;
        covered.set(self.file, hidden);
        self.effective()
    }
}

/// The inputs of one file in a complete snapshot.
#[derive(Default)]
pub struct SourceLanes {
    pub disk: Option<Revision>,
    pub overlay: Option<Revision>,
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
/// actual change, so equal updates never start a generation.
#[derive(Debug, Default)]
pub struct SourceInputs {
    entries: BTreeMap<SourcePath, Entry>,
    covered: Covered,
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
            .filter(|entry| entry.member())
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
            .map(SourcePath::as_str)
            .find(|held| held.eq_ignore_ascii_case(path))
    }

    pub fn contains(&self, path: &str) -> bool {
        self.file(path).is_some()
    }

    /// Effective text: the overlay, else the disk text.
    pub fn effective(&self, path: &str) -> Option<&Revision> {
        self.entries.get(path)?.effective()
    }

    pub fn disk(&self, path: &str) -> Option<&Revision> {
        self.entries.get(path)?.disk(&self.covered)
    }

    pub fn overlay(&self, path: &str) -> Option<&Revision> {
        self.entries.get(path)?.overlay()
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
            .filter(|(_, entry)| entry.member())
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
            .take_while(|(path, _)| path.as_str().starts_with(&prefix))
            .filter(|(_, entry)| entry.member())
            .map(|(path, _)| path.as_str().to_owned())
            .collect()
    }

    /// Set the saved text of `path`; `None` removes it from disk.
    pub fn set_disk(
        &mut self,
        db: &mut Database,
        path: &str,
        text: Option<Revision>,
    ) -> SourceUpdate {
        self.update(db, path, |disk, _| *disk = text)
    }

    /// Set the saved bytes of member `path`; equal bytes start no generation.
    /// A path that is not a member keeps none.
    pub fn set_bytes(
        &mut self,
        db: &mut Database,
        path: &str,
        bytes: Option<Arc<[u8]>>,
    ) -> SourceUpdate {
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
    pub fn set_lanes(
        &mut self,
        db: &mut Database,
        path: &str,
        disk: Option<Revision>,
        overlay: Option<Revision>,
    ) -> SourceUpdate {
        if disk.is_none() && overlay.is_none() {
            return self.remove(db, path);
        }
        self.update(db, path, |lane_disk, lane_overlay| {
            *lane_disk = disk;
            *lane_overlay = overlay;
        })
    }

    /// Every path with text in either lane, as `(path, disk, overlay)`, in
    /// path order.
    pub fn lanes(&self) -> impl Iterator<Item = (&str, Option<&Revision>, Option<&Revision>)> + '_ {
        self.entries
            .iter()
            .filter(|(_, entry)| entry.member())
            .map(|(path, entry)| (path.as_str(), entry.disk(&self.covered), entry.overlay()))
    }

    /// Set or clear the editor overlay of `path`.
    pub fn set_overlay(
        &mut self,
        db: &mut Database,
        path: &str,
        text: Option<Revision>,
    ) -> SourceUpdate {
        self.update(db, path, |_, overlay| *overlay = text)
    }

    /// Closing the last editor of an unsaved file ends its lifetime. Unlike
    /// removal by a watcher, no reader needs the previous bytes in its slot.
    pub fn close_editor(&mut self, db: &mut Database, path: &str) -> SourceUpdate {
        let update = self.set_overlay(db, path, None);
        if update.membership {
            let file = self.retained(path).expect("retained editor input");
            file.set_revision(db, Revision::default());
        }
        update
    }

    /// [`Self::set_overlay`] for an editor change, with the parse of the
    /// text it replaces so the new revision's parse can splice the change. If
    /// nobody parsed that text, the parse before it still serves.
    pub fn set_revision_after(
        &mut self,
        db: &mut Database,
        path: &str,
        text: Revision,
        base: Option<ParseBase>,
    ) -> SourceUpdate {
        let open = self.overlay(path).and_then(|_| self.retained(path));
        let older = open.and_then(|file| file.parse_base(db).clone());
        let update = self.update(db, path, |_, overlay| *overlay = Some(text));
        if update.content {
            if let Some(file) = self.retained(path) {
                let base = match base {
                    Some(base) => Some(base.after(older.as_ref())),
                    None => older,
                };
                set_parse_base(db, file, base);
            }
        }
        update
    }

    /// Drop both lanes of `path`; its input stays retained for reuse.
    pub fn remove(&mut self, db: &mut Database, path: &str) -> SourceUpdate {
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
    /// identity, and a database never drops a file, so an absent member's input
    /// is emptied and taken by the next new path instead of being retained:
    /// the inputs stay bounded by the outputs published per pass (about twice
    /// that when every path changes). Emptying frees the text and its
    /// parse.
    pub fn sync_effective(
        &mut self,
        db: &mut Database,
        rows: impl IntoIterator<Item = (String, Revision, bool)>,
    ) -> SourceUpdate {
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
            if entry.member() {
                return true;
            }
            entry.file.set_revision(db, Revision::default());
            free.push(entry.file);
            false
        });
        update
    }

    /// Install unique, path-ordered snapshot rows. Absent paths lose both
    /// lanes but retain their identity. Binary data follows the same merge.
    pub fn sync_lanes(
        &mut self,
        db: &mut Database,
        rows: impl IntoIterator<Item = (String, SourceLanes)>,
    ) -> SourceUpdate {
        self.merge(db, rows, true, |_, row| row.unwrap_or_default())
    }

    fn merge<R>(
        &mut self,
        db: &mut Database,
        rows: impl IntoIterator<Item = (String, R)>,
        sync_bytes: bool,
        resolve: impl Fn(Option<&Revision>, Option<R>) -> SourceLanes,
    ) -> SourceUpdate {
        let mut update = SourceUpdate::default();
        let mut rows = rows.into_iter().peekable();
        let mut added = Vec::new();
        for (path, entry) in &mut self.entries {
            while let Some(row) = rows.next_if(|row| row.0.as_str() < path.as_str()) {
                added.push(row);
            }
            let row = rows.next_if(|row| row.0 == path.as_str());
            let lanes = resolve(entry.disk(&self.covered), row.map(|(_, row)| row));
            update.merge(apply(
                db,
                &mut self.members,
                &mut self.covered,
                entry,
                lanes.disk,
                lanes.overlay,
            ));
            if sync_bytes && entry.member() {
                update.content |= write_bytes(db, entry.file, lanes.bytes);
            }
        }
        // Cold installation can bulk-load the ordered map, consuming each
        // path once without looking it up in a tree that starts empty.
        let new = added.into_iter().chain(rows).filter_map(|(path, row)| {
            let lanes = resolve(None, Some(row));
            let path = SourcePath::from(path);
            let entry = Self::new_entry(db, &mut self.free, &mut self.covered, &path, lanes)?;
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

    fn update(
        &mut self,
        db: &mut Database,
        path: &str,
        change: impl FnOnce(&mut Option<Revision>, &mut Option<Revision>),
    ) -> SourceUpdate {
        if let Some(entry) = self.entries.get_mut(path) {
            let mut disk = entry.disk(&self.covered).cloned();
            let mut overlay = entry.overlay().cloned();
            change(&mut disk, &mut overlay);
            let (members, covered) = (&mut self.members, &mut self.covered);
            return apply(db, members, covered, entry, disk, overlay);
        }
        let (mut disk, mut overlay) = (None, None);
        change(&mut disk, &mut overlay);
        let path = SourcePath::from(path.to_owned());
        let Some(entry) = Self::new_entry(
            db,
            &mut self.free,
            &mut self.covered,
            &path,
            SourceLanes {
                disk,
                overlay,
                bytes: None,
            },
        ) else {
            return SourceUpdate::default();
        };
        self.entries.insert(path, entry);
        self.members += 1;
        SourceUpdate {
            membership: true,
            ..SourceUpdate::default()
        }
    }

    fn new_entry(
        db: &mut Database,
        free: &mut Vec<SourceFile>,
        covered: &mut Covered,
        path: &SourcePath,
        lanes: SourceLanes,
    ) -> Option<Entry> {
        let SourceLanes {
            disk,
            overlay,
            bytes,
        } = lanes;
        let text = overlay.as_ref().or(disk.as_ref())?;
        let file = match free.pop() {
            Some(file) => {
                reuse(db, file, path, text.clone());
                file.set_overlay(db, unsaved(&disk, &overlay));
                write_bytes(db, file, bytes);
                file
            }
            None => {
                let unsaved = unsaved(&disk, &overlay);
                let file = SourceFile::with_path(db, path.clone(), text.clone(), unsaved);
                file.set_bytes(db, bytes);
                file
            }
        };
        let mut entry = Entry {
            file,
            held: Held::Neither,
            text: Revision::default(),
        };
        entry.set(covered, disk, overlay);
        Some(entry)
    }
}

/// One input per path a hook currently generates, kept across builds so an
/// unchanged file keeps its identity and loaded result. A database never
/// drops a file, so one released by a path no hook emits any more is emptied and
/// taken by the next new path. Emptying frees the text and its parse.
/// Release runs after a pass, so a set that
/// renames every file each pass holds about twice its size.
#[derive(Default)]
pub struct GeneratedInputs {
    live: std::collections::HashMap<SourcePath, SourceFile>,
    free: Vec<SourceFile>,
}

impl GeneratedInputs {
    /// The input holding `text` at `path`; the same text again keeps its
    /// identity and starts no generation.
    pub fn source(&mut self, db: &mut Database, path: &str, text: &str) -> SourceFile {
        if let Some(&file) = self.live.get(path) {
            if !file.revision(db).equals(text) {
                file.set_revision(db, text.into());
            }
            return file;
        }
        let path = SourcePath::from(path.to_owned());
        let file = match self.free.pop() {
            Some(file) => {
                reuse(db, file, &path, text.into());
                file
            }
            None => SourceFile::with_path(db, path.clone(), text.into(), false),
        };
        self.live.insert(path, file);
        file
    }

    /// Free the inputs of paths `live` rejects for the next new paths.
    pub fn release(&mut self, db: &mut Database, live: impl Fn(&str) -> bool) {
        let free = &mut self.free;
        self.live.retain(|path, file| {
            if live(path.as_str()) {
                return true;
            }
            // Drop the text; the next path sets its own.
            file.set_revision(db, Revision::default());
            free.push(*file);
            false
        });
    }
}

/// Give a released input `path` and `text`, setting only what changed.
fn reuse(db: &mut Database, file: SourceFile, path: &SourcePath, text: Revision) {
    if file.path(db) != path.as_string() {
        file.replace_path(db, path.clone());
    }
    if *file.revision(db) != text {
        file.set_revision(db, text);
    }
    write_bytes(db, file, None);
}

/// Set an input's bytes only when they differ (pointer first, then bytes).
fn write_bytes(db: &mut Database, file: SourceFile, bytes: Option<Arc<[u8]>>) -> bool {
    let same = match (file.bytes(db), &bytes) {
        (None, None) => true,
        (Some(held), Some(next)) => Arc::ptr_eq(held, next) || held == next,
        _ => false,
    };
    if !same {
        file.set_bytes(db, bytes);
    }
    !same
}

/// An overlay equal to the saved text is not unsaved, so opening a document
/// on its saved text writes nothing.
fn unsaved(disk: &Option<Revision>, overlay: &Option<Revision>) -> bool {
    match (overlay, disk) {
        (Some(overlay), Some(disk)) => overlay != disk,
        (overlay, _) => overlay.is_some(),
    }
}

/// The one place lanes resolve into the input. Equal text keeps the existing
/// allocation (pointer first, then bytes), so neither a setter nor a copy runs.
fn apply(
    db: &mut Database,
    members: &mut usize,
    covered: &mut Covered,
    entry: &mut Entry,
    mut disk: Option<Revision>,
    mut overlay: Option<Revision>,
) -> SourceUpdate {
    let file = entry.file;
    let current = file.revision(db);
    for text in [&mut disk, &mut overlay].into_iter().flatten() {
        if !text.same(current) && text == current {
            *text = current.clone();
        }
    }
    let unsaved = unsaved(&disk, &overlay);
    let was_member = entry.member();
    let closing = entry.overlay().is_some() && overlay.is_none();
    let mut update = SourceUpdate::default();
    let Some(text) = entry.set(covered, disk, overlay) else {
        if was_member {
            *members -= 1;
            update.membership = true;
        }
        // A removed file's bytes must not reappear when its path returns, and
        // nothing reads its parse meanwhile.
        write_bytes(db, file, None);
        file.release_parse(db);
        set_parse_base(db, file, None);
        return update;
    };
    if !was_member {
        *members += 1;
        update.membership = true;
    }
    if !text.same(current) {
        file.set_revision(db, text.clone());
        update.content = true;
    } else if closing && last_valid_json(db, file).is_some() {
        // Broken text was saved: its names are what it says from now on.
        file.read_afresh(db);
        update.content = true;
    } else if closing {
        set_parse_base(db, file, None);
    }
    if closing {
        file.release_parse(db);
    }
    if *file.overlay(db) != unsaved {
        file.set_overlay(db, unsaved);
        update.unsaved = true;
    }
    update
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(value: &str) -> Option<Revision> {
        Some(value.into())
    }

    #[test]
    fn closing_a_saved_file_releases_its_parse_but_not_the_snapshots() {
        let mut db = Database::new();
        let mut inputs = SourceInputs::new();
        inputs.set_lanes(&mut db, "a.json", text("[]"), text("[]"));
        let file = inputs.file("a.json").unwrap();
        let parse = Arc::downgrade(json_parse(&db, file).document());
        let snapshot = db.clone();
        let generation = db.generation();
        assert!(!inputs.close_editor(&mut db, "a.json").changed());
        assert_eq!(db.generation(), generation);
        assert!(parse.upgrade().is_some());
        drop(snapshot);
        assert!(parse.upgrade().is_none());
    }

    #[test]
    fn the_last_valid_version_stays_while_an_editor_has_the_file_broken() {
        let mut db = Database::new();
        let mut inputs = SourceInputs::new();
        let path = "a.json";
        inputs.set_disk(&mut db, path, text("[1]"));
        let file = inputs.file(path).unwrap();
        // `parsed` is whether anyone parsed the text that is replaced.
        let edit = |db: &mut Database, inputs: &mut SourceInputs, next: &str, parsed: bool| {
            let base = parsed.then(|| {
                let parse = json_parse(db, file);
                ParseBase::json(parse.document().clone(), Some(parse.tokens().clone()))
            });
            inputs.set_revision_after(db, path, next.into(), base);
        };
        let kept = |db: &Database| last_valid_json(db, file).map(|json| json.source().to_owned());
        // Opening broken text that was not saved is no edit.
        inputs.set_overlay(&mut db, path, text("[1"));
        assert_eq!(kept(&db), None);
        edit(&mut db, &mut inputs, "[1,", true);
        assert_eq!(kept(&db), None);
        edit(&mut db, &mut inputs, "[2]", true);
        assert_eq!(kept(&db), None);
        for (broken, parsed) in [("[2", true), ("[", true), ("[3", false), ("", true)] {
            edit(&mut db, &mut inputs, broken, parsed);
            assert_eq!(kept(&db).as_deref(), Some("[2]"), "{broken}");
        }
        // Saving does not end the edit; closing does, and is a change.
        inputs.set_disk(&mut db, path, text(""));
        assert_eq!(kept(&db).as_deref(), Some("[2]"));
        let generation = db.generation();
        assert!(inputs.close_editor(&mut db, path).content);
        assert_eq!(kept(&db), None);
        assert!(db.generation() > generation);

        edit(&mut db, &mut inputs, "[4]", true);
        edit(&mut db, &mut inputs, "[4", true);
        assert_eq!(kept(&db).as_deref(), Some("[4]"));
        // Without the editor the text is the saved one.
        inputs.set_overlay(&mut db, path, None);
        assert_eq!(kept(&db), None);
        inputs.set_disk(&mut db, path, text("[5"));
        assert_eq!(kept(&db), None);
    }

    /// Every closed file of a project pays for one of each.
    #[test]
    #[cfg(target_pointer_width = "64")]
    fn a_closed_file_holds_one_text_and_shares_its_path() {
        assert_eq!(size_of::<Entry>(), 24);
        assert_eq!(size_of::<(SourcePath, Entry)>(), 32);
        let mut db = Database::new();
        let mut inputs = SourceInputs::new();
        inputs.set_disk(&mut db, "a", text("{}"));
        let rows = ["b", "c"].map(|path| (path.to_owned(), Revision::from("{}"), false));
        inputs.sync_effective(&mut db, rows);
        // `d` takes the input `a` released.
        inputs.sync_effective(&mut db, [("d".to_owned(), "[]".into(), false)]);
        let mut generated = GeneratedInputs::default();
        let file = generated.source(&mut db, "g", "{}");
        assert_eq!(generated.live["g"], file);
        let generated = generated.live.keys().map(SourcePath::as_str);
        for path in inputs.members().map(|(path, _)| path).chain(generated) {
            let file = inputs.file(path).unwrap_or(file);
            assert_eq!(file.path(&db).as_ptr(), path.as_ptr());
        }
        assert!(inputs.covered.is_empty());
    }

    /// The compact entries against plain lanes, with snapshots held.
    #[test]
    fn random_lane_changes_match_plain_lanes_and_keep_snapshots() {
        type Plain = BTreeMap<String, (Option<Revision>, Option<Revision>)>;
        let mut db = Database::new();
        let mut inputs = SourceInputs::new();
        let mut plain = Plain::new();
        let mut files = BTreeMap::new();
        let mut held = std::collections::VecDeque::new();
        let mut seed = 0x9e37_79b9_7f4a_7c15_u64;
        let mut next = |end: u64| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed % end
        };
        for step in 0..6000 {
            let path = format!("BP/{}", next(150));
            let value = (next(4) != 0).then(|| Revision::from(format!("{}", next(3))));
            let lanes = plain.entry(path.clone()).or_default();
            let before = lanes.clone();
            let update = match next(5) {
                0 | 1 => {
                    lanes.0 = value.clone();
                    inputs.set_disk(&mut db, &path, value)
                }
                2 | 3 => {
                    lanes.1 = value.clone();
                    inputs.set_overlay(&mut db, &path, value)
                }
                _ => {
                    let disk = (next(2) == 0).then(|| Revision::from("0"));
                    *lanes = (disk.clone(), value.clone());
                    inputs.set_lanes(&mut db, &path, disk, value)
                }
            };
            let member = |lanes: &(Option<Revision>, Option<Revision>)| {
                lanes.0.is_some() || lanes.1.is_some()
            };
            assert_eq!(update.membership, member(&before) != member(lanes));
            if member(lanes) {
                let file = inputs.file(&path).unwrap();
                // A path keeps its input through removal and return.
                assert_eq!(*files.entry(path.clone()).or_insert(file), file);
            }
            if step % 100 != 0 {
                continue;
            }
            let live = plain
                .iter()
                .filter(|(_, lanes)| member(lanes))
                .map(|(path, (disk, overlay))| (path.as_str(), disk.as_ref(), overlay.as_ref()));
            assert!(inputs.lanes().eq(live));
            assert_eq!(inputs.len(), inputs.members().count());
            for (path, (disk, overlay)) in &plain {
                assert_eq!(inputs.disk(path), disk.as_ref());
                assert_eq!(inputs.overlay(path), overlay.as_ref());
                let effective = overlay.as_ref().or(disk.as_ref());
                assert_eq!(inputs.effective(path), effective);
                assert_eq!(inputs.contains(path), effective.is_some());
                if let Some(file) = inputs.file(path) {
                    assert_eq!(Some(file.revision(&db)), effective);
                    assert_eq!(*file.overlay(&db), unsaved(disk, overlay));
                    assert_eq!(file.path(&db), path);
                }
            }
            let texts = inputs
                .members()
                .map(|(_, file)| (file, file.revision(&db).clone(), *file.overlay(&db)))
                .collect::<Vec<_>>();
            held.push_back((db.clone(), texts));
            if held.len() > 3 {
                let (db, texts) = held.pop_front().unwrap();
                for (file, text, overlay) in texts {
                    assert!(file.revision(&db).same(&text));
                    assert_eq!(*file.overlay(&db), overlay);
                }
            }
        }
    }

    #[test]
    fn snapshot_reseed_updates_bytes_without_crossing_directory_boundaries() {
        let mut db = Database::new();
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
        let mut db = Database::new();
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
        let mut db = Database::new();
        let mut inputs = SourceInputs::new();
        let added = inputs.set_disk(&mut db, "BP/a.json", text("disk"));
        assert!(added.membership);
        let file = inputs.file("BP/a.json").unwrap();
        let disk = file.revision(&db).clone();

        assert!(
            inputs
                .set_overlay(&mut db, "BP/a.json", text("draft"))
                .content
        );
        assert_eq!(inputs.file("BP/a.json"), Some(file));
        assert_eq!(file.revision(&db).as_ref(), "draft");
        assert!(*file.overlay(&db));

        // Saving the draft moves the disk lane and clears only the flag.
        let saved = file.revision(&db).clone();
        let update = inputs.set_disk(&mut db, "BP/a.json", Some(saved));
        assert!(!update.changed() && update.unsaved);
        assert!(!*file.overlay(&db));

        // Closing without saving reverts to the disk allocation.
        inputs.set_disk(&mut db, "BP/a.json", Some(disk));
        assert!(*file.overlay(&db));
        let reverted = inputs.set_overlay(&mut db, "BP/a.json", None);
        assert!(reverted.content && !reverted.membership);
        assert_eq!(file.revision(&db).as_ref(), "disk");
        assert!(!*file.overlay(&db));
    }

    #[test]
    fn equal_text_keeps_the_existing_allocation_without_a_setter() {
        let mut db = Database::new();
        let mut inputs = SourceInputs::new();
        inputs.set_disk(&mut db, "a", text("{}"));
        let file = inputs.file("a").unwrap();
        let backing = file.revision(&db).as_ptr();
        let generation = db.generation();
        assert!(!inputs.set_disk(&mut db, "a", text("{}")).changed());
        assert_eq!(db.generation(), generation);
        assert_eq!(inputs.disk("a").unwrap().as_ptr(), backing);
        assert_eq!(file.revision(&db).as_ptr(), backing);
    }

    #[test]
    fn closing_an_unsaved_file_releases_its_backing() {
        let mut db = Database::new();
        let mut inputs = SourceInputs::new();
        let source: Arc<str> = "a".repeat(8192).into();
        let held = Arc::downgrade(&source);
        inputs.set_overlay(&mut db, "new", Some(source.into()));
        let file = inputs.file("new").unwrap();
        inputs.close_editor(&mut db, "new");
        assert!(held.upgrade().is_none());
        assert_eq!(inputs.retained("new"), Some(file));
    }

    #[test]
    fn removal_retains_identity_for_readers_and_readdition() {
        let mut db = Database::new();
        let mut inputs = SourceInputs::new();
        inputs.set_disk(&mut db, "a", text("one"));
        inputs.set_overlay(&mut db, "a", text("draft"));
        let file = inputs.file("a").unwrap();
        let removed = inputs.remove(&mut db, "a");
        assert!(removed.membership);
        assert!(inputs.file("a").is_none());
        assert!(inputs.is_empty());
        assert_eq!(inputs.retained("a"), Some(file));
        assert_eq!(file.revision(&db).as_ref(), "draft");

        let readded = inputs.set_disk(&mut db, "a", text("two"));
        assert!(readded.membership && readded.content);
        assert_eq!(inputs.file("a"), Some(file));
        assert_eq!(file.revision(&db).as_ref(), "two");
        assert!(!*file.overlay(&db));
        assert_eq!(inputs.len(), 1);
    }

    #[test]
    fn sync_merges_in_one_walk_and_keeps_untouched_identities() {
        let mut db = Database::new();
        let mut inputs = SourceInputs::new();
        let rows = |n: usize| (0..n).map(|i| (format!("{i:04}"), Revision::from("{}"), false));
        inputs.sync_effective(&mut db, rows(100));
        let peer = inputs.file("0099").unwrap();
        let backing = peer.revision(&db).as_ptr();
        let update = inputs.sync_effective(
            &mut db,
            rows(99)
                .chain([("0099".to_owned(), Revision::from("{}"), false)])
                .chain([("0050".to_owned(), Revision::from("{\"x\":1}"), true)])
                .chain([("new".to_owned(), Revision::from("{}"), false)]),
        );
        assert!(update.content && update.membership);
        assert_eq!(inputs.len(), 101);
        assert_eq!(inputs.file("0099"), Some(peer));
        assert_eq!(peer.revision(&db).as_ptr(), backing);
        assert!(*inputs.file("0050").unwrap().overlay(&db));

        let shrink = inputs.sync_effective(&mut db, rows(1));
        assert!(shrink.membership);
        assert!(inputs
            .members()
            .eq([("0000", inputs.file("0000").unwrap())]));
        // Released outputs are emptied and reused instead of retained.
        assert_eq!(inputs.retained("0099"), None);
        assert_eq!(inputs.len(), 1);
        assert_eq!(peer.revision(&db).as_ref(), "");
        inputs.sync_effective(
            &mut db,
            rows(1).chain([("later".to_owned(), Revision::from("[]"), false)]),
        );
        let later = inputs.file("later").unwrap();
        // The 100 released inputs, less the one `later` took.
        assert_eq!(inputs.free.len(), 99);
        assert_eq!(later.path(&db), "later");
        assert_eq!(later.revision(&db).as_ref(), "[]");
    }

    #[test]
    fn generated_inputs_grow_with_the_files_generated_at_once() {
        let mut db = Database::new();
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
        assert_eq!(reused.revision(&db).as_ref(), "[]");
        assert_eq!((inputs.live.len(), inputs.free.len()), (2, 0));
    }

    #[test]
    fn typing_changes_only_the_edited_file() {
        let mut db = Database::new();
        let mut inputs = SourceInputs::new();
        inputs.set_disk(&mut db, "BP/a.json", text("a"));
        inputs.set_disk(&mut db, "BP/b.json", text("b"));
        let edited = inputs.file("BP/a.json").unwrap();
        let other = inputs.file("BP/b.json").unwrap();
        let before = other.generation(&db);
        for draft in ["draft", "draft 2"] {
            let seen = db.generation();
            inputs.set_overlay(&mut db, "BP/a.json", text(draft));
            assert!(db.changed_since(seen).eq([edited]));
            assert_eq!(edited.generation(&db), db.generation());
        }
        assert_eq!(other.generation(&db), before);
    }

    #[test]
    fn removing_a_file_releases_its_parse() {
        let mut db = Database::new();
        let mut inputs = SourceInputs::new();
        inputs.set_disk(&mut db, "a.json", text("{}"));
        let file = inputs.file("a.json").unwrap();
        let parse = Arc::downgrade(json_parse(&db, file).document());
        inputs.remove(&mut db, "a.json");
        assert!(parse.upgrade().is_none());
        assert_eq!(file.revision(&db).as_ref(), "{}");
    }
}
