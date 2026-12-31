//! One project's files and settings, and the facts derived from them.
//!
//! Clones of a database share a [`Cell`] while neither is written, so what one
//! of them derives answers for all. A write gives the writer a cell of its own
//! when it shares one, starting from the last finished state. The states a
//! database updates are therefore always its own earlier ones, a snapshot
//! keeps its answers, and neither waits for the other.

use super::{
    FeatureGroups, IndexDatabase, IndexInputs, IndexSnapshot, SchemaContextView, UnusedFilesView,
};
use crate::facts::{position, Change, Facts, Files, Input, Memo, Outputs, Pack};
use crate::pack_spider::SharedLightningEntry;
use crate::{BedrockProjectSettings, PackRoots};
use salp_source::SourceFile;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};

/// The settings and files a project index is derived from.
#[derive(Debug, Clone, Default)]
pub struct IndexWorkspaceInputs {
    pub root_uri: String,
    pub namespace: Option<String>,
    pub target_version: Option<String>,
    pub experimental_gameplay: Vec<(String, bool)>,
    pub bds_project: Option<bool>,
    /// [`BedrockProjectSettings::declared`].
    pub declared: BTreeMap<String, BTreeSet<String>>,
    pub behavior_pack: Option<String>,
    pub resource_pack: Option<String>,
    pub skin_pack: Option<String>,
    pub world_template: Option<String>,
    /// Text and asset files by project path. Asset stubs use empty content.
    pub files: Vec<SourceFile>,
    /// The latest build output of each authored file transforms changed
    /// (`@import`, `@extend`), fresh or stale. A fresh one is also in
    /// `files`, replacing its authored file; a stale one is not indexed. The
    /// authored file's editor and checks read it until the next build.
    pub built_outputs: Vec<SourceFile>,
    /// Whether the last build of these very files worked, if there was one.
    /// After one that did, `files` holds all of its outputs.
    pub built: Option<bool>,
    /// Whether `files` has some of types only the project's own loaders read.
    /// Until a build, those may define names.
    pub custom_sources: bool,
    /// By path, templates and other files whose text ends up in the outputs
    /// listed with them, which define names the file only uses. A template
    /// that no output holds has an empty list.
    pub fragments: Vec<(String, Vec<SourceFile>)>,
    /// Only the project's configuration has been read so far, so a name
    /// missing from `files` may still exist.
    pub config_only: bool,
    /// `salp.check.usedElsewhere`: what is used outside what the index sees.
    pub keep: Vec<String>,
}

/// A project of an [`IndexDatabase`], valid in it and its later clones.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct IndexWorkspace(u32);

/// The inputs with what every reader wants of them.
#[derive(Clone)]
pub(super) struct Data {
    inputs: IndexWorkspaceInputs,
    /// See [`IndexWorkspace::membership_generation`].
    membership: u64,
    /// The publisher normally supplies transformed outputs in path order.
    ordered_at: Option<u64>,
    settings: BedrockProjectSettings,
    roots: PackRoots,
    keep: Arc<salp_project_config::keep::KeepList>,
}

/// The last [`IndexWorkspace::membership_generation`] given to any project.
static MEMBERSHIP: AtomicU64 = AtomicU64::new(0);

impl Data {
    fn new(db: &IndexInputs, inputs: IndexWorkspaceInputs) -> Self {
        Self {
            ordered_at: inputs
                .built_outputs
                .is_sorted_by_key(|file| file.path(db))
                .then(|| db.path_generation()),
            membership: MEMBERSHIP.fetch_add(1, Ordering::Relaxed) + 1,
            settings: BedrockProjectSettings {
                namespace: inputs.namespace.clone(),
                target_version: inputs.target_version.clone(),
                experimental_gameplay: inputs.experimental_gameplay.iter().cloned().collect(),
                bds_project: inputs.bds_project,
                declared: inputs.declared.clone(),
            },
            roots: PackRoots {
                behavior_pack: inputs.behavior_pack.clone(),
                resource_pack: inputs.resource_pack.clone(),
                skin_pack: inputs.skin_pack.clone(),
                world_template: inputs.world_template.clone(),
            },
            keep: Arc::new(salp_project_config::keep::KeepList::new(&inputs.keep)),
            inputs,
        }
    }
}

#[derive(Clone)]
pub(super) struct Workspace {
    data: Arc<Data>,
    cell: Arc<Cell>,
    /// Until a state exists that later ones start from.
    warmup: Option<Arc<Warmup>>,
    /// The writes to this project since `warmup` began, on any branch, when
    /// this one was last written.
    writes: u64,
}

#[derive(Default)]
struct Cell {
    /// The last state before the writes this cell answers for.
    base: Mutex<Option<Arc<State>>>,
    current: OnceLock<Arc<State>>,
    /// Only out-of-order publishers and renames can need a separate ordering.
    reordered: OnceLock<Box<[SourceFile]>>,
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    // Every critical section leaves its value whole.
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Workspace {
    /// Prepare for a write. Never waits for a reader deriving something.
    pub fn before_write(&mut self) {
        // Before looking for a state: see [`Warmup::retire`].
        if let Some(warmup) = &self.warmup {
            let mut newest = lock(&warmup.writes);
            *newest += 1;
            self.writes = *newest;
        }
        if self.park() {
            self.warmup = None;
        }
    }

    /// Make the last state the base of the next; whether there is one.
    fn park(&mut self) -> bool {
        if let Some(cell) = Arc::get_mut(&mut self.cell) {
            cell.reordered.take();
            let base = cell.base.get_mut().unwrap_or_else(PoisonError::into_inner);
            if let Some(state) = cell.current.take() {
                *base = Some(state);
            }
            return base.is_some();
        }
        let base = match self.cell.current.get() {
            Some(state) => Some(Arc::clone(state)),
            None => lock(&self.cell.base).clone(),
        };
        let found = base.is_some();
        self.cell = Arc::new(Cell {
            base: Mutex::new(base),
            current: OnceLock::new(),
            reordered: OnceLock::new(),
        });
        found
    }
}

/// Rows of files read before the first state is built, on any thread. They
/// carry the generation they were read at, so they serve every branch.
#[derive(Default)]
struct Warmup {
    state: Mutex<WarmState>,
    /// See [`Workspace::writes`].
    writes: Mutex<u64>,
}

#[derive(Default)]
enum WarmState {
    #[default]
    Pending,
    Reading(Arc<WarmRows>),
    /// The newest database sharing this built its first state. Snapshots that
    /// did not must not start over for rows nothing will read.
    Finished,
}

/// A file's rows with the generation they were read at.
type ReadRows = (u64, Option<SharedLightningEntry>);

struct WarmRows {
    /// The project whose files these are. A later file list starts from them
    /// too, like an update of a state.
    data: Arc<Data>,
    files: Arc<[SourceFile]>,
    paths: Arc<BTreeSet<String>>,
    /// Parallel to `files`, each with the file's generation when read.
    rows: Box<[OnceLock<ReadRows>]>,
}

impl WarmRows {
    fn new(db: &IndexDatabase, data: &Arc<Data>) -> Self {
        let files = sorted(db, &data.inputs.files);
        Self {
            data: Arc::clone(data),
            paths: Arc::new(files.iter().map(|file| file.path(db).clone()).collect()),
            rows: files.iter().map(|_| OnceLock::new()).collect(),
            files,
        }
    }

    /// Whether a state of `data` can start from these.
    fn fit(&self, db: &IndexDatabase, data: &Data) -> bool {
        let mut paths = self.files.iter().zip(self.paths.iter());
        self.data.roots == data.roots
            // A file moved since changes what others name.
            && paths.all(|(file, path)| file.path(db) == path)
            && !is_reseed(&self.files, &data.inputs.files)
    }

    fn row(&self, db: &IndexDatabase, at: usize) -> Option<SharedLightningEntry> {
        let file = self.files[at];
        let extract = || {
            Input::Database(db, file).extract(
                file.path(db),
                &self.data.roots,
                &self.paths,
                &Default::default(),
            )
        };
        let generation = file.generation(db);
        let (read, row) = self.rows[at].get_or_init(|| (generation, extract()));
        if *read == generation {
            row.clone()
        } else {
            extract()
        }
    }
}

impl Warmup {
    /// The rows to fill or read, `None` once a state was built from them.
    fn rows(&self, db: &IndexDatabase, data: &Arc<Data>) -> Option<Arc<WarmRows>> {
        let mut state = lock(&self.state);
        if matches!(*state, WarmState::Pending) {
            *state = WarmState::Reading(Arc::new(WarmRows::new(db, data)));
        }
        match &*state {
            WarmState::Reading(rows) => Some(Arc::clone(rows)),
            _ => None,
        }
    }

    /// Release the rows after a database last written at `writes` published
    /// its state, unless a later one still has to start from them. That one
    /// counts its write before it looks for a state: either it is seen here,
    /// or it sees the state.
    fn retire(&self, writes: u64) {
        let newest = *lock(&self.writes);
        if newest == writes {
            *lock(&self.state) = WarmState::Finished;
        }
    }
}

/// `files` once each, in path order. The last of a repeated path counts.
fn sorted(db: &IndexDatabase, files: &[SourceFile]) -> Arc<[SourceFile]> {
    let path = |file: &SourceFile| file.path(db).as_str();
    if files.windows(2).all(|pair| path(&pair[0]) < path(&pair[1])) {
        return files.into();
    }
    let by_path: BTreeMap<_, _> = files.iter().map(|file| (path(file), *file)).collect();
    by_path.into_values().collect()
}

/// Changed files a state always takes over one by one.
const RESEED: usize = 64;

/// Everything derived from one project at one generation. A write under a
/// snapshot clones it, so whatever grows with the project is behind an `Arc`.
#[derive(Clone)]
pub(super) struct State {
    data: Arc<Data>,
    generation: u64,
    /// In path order, parallel to `facts.paths`.
    files: Arc<[SourceFile]>,
    /// One bit per file handle.
    members: Arc<[u64]>,
    pub facts: Facts,
    outputs: OnceLock<Outputs>,
    /// Rows of files that are not members: stale outputs and files open
    /// beside the output that stands for them.
    others: Memo<HashMap<SourceFile, ReadRows>>,
    pub schema: OnceLock<SchemaContextView>,
    pub snapshot: OnceLock<IndexSnapshot>,
    pub graph: OnceLock<Arc<crate::PackSpiderGraph>>,
    pub references: OnceLock<Arc<crate::ReferenceGraph>>,
    pub groups: OnceLock<Arc<FeatureGroups>>,
    pub jigsaw: OnceLock<super::JigsawPackView>,
    pub unused_files: OnceLock<Arc<UnusedFilesView>>,
}

fn members(files: &[SourceFile]) -> Arc<[u64]> {
    let len = files.iter().map(|file| file.index() + 1).max().unwrap_or(0);
    let mut bits = vec![0_u64; len.div_ceil(64)];
    for file in files {
        bits[file.index() / 64] |= 1 << (file.index() % 64);
    }
    bits.into()
}

impl State {
    pub fn pack<'a>(&'a self, db: &'a IndexDatabase) -> Pack<'a> {
        Self::pack_of(db, &self.data, &self.files)
    }

    fn pack_of<'a>(db: &'a IndexDatabase, data: &'a Data, files: &'a [SourceFile]) -> Pack<'a> {
        Pack {
            settings: &data.settings,
            roots: &data.roots,
            files: Files::Database(db, files),
            build: Some(&data.inputs),
        }
    }

    pub fn roots(&self) -> &PackRoots {
        &self.data.roots
    }

    pub fn inputs(&self) -> &IndexWorkspaceInputs {
        &self.data.inputs
    }

    pub fn files(&self) -> &[SourceFile] {
        &self.files
    }

    pub fn file(&self, db: &IndexDatabase, path: &str) -> Option<SourceFile> {
        Some(self.files[position(db, &self.files, path)?])
    }

    fn is_member(&self, file: SourceFile) -> bool {
        self.members
            .get(file.index() / 64)
            .is_some_and(|bits| bits >> (file.index() % 64) & 1 != 0)
    }

    fn build(db: &IndexDatabase, data: &Arc<Data>, warmup: Option<&Warmup>) -> Arc<Self> {
        let rows = warmup
            .and_then(|warmup| warmup.rows(db, data))
            .filter(|rows| rows.fit(db, data))
            .unwrap_or_else(|| Arc::new(WarmRows::new(db, data)));
        Self::update(Arc::new(Self::from_rows(db, &rows)), db, data)
    }

    /// The state of the project `rows` were laid out for.
    fn from_rows(db: &IndexDatabase, rows: &WarmRows) -> Self {
        let data = &rows.data;
        let files = Arc::clone(&rows.files);
        let facts = Facts::build(
            &Self::pack_of(db, data, &files),
            Arc::clone(&rows.paths),
            |at, _, _, _| rows.row(db, at),
        );
        Self {
            data: Arc::clone(data),
            generation: db.generation(),
            members: members(&files),
            files,
            facts,
            outputs: OnceLock::new(),
            others: Memo::default(),
            schema: OnceLock::new(),
            snapshot: OnceLock::new(),
            graph: OnceLock::new(),
            references: OnceLock::new(),
            groups: OnceLock::new(),
            jigsaw: OnceLock::new(),
            unused_files: OnceLock::new(),
        }
    }

    /// Whether updating this state is less work than building a new one.
    fn is_near(&self, db: &IndexDatabase, data: &Arc<Data>) -> bool {
        if self.data.roots != data.roots {
            return false;
        }
        if Arc::ptr_eq(&self.data, data) && self.generation == db.generation() {
            return true;
        }
        let relisted =
            !Arc::ptr_eq(&self.data, data) && self.data.inputs.files != data.inputs.files;
        let changed = if relisted {
            let new = |file: &&SourceFile| {
                !self.is_member(**file) || file.generation(db) > self.generation
            };
            let added = data.inputs.files.iter().filter(new).count();
            let kept = data.inputs.files.len() - added;
            added.max(self.files.len().saturating_sub(kept))
        } else {
            db.changed_since(self.generation)
                .filter(|file| self.is_member(*file))
                .count()
        };
        changed <= RESEED.max(self.files.len() / 2)
    }

    /// This state after the writes since. Costs the changed files and what
    /// they relate to; only a new file list is compared in full.
    fn update(mut this: Arc<Self>, db: &IndexDatabase, data: &Arc<Data>) -> Arc<Self> {
        let same_data = Arc::ptr_eq(&this.data, data);
        if same_data && this.generation == db.generation() {
            return this;
        }
        // `files` is in the order of the paths before a rename, so it cannot
        // be searched to find one.
        let moved = db.path_generation() > this.generation;
        let outputs = &data.inputs.built_outputs;
        // A file that another one hid at its path is no member until it moves.
        let hidden = |file: &SourceFile| moved && data.inputs.files.contains(file);
        let changed: Vec<SourceFile> = db
            .changed_since(this.generation)
            .filter(|file| this.is_member(*file) || outputs.contains(file) || hidden(file))
            .collect();
        if same_data && changed.is_empty() {
            // Another branch may hold this state, which has not seen this one.
            if let Some(state) = Arc::get_mut(&mut this) {
                state.generation = db.generation();
            }
            return this;
        }
        let state = Arc::make_mut(&mut this);
        let relisted = !same_data && state.data.inputs.files != data.inputs.files;
        let edited: Vec<SourceFile> = changed
            .iter()
            .copied()
            .filter(|file| state.is_member(*file))
            .collect();
        let changes = if relisted || moved {
            state.relist(db, data)
        } else {
            edited
                .iter()
                .map(|file| Change {
                    path: file.path(db).clone(),
                    existed: true,
                    previous: None,
                    file: Some(*file),
                })
                .collect()
        };
        if !same_data {
            state.facts.forget_settings();
            state.data = Arc::clone(data);
        }
        if !same_data || changed.iter().any(|file| outputs.contains(file)) {
            state.outputs.take();
            state.facts.forget_settings();
        }
        state.generation = db.generation();
        // The index snapshot holds the tables about to be edited.
        state.snapshot.take();
        state.schema.take();
        let files = Arc::clone(&state.files);
        let effect = state
            .facts
            .apply(&Self::pack_of(db, data, &files), &changes);
        if effect.membership {
            state.others.get_mut().clear();
        }
        if effect.rows || effect.membership {
            state.graph.take();
            state.references.take();
            state.groups.take();
        }
        if effect.jigsaw {
            state.jigsaw.take();
        }
        // Any text may mention an asset.
        state.unused_files.take();
        this
    }

    /// Take over the files of `data`; what became of each path.
    fn relist(&mut self, db: &IndexDatabase, data: &Data) -> Vec<Change<'static>> {
        let files = sorted(db, &data.inputs.files);
        let mut changes = Vec::new();
        let mut change = |path: &str, file: Option<SourceFile>| {
            changes.push(Change {
                path: path.to_owned(),
                existed: file.is_some(),
                previous: None,
                file,
            });
        };
        let mut old = self.facts.paths.iter().zip(self.files.iter()).peekable();
        for &file in files.iter() {
            let path = file.path(db);
            while let Some((gone, held)) = old.next_if(|(held, _)| *held < path) {
                change(gone, Some(*held));
            }
            match old.next_if(|(held, _)| *held == path) {
                Some((_, held)) => {
                    if *held != file || file.generation(db) > self.generation {
                        change(path, Some(*held));
                    }
                }
                None => change(path, None),
            }
        }
        for (gone, held) in old {
            change(gone, Some(*held));
        }
        self.members = members(&files);
        self.files = files;
        changes
    }

    /// The rows of `file`, which need not be a member.
    pub fn rows(&self, db: &IndexDatabase, file: SourceFile) -> Option<SharedLightningEntry> {
        let path = file.path(db);
        if self.is_member(file) && self.file(db, path) == Some(file) {
            return self.facts.store.shared(path).cloned();
        }
        let generation = file.generation(db);
        if let Some((read, rows)) = self.others.lock().get(&file) {
            if *read == generation {
                return rows.clone();
            }
        }
        let rows = Input::Database(db, file).extract(
            path,
            self.roots(),
            &self.facts.paths,
            &Default::default(),
        );
        self.others.lock().insert(file, (generation, rows.clone()));
        rows
    }

    pub fn layer(&self, db: &IndexDatabase) -> &crate::PackLayer {
        self.facts.layer(&self.pack(db))
    }

    pub fn index(&self, db: &IndexDatabase) -> &IndexSnapshot {
        self.snapshot.get_or_init(|| IndexSnapshot {
            index: Arc::clone(self.facts.index(
                &self.pack(db),
                &self.data.keep,
                self.outputs.get_or_init(|| self.read_outputs(db)),
            )),
        })
    }

    pub fn keep(&self) -> &salp_project_config::keep::KeepList {
        &self.data.keep
    }

    fn read_outputs(&self, db: &IndexDatabase) -> Outputs {
        let mut properties = BTreeSet::new();
        let mut words = Vec::new();
        for &output in &self.inputs().built_outputs {
            if let Some(entry) = self.rows(db, output) {
                if entry.file_type == "entity" {
                    let names = entry.data("property").into_iter().flatten();
                    properties.extend(names.map(str::to_owned));
                }
            }
            // The index counts the words of its own files.
            if !self.is_member(output) {
                let path = self.roots().classification_path(output.path(db));
                let plain = crate::unused_files::mentions_names(&path);
                words.push(super::name_words(db, output, plain));
            }
        }
        Outputs {
            properties: Arc::new(crate::SortedNames::new(
                properties.iter().map(String::as_str),
            )),
            words: words.into(),
        }
    }
}

#[cfg(test)]
impl State {
    /// See [`Facts::places`].
    pub fn places(&self) -> Vec<(&'static str, Option<usize>)> {
        fn at<T>(fact: Option<&Arc<T>>) -> Option<usize> {
            fact.map(|fact| Arc::as_ptr(fact) as usize)
        }
        let jigsaw = self.jigsaw.get().and_then(|view| view.pack.as_ref().ok());
        let mut places = self.facts.places();
        places.extend([
            ("reference graph", at(self.references.get())),
            ("feature groups", at(self.groups.get())),
            ("jigsaw pack", at(jigsaw)),
            ("unused files", at(self.unused_files.get())),
        ]);
        places
    }
}

/// Whether most of `files` were not in `held`.
fn is_reseed(held: &[SourceFile], files: &[SourceFile]) -> bool {
    let bits = members(held);
    let kept = files
        .iter()
        .filter(|file| {
            bits.get(file.index() / 64)
                .is_some_and(|bits| bits >> (file.index() % 64) & 1 != 0)
        })
        .count();
    held.len().max(files.len()) - kept.min(held.len()) > RESEED.max(held.len() / 2)
}

impl IndexWorkspace {
    pub fn new(db: &mut IndexInputs, inputs: IndexWorkspaceInputs) -> Self {
        let id = u32::try_from(db.workspaces.len()).expect("workspace handles fit in 32 bits");
        db.workspaces.push(Workspace {
            data: Arc::new(Data::new(db, inputs)),
            cell: Arc::default(),
            warmup: Some(Arc::default()),
            writes: 0,
        });
        Self(id)
    }

    fn get(self, db: &IndexInputs) -> &Workspace {
        &db.workspaces[self.0 as usize]
    }

    fn data(self, db: &IndexInputs) -> &Arc<Data> {
        &self.get(db).data
    }

    pub(super) fn output(self, db: &IndexInputs, path: &str) -> Option<SourceFile> {
        let workspace = self.get(db);
        let data = &workspace.data;
        let mut files = data.inputs.built_outputs.as_slice();
        if files.len() > 1 && data.ordered_at != Some(db.path_generation()) {
            let ordered = workspace.cell.reordered.get_or_init(|| {
                if files.is_sorted_by_key(|file| file.path(db)) {
                    return Box::default();
                }
                let mut ordered: Box<[SourceFile]> = Box::from(files);
                ordered.sort_by_key(|file| file.path(db));
                ordered
            });
            if !ordered.is_empty() {
                files = ordered;
            }
        }
        // Stable ordering and the upper bound preserve the last duplicate.
        let end = files.partition_point(|file| file.path(db).as_str() <= path);
        files[..end]
            .last()
            .copied()
            .filter(|file| file.path(db) == path)
    }

    pub(super) fn state(self, db: &IndexDatabase) -> &State {
        let Workspace {
            data,
            cell,
            warmup,
            writes,
        } = self.get(db);
        let mut derived = false;
        let state = cell.current.get_or_init(|| {
            derived = true;
            let base = {
                let mut base = lock(&cell.base);
                // Another holder of this cell may still branch from the base.
                // A sole one lets the update edit its tables in place.
                if Arc::strong_count(cell) == 1 {
                    base.take()
                } else {
                    base.clone()
                }
            };
            // One too far off is dropped before its successor is built.
            match base.filter(|base| base.is_near(db, data)) {
                Some(base) => State::update(base, db, data),
                None => State::build(db, data, warmup.as_deref()),
            }
        });
        if derived {
            // Branches start from the current state now.
            lock(&cell.base).take();
            if let Some(warmup) = warmup {
                warmup.retire(*writes);
            }
        }
        state
    }

    /// The rows to read ahead of the first state. Later states update an
    /// earlier one and need none.
    fn warm_rows(self, db: &IndexDatabase) -> Option<Arc<WarmRows>> {
        let Workspace {
            data, cell, warmup, ..
        } = self.get(db);
        if cell.current.get().is_some() || lock(&cell.base).is_some() {
            return None;
        }
        warmup.as_ref()?.rows(db, data)
    }

    pub(super) fn warm(self, db: &IndexDatabase, file: SourceFile) {
        let Some(rows) = self.warm_rows(db) else {
            return;
        };
        if let Some(at) = position(db, &rows.files, file.path(db)) {
            if rows.files[at] == file {
                rows.row(db, at);
            }
        }
    }

    pub(super) fn warm_from(
        self,
        db: &IndexDatabase,
        from: usize,
        is_enough: &dyn Fn() -> bool,
    ) -> Option<usize> {
        let rows = self.warm_rows(db)?;
        for at in from..rows.files.len() {
            rows.row(db, at);
            if is_enough() {
                return Some(at + 1);
            }
        }
        None
    }

    /// Take over every input at once, as when a project is installed again.
    /// Facts of files both have are kept, unless little else would be.
    pub fn replace(self, db: &mut IndexInputs, inputs: IndexWorkspaceInputs) {
        let mut data = Data::new(db, inputs);
        let workspace = &mut db.workspaces[self.0 as usize];
        let held = &workspace.data;
        let moved = held.inputs.root_uri != data.inputs.root_uri || held.roots != data.roots;
        let relisted = held.inputs.files != data.inputs.files;
        if !moved && !relisted {
            data.membership = held.membership;
        }
        if moved || (relisted && is_reseed(&held.inputs.files, &data.inputs.files)) {
            // Nothing will start from the old state, so do not hold it until
            // the next read.
            workspace.cell = Arc::default();
            workspace.warmup = Some(Arc::default());
            workspace.writes = 0;
        }
        workspace.data = Arc::new(data);
    }

    fn write(self, db: &mut IndexInputs, change: impl FnOnce(&mut IndexWorkspaceInputs)) {
        let mut inputs = self.data(db).inputs.clone();
        change(&mut inputs);
        self.replace(db, inputs);
    }

    /// Stamps the root and file list: equal stamps, also from other databases,
    /// mean the same files. A member's own changes, its path included, show in
    /// [`salp_source::Database::changed_since`] instead.
    pub fn membership_generation(self, db: &IndexInputs) -> u64 {
        self.data(db).membership
    }

    pub fn settings(self, db: &IndexInputs) -> &BedrockProjectSettings {
        &self.data(db).settings
    }

    pub fn pack_roots(self, db: &IndexInputs) -> &PackRoots {
        &self.data(db).roots
    }
}

macro_rules! inputs {
    ($($name:ident, $set:ident: $type:ty;)*) => {
        impl IndexWorkspace {
            $(
                pub fn $name(self, db: &IndexInputs) -> &$type {
                    &self.data(db).inputs.$name
                }

                /// Equal values change nothing.
                pub fn $set(self, db: &mut IndexInputs, value: $type) {
                    if *self.$name(db) != value {
                        self.write(db, |inputs| inputs.$name = value);
                    }
                }
            )*
        }
    };
}

inputs! {
    root_uri, set_root_uri: String;
    namespace, set_namespace: Option<String>;
    target_version, set_target_version: Option<String>;
    experimental_gameplay, set_experimental_gameplay: Vec<(String, bool)>;
    bds_project, set_bds_project: Option<bool>;
    declared, set_declared: BTreeMap<String, BTreeSet<String>>;
    behavior_pack, set_behavior_pack: Option<String>;
    resource_pack, set_resource_pack: Option<String>;
    skin_pack, set_skin_pack: Option<String>;
    world_template, set_world_template: Option<String>;
    files, set_files: Vec<SourceFile>;
    built_outputs, set_built_outputs: Vec<SourceFile>;
    built, set_built: Option<bool>;
    custom_sources, set_custom_sources: bool;
    fragments, set_fragments: Vec<(String, Vec<SourceFile>)>;
    config_only, set_config_only: bool;
    keep, set_keep: Vec<String>;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project() -> (IndexDatabase, IndexWorkspace, Vec<SourceFile>) {
        let mut db = IndexDatabase::default();
        let files: Vec<_> = (0..4)
            .map(|i| {
                let path = format!("BP/functions/f{i}.mcfunction");
                SourceFile::new(db.write(), path, format!("tag @s add t{i}").into(), false)
            })
            .collect();
        let workspace = IndexWorkspace::new(
            db.write(),
            IndexWorkspaceInputs {
                behavior_pack: Some("BP".into()),
                files: files.clone(),
                ..Default::default()
            },
        );
        (db, workspace, files)
    }

    fn rows(db: &IndexDatabase, workspace: IndexWorkspace) -> Option<Arc<WarmRows>> {
        let warmup = workspace.get(db).warmup.as_ref()?;
        warmup.rows(db, workspace.data(db))
    }

    #[test]
    fn output_lookup_tracks_renames_duplicates_and_snapshots() {
        let (mut db, workspace, files) = project();
        let [a, b, c, d] = files[..] else {
            unreachable!()
        };
        let path = a.path(&db).clone();
        workspace.set_built_outputs(db.write(), vec![a, b, c, d]);
        let old = db.clone();
        c.set_path(db.write(), path.clone());
        assert_eq!(workspace.output(&db, &path), Some(c));
        assert_eq!(workspace.output(&old, &path), Some(a));
        workspace.set_built_outputs(db.write(), vec![d, c, b, a]);
        assert_eq!(workspace.output(&db, &path), Some(a));
        assert_eq!(super::super::built_output(&db, workspace, a), None);
        a.set_path(db.write(), "new".into());
        assert_eq!(workspace.output(&db, &path), Some(c));
        assert_eq!(workspace.output(&db, "missing"), None);
    }

    fn warmed(db: &IndexDatabase, workspace: IndexWorkspace, at: usize) -> SharedLightningEntry {
        rows(db, workspace).unwrap().rows[at]
            .get()
            .unwrap()
            .1
            .clone()
            .unwrap()
    }

    #[test]
    fn rows_a_clone_warmed_become_the_live_state() {
        let (mut db, workspace, files) = project();
        let reader = db.clone();
        for &file in &files[..3] {
            workspace.warm(&reader, file);
        }
        let rows: Vec<_> = (0..3).map(|at| warmed(&reader, workspace, at)).collect();
        // Reading ahead goes on across an edit; only that row is made again.
        files[1].set_revision(db.write(), "tag @s add edited".into());
        workspace.warm(&db, files[3]);
        let last = warmed(&db, workspace, 3);
        let state = workspace.state(&db);
        let same = |at: usize, held: &SharedLightningEntry| {
            let row = state.rows(&db, files[at]).unwrap();
            std::ptr::eq(row.value(), held.value())
        };
        assert!(same(0, &rows[0]) && same(2, &rows[2]) && same(3, &last));
        assert!(!same(1, &rows[1]));
        let tag = state.rows(&db, files[1]).unwrap();
        assert_eq!(tag.data("entityTag").unwrap().to_vec(), ["edited"]);
    }

    #[test]
    fn an_old_snapshot_does_not_warm_again_after_the_first_state() {
        let (mut db, workspace, files) = project();
        let old = db.clone();
        workspace.warm(&old, files[0]);
        let held = Arc::downgrade(&rows(&old, workspace).unwrap());
        files[1].set_revision(db.write(), "say 1".into());
        workspace.state(&db);
        // The rows went into the state, and a late warmup makes no others.
        assert!(held.upgrade().is_none());
        workspace.warm(&old, files[2]);
        assert!(rows(&old, workspace).is_none());
        // The snapshot can still be read.
        assert_eq!(workspace.state(&old).files(), files);
        // Another root starts over.
        workspace.set_root_uri(db.write(), "elsewhere".into());
        assert!(rows(&db, workspace).is_some());
    }

    /// Edits and a new file list while a snapshot builds the first state.
    #[test]
    fn a_superseded_first_build_leaves_its_rows_to_the_live_database() {
        let (mut db, workspace, mut files) = project();
        let first = db.clone();
        files[1].set_revision(db.write(), "tag @s add edited".into());
        let second = db.clone();
        let path = "BP/functions/new.mcfunction";
        let added = SourceFile::new(db.write(), path.into(), "tag @s add new".into(), false);
        files.push(added);
        workspace.set_files(db.write(), files.clone());
        // Both snapshots finish late. Neither is what the live one starts from.
        let old = workspace.state(&first);
        let row = |state: &State, db: &IndexDatabase, at: usize| state.rows(db, files[at]).unwrap();
        let held: Vec<_> = (0..4).map(|at| row(old, &first, at)).collect();
        workspace.state(&second);
        let warm = Arc::downgrade(&rows(&db, workspace).unwrap());
        drop((first, second));
        let state = workspace.state(&db);
        for at in [0, 2, 3] {
            assert!(std::ptr::eq(row(state, &db, at).value(), held[at].value()));
        }
        for (at, tag) in [(1, "edited"), (4, "new")] {
            let row = row(state, &db, at);
            assert_eq!(row.data("entityTag").unwrap().to_vec(), [tag]);
        }
        assert_eq!(state.files(), {
            files.sort_by_key(|file| file.path(&db).clone());
            files.clone()
        });
        // The live state was the last to need them.
        assert!(warm.upgrade().is_none());
    }

    #[test]
    fn rows_a_newer_branch_never_used_go_with_the_next_write() {
        let (mut db, workspace, files) = project();
        let mut branch = db.clone();
        files[0].set_revision(branch.write(), "say 1".into());
        drop(branch);
        workspace.state(&db);
        let warm = Arc::downgrade(&rows(&db, workspace).unwrap());
        assert!(warm.upgrade().is_some());
        files[0].set_revision(db.write(), "say 2".into());
        assert!(warm.upgrade().is_none());
    }

    #[test]
    fn edits_racing_the_first_build_never_lose_both_rows_and_state() {
        for _ in 0..200 {
            let (mut db, workspace, files) = project();
            let reader = db.clone();
            std::thread::scope(|scope| {
                scope.spawn(move || {
                    workspace.state(&reader);
                });
                files[0].set_revision(db.write(), "say 1".into());
            });
            let cell = &workspace.get(&db).cell;
            assert!(lock(&cell.base).is_some() || rows(&db, workspace).is_some());
        }
    }

    #[test]
    fn an_unshared_state_is_edited_in_place() {
        let (mut db, workspace, files) = project();
        let address = |db: &IndexDatabase| std::ptr::from_ref(workspace.state(db)) as usize;
        let first = address(&db);
        files[0].set_revision(db.write(), "say 1".into());
        assert_eq!(address(&db), first);
        let snapshot = db.clone();
        files[0].set_revision(db.write(), "say 2".into());
        assert_ne!(address(&db), first);
        assert_eq!(address(&snapshot), first);
        // A branch shares even the largest answers its edit left alone.
        let groups = |db: &IndexDatabase| {
            std::ptr::from_ref(super::super::pack_feature_groups(db, workspace)) as usize
        };
        let held = groups(&db);
        let snapshot = db.clone();
        files[0].set_revision(db.write(), "say 3".into());
        assert_eq!(groups(&db), held);
        assert_eq!(groups(&snapshot), held);
    }
}
