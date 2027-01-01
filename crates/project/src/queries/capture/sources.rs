//! File states derived from the build's workspace snapshot.

use std::collections::BTreeMap;
use std::sync::Arc;

use camino::{Utf8Path, Utf8PathBuf};
use salp_cache::{ProjectFileState, ProjectInventory};
use salp_fs::{FsMetadata, PathKey, PathSubtreeExt};
use salp_workspace::{SourceContent, SourceSnapshot};

use super::SourceCapture;

/// The inputs to restore if a new configuration fails to build.
#[derive(Debug, Clone)]
pub struct SourcesCheckpoint {
    view: SourceSnapshot,
    states: Arc<ProjectInventory>,
}

fn state_of(source: &SourceContent) -> ProjectFileState {
    crate::build::fingerprint::source_state_from_source(source, None)
}

fn states_of(sources: &BTreeMap<PathKey, SourceContent>) -> BTreeMap<PathKey, ProjectFileState> {
    let state = |(path, source): (&PathKey, &SourceContent)| (path.clone(), state_of(source));
    #[cfg(feature = "native")]
    if crate::cache::should_hash_in_parallel(sources.values().map(|source| match source {
        SourceContent::Text(text) => text.len(),
        SourceContent::Binary(bytes) => bytes.len(),
    })) {
        use rayon::prelude::*;
        let sources: Vec<_> = sources.iter().collect();
        let states: Vec<_> = sources.into_par_iter().map(state).collect();
        return states.into_iter().collect();
    }
    sources.iter().map(state).collect()
}

impl SourceCapture {
    /// One-shot discovery supplies unique files in canonical PathKey order.
    pub(crate) fn from_disk_batch(
        revision: u64,
        entries: impl Iterator<Item = (PathKey, SourceContent, ProjectFileState)>,
    ) -> Self {
        let mut states = Vec::with_capacity(entries.size_hint().0);
        let sources = entries.map(|(path, source, state)| {
            states.push((path.clone(), state));
            (path, source)
        });
        Self {
            view: SourceSnapshot::from_sorted(revision, sources),
            states: Arc::new(ProjectInventory::new(states.into_iter().collect())),
            ..Self::default()
        }
    }

    /// Increases with every applied batch of source changes. Files that a build
    /// reads itself don't change it.
    pub fn revision(&self) -> u64 {
        self.view.revision
    }

    /// Continue counting after `previous`, so that permits for the previous
    /// configuration aren't valid for these sources.
    pub(crate) fn continue_revision(&mut self, previous: u64) {
        self.view.revision = self.revision().max(previous) + 1;
    }

    pub(crate) fn file_states(&self) -> &ProjectInventory {
        &self.states
    }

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

    pub fn source_text(&self, path: &Utf8Path) -> Option<&str> {
        self.view.source(path)
    }

    pub(crate) fn effective_paths_under(&self, root: &Utf8Path) -> Vec<Utf8PathBuf> {
        self.view
            .entries()
            .map(|(key, _)| Utf8Path::new(key.as_str()))
            .filter(|path| path.starts_with(root))
            .map(Utf8Path::to_path_buf)
            .collect()
    }

    pub fn has_overlay(&self, path: &Utf8Path) -> bool {
        self.view.overlay(path).is_some()
    }

    pub(crate) fn any_source_below(&self, root: &str) -> bool {
        self.states.as_map().any_below(root)
    }

    pub fn overlays(&self) -> BTreeMap<PathKey, SourceContent> {
        self.view
            .overlays()
            .map(|(key, source)| (PathKey::new(key.as_str()), source.clone()))
            .collect()
    }

    /// Update the file state of `path` from its current contents. Call this
    /// once, after both the saved source and the overlay are set, because it
    /// hashes the contents.
    pub(crate) fn refresh_state(&mut self, path: &Utf8Path, metadata: Option<&FsMetadata>) {
        let states = Arc::make_mut(&mut self.states);
        match self.view.content(path) {
            Some(source) => states.insert(
                path.to_owned(),
                crate::build::fingerprint::source_state_from_source(source, metadata),
            ),
            None => {
                states.remove(path);
            }
        }
    }

    pub fn set_disk_sources(&mut self, next: BTreeMap<PathKey, SourceContent>) {
        if self.view.is_empty() && self.states.as_map().is_empty() {
            if !next.is_empty() {
                self.replace_file_states(states_of(&next));
                self.view = SourceSnapshot::from_sorted(self.revision() + 1, next.into_iter());
            }
            return;
        }
        let changed = self.view.replace_saved(next);
        for path in &changed {
            self.refresh_state(path, None);
        }
    }

    /// Add a file that a script imported from outside the discovered sources.
    /// The revision stays the same, because no source changed.
    pub(crate) fn add_import(&mut self, path: &Utf8Path, source: SourceContent) {
        let state = state_of(&source);
        let key = PathKey::from(path);
        self.view.set_saved(&key, Some(source));
        self.set_file_state(key.into_path_buf(), state);
    }

    pub fn checkpoint_sources(&self) -> SourcesCheckpoint {
        SourcesCheckpoint {
            view: self.snapshot(),
            states: self.states.clone(),
        }
    }

    /// Restore the sources of `checkpoint`. The revision still increases, so
    /// that earlier permits don't become valid again.
    pub fn restore_sources(&mut self, checkpoint: &SourcesCheckpoint) {
        let previous = self.revision();
        self.view = checkpoint.view.clone();
        self.states = checkpoint.states.clone();
        self.continue_revision(previous);
    }

    pub fn reset_saved_sources(&mut self) {
        self.view.clear_saved();
        let states = self
            .view
            .overlays()
            .map(|(key, source)| (PathKey::new(key.as_str()), state_of(source)))
            .collect();
        self.replace_file_states(states);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn changes_update_file_states() {
        let mut sources = SourceCapture::new();
        let path = Utf8Path::new("BP/entities/one.json");
        sources.save(path.as_str(), "{}");
        assert!(sources.file_states().get(path).is_some());
        assert_eq!(sources.view.source(path), Some("{}"));
        sources.remove(path.as_str());
        assert!(sources.file_states().get(path).is_none());
        assert!(sources.view.content(path).is_none());
    }

    #[test]
    fn removing_an_overlay_restores_the_saved_source() {
        let mut sources = SourceCapture::new();
        let path = Utf8Path::new("BP/example.json");
        sources.save(path.as_str(), "{\"disk\":true}");
        sources.edit(path.as_str(), "{\"overlay\":true}");
        assert_eq!(sources.source_text(path), Some("{\"overlay\":true}"));
        let open = sources.snapshot();
        let saved = open.saved(path).unwrap();
        assert_eq!(
            open.overlay(path).unwrap().text(),
            Some("{\"overlay\":true}")
        );
        sources.close(path.as_str());
        assert_eq!(sources.source_text(path), Some("{\"disk\":true}"));
        assert!(std::ptr::eq(sources.view.content(path).unwrap(), saved));
        assert_eq!(saved.text(), Some("{\"disk\":true}"));
        assert_eq!(
            sources.file_states().get(path),
            Some(&state_of(&"{\"disk\":true}".into()))
        );
    }

    #[test]
    fn equal_saved_text_keeps_its_page_and_revision() {
        let mut sources = SourceCapture::new();
        let text = salp_revision::Revision::from("{}");
        sources.save("BP/a.json", SourceContent::Text(text.clone()));
        let before = sources.snapshot();
        let file = before.content("BP/a.json".into()).unwrap();
        assert!(file.revision().unwrap().same(&text));
        sources.set_disk_sources(BTreeMap::from([(PathKey::from("BP/a.json"), "{}".into())]));
        let after = sources.view.content("BP/a.json".into()).unwrap();
        assert!(std::ptr::eq(file, after));
        assert!(after.revision().unwrap().same(&text));
    }

    #[test]
    fn removing_an_overlay_only_source_removes_it() {
        let mut sources = SourceCapture::new();
        let path = Utf8Path::new("BP/new.json");
        sources.edit(path.as_str(), "{}");
        sources.close(path.as_str());
        assert!(sources.view.content(path).is_none());
        assert!(sources.file_states().get(path).is_none());
    }

    #[test]
    fn closing_an_edit_restores_the_original_text_or_bytes() {
        let mut sources = SourceCapture::new();
        let path = Utf8Path::new("RP/textures/a.png");
        sources.save(path.as_str(), vec![1, 2, 255]);
        assert!(sources.view.content(path).unwrap().revision().is_none());
        sources.edit(path.as_str(), vec![9, 255]);
        sources.close(path.as_str());
        assert_eq!(sources.view.bytes(path), Some([1, 2, 255].as_slice()));

        // A binary overlay hides the saved text until it is closed.
        let text = Utf8Path::new("BP/a.json");
        sources.save(text.as_str(), "{}");
        sources.edit(text.as_str(), vec![0, 255]);
        assert!(sources.view.content(text).unwrap().revision().is_none());
        assert!(sources.source_text(text).is_none());
        sources.close(text.as_str());
        assert_eq!(sources.source_text(text), Some("{}"));
        assert!(sources.view.content(text).unwrap().revision().is_some());

        // A text overlay over binary saved content still has a revision.
        let saved_binary = Utf8Path::new("BP/b.json");
        sources.save(saved_binary.as_str(), vec![0, 255]);
        sources.edit(saved_binary.as_str(), "{\"a\":1}");
        assert_eq!(sources.source_text(saved_binary), Some("{\"a\":1}"));
        let mixed = sources.snapshot();
        assert!(mixed.content(saved_binary).unwrap().revision().is_some());
        assert_eq!(
            mixed.saved(saved_binary).map(SourceContent::bytes),
            Some([0, 255].as_slice())
        );
        sources.close(saved_binary.as_str());
        assert!(sources
            .view
            .content(saved_binary)
            .unwrap()
            .revision()
            .is_none());
    }

    #[test]
    fn batches_have_one_revision_and_a_replacement_continues_it() {
        let mut sources = SourceCapture::new();
        assert_eq!(sources.revision(), 0);
        let files = ["a.json", "b.json"].map(|path| (path.into(), "{}".into()));
        sources.set_disk_sources(files.into());
        assert_eq!(sources.revision(), 1);
        let mut replacement = SourceCapture::new();
        replacement.continue_revision(sources.revision());
        assert_eq!(replacement.revision(), 2);
    }

    #[test]
    fn a_checkpoint_restores_lanes_and_states_at_a_new_revision() {
        let mut sources = SourceCapture::new();
        let path = Utf8Path::new("BP/a.json");
        sources.save(path.as_str(), "one");
        let checkpoint = sources.checkpoint_sources();
        let state = sources.file_states().get(path).cloned();
        sources.reset_saved_sources();
        sources.save(path.as_str(), "two");
        sources.save("BP/b.json", "{}");
        sources.restore_sources(&checkpoint);
        assert_eq!(sources.source_text(path), Some("one"));
        assert!(sources.view.content("BP/b.json".into()).is_none());
        assert!(sources.file_states().get("BP/b.json".into()).is_none());
        assert_eq!(sources.file_states().get(path).cloned(), state);
        assert!(sources.revision() > checkpoint.view.revision);
    }

    #[test]
    fn rollback_restores_the_hidden_save_and_the_unsaved_file() {
        let mut sources = SourceCapture::new();
        let path = Utf8Path::new("BP/a.json");
        let saved = SourceContent::from(vec![0xff, 1]);
        let draft = SourceContent::from("edited");
        sources.save(path.as_str(), saved.clone());
        sources.edit(path.as_str(), draft.clone());
        sources.edit("BP/new.json", "new");
        let checkpoint = sources.checkpoint_sources();
        let before = sources.snapshot();
        sources.reset_saved_sources();
        sources.save(path.as_str(), "replacement");
        sources.edit(path.as_str(), vec![0xfe]);
        sources.remove("BP/new.json");
        let failed = sources.snapshot();
        sources.restore_sources(&checkpoint);
        assert!(sources.revision() > failed.revision);
        assert!(sources.snapshot().entries().eq(before.entries()));
        assert!(sources.snapshot().content(path).unwrap().same(&draft));
        sources.close(path.as_str());
        assert!(sources.snapshot().content(path).unwrap().same(&saved));
        assert_eq!(sources.file_states().get(path), Some(&state_of(&saved)));
        assert_eq!(before.source(path), Some("edited"));
        assert_eq!(failed.bytes(path), Some([0xfe].as_slice()));
    }

    #[test]
    fn a_reset_keeps_overlays() {
        let mut sources = SourceCapture::new();
        sources.save("BP/a.json", "disk");
        sources.save("BP/b.json", "disk");
        sources.edit("BP/a.json", "draft");
        let revision = sources.revision();
        sources.reset_saved_sources();
        assert!(sources.revision() > revision);
        assert_eq!(
            sources.source_text(Utf8Path::new("BP/a.json")),
            Some("draft")
        );
        assert!(sources.view.content("BP/b.json".into()).is_none());
        assert_eq!(sources.file_states().as_map().len(), 1);
    }

    #[test]
    fn snapshots_share_storage_and_survive_later_changes() {
        let bytes: Arc<[u8]> = Arc::from([0xffu8, 1, 2].as_slice());
        let mut sources = SourceCapture::new();
        sources.save("RP/a.png", SourceContent::Binary(bytes.clone()));
        sources.save("BP/a.json", "disk");
        sources.save("BP/b.json", "other");
        let snapshot = sources.snapshot();
        match snapshot.content(Utf8Path::new("RP/a.png")).unwrap() {
            SourceContent::Binary(shared) => assert!(Arc::ptr_eq(shared, &bytes)),
            _ => panic!("expected binary"),
        }
        assert!(snapshot.source(Utf8Path::new("RP/a.png")).is_none());
        sources.edit("BP/a.json", "overlay");
        assert_eq!(snapshot.source(Utf8Path::new("BP/a.json")), Some("disk"));
        assert_eq!(
            sources.source_text(Utf8Path::new("BP/a.json")),
            Some("overlay")
        );

        let paths = [PathKey::from("BP/a.json"), PathKey::from("missing.json")];
        let current = sources.snapshot();
        assert_eq!(current.revision, sources.revision());
        let requested = paths.iter().filter_map(|path| current.content(path));
        assert!(requested.map(SourceContent::text).eq([Some("overlay")]));
        assert!(current.content(&paths[1]).is_none());
    }

    #[test]
    fn a_snapshot_merges_text_and_binary_lanes_in_path_order() {
        let mut sources = SourceCapture::new();
        sources.save("a-b.json", "sibling");
        sources.save("a/b.json", "nested");
        sources.save("a/c.png", vec![0, 255]);
        sources.save("a/d.json", vec![1, 255]);
        sources.edit("a/d.json", "text");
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
        sources.save("BP/a.json", "disk-v1");
        sources.save("BP/gone.json", "x");
        sources.edit("BP/a.json", "overlay");
        sources.edit("BP/draft.json", "d");
        sources.set_disk_sources(BTreeMap::from([(
            PathKey::from("BP/a.json"),
            "disk-v2".into(),
        )]));
        assert_eq!(
            sources.source_text(Utf8Path::new("BP/a.json")),
            Some("overlay")
        );
        assert_eq!(
            sources.view.saved("BP/a.json".into()).unwrap().text(),
            Some("disk-v2")
        );
        assert!(sources.view.content("BP/gone.json".into()).is_none());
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
        for (path, source) in next {
            incremental.save(path.as_str(), source);
        }
        assert!(bulk.view.entries().eq(incremental.view.entries()));
        assert!(bulk.view.overlays().eq(incremental.view.overlays()));
        assert_eq!(bulk.file_states(), incremental.file_states());
        let mut empty = SourceCapture::new();
        empty.set_disk_sources(BTreeMap::new());
        assert_eq!(empty.revision(), 0);
    }
}
