//! Mutation-scoped rollback for incremental builds.

use super::session::BuildHost;
use crate::graph::ModuleNode;
use crate::output_registry::OutputRegistry;
use crate::queries::SourceCapture;
use camino::{Utf8Path, Utf8PathBuf};
use salp_cache::ProjectFileState;
use salp_fs::{PathKey, PathMapExt};
use salp_workspace::{ProjectChange, SourceContent};
use std::collections::{btree_map::Entry, BTreeMap, BTreeSet};

/// Only mutated paths are cloned. Graph mutations journal themselves; these
/// views record source observations and virtual ownership at the mutation API.
/// Output publication and script ownership retain their existing checkpoints.
#[derive(Debug, Default)]
pub(crate) struct RebuildTransaction {
    inventory: BTreeMap<PathKey, Option<ProjectFileState>>,
    prior_disk: BTreeMap<PathKey, Option<SourceContent>>,
    pipeline_key: Option<String>,
    virtual_backups: BTreeMap<PathKey, Option<ModuleNode>>,
    virtual_writers: BTreeMap<PathKey, Option<BTreeSet<PathKey>>>,
}

/// Read access is unrestricted; every mutable access records the original entry.
/// No mutable map escape is exposed, including through `entry` or `get_mut`.
pub(crate) struct MapEdits<'a, V> {
    values: &'a mut BTreeMap<PathKey, V>,
    journal: Option<&'a mut BTreeMap<PathKey, Option<V>>>,
}

impl<V: Clone> MapEdits<'_, V> {
    fn record(&mut self, path: &Utf8Path) {
        if let Some(journal) = &mut self.journal {
            journal
                .entry(PathKey::from(path.to_owned()))
                .or_insert_with(|| self.values.get_path(path).cloned());
        }
    }

    pub(crate) fn entry(&mut self, path: Utf8PathBuf) -> Entry<'_, PathKey, V> {
        self.record(&path);
        self.values.entry(PathKey::from(path))
    }

    pub(crate) fn get_mut(&mut self, path: &Utf8Path) -> Option<&mut V> {
        self.record(path);
        self.values.get_path_mut(path)
    }

    pub(crate) fn remove(&mut self, path: &Utf8Path) -> Option<V> {
        self.record(path);
        self.values.remove_path(path)
    }
}

impl RebuildTransaction {
    pub(crate) fn backups<'a>(
        txn: Option<&'a mut Self>,
        values: &'a mut BTreeMap<PathKey, ModuleNode>,
    ) -> MapEdits<'a, ModuleNode> {
        MapEdits {
            values,
            journal: txn.map(|txn| &mut txn.virtual_backups),
        }
    }

    pub(crate) fn writers<'a>(
        txn: Option<&'a mut Self>,
        values: &'a mut BTreeMap<PathKey, BTreeSet<PathKey>>,
    ) -> MapEdits<'a, BTreeSet<PathKey>> {
        MapEdits {
            values,
            journal: txn.map(|txn| &mut txn.virtual_writers),
        }
    }

    pub(crate) fn replace_pipeline_key(&mut self, key: &mut String, next: String) {
        self.pipeline_key.get_or_insert_with(|| key.clone());
        *key = next;
    }

    pub(crate) fn apply_sources(
        &mut self,
        sources: &mut SourceCapture,
        changes: impl IntoIterator<Item = ProjectChange>,
    ) {
        let changes = changes.into_iter().collect::<Vec<_>>();
        for change in &changes {
            assert!(
                matches!(
                    change,
                    ProjectChange::Upsert { .. } | ProjectChange::Remove(_)
                ),
                "build observations must preserve editor overlays"
            );
            let path = salp_fs::normalize_path_separators(change.path().to_owned());
            self.prior_disk
                .entry(PathKey::from(path.clone()))
                .or_insert_with(|| sources.disk_source(&path));
            self.record_inventory(sources, &path);
        }
        sources.apply_source_changes(changes);
    }

    fn record_inventory(&mut self, sources: &SourceCapture, path: &Utf8Path) {
        self.inventory
            .entry(PathKey::from(path.to_owned()))
            .or_insert_with(|| sources.file_states().get(path).cloned());
    }

    pub(crate) fn set_file_state(
        &mut self,
        sources: &mut SourceCapture,
        path: Utf8PathBuf,
        value: Option<ProjectFileState>,
    ) {
        let path = salp_fs::normalize_path_separators(path);
        self.record_inventory(sources, &path);
        match value {
            Some(value) => sources.set_file_state(path, value),
            None => sources.remove_file_state(&path),
        }
    }

    pub(super) fn rollback(&self, session: &mut BuildHost) {
        let sources = &mut session.capture;
        // Graph restoration uses insert/remove to maintain its reverse indexes.
        session.graph.finish_rebuild(true);
        for (path, snapshot) in &self.inventory {
            match snapshot {
                Some(file_state) => {
                    sources.set_file_state(path.clone().into_path_buf(), file_state.clone())
                }
                None => sources.remove_file_state(path),
            }
        }
        if let Some(key) = &self.pipeline_key {
            session.pipeline_key = key.clone();
        }
        restore_map(&mut session.virtual_backups, &self.virtual_backups);
        restore_map(&mut session.virtual_writers, &self.virtual_writers);
        // The registry is a projection of the graph. Rebuild it only on failure,
        // after graph restoration, instead of journaling its five indexes.
        session.output_registry =
            OutputRegistry::from_graph(&session.graph, &session.config, &session.targets);
        // Keep the source owner's monotonic revision while restoring observations.
        for (path, prior) in &self.prior_disk {
            session.capture.restore_disk_source(path, prior.clone());
        }
    }
}

fn restore_map<V: Clone>(
    values: &mut BTreeMap<PathKey, V>,
    journal: &BTreeMap<PathKey, Option<V>>,
) {
    for (path, prior) in journal {
        match prior {
            Some(value) => {
                values.insert(path.clone(), value.clone());
            }
            None => {
                values.remove(path);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::graph::ModuleContent;
    use crate::BuildOptions;
    use salp_fs::MemFs;
    use std::sync::Arc;

    fn node(source: &str, output: &str, omitted: bool) -> ModuleNode {
        ModuleNode::new(
            source.into(),
            output.into(),
            "json".into(),
            ModuleContent::json(serde_json::json!({})),
            Vec::new(),
            omitted,
        )
    }

    #[tokio::test]
    async fn rollback_reconstructs_all_output_indexes_from_the_restored_graph() {
        let config = salp_project_config::parse_project_config(
            r#"{"name":"t","packs":{"behaviorPack":"BP","resourcePack":"BP/nested"},"salp":{}}"#,
        )
        .unwrap();
        let mut host = BuildHost::open(
            Arc::new(MemFs::new()),
            Arc::new(MemFs::new()),
            &config,
            BuildOptions {
                targets: salp_project_config::TargetPlan::folder("out"),
                no_cache: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();
        for original in [
            node("BP/contents.json", "BP/contents.json", false),
            node("BP/nested/contents.json", "BP/nested/contents.json", false),
            node("BP/nested/a.json", "BP/nested/shared.json", false),
            node("BP/nested/b.json", "BP/nested/shared.json", true),
        ] {
            host.graph.insert(original);
        }
        host.output_registry = OutputRegistry::from_graph(&host.graph, &config, &host.targets);
        let before = host.output_registry.clone();
        host.graph.begin_rebuild();

        let mut resolved = BTreeSet::new();
        for removed in ["BP/contents.json", "BP/nested/a.json"] {
            let id = host.graph.file_id(Utf8Path::new(removed)).unwrap();
            host.graph.remove(Utf8Path::new(removed));
            host.output_registry.remove_source(id, &mut resolved);
        }
        for changed in [
            node("BP/nested/b.json", "BP/moved.json", false),
            node("BP/new.json", "BP/new.json", false),
        ] {
            let id = host.graph.insert(changed.clone());
            host.output_registry
                .upsert_node(id, &changed, &config, &host.targets, &mut resolved);
        }
        assert_ne!(host.output_registry, before);
        RebuildTransaction::default().rollback(&mut host);
        assert_eq!(host.output_registry, before);
    }
}
