//! The source storage every engine runs on.
//!
//! Files sit in pages of [`PAGE`] slots addressed by a dense [`SourceFile`]
//! handle. Cloning a [`Database`] copies one pointer. A writer copies the page
//! list and the page it edits only while a snapshot still shares them, so it
//! never waits for a reader and a reader never sees a later edit.
//!
//! A handle is valid in the database that created it and in snapshots taken
//! afterwards. A clone may be edited too: it becomes a branch of its own.
//! Generations come from one process-wide counter, so branches never stamp two
//! different values alike and equal generations always mean equal sources.

use std::num::NonZeroU32;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock, Weak};

use crate::{ArtifactStore, JsonParse, ParseBase, Revision};

/// Files per page. An edit under a live snapshot copies one page and one
/// pointer per page, so this balances the two for projects of a few thousand
/// files.
const PAGE: usize = 64;

/// The last generation given to any database.
static GENERATION: AtomicU64 = AtomicU64::new(0);

fn next_generation() -> u64 {
    // One atomic's own order is enough: stamps are unique, and a database
    // always draws a later one than those it already holds.
    GENERATION.fetch_add(1, Ordering::Relaxed) + 1
}

/// Where page copies holding one source revision find its parse: the first to
/// need it parses, the others wait for that and take it. Weak, so the parse
/// lives exactly as long as a slot that read it.
type Shared = OnceLock<Weak<JsonParse>>;

#[derive(Clone, Default)]
pub struct Database {
    state: Arc<State>,
}

#[derive(Clone, Default)]
struct State {
    pages: Vec<PageEntry>,
    generation: u64,
    path_generation: u64,
    artifacts: Option<Arc<ArtifactStore>>,
    editor_tokens: bool,
}

/// The latest generation of a page's files sits beside its pointer, so finding
/// changed files does not load the pages without any.
#[derive(Clone, Default)]
struct PageEntry {
    generation: u64,
    page: Arc<Page>,
}

/// Paths rarely change, so an edit shares them instead of copying strings.
#[derive(Default)]
struct Page {
    paths: Arc<Vec<String>>,
    slots: Vec<Slot>,
    /// [`Shared`] parses of the slots without their own, for this page and the
    /// copies made of it. One allocation, made by the first copy or parse.
    shared: OnceLock<Arc<[Shared; PAGE]>>,
}

#[derive(Clone)]
struct Slot {
    revision: Revision,
    generation: u64,
    parse: OnceLock<Arc<JsonParse>>,
    /// Set when the page's table may answer for another branch's text.
    shared: Option<Arc<Shared>>,
    parse_base: Option<ParseBase>,
    bytes: Option<Arc<[u8]>>,
    overlay: bool,
}

impl Clone for Page {
    /// Both copies hold the same revisions, so they must share a parse even
    /// when neither has asked for it yet or one is still making it.
    fn clone(&self) -> Self {
        let unparsed = |slot: &Slot| slot.shared.is_none() && slot.parse.get().is_none();
        if self.slots.iter().any(unparsed) {
            self.shared();
        }
        Self {
            paths: Arc::clone(&self.paths),
            slots: self.slots.clone(),
            shared: self.shared.clone(),
        }
    }
}

impl Page {
    fn shared(&self) -> &[Shared; PAGE] {
        self.shared
            .get_or_init(|| Arc::new(std::array::from_fn(|_| Shared::new())))
    }

    fn parse(&self, index: usize, parse: impl Fn() -> JsonParse) -> &JsonParse {
        let slot = &self.slots[index];
        slot.parse.get_or_init(|| {
            let shared = match &slot.shared {
                Some(own) => own,
                None => &self.shared()[index],
            };
            let mut made = None;
            let found = shared.get_or_init(|| {
                let parse = Arc::new(parse());
                let found = Arc::downgrade(&parse);
                made = Some(parse);
                found
            });
            // Every holder may have released it since.
            made.or_else(|| found.upgrade())
                .unwrap_or_else(|| Arc::new(parse()))
        })
    }

    /// Drop the slot's parse and stop sharing with copies of this page.
    fn forget_parse(&mut self, index: usize) {
        let slot = &mut self.slots[index];
        slot.parse = OnceLock::new();
        let shared = match &mut slot.shared {
            Some(own) => Arc::get_mut(own),
            None => match self.shared.get_mut() {
                Some(table) => Arc::get_mut(table).map(|table| &mut table[index]),
                None => return,
            },
        };
        match shared {
            Some(shared) => *shared = Shared::new(),
            None => slot.shared = Some(Arc::default()),
        }
    }
}

impl std::fmt::Debug for Database {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Database")
            .field("files", &self.len())
            .field("generation", &self.state.generation)
            .finish_non_exhaustive()
    }
}

impl Database {
    pub fn new() -> Self {
        Self::default()
    }

    /// Record the editor token stream with each JSON parse, for databases
    /// whose views read tokens (language and index).
    pub fn with_editor_tokens(mut self) -> Self {
        if !self.state.editor_tokens {
            let state = Arc::make_mut(&mut self.state);
            state.editor_tokens = true;
            // Parses made without tokens do not answer for this database.
            for entry in &mut state.pages {
                let page = Arc::make_mut(&mut entry.page);
                page.shared = OnceLock::new();
                for slot in &mut page.slots {
                    slot.parse = OnceLock::new();
                    slot.shared = None;
                }
            }
        }
        self
    }

    pub(crate) fn editor_tokens(&self) -> bool {
        self.state.editor_tokens
    }

    /// Advances whenever a file is added or its path, text, bytes or unsaved
    /// flag changes. Parse bases and released parses change no answer, so they
    /// leave it alone. Steps are not contiguous. Two databases of equal
    /// generation hold equal sources, even after they branched.
    pub fn generation(&self) -> u64 {
        self.state.generation
    }

    /// Stamp of the last rename. With an unchanged list of handles, this
    /// tells path-based indexes whether any names could have changed.
    pub fn path_generation(&self) -> u64 {
        self.state.path_generation
    }

    /// The files added or changed after `generation`, in handle order. `0`
    /// yields every file.
    ///
    /// `generation` must be one this database had, itself or before it was
    /// cloned: keep it with the state derived from it, and clone both
    /// together. State from another branch can only be checked per file, with
    /// [`SourceFile::generation`], which no two values share.
    pub fn changed_since(&self, generation: u64) -> impl Iterator<Item = SourceFile> + '_ {
        let pages = if generation < self.state.generation {
            self.state.pages.as_slice()
        } else {
            &[]
        };
        pages
            .iter()
            .enumerate()
            .filter(move |(_, entry)| entry.generation > generation)
            .flat_map(move |(page, entry)| {
                let slots = entry.page.slots.iter().enumerate();
                slots
                    .filter(move |(_, slot)| slot.generation > generation)
                    .map(move |(slot, _)| SourceFile::at(page * PAGE + slot))
            })
    }

    /// The number of files; every handle's [`SourceFile::index`] is below it.
    pub fn len(&self) -> usize {
        self.state.pages.last().map_or(0, |last| {
            (self.state.pages.len() - 1) * PAGE + last.page.slots.len()
        })
    }

    pub fn is_empty(&self) -> bool {
        self.state.pages.is_empty()
    }

    /// The store shared with the other engines of this root.
    pub fn artifacts(&self) -> Option<&Arc<ArtifactStore>> {
        self.state.artifacts.as_ref()
    }

    pub fn set_artifacts(&mut self, store: Arc<ArtifactStore>) {
        if !self
            .artifacts()
            .is_some_and(|held| Arc::ptr_eq(held, &store))
        {
            Arc::make_mut(&mut self.state).artifacts = Some(store);
        }
    }

    fn page(&self, file: SourceFile) -> &Page {
        &self.state.pages[file.index() / PAGE].page
    }

    fn slot(&self, file: SourceFile) -> &Slot {
        &self.page(file).slots[file.index() % PAGE]
    }

    fn page_mut(&mut self, file: SourceFile) -> &mut Page {
        Arc::make_mut(&mut Arc::make_mut(&mut self.state).pages[file.index() / PAGE].page)
    }

    /// The page of `file`, whose slot is stamped with a new generation.
    fn change(&mut self, file: SourceFile) -> &mut Page {
        let state = Arc::make_mut(&mut self.state);
        state.generation = next_generation();
        let entry = &mut state.pages[file.index() / PAGE];
        entry.generation = state.generation;
        let page = Arc::make_mut(&mut entry.page);
        page.slots[file.index() % PAGE].generation = state.generation;
        page
    }
}

/// Effective text for a source path in one database: a dense handle whose
/// getters borrow from the database or snapshot they are given.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct SourceFile(NonZeroU32);

impl SourceFile {
    pub fn new(db: &mut Database, path: String, revision: Revision, overlay: bool) -> Self {
        let file = Self::at(db.len());
        let state = Arc::make_mut(&mut db.state);
        state.generation = next_generation();
        if file.index().is_multiple_of(PAGE) {
            state.pages.push(PageEntry::default());
        }
        let entry = &mut state.pages[file.index() / PAGE];
        entry.generation = state.generation;
        let page = Arc::make_mut(&mut entry.page);
        Arc::make_mut(&mut page.paths).push(path);
        // Another branch may have added a different file at this index.
        let shared = page.shared.get().map(|_| Arc::default());
        page.slots.push(Slot {
            revision,
            generation: state.generation,
            parse: OnceLock::new(),
            shared,
            parse_base: None,
            bytes: None,
            overlay,
        });
        file
    }

    fn at(index: usize) -> Self {
        let id = u32::try_from(index + 1).ok().and_then(NonZeroU32::new);
        Self(id.expect("source file handles fit in 32 bits"))
    }

    /// Position in creation order, for tables kept beside the database.
    pub fn index(self) -> usize {
        self.0.get() as usize - 1
    }

    /// The [`Database::generation`] of this file's last change.
    pub fn generation(self, db: &Database) -> u64 {
        db.slot(self).generation
    }

    pub fn path(self, db: &Database) -> &String {
        &db.page(self).paths[self.index() % PAGE]
    }

    pub fn revision(self, db: &Database) -> &Revision {
        &db.slot(self).revision
    }

    /// The text is unsaved: an overlay that differs from the saved text.
    pub fn overlay(self, db: &Database) -> &bool {
        &db.slot(self).overlay
    }

    /// The previous revision's parse, set by an editor writing a change, so
    /// [`crate::json_parse`] can splice the change instead of parsing in full.
    pub fn parse_base(self, db: &Database) -> &Option<ParseBase> {
        &db.slot(self).parse_base
    }

    /// Saved bytes of a binary file whose contents are indexed (a
    /// `.mcstructure`); `None` for text and for path-only assets. Binary
    /// files have no overlay: editors write them to disk.
    pub fn bytes(self, db: &Database) -> &Option<Arc<[u8]>> {
        &db.slot(self).bytes
    }

    /// Replace the text. Its parse and parse base belong to the old text and
    /// go with it; an editor sets the new base afterwards.
    pub fn set_revision(self, db: &mut Database, revision: Revision) {
        if self.revision(db).same(&revision) {
            return;
        }
        let page = db.change(self);
        let slot = &mut page.slots[self.index() % PAGE];
        slot.revision = revision;
        slot.parse_base = None;
        page.forget_parse(self.index() % PAGE);
    }

    pub fn set_path(self, db: &mut Database, path: String) {
        if *self.path(db) == path {
            return;
        }
        Arc::make_mut(&mut db.change(self).paths)[self.index() % PAGE] = path;
        let state = Arc::get_mut(&mut db.state).expect("change detached the writer");
        state.path_generation = state.generation;
    }

    pub fn set_overlay(self, db: &mut Database, overlay: bool) {
        if *self.overlay(db) != overlay {
            db.change(self).slots[self.index() % PAGE].overlay = overlay;
        }
    }

    pub fn set_bytes(self, db: &mut Database, bytes: Option<Arc<[u8]>>) {
        let same = match (self.bytes(db), &bytes) {
            (None, None) => true,
            (Some(held), Some(next)) => Arc::ptr_eq(held, next),
            _ => false,
        };
        if !same {
            db.change(self).slots[self.index() % PAGE].bytes = bytes;
        }
    }

    /// Drop this database's hold on the parse of the current text once
    /// everything needed was read from it. Snapshots keep theirs; reading it
    /// here again parses again.
    pub fn release_parse(self, db: &mut Database) {
        if db.slot(self).parse.get().is_some() {
            db.page_mut(self).forget_parse(self.index() % PAGE);
        }
    }

    /// The parse of the current text, made by `parse` unless this database or
    /// a snapshot of the same text has it.
    pub(crate) fn parse(self, db: &Database, parse: impl Fn() -> JsonParse) -> &JsonParse {
        db.page(self).parse(self.index() % PAGE, parse)
    }
}

/// Set the parse the next parse of `file` may start from. It only makes that
/// parse cheaper, so it starts no generation.
pub fn set_parse_base(db: &mut Database, file: SourceFile, base: Option<ParseBase>) {
    if file.parse_base(db).is_some() || base.is_some() {
        db.page_mut(file).slots[file.index() % PAGE].parse_base = base;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::json_parse;

    fn filled(count: usize) -> (Database, Vec<SourceFile>) {
        let mut db = Database::new().with_editor_tokens();
        let files = (0..count)
            .map(|i| SourceFile::new(&mut db, format!("{i}.json"), "[1]".into(), false))
            .collect();
        (db, files)
    }

    #[test]
    fn databases_and_borrowed_parses_cross_threads() {
        fn check<T: Send + Sync>() {}
        check::<Database>();
        check::<JsonParse>();
        assert_eq!(size_of::<Database>(), size_of::<usize>());
        assert_eq!(size_of::<Option<SourceFile>>(), 4);
    }

    #[test]
    fn a_snapshot_keeps_its_values_and_shares_every_untouched_page() {
        let (mut db, files) = filled(3 * PAGE);
        let snapshot = db.clone();
        assert!(Arc::ptr_eq(&db.state, &snapshot.state));
        let edited = files[PAGE + 3];
        edited.set_revision(&mut db, "[2]".into());
        edited.set_overlay(&mut db, true);
        let added = SourceFile::new(&mut db, "new".into(), "{}".into(), false);

        assert_eq!(edited.revision(&snapshot).as_ref(), "[1]");
        assert!(!*edited.overlay(&snapshot));
        assert_eq!(snapshot.len(), 3 * PAGE);
        assert_eq!(added.index(), snapshot.len());
        let shared =
            |page: usize| Arc::ptr_eq(&db.state.pages[page].page, &snapshot.state.pages[page].page);
        assert_eq!([shared(0), shared(1), shared(2)], [true, false, true]);
        // The copied page still shares its paths.
        assert_eq!(edited.path(&db).as_ptr(), edited.path(&snapshot).as_ptr());

        edited.set_path(&mut db, "moved.json".into());
        assert_eq!(edited.path(&snapshot), &format!("{}.json", PAGE + 3));
        assert_eq!(edited.path(&db), "moved.json");
    }

    #[test]
    fn snapshots_of_one_revision_share_a_parse_made_after_they_split() {
        let (mut db, files) = filled(2);
        let snapshot = db.clone();
        // Copies the page both files are in, before either is parsed.
        files[0].set_revision(&mut db, "[2]".into());
        let old = json_parse(&snapshot, files[1]).document();
        assert!(Arc::ptr_eq(old, json_parse(&db, files[1]).document()));
        assert_eq!(json_parse(&snapshot, files[0]).document().source(), "[1]");
        assert_eq!(json_parse(&db, files[0]).document().source(), "[2]");
    }

    #[test]
    fn branches_adding_different_files_at_one_index_do_not_share_parses() {
        let (mut left, _) = filled(1);
        let mut right = left.clone();
        let one = SourceFile::new(&mut left, "one".into(), "[2]".into(), false);
        let two = SourceFile::new(&mut right, "two".into(), "[3]".into(), false);
        assert_eq!(one.index(), two.index());
        assert_eq!(json_parse(&left, one).document().source(), "[2]");
        assert_eq!(json_parse(&right, two).document().source(), "[3]");
    }

    #[test]
    fn an_edited_file_shares_its_parse_with_later_snapshots() {
        let (mut db, files) = filled(2);
        let first = db.clone();
        files[0].set_revision(&mut db, "[2]".into());
        let second = db.clone();
        files[1].set_revision(&mut db, "[3]".into());
        let parse = json_parse(&db, files[0]).document();
        assert!(Arc::ptr_eq(parse, json_parse(&second, files[0]).document()));
        assert_eq!(json_parse(&first, files[0]).document().source(), "[1]");
        // Undoing the edit by value still parses this text on its own.
        files[0].set_revision(&mut db, "[1]".into());
        assert_eq!(json_parse(&db, files[0]).document().source(), "[1]");
    }

    #[test]
    fn a_copy_made_during_a_parse_waits_for_that_parse() {
        let (mut db, files) = filled(2);
        let reader = db.clone();
        let (started, parsing) = std::sync::mpsc::channel();
        let (resume, paused) = std::sync::mpsc::channel::<()>();
        let paused = std::sync::Mutex::new(paused);
        std::thread::scope(|scope| {
            let old = scope.spawn(|| {
                let parse = files[1].parse(&reader, || {
                    started.send(()).unwrap();
                    paused.lock().unwrap().recv().unwrap();
                    json_parse(&filled(1).0, files[0]).clone()
                });
                Arc::clone(parse.document())
            });
            parsing.recv().unwrap();
            // The writer copies the page without waiting for the reader.
            files[0].set_revision(&mut db, "[2]".into());
            resume.send(()).unwrap();
            let shared = files[1].parse(&db, || unreachable!("parsed twice"));
            assert!(Arc::ptr_eq(shared.document(), &old.join().unwrap()));
        });
    }

    #[test]
    fn concurrent_readers_parse_a_revision_once() {
        let (db, files) = filled(1);
        let barrier = std::sync::Barrier::new(4);
        let parses = std::thread::scope(|scope| {
            let readers = [(); 4].map(|()| {
                let db = db.clone();
                let (barrier, file) = (&barrier, files[0]);
                scope.spawn(move || {
                    barrier.wait();
                    Arc::clone(json_parse(&db, file).document())
                })
            });
            readers.map(|reader| reader.join().unwrap())
        });
        assert!(parses.iter().all(|parse| Arc::ptr_eq(parse, &parses[0])));
    }

    #[test]
    fn an_old_parse_lives_only_as_long_as_its_snapshots() {
        let (mut db, files) = filled(1);
        let old = Arc::downgrade(json_parse(&db, files[0]).document());
        let snapshot = db.clone();
        files[0].set_revision(&mut db, "[2]".into());
        assert!(old.upgrade().is_some());
        drop(snapshot);
        assert!(old.upgrade().is_none());

        let generation = db.generation();
        let current = Arc::downgrade(json_parse(&db, files[0]).document());
        files[0].release_parse(&mut db);
        assert!(current.upgrade().is_none());
        assert_eq!(db.generation(), generation);
        assert_eq!(json_parse(&db, files[0]).document().source(), "[2]");
    }

    #[test]
    fn changed_files_are_found_across_pages_in_handle_order() {
        let (mut db, files) = filled(3 * PAGE);
        assert!(db.changed_since(0).eq(files.iter().copied()));
        let seen = db.generation();
        assert_eq!(db.changed_since(seen).count(), 0);
        let last = files[2 * PAGE + 1];
        last.set_bytes(&mut db, Some(Arc::from([1u8])));
        files[5].set_overlay(&mut db, true);
        assert_eq!(db.path_generation(), 0);
        files[5].set_path(&mut db, "moved".into());
        assert_eq!(db.path_generation(), db.generation());
        assert!(db.changed_since(seen).eq([files[5], last]));

        // Equal values and parse hints change no answer.
        let seen = db.generation();
        let same = files[0].revision(&db).clone();
        files[0].set_revision(&mut db, same);
        files[5].set_overlay(&mut db, true);
        set_parse_base(&mut db, files[0], Some(ParseBase::document(Arc::new(1u8))));
        assert_eq!(db.generation(), seen);
        assert!(files[0].parse_base(&db).is_some());
    }

    #[test]
    fn branches_never_give_two_values_one_generation() {
        let (mut left, files) = filled(2);
        let split = left.generation();
        let mut right = left.clone();
        files[0].set_revision(&mut left, "[2]".into());
        files[0].set_revision(&mut right, "[3]".into());
        assert_ne!(files[0].generation(&left), files[0].generation(&right));
        assert_ne!(left.generation(), right.generation());
        assert_eq!(files[1].generation(&left), files[1].generation(&right));
        for branch in [&left, &right] {
            assert!(branch.changed_since(split).eq([files[0]]));
        }
    }
}
