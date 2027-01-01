use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, Weak};

use salp_protocol::HostError;
use salp_workspace::WorkspaceSources;

/// Weak entries, keyed by the host-admitted source identity, live with open consumers.
#[derive(Default)]
pub(crate) struct WorkspaceRoots {
    sources: Mutex<BTreeMap<String, Weak<WorkspaceSources>>>,
    /// The one watcher of each project that something follows.
    #[cfg(all(
        any(feature = "build", feature = "language"),
        not(target_arch = "wasm32")
    ))]
    watched: Mutex<BTreeMap<String, Weak<crate::follow::WatchedProject>>>,
}

/// The parse store the build and language engines of one root share, by the
/// same identity and lifetime rule as its sources.
#[cfg(any(feature = "build", feature = "language"))]
#[derive(Default)]
pub(crate) struct ArtifactRoots(Mutex<BTreeMap<String, Weak<salp_source::ArtifactStore>>>);

#[cfg(any(feature = "build", feature = "language"))]
impl ArtifactRoots {
    pub(crate) fn get(&self, key: &str) -> Result<Arc<salp_source::ArtifactStore>, HostError> {
        let mut roots = self.0.lock().map_err(crate::error::internal)?;
        roots.retain(|_, store| store.strong_count() != 0);
        if let Some(store) = roots.get(key).and_then(Weak::upgrade) {
            return Ok(store);
        }
        let store = salp_source::ArtifactStore::new();
        roots.insert(key.to_owned(), Arc::downgrade(&store));
        Ok(store)
    }
}

impl WorkspaceRoots {
    pub(crate) fn get(&self, key: &str) -> Result<Arc<WorkspaceSources>, HostError> {
        let mut roots = self.sources.lock().map_err(crate::error::internal)?;
        roots.retain(|_, owner| owner.strong_count() != 0);
        if let Some(sources) = roots.get(key).and_then(Weak::upgrade) {
            return Ok(sources);
        }
        let sources = Arc::new(WorkspaceSources::default());
        roots.insert(key.to_owned(), Arc::downgrade(&sources));
        Ok(sources)
    }

    /// The sources of a project something has open.
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn find(&self, key: &str) -> Option<Arc<WorkspaceSources>> {
        self.sources.lock().ok()?.get(key)?.upgrade()
    }

    /// Follow the files of the project in the folder `root`, except for the
    /// `excluded` folders.
    #[cfg(all(
        any(feature = "build", feature = "language"),
        not(target_arch = "wasm32")
    ))]
    pub(crate) fn follow(
        &self,
        key: &str,
        root: &str,
        excluded: Vec<camino::Utf8PathBuf>,
    ) -> Result<crate::follow::Follower, HostError> {
        let mut watched = self.watched.lock().map_err(crate::error::internal)?;
        watched.retain(|_, project| project.strong_count() != 0);
        let project = match watched.get(key).and_then(Weak::upgrade) {
            Some(project) => project,
            None => {
                let started = crate::follow::WatchedProject::start(root, &self.get(key)?)?;
                let project = Arc::new(started);
                watched.insert(key.to_owned(), Arc::downgrade(&project));
                project
            }
        };
        Ok(crate::follow::Follower::new(project, excluded))
    }
}

#[cfg(test)]
impl WorkspaceRoots {
    pub(crate) fn len(&self) -> usize {
        self.sources.lock().unwrap().len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use camino::Utf8Path;
    use salp_workspace::SourceContent;

    #[test]
    fn identical_registered_root_tokens_reuse_the_same_owner() {
        let roots = WorkspaceRoots::default();
        let original = roots.get("C:\\projects\\addon\\").unwrap();
        let normalized = roots.get("C:\\projects\\addon\\").unwrap();
        assert!(Arc::ptr_eq(&original, &normalized));
        original.set_saved("BP/entity.json".into(), Some(SourceContent::from("saved")));
        assert_eq!(
            normalized
                .snapshot(None)
                .source(Utf8Path::new("BP/entity.json")),
            Some("saved")
        );
    }

    #[test]
    fn opaque_root_tokens_never_alias_through_path_normalization() {
        let roots = WorkspaceRoots::default();
        let backslash = roots.get("a\\b").unwrap();
        let slash = roots.get("a/b").unwrap();
        let trailing = roots.get("a/b/").unwrap();
        assert!(!Arc::ptr_eq(&backslash, &slash));
        assert!(!Arc::ptr_eq(&slash, &trailing));
    }

    #[test]
    fn browser_roots_keep_saved_config_and_editor_lanes_independent() {
        let roots = WorkspaceRoots::default();
        let first = roots.get("browser-project-first").unwrap();
        let second = roots.get("browser-project-second").unwrap();
        assert!(!Arc::ptr_eq(&first, &second));
        let path = Utf8Path::new("BP/entity.json");
        first.set_saved(path.into(), Some(SourceContent::from("first saved")));
        first.set_overlays(
            "editor",
            BTreeMap::from([(path.into(), SourceContent::from("first draft"))]),
        );
        let config = salp_project_config::parse_project_config(
            r#"{"name":"first","packs":{"behaviorPack":"BP"}}"#,
        )
        .unwrap();
        first.set_config(config.clone());
        assert!(second.snapshot(None).is_empty());
        assert!(second.snapshot(Some("editor")).is_empty());
        assert!(second.config().is_none());

        second.set_saved(path.into(), Some(SourceContent::from("second saved")));
        second.set_overlays(
            "editor",
            BTreeMap::from([(path.into(), SourceContent::from("second draft"))]),
        );
        assert_eq!(first.snapshot(None).source(path), Some("first saved"));
        assert_eq!(
            first.snapshot(Some("editor")).source(path),
            Some("first draft")
        );
        assert_eq!(second.snapshot(None).source(path), Some("second saved"));
        assert_eq!(
            second.snapshot(Some("editor")).source(path),
            Some("second draft")
        );
        assert_eq!(first.config(), Some(config));
    }

    #[test]
    fn dropping_the_last_consumer_releases_saved_bytes_and_editor_lanes() {
        let roots = WorkspaceRoots::default();
        let original = roots.get("browser-project").unwrap();
        let weak = Arc::downgrade(&original);
        let path = Utf8Path::new("BP/entity.json");
        original.set_saved(path.into(), Some(SourceContent::from("saved")));
        original.set_overlays(
            "editor",
            BTreeMap::from([(path.into(), SourceContent::from("draft"))]),
        );
        let retained = roots.get("browser-project").unwrap();
        drop(original);
        assert!(weak.upgrade().is_some());
        drop(retained);
        assert!(weak.upgrade().is_none());
        let reopened = roots.get("browser-project").unwrap();
        assert!(reopened.snapshot(None).is_empty());
        assert!(reopened.snapshot(Some("editor")).is_empty());
        assert!(reopened.config().is_none());
    }
}
