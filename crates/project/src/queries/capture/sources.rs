//! The build's source store: the saved and overlay lane of every source, its
//! file state, and the build session's revision.
//!
//! Text lanes live only in [`salp_source::SourceInputs`], so the inputs the
//! build queries read are the store itself. A path with binary content in
//! either lane is held in `others` instead. It is a query input only while its
//! effective lane is a text overlay; its text lanes move back to the inputs
//! once the binary lane clears.

use std::collections::BTreeMap;
use std::sync::Arc;

use camino::{Utf8Path, Utf8PathBuf};
use salp_cache::{ProjectFileState, ProjectInventory};
use salp_fs::{PathKey, PathSubtreeExt};
use salp_workspace::{ProjectChange, SourceContent, SourceSnapshot};

use super::SourceCapture;

/// The saved and overlay lane of a path with binary content.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct Lanes {
    disk: Option<SourceContent>,
    overlay: Option<SourceContent>,
}

impl Lanes {
    fn effective(&self) -> Option<&SourceContent> {
        self.overlay.as_ref().or(self.disk.as_ref())
    }
}

/// Every lane, file state and the revision, restored by
/// [`SourceCapture::restore_sources`] after a failed configuration change.
#[derive(Debug, Clone)]
pub struct SourcesCheckpoint {
    lanes: BTreeMap<PathKey, Lanes>,
    states: Arc<ProjectInventory>,
    revision: u64,
}

fn key(path: &Utf8Path) -> PathKey {
    PathKey::from(salp_fs::normalize_path_separators(path.to_owned()))
}

fn state_of(source: &SourceContent) -> ProjectFileState {
    crate::build::fingerprint::source_state_from_source(source, None)
}

fn states_of(sources: &BTreeMap<PathKey, SourceContent>) -> BTreeMap<PathKey, ProjectFileState> {
    let state = |(path, source): (&PathKey, &SourceContent)| (path.clone(), state_of(source));
    #[cfg(feature = "native")]
    if crate::cache::should_hash_in_parallel(sources.values().map(|source| source.bytes().len())) {
        use rayon::prelude::*;
        let sources: Vec<_> = sources.iter().collect();
        let states: Vec<_> = sources.into_par_iter().map(state).collect();
        return states.into_iter().collect();
    }
    sources.iter().map(state).collect()
}

fn text(source: Option<&SourceContent>) -> Option<salp_revision::Revision> {
    match source? {
        SourceContent::Text(text) => Some(text.clone()),
        SourceContent::Binary(_) => None,
    }
}

impl SourceCapture {
    /// One-shot discovery supplies unique files in canonical PathKey order.
    pub(crate) fn from_disk_batch(
        revision: u64,
        entries: impl Iterator<Item = (PathKey, SourceContent, ProjectFileState)>,
    ) -> (Self, SourceSnapshot) {
        let mut capture = Self {
            revision,
            ..Self::default()
        };
        let mut states = Vec::with_capacity(entries.size_hint().0);
        let sources = entries.map(|(path, source, state)| {
            match &source {
                SourceContent::Text(text) => {
                    capture.inputs.set_lanes(
                        &mut capture.db,
                        path.as_str(),
                        Some(text.clone()),
                        None,
                    );
                }
                SourceContent::Binary(_) => {
                    capture.others.insert(
                        path.clone(),
                        Lanes {
                            disk: Some(source.clone()),
                            overlay: None,
                        },
                    );
                }
            }
            states.push((path.clone(), state));
            (path, source)
        });
        let snapshot = SourceSnapshot::from_sorted(revision, sources);
        capture.replace_file_states(states.into_iter().collect());
        (capture, snapshot)
    }

    /// The build session's revision: it advances with every applied batch of
    /// source changes and never repeats. What a build itself reads on the way
    /// belongs to the revision it builds.
    pub fn revision(&self) -> u64 {
        self.revision
    }

    /// Start a replacement store after `previous`, so a revision it issued
    /// never names this store's sources.
    pub(crate) fn continue_revision(&mut self, previous: u64) {
        self.revision = self.revision.max(previous) + 1;
    }

    pub(crate) fn file_states(&self) -> &ProjectInventory {
        &self.states
    }

    /// The file states, for a reader that outlives a borrow of the store.
    pub(crate) fn shared_file_states(&self) -> Arc<ProjectInventory> {
        Arc::clone(&self.states)
    }

    /// Record filesystem metadata without changing sources or the revision.
    pub(crate) fn set_file_state(&mut self, path: Utf8PathBuf, state: ProjectFileState) {
        Arc::make_mut(&mut self.states).insert(salp_fs::normalize_path_separators(path), state);
    }

    pub(crate) fn remove_file_state(&mut self, path: &Utf8Path) {
        Arc::make_mut(&mut self.states).remove(path);
    }

    pub(crate) fn replace_file_states(&mut self, states: BTreeMap<PathKey, ProjectFileState>) {
        self.states = Arc::new(ProjectInventory::new(states));
    }

    fn lanes_of(&self, path: &PathKey) -> Lanes {
        if let Some(lanes) = self.others.get(path) {
            return lanes.clone();
        }
        let text = |lane: Option<&salp_revision::Revision>| lane.cloned().map(SourceContent::Text);
        Lanes {
            disk: text(self.inputs.disk(path.as_str())),
            overlay: text(self.inputs.overlay(path.as_str())),
        }
    }

    /// Route `lanes` to the inputs when both are text, else to `others`.
    /// A text overlay over binary saved content still reaches the queries.
    fn put(&mut self, path: PathKey, lanes: Lanes) {
        let binary = |lane: &Option<SourceContent>| matches!(lane, Some(SourceContent::Binary(_)));
        if binary(&lanes.disk) || binary(&lanes.overlay) {
            let overlay = match lanes.effective() {
                Some(SourceContent::Text(text)) => Some(text.clone()),
                _ => None,
            };
            self.others.insert(path.clone(), lanes);
            if let Some(overlay) = overlay {
                self.inputs
                    .set_lanes(&mut self.db, path.as_str(), None, Some(overlay));
            } else {
                self.inputs.remove(&mut self.db, path.as_str());
            }
            return;
        }
        self.others.remove(&path);
        self.inputs.set_lanes(
            &mut self.db,
            path.as_str(),
            text(lanes.disk.as_ref()),
            text(lanes.overlay.as_ref()),
        );
    }

    /// Every path with a source, with its lanes, in path order.
    fn all_lanes(&self) -> BTreeMap<PathKey, Lanes> {
        let mut lanes = self
            .inputs
            .lanes()
            .map(|(path, disk, overlay)| {
                let text =
                    |lane: Option<&salp_revision::Revision>| lane.cloned().map(SourceContent::Text);
                (
                    PathKey::new(path),
                    Lanes {
                        disk: text(disk),
                        overlay: text(overlay),
                    },
                )
            })
            .collect::<BTreeMap<_, _>>();
        lanes.extend(
            self.others
                .iter()
                .map(|(path, lanes)| (path.clone(), lanes.clone())),
        );
        lanes
    }

    /// The overlay, else the saved source.
    pub(crate) fn effective_source(&self, path: &Utf8Path) -> Option<SourceContent> {
        let path = key(path);
        if let Some(lanes) = self.others.get(&path) {
            return lanes.effective().cloned();
        }
        self.inputs
            .effective(path.as_str())
            .cloned()
            .map(SourceContent::Text)
    }

    /// The effective text, without a copy.
    pub fn source_text(&self, path: &Utf8Path) -> Option<&str> {
        let path = key(path);
        match self.others.get(&path) {
            Some(lanes) => lanes.effective().and_then(SourceContent::text),
            None => self.inputs.effective(path.as_str()).map(|text| &**text),
        }
    }

    /// Whether `path` has an effective source in this store (zero copy).
    pub(crate) fn has_effective_source(&self, path: &Utf8Path) -> bool {
        let path = salp_fs::canonical_path_str(path.as_str());
        if let Some(lanes) = self.others.get(salp_fs::PathStr::new(&path)) {
            return lanes.effective().is_some();
        }
        self.inputs.effective(&path).is_some()
    }

    /// The effective source as a shared allocation (zero copy).
    pub(crate) fn shared_effective_source(&self, path: &Utf8Path) -> Option<salp_fs::SharedSource> {
        let path = salp_fs::canonical_path_str(path.as_str());
        if let Some(lanes) = self.others.get(salp_fs::PathStr::new(&path)) {
            return lanes.effective().map(|content| match content {
                SourceContent::Text(text) => salp_fs::SharedSource::Text(text.clone()),
                SourceContent::Binary(bytes) => salp_fs::SharedSource::Binary(Arc::clone(bytes)),
            });
        }
        self.inputs
            .effective(&path)
            .map(|text| salp_fs::SharedSource::Text(text.clone()))
    }

    /// All captured effective source paths under `root`.
    pub(crate) fn effective_paths_under(&self, root: &Utf8Path) -> Vec<Utf8PathBuf> {
        let mut paths = Vec::new();
        for (path, _) in self.inputs.members() {
            let utf8 = Utf8Path::new(path);
            if utf8.starts_with(root) {
                paths.push(utf8.to_owned());
            }
        }
        for (path, lanes) in &self.others {
            if lanes.effective().is_some() && path.as_path().starts_with(root) {
                paths.push(path.to_path_buf());
            }
        }
        paths
    }

    pub(crate) fn overlay_source(&self, path: &Utf8Path) -> Option<SourceContent> {
        self.lanes_of(&key(path)).overlay
    }

    pub fn has_overlay(&self, path: &Utf8Path) -> bool {
        let path = key(path);
        match self.others.get(&path) {
            Some(lanes) => lanes.overlay.is_some(),
            None => self.inputs.overlay(path.as_str()).is_some(),
        }
    }

    pub(crate) fn overlay(&self, path: &Utf8Path) -> Option<SourceContent> {
        self.lanes_of(&key(path)).overlay
    }

    pub(crate) fn disk_source(&self, path: &Utf8Path) -> Option<SourceContent> {
        self.lanes_of(&key(path)).disk
    }

    /// Whether a source lies strictly below the canonical `root`.
    pub(crate) fn any_source_below(&self, root: &str) -> bool {
        self.states.as_map().any_below(root)
    }

    pub fn overlays(&self) -> BTreeMap<PathKey, SourceContent> {
        let mut overlays = self
            .inputs
            .lanes()
            .filter_map(|(path, _, overlay)| {
                Some((PathKey::new(path), SourceContent::Text(overlay?.clone())))
            })
            .collect::<BTreeMap<_, _>>();
        overlays.extend(
            self.others
                .iter()
                .filter_map(|(path, lanes)| Some((path.clone(), lanes.overlay.clone()?))),
        );
        overlays
    }

    /// Effective sources at the current revision. Later changes replace
    /// shared entries and cannot reach the snapshot.
    pub fn snapshot(&self) -> SourceSnapshot {
        let texts = self
            .inputs
            .lanes()
            .filter_map(|(path, disk, overlay)| {
                let text = overlay.or(disk)?.clone();
                Some((PathKey::new(path), SourceContent::Text(text)))
            })
            // A text overlay over binary content is in both.
            .filter(|(path, _)| !self.others.contains_key(path));
        let others = self
            .others
            .iter()
            .filter_map(|(path, lanes)| Some((path.clone(), lanes.effective()?.clone())));
        let mut sources = Vec::with_capacity(self.inputs.len() + self.others.len());
        sources.extend(texts.chain(others));
        // The inputs are in text order, where `a-b` precedes `a/b`.
        sources.sort_by(|left, right| left.0.cmp(&right.0));
        SourceSnapshot::from_sorted(self.revision, sources.into_iter())
    }

    /// [`Self::snapshot`] of only `paths`.
    pub fn snapshot_paths<'a>(
        &self,
        paths: impl IntoIterator<Item = &'a PathKey>,
    ) -> SourceSnapshot {
        let sources = paths
            .into_iter()
            .filter_map(|path| Some((path.clone(), self.effective_source(path)?)))
            .collect::<BTreeMap<_, _>>();
        SourceSnapshot::from_sorted(self.revision, sources.into_iter())
    }

    /// Apply one batch of changes as one revision and return the changed
    /// paths, sorted. Removing an overlay restores the saved source; removing
    /// a path drops both lanes.
    pub fn apply_source_changes(
        &mut self,
        changes: impl IntoIterator<Item = ProjectChange>,
    ) -> Vec<Utf8PathBuf> {
        let mut changed = Vec::new();
        for change in changes {
            let path = key(change.path());
            let mut lanes = self.lanes_of(&path);
            match change {
                ProjectChange::Directory(_) => continue,
                ProjectChange::Upsert { source, .. } => lanes.disk = Some(source),
                ProjectChange::EditorOverlay { source, .. } => lanes.overlay = Some(source),
                ProjectChange::EditorOverlayRemoval(_) if lanes.disk.is_some() => {
                    lanes.overlay = None
                }
                ProjectChange::EditorOverlayRemoval(_) | ProjectChange::Remove(_) => {
                    lanes = Lanes::default()
                }
            }
            let states = Arc::make_mut(&mut self.states);
            match lanes.effective() {
                Some(source) => states.insert(path.to_path_buf(), state_of(source)),
                None => {
                    states.remove(&path);
                }
            }
            self.put(path.clone(), lanes);
            changed.push(path.into_path_buf());
        }
        if !changed.is_empty() {
            self.revision += 1;
        }
        changed.sort();
        changed.dedup();
        changed
    }

    /// Replace every saved source while keeping overlays: the hydrate of a
    /// full build.
    pub fn set_disk_sources(&mut self, next: BTreeMap<PathKey, SourceContent>) {
        let current = self.all_lanes();
        if current.is_empty() && self.states.as_map().is_empty() {
            if next.is_empty() {
                return;
            }
            self.revision += 1;
            self.replace_file_states(states_of(&next));
            for (path, source) in next {
                self.put(
                    path,
                    Lanes {
                        disk: Some(source),
                        overlay: None,
                    },
                );
            }
            return;
        }
        let mut changes = Vec::new();
        for (path, lanes) in &current {
            if lanes.disk.is_none() || next.contains_key(path) {
                continue;
            }
            if lanes.overlay.is_some() {
                // The overlay stays effective; only its saved lane goes.
                self.put(
                    path.clone(),
                    Lanes {
                        disk: None,
                        overlay: lanes.overlay.clone(),
                    },
                );
            } else {
                changes.push(ProjectChange::Remove(path.to_path_buf()));
            }
        }
        for (path, source) in next {
            if current.get(&path).and_then(|lanes| lanes.disk.as_ref()) != Some(&source) {
                changes.push(ProjectChange::Upsert {
                    path: path.into_path_buf(),
                    source,
                });
            }
        }
        self.apply_source_changes(changes);
    }

    /// Let `observe` add sources that the build of this revision read itself.
    /// They are part of it, so its outputs stay current.
    pub(crate) fn at_this_revision(&mut self, observe: impl FnOnce(&mut Self)) {
        let revision = self.revision;
        observe(self);
        self.revision = revision;
    }

    /// Put back a saved source without a new revision (rebuild rollback).
    pub(crate) fn restore_disk_source(&mut self, path: &Utf8Path, source: Option<SourceContent>) {
        let path = key(path);
        let mut lanes = self.lanes_of(&path);
        lanes.disk = source;
        self.put(path, lanes);
    }

    pub fn checkpoint_sources(&self) -> SourcesCheckpoint {
        SourcesCheckpoint {
            lanes: self.all_lanes(),
            states: self.states.clone(),
            revision: self.revision,
        }
    }

    /// Restore a checkpoint at a revision above both the live and the
    /// checkpointed one.
    pub fn restore_sources(&mut self, checkpoint: &SourcesCheckpoint) {
        for path in self.all_lanes().into_keys() {
            if !checkpoint.lanes.contains_key(&path) {
                self.put(path, Lanes::default());
            }
        }
        for (path, lanes) in &checkpoint.lanes {
            self.put(path.clone(), lanes.clone());
        }
        self.states = checkpoint.states.clone();
        self.revision = self.revision.max(checkpoint.revision) + 1;
    }

    /// Drop every saved source and file state, keeping overlays and their
    /// states, at a new revision. Input identities are kept.
    pub fn reset_saved_sources(&mut self) {
        let mut states = BTreeMap::new();
        for (path, lanes) in self.all_lanes() {
            if let Some(overlay) = &lanes.overlay {
                states.insert(path.clone(), state_of(overlay));
            }
            self.put(
                path,
                Lanes {
                    disk: None,
                    overlay: lanes.overlay,
                },
            );
        }
        self.replace_file_states(states);
        self.revision += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn upsert(path: &str, source: impl Into<SourceContent>) -> ProjectChange {
        ProjectChange::Upsert {
            path: path.into(),
            source: source.into(),
        }
    }

    fn overlay(path: &str, source: impl Into<SourceContent>) -> ProjectChange {
        ProjectChange::EditorOverlay {
            path: path.into(),
            source: source.into(),
        }
    }

    #[test]
    fn changes_update_file_states() {
        let mut sources = SourceCapture::new();
        let path = Utf8Path::new("BP/entities/one.json");
        sources.apply_source_changes([upsert(path.as_str(), "{}")]);
        assert!(sources.file_states().get(path).is_some());
        assert!(sources.file(path.as_str()).is_some());
        sources.apply_source_changes([ProjectChange::Remove(path.into())]);
        assert!(sources.file_states().get(path).is_none());
        assert!(sources.file(path.as_str()).is_none());
    }

    #[test]
    fn removing_an_overlay_restores_the_saved_source() {
        let mut sources = SourceCapture::new();
        let path = Utf8Path::new("BP/example.json");
        sources.apply_source_changes([upsert(path.as_str(), "{\"disk\":true}")]);
        sources.apply_source_changes([overlay(path.as_str(), "{\"overlay\":true}")]);
        assert_eq!(sources.source_text(path), Some("{\"overlay\":true}"));
        let file = sources.file(path.as_str()).unwrap();
        assert_eq!(file.revision(sources.db()).as_ref(), "{\"overlay\":true}");
        sources.apply_source_changes([ProjectChange::EditorOverlayRemoval(path.into())]);
        assert_eq!(sources.source_text(path), Some("{\"disk\":true}"));
        assert_eq!(sources.file(path.as_str()), Some(file));
        assert_eq!(file.revision(sources.db()).as_ref(), "{\"disk\":true}");
        assert_eq!(
            sources.file_states().get(path),
            Some(&state_of(&"{\"disk\":true}".into()))
        );
    }

    #[test]
    fn query_inputs_share_the_stored_allocation() {
        let mut sources = SourceCapture::new();
        let text = salp_revision::Revision::from("{}");
        sources.apply_source_changes([upsert("BP/a.json", SourceContent::Text(text.clone()))]);
        let file = sources.file("BP/a.json").unwrap();
        assert!(file.revision(sources.db()).same(&text));
        // An equal saved text keeps the allocation and the input.
        sources.set_disk_sources(BTreeMap::from([(PathKey::from("BP/a.json"), "{}".into())]));
        assert_eq!(sources.file("BP/a.json"), Some(file));
        assert!(file.revision(sources.db()).same(&text));
    }

    #[test]
    fn removing_an_overlay_only_source_removes_it() {
        let mut sources = SourceCapture::new();
        let path = Utf8Path::new("BP/new.json");
        sources.apply_source_changes([overlay(path.as_str(), "{}")]);
        sources.apply_source_changes([ProjectChange::EditorOverlayRemoval(path.into())]);
        assert!(sources.effective_source(path).is_none());
        assert!(sources.file_states().get(path).is_none());
    }

    #[test]
    fn binary_lanes_are_not_query_inputs_and_hand_text_back() {
        let mut sources = SourceCapture::new();
        let path = Utf8Path::new("RP/textures/a.png");
        sources.apply_source_changes([upsert(path.as_str(), vec![1, 2, 255])]);
        assert!(sources.file(path.as_str()).is_none());
        sources.apply_source_changes([overlay(path.as_str(), vec![9, 255])]);
        sources.apply_source_changes([ProjectChange::EditorOverlayRemoval(path.into())]);
        assert_eq!(
            sources
                .effective_source(path)
                .as_ref()
                .map(SourceContent::bytes),
            Some([1, 2, 255].as_slice())
        );

        // A binary overlay hides saved text from the queries until it goes.
        let text = Utf8Path::new("BP/a.json");
        sources.apply_source_changes([upsert(text.as_str(), "{}")]);
        sources.apply_source_changes([overlay(text.as_str(), vec![0, 255])]);
        assert!(sources.file(text.as_str()).is_none());
        assert!(sources.source_text(text).is_none());
        sources.apply_source_changes([ProjectChange::EditorOverlayRemoval(text.into())]);
        assert_eq!(sources.source_text(text), Some("{}"));
        assert!(sources.file(text.as_str()).is_some());

        // A text overlay over binary saved content is still a query input.
        let saved_binary = Utf8Path::new("BP/b.json");
        sources.apply_source_changes([upsert(saved_binary.as_str(), vec![0, 255])]);
        sources.apply_source_changes([overlay(saved_binary.as_str(), "{\"a\":1}")]);
        assert_eq!(sources.source_text(saved_binary), Some("{\"a\":1}"));
        assert!(sources.file(saved_binary.as_str()).is_some());
        assert_eq!(
            sources
                .disk_source(saved_binary)
                .as_ref()
                .map(SourceContent::bytes),
            Some([0, 255].as_slice())
        );
        sources.apply_source_changes([ProjectChange::EditorOverlayRemoval(saved_binary.into())]);
        assert!(sources.file(saved_binary.as_str()).is_none());
    }

    #[test]
    fn batches_have_one_revision_and_a_replacement_continues_it() {
        let mut sources = SourceCapture::new();
        assert_eq!(sources.revision(), 0);
        sources.apply_source_changes([upsert("a.json", "{}"), upsert("b.json", "{}")]);
        assert_eq!(sources.revision(), 1);
        sources.apply_source_changes([]);
        assert_eq!(sources.revision(), 1);
        let mut replacement = SourceCapture::new();
        replacement.continue_revision(sources.revision());
        assert_eq!(replacement.revision(), 2);
    }

    #[test]
    fn a_checkpoint_restores_lanes_and_states_at_a_new_revision() {
        let mut sources = SourceCapture::new();
        let path = Utf8Path::new("BP/a.json");
        sources.apply_source_changes([upsert(path.as_str(), "one")]);
        let checkpoint = sources.checkpoint_sources();
        let state = sources.file_states().get(path).cloned();
        sources.reset_saved_sources();
        sources.apply_source_changes([upsert(path.as_str(), "two"), upsert("BP/b.json", "{}")]);
        sources.restore_sources(&checkpoint);
        assert_eq!(sources.source_text(path), Some("one"));
        assert!(sources
            .effective_source(Utf8Path::new("BP/b.json"))
            .is_none());
        assert!(sources.file("BP/b.json").is_none());
        assert_eq!(sources.file_states().get(path).cloned(), state);
        assert!(sources.revision() > checkpoint.revision);
    }

    #[test]
    fn a_reset_keeps_overlays() {
        let mut sources = SourceCapture::new();
        sources.apply_source_changes([upsert("BP/a.json", "disk"), upsert("BP/b.json", "disk")]);
        sources.apply_source_changes([overlay("BP/a.json", "draft")]);
        let revision = sources.revision();
        sources.reset_saved_sources();
        assert!(sources.revision() > revision);
        assert_eq!(
            sources.source_text(Utf8Path::new("BP/a.json")),
            Some("draft")
        );
        assert!(sources
            .effective_source(Utf8Path::new("BP/b.json"))
            .is_none());
        assert_eq!(sources.file_states().as_map().len(), 1);
    }

    #[test]
    fn snapshots_share_storage_and_survive_later_changes() {
        let bytes: Arc<[u8]> = Arc::from([0xffu8, 1, 2].as_slice());
        let mut sources = SourceCapture::new();
        sources.apply_source_changes([
            upsert("RP/a.png", SourceContent::Binary(bytes.clone())),
            upsert("BP/a.json", "disk"),
            upsert("BP/b.json", "other"),
        ]);
        let snapshot = sources.snapshot();
        match snapshot.content(Utf8Path::new("RP/a.png")).unwrap() {
            SourceContent::Binary(shared) => assert!(Arc::ptr_eq(shared, &bytes)),
            _ => panic!("expected binary"),
        }
        assert!(snapshot.source(Utf8Path::new("RP/a.png")).is_none());
        sources.apply_source_changes([overlay("BP/a.json", "overlay")]);
        assert_eq!(snapshot.source(Utf8Path::new("BP/a.json")), Some("disk"));
        assert_eq!(
            sources.source_text(Utf8Path::new("BP/a.json")),
            Some("overlay")
        );

        let paths = [PathKey::from("BP/a.json"), PathKey::from("missing.json")];
        let partial = sources.snapshot_paths(&paths);
        assert_eq!(partial.revision, sources.revision());
        assert_eq!(partial.len(), 1);
        assert_eq!(partial.source(Utf8Path::new("BP/a.json")), Some("overlay"));
    }

    #[test]
    fn a_snapshot_merges_text_and_binary_lanes_in_path_order() {
        let mut sources = SourceCapture::new();
        sources.apply_source_changes([
            upsert("a-b.json", "sibling"),
            upsert("a/b.json", "nested"),
            upsert("a/c.png", vec![0, 255]),
            upsert("a/d.json", vec![1, 255]),
            overlay("a/d.json", "text"),
        ]);
        let snapshot = sources.snapshot();
        let entries = snapshot
            .entries()
            .map(|(path, source)| (path.as_str(), source.bytes()));
        assert!(entries.eq([
            ("a/b.json", b"nested".as_slice()),
            ("a/c.png", &[0, 255]),
            ("a/d.json", b"text"),
            ("a-b.json", b"sibling"),
        ]));
        assert!(sources.has_overlay("a/d.json".into()));
        assert!(!sources.has_overlay("a/b.json".into()));
    }

    #[test]
    fn replacing_saved_sources_keeps_overlays_and_matches_incremental_changes() {
        let mut sources = SourceCapture::new();
        sources.apply_source_changes([upsert("BP/a.json", "disk-v1"), upsert("BP/gone.json", "x")]);
        sources.apply_source_changes([
            overlay("BP/a.json", "overlay"),
            overlay("BP/draft.json", "d"),
        ]);
        sources.set_disk_sources(BTreeMap::from([(
            PathKey::from("BP/a.json"),
            "disk-v2".into(),
        )]));
        assert_eq!(
            sources.source_text(Utf8Path::new("BP/a.json")),
            Some("overlay")
        );
        assert_eq!(
            sources.lanes_of(&PathKey::from("BP/a.json")).disk,
            Some("disk-v2".into())
        );
        assert!(sources
            .effective_source(Utf8Path::new("BP/gone.json"))
            .is_none());
        assert_eq!(
            sources.source_text(Utf8Path::new("BP/draft.json")),
            Some("d")
        );

        let next = BTreeMap::from([
            (PathKey::from("BP/a.json"), SourceContent::from("one")),
            (PathKey::from("BP/b.bin"), SourceContent::from(vec![0, 255])),
        ]);
        let mut bulk = SourceCapture::new();
        let mut incremental = SourceCapture::new();
        bulk.set_disk_sources(next.clone());
        incremental.apply_source_changes(
            next.into_iter()
                .map(|(path, source)| upsert(path.as_str(), source)),
        );
        assert_eq!(bulk.revision(), incremental.revision());
        assert_eq!(bulk.all_lanes(), incremental.all_lanes());
        assert_eq!(bulk.file_states(), incremental.file_states());
        let mut empty = SourceCapture::new();
        empty.set_disk_sources(BTreeMap::new());
        assert_eq!(empty.revision(), 0);
    }
}
