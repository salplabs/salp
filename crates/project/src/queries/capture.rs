//! The build's source store and long-lived source [`Database`].
//!
//! Hosts keep one [`SourceCapture`] across overlay and disk updates. Its
//! [`SourceInputs`] holds the saved and overlay text of every source and one
//! [`SourceFile`] per path, so loads read the store itself and keep identity.

use std::sync::Arc;

use super::modules::{LoaderOptions, Loads};
use salp_source::{Database, SourceFile, SourceInputs};

/// Long-lived source database plus the build's source store: the
/// [`SourceInputs`] lanes, binary sources, file states and revision.
#[derive(Default)]
pub struct SourceCapture {
    pub(crate) scripts: crate::queries::script::ScriptInputs,
    db: Database,
    /// The retained load of each source.
    loads: Loads,
    /// Text lanes of every source: the only copy the build holds.
    inputs: SourceInputs,
    /// The text of files hooks generate. A keyspace of its own: a generated
    /// file never writes an authored file's lanes.
    generated: salp_source::GeneratedInputs,
    /// Each loader's options, built once per loader and shared by the loads
    /// of its files while they stay equal.
    loader_options: std::collections::HashMap<String, LoaderOptions>,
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
            .finish_non_exhaustive()
    }
}

impl SourceCapture {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn db(&self) -> &Database {
        &self.db
    }

    /// Share JSON parses with the other engines of this workspace root.
    pub fn share_artifacts(&mut self, store: Arc<salp_source::ArtifactStore>) {
        self.db.set_artifacts(store);
    }

    /// Inventory members in path order.
    pub fn files(&self) -> impl Iterator<Item = (&str, SourceFile)> + '_ {
        self.inputs.members()
    }

    pub fn file(&self, path: &str) -> Option<SourceFile> {
        self.inputs.file(path)
    }

    /// The options of `loader`, shared by its files.
    pub(crate) fn loader_options(
        &mut self,
        loader: Option<&salp_project_config::LoaderConfig>,
    ) -> LoaderOptions {
        let Some(loader) = loader else {
            return LoaderOptions::default();
        };
        let options = loader.options.as_ref();
        if let Some(cached) = self.loader_options.get(&loader.name) {
            if cached.matches(options) {
                return cached.clone();
            }
        }
        let options = LoaderOptions::new(options);
        self.loader_options
            .insert(loader.name.clone(), options.clone());
        options
    }

    /// Load `file`, authored or generated, with a pure builtin; an unchanged
    /// source shares its retained load.
    pub(crate) fn load(
        &mut self,
        file: SourceFile,
        loader: salp_project_config::builtins::BuiltinLoader,
        mode: salp_project_config::BuildMode,
        options: LoaderOptions,
    ) -> Result<salp_pipeline::LoadOutput, super::BuildQueryError> {
        self.loads.load(&self.db, file, loader, mode, options)
    }

    /// The input holding the text a hook generated at `path`; setting the
    /// same text again keeps its identity and starts no revision.
    pub(crate) fn generated_source(&mut self, path: &str, text: &str) -> SourceFile {
        self.generated.source(&mut self.db, path, text)
    }

    /// Free the generated inputs of paths `live` rejects for reuse, with
    /// their loads.
    pub(crate) fn release_generated(&mut self, live: impl Fn(&str) -> bool) {
        let before = self.db.generation();
        self.generated.release(&mut self.db, live);
        for released in self.db.changed_since(before) {
            self.loads.forget(released);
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
        assert_eq!(second.revision(capture.db()).as_ref(), "{\"x\":1}");
        assert!(second.overlay(capture.db()));
        assert_eq!(second.path(capture.db()), "BP/a.json");
        assert!(capture.files().eq([("BP/a.json", second)]));
    }

    #[test]
    fn edits_keep_membership_and_untouched_sources() {
        let mut capture = SourceCapture::new();
        capture.apply_source_changes((0..1000).map(|i| upsert(&format!("BP/{i}.json"), "{}")));
        let membership: Vec<_> = capture.files().map(|(_, file)| file).collect();
        let peer = capture.file("BP/999.json").unwrap();
        capture.apply_source_changes([ProjectChange::EditorOverlay {
            path: "BP/0.json".into(),
            source: "{\"edited\":true}".into(),
        }]);
        assert!(capture.files().map(|(_, file)| file).eq(membership));
        assert_eq!(capture.file("BP/999.json"), Some(peer));
        assert_eq!(peer.revision(capture.db()).as_ref(), "{}");
        assert!(*capture.file("BP/0.json").unwrap().overlay(capture.db()));
        capture.apply_source_changes([
            ProjectChange::Remove("BP/0.json".into()),
            upsert("BP/new.json", "{}"),
        ]);
        assert!(capture.file("BP/0.json").is_none());
        assert!(capture.file("BP/new.json").is_some());
        assert_eq!(capture.files().count(), 1000);
    }
}
