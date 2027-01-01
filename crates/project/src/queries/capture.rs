//! The sources a build reads and the data it reuses in the next build.

use std::collections::HashMap;
use std::sync::Arc;

use super::modules::LoaderOptions;
use salp_revision::Revision;
use salp_workspace::SourceSnapshot;

/// The inputs of the last build and the permit to commit its output.
///
/// [`Self::change_inputs`] removes the permit before the inputs change. A permit
/// therefore always belongs to the current inputs, and they can be changed in
/// place instead of copied.
#[derive(Default)]
pub(crate) struct BuildRecord {
    inputs: SourceCapture,
    permit: Option<salp_protocol::CommitPermit>,
}

impl BuildRecord {
    pub(crate) fn new(inputs: SourceCapture) -> Self {
        Self {
            inputs,
            permit: None,
        }
    }

    pub(crate) fn inputs(&self) -> &SourceCapture {
        &self.inputs
    }

    pub(crate) fn change_inputs(&mut self) -> &mut SourceCapture {
        self.permit = None;
        #[cfg(not(target_arch = "wasm32"))]
        {
            self.inputs.read_started_ns = None;
        }
        &mut self.inputs
    }

    /// Issue a permit for the current inputs. Its session id is different for
    /// every build, so a permit of an earlier build isn't accepted even if the
    /// source revision is the same.
    pub(crate) fn issue_permit(&mut self, owner: &str) {
        use std::fmt::Write;
        use std::sync::atomic::{AtomicU64, Ordering};

        static NEXT: AtomicU64 = AtomicU64::new(1);
        let mut session = String::with_capacity(owner.len() + 17);
        let _ = write!(
            session,
            "{owner}:{:x}",
            NEXT.fetch_add(1, Ordering::Relaxed)
        );
        self.permit = Some(salp_protocol::CommitPermit {
            session,
            revision: self.inputs.revision(),
        });
    }

    pub(crate) fn permit(&self) -> Option<&salp_protocol::CommitPermit> {
        self.permit.as_ref()
    }
}

/// The sources of a build session and the data derived from them. Generated
/// files are stored separately, so they can't replace an authored file with the
/// same path.
#[derive(Default)]
pub struct SourceCapture {
    pub(crate) scripts: crate::queries::script::ScriptInputs,
    pub(crate) view: SourceSnapshot,
    /// When the last discovery of the sources started. Files that were modified
    /// shortly before that can't be recognized by their metadata later. `None`
    /// after any change, because the time then no longer applies to all
    /// sources.
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) read_started_ns: Option<u128>,
    generated: HashMap<Box<str>, Revision>,
    /// Each loader's options, built once per loader and shared by the loads
    /// of its files while they stay equal.
    loader_options: HashMap<String, LoaderOptions>,
    /// Shared, so it can be read while a script session borrows the capture.
    states: Arc<salp_cache::ProjectInventory>,
}

mod sources;
pub use sources::SourcesCheckpoint;

impl std::fmt::Debug for SourceCapture {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SourceCapture")
            .field("files", &self.view.len())
            .finish_non_exhaustive()
    }
}

impl SourceCapture {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn snapshot(&self) -> SourceSnapshot {
        self.view.clone()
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

    /// The revision for the text of a generated file. It stays the same as long
    /// as the text does.
    pub(crate) fn generated_source(&mut self, path: &str, text: &str) -> Revision {
        if let Some(held) = self.generated.get_mut(path) {
            if !held.equals(text) {
                *held = text.into();
            }
            return held.clone();
        }
        let revision = Revision::from(text);
        self.generated.insert(path.into(), revision.clone());
        revision
    }

    /// Drop the generated files for which `live` returns `false`.
    pub(crate) fn release_generated(&mut self, live: impl Fn(&str) -> bool) {
        self.generated.retain(|path, _| live(path));
    }
}

#[cfg(test)]
impl SourceCapture {
    pub(crate) fn save(&mut self, path: &str, source: impl Into<salp_workspace::SourceContent>) {
        let source = Some(source.into());
        self.view.set_saved(&path.into(), source);
        self.finish_change(path);
    }

    pub(crate) fn edit(&mut self, path: &str, source: impl Into<salp_workspace::SourceContent>) {
        self.view.set_overlay(&path.into(), Some(source.into()));
        self.finish_change(path);
    }

    pub(crate) fn close(&mut self, path: &str) {
        self.view.set_overlay(&path.into(), None);
        self.finish_change(path);
    }

    pub(crate) fn remove(&mut self, path: &str) {
        self.view.set_saved(&path.into(), None);
        self.close(path);
    }

    fn finish_change(&mut self, path: &str) {
        self.refresh_state(path.into(), None);
        self.view.revision += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generated_inputs_follow_live_paths_without_replacing_authored_text() {
        let mut capture = SourceCapture::new();
        capture.save("BP/a.json", "authored");
        let revision = capture.revision();
        let first = capture.generated_source("BP/a.json", "{}");
        let key = capture.generated.keys().next().unwrap().as_ptr();
        assert!(first.same(&capture.generated_source("BP/a.json", "{}")));
        let replacement = capture.generated_source("BP/a.json", "[]");
        assert_eq!(capture.generated.keys().next().unwrap().as_ptr(), key);
        assert_eq!(replacement.as_ref(), "[]");
        assert_eq!(first.as_ref(), "{}");
        assert!(!first.same(&replacement));
        for round in 0..10 {
            let path = format!("BP/gen-{round}.json");
            let text = capture.generated_source(&path, "{\"v\":1}");
            capture.release_generated(|live| live == path);
            assert_eq!(capture.generated.len(), 1, "{round}");
            assert!(capture.generated[path.as_str()].same(&text));
            assert!(text.same(&capture.generated_source(&path, "{\"v\":1}")));
        }
        assert_eq!(capture.source_text("BP/a.json".into()), Some("authored"));
        assert_eq!(capture.revision(), revision);
        assert!(!replacement.same(&capture.generated_source("BP/a.json", "[]")));
        assert_eq!(capture.generated.len(), 2);
    }

    #[test]
    fn edits_keep_the_saved_revision_under_the_same_path() {
        let mut capture = SourceCapture::new();
        capture.save("BP/a.json", "{}");
        let before = capture.snapshot();
        let (path, first) = before.entries().next().unwrap();
        capture.edit("BP/a.json", "{\"x\":1}");
        let edited = capture.snapshot();
        let second = edited.overlay("BP/a.json".into()).unwrap();
        assert_eq!(path.as_str(), "BP/a.json");
        assert_eq!(second.text(), Some("{\"x\":1}"));
        assert!(edited.entries().eq([(path, second)]));
        assert!(std::ptr::eq(
            first,
            edited.saved(path.as_str().into()).unwrap()
        ));
    }

    #[test]
    fn edits_keep_membership_and_untouched_sources() {
        let mut capture = SourceCapture::new();
        for i in 0..1000 {
            capture.save(&format!("BP/{i}.json"), "{}");
        }
        let before = capture.snapshot();
        let peer = before.content("BP/999.json".into()).unwrap();
        capture.edit("BP/0.json", "{\"edited\":true}");
        let edited = capture.snapshot();
        for ((key, old), (path, new)) in before.entries().zip(edited.entries()) {
            assert_eq!(key, path);
            assert!(std::ptr::eq(
                old,
                edited.saved(path.as_str().into()).unwrap()
            ));
            if path.as_str() != "BP/0.json" {
                assert!(old.same(new));
            }
        }
        assert_eq!(edited.len(), before.len());
        assert!(edited.content("BP/999.json".into()).unwrap().same(peer));
        assert_eq!(peer.text(), Some("{}"));
        assert!(capture.has_overlay("BP/0.json".into()));
        capture.remove("BP/0.json");
        capture.save("BP/new.json", "{}");
        assert!(capture.view.content("BP/0.json".into()).is_none());
        assert!(capture.view.content("BP/new.json".into()).is_some());
        assert_eq!(capture.view.entries().count(), 1000);
    }
}
