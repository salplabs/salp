//! The build's source store and long-lived [`SalpDatabase`].
//!
//! Hosts keep one [`SourceCapture`] across overlay and disk updates. Its
//! [`SourceInputs`] holds the saved and overlay text of every source and one
//! [`SourceFile`] per path (members of the build inventory and retained script
//! imports alike), so the queries read the store itself and keep identity.

use std::sync::Arc;

use salsa::Setter;

use super::inventory::SourceInventory;
use crate::queries::SalpDatabase;
use salp_source::{SourceFile, SourceInputs};

/// Long-lived salsa database plus the build's source store: the
/// [`SourceInputs`] lanes, binary sources, file states and revision.
#[derive(Default)]
pub struct SourceCapture {
    pub(crate) scripts: crate::queries::script::ScriptInputs,
    db: SalpDatabase,
    inventory: Option<SourceInventory>,
    /// Text lanes of every source: the only copy the build holds.
    inputs: SourceInputs,
    /// The text of files hooks generate. A keyspace of its own: a generated
    /// file never writes an authored file's lanes.
    generated: salp_source::GeneratedInputs,
    /// Each loader's options as the load query's key, built once per loader
    /// and reused while its options stay equal.
    loader_options:
        std::sync::Mutex<std::collections::HashMap<String, crate::queries::LoaderOptions>>,
    /// Lanes of paths with binary content, which are not query inputs.
    others: std::collections::BTreeMap<salp_fs::PathKey, sources::Lanes>,
    /// Shared so a script session can read it while it holds the store.
    states: Arc<salp_cache::ProjectInventory>,
    revision: u64,
}

mod sources;
pub use sources::SourcesCheckpoint;

impl std::fmt::Debug for SourceCapture {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SourceCapture")
            .field("files", &self.inputs.len())
            .field("has_inventory", &self.inventory.is_some())
            .finish_non_exhaustive()
    }
}

impl SourceCapture {
    #[cfg(test)]
    pub(crate) fn with_database(db: SalpDatabase) -> Self {
        Self {
            db,
            ..Self::default()
        }
    }

    pub fn new() -> Self {
        Self::default()
    }

    pub fn db(&self) -> &SalpDatabase {
        &self.db
    }

    /// Share JSON parses with the other engines of this workspace root.
    pub fn share_artifacts(&mut self, store: Arc<salp_source::ArtifactStore>) {
        share_artifacts(&mut self.db, store);
    }

    pub(crate) fn db_mut(&mut self) -> &mut SalpDatabase {
        &mut self.db
    }

    pub fn inventory(&self) -> Option<SourceInventory> {
        self.inventory
    }

    /// Inventory members in path order.
    pub fn files(&self) -> impl Iterator<Item = (&str, SourceFile)> + '_ {
        self.inputs.members()
    }

    pub fn file(&self, path: &str) -> Option<SourceFile> {
        self.inputs.file(path)
    }

    /// The options of `loader` as the load query's key.
    pub(crate) fn loader_options(
        &self,
        loader: Option<&salp_project_config::LoaderConfig>,
    ) -> crate::queries::LoaderOptions {
        let Some(loader) = loader else {
            return crate::queries::LoaderOptions::default();
        };
        let Ok(mut cache) = self.loader_options.lock() else {
            return crate::queries::LoaderOptions::new(loader.options.as_ref());
        };
        if let Some(cached) = cache.get(&loader.name) {
            if cached.matches(loader.options.as_ref()) {
                return cached.clone();
            }
        }
        let options = crate::queries::LoaderOptions::new(loader.options.as_ref());
        cache.insert(loader.name.clone(), options.clone());
        options
    }

    /// The input holding the text a hook generated at `path`; setting the
    /// same text again keeps its identity and starts no revision.
    pub(crate) fn generated_source(&mut self, path: &str, text: &str) -> SourceFile {
        self.generated.source(&mut self.db, path, text)
    }

    /// Free the generated inputs of paths `live` rejects for reuse.
    pub(crate) fn release_generated(&mut self, live: impl Fn(&str) -> bool) {
        self.generated.release(&mut self.db, live);
    }

    /// The input for a source read outside the inventory (a script import).
    /// It shares the inventory's identity for the path, so a later member
    /// reuses it, and it is retained across failed builds.
    pub(crate) fn retain_source(&mut self, path: &str, text: &str) -> SourceFile {
        self.inputs.retain(&mut self.db, path, text)
    }

    fn publish_inventory(&mut self, membership: bool) {
        match self.inventory {
            Some(inventory) if membership => {
                inventory
                    .set_files(&mut self.db)
                    .to(self.inputs.member_files());
            }
            Some(_) => {}
            None => {
                self.inventory = Some(SourceInventory::new(&self.db, self.inputs.member_files()));
            }
        }
    }
}

/// Attach `store` to `db`, replacing an earlier one.
fn share_artifacts(db: &mut SalpDatabase, store: Arc<salp_source::ArtifactStore>) {
    match salp_source::SharedArtifacts::try_get(db) {
        Some(shared) => {
            shared.set_store(db).to(store);
        }
        None => {
            salp_source::SharedArtifacts::new(db, store);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use salp_workspace::ProjectChange;

    fn upsert(path: &str, source: &str) -> ProjectChange {
        ProjectChange::Upsert {
            path: path.into(),
            source: source.into(),
        }
    }

    #[test]
    fn changes_reuse_source_file_identity() {
        let mut capture = SourceCapture::new();
        capture.apply_source_changes([upsert("BP/a.json", "{}")]);
        let first = capture.file("BP/a.json").expect("file");
        capture.apply_source_changes([ProjectChange::EditorOverlay {
            path: "BP/a.json".into(),
            source: "{\"x\":1}".into(),
        }]);
        let second = capture.file("BP/a.json").expect("file");
        assert_eq!(first, second);
        assert_eq!(second.content(capture.db()).as_ref(), "{\"x\":1}");
        assert!(second.overlay(capture.db()));
        let inventory = capture.inventory().expect("inventory");
        assert_eq!(second.path(capture.db()), "BP/a.json");
        assert_eq!(inventory.files(capture.db()).as_slice(), &[second]);
    }

    #[test]
    fn edits_keep_membership_storage_and_untouched_sources() {
        let mut capture = SourceCapture::new();
        capture.apply_source_changes((0..1000).map(|i| upsert(&format!("BP/{i}.json"), "{}")));
        let inventory = capture.inventory().unwrap();
        let membership = inventory.files(capture.db()).as_ptr();
        let peer = capture.file("BP/999.json").unwrap();
        capture.apply_source_changes([ProjectChange::EditorOverlay {
            path: "BP/0.json".into(),
            source: "{\"edited\":true}".into(),
        }]);
        assert_eq!(inventory.files(capture.db()).as_ptr(), membership);
        assert_eq!(capture.file("BP/999.json"), Some(peer));
        assert_eq!(peer.content(capture.db()).as_ref(), "{}");
        assert!(*capture.file("BP/0.json").unwrap().overlay(capture.db()));
        capture.apply_source_changes([
            ProjectChange::Remove("BP/0.json".into()),
            upsert("BP/new.json", "{}"),
        ]);
        assert!(capture.file("BP/0.json").is_none());
        assert!(capture.file("BP/new.json").is_some());
        assert_eq!(inventory.files(capture.db()).len(), 1000);
    }
}
