//! Mutation-scoped rollback for incremental builds.

use super::session::BuildHost;
use crate::graph::ModuleNode;
use crate::output_registry::OutputRegistry;
use crate::queries::SourceCapture;
use camino::Utf8Path;
use salp_cache::ProjectFileState;
use salp_fs::{PathKey, PathMapExt};
use salp_workspace::SourceContent;
use std::collections::BTreeMap;

/// Only mutated paths are cloned. Graph mutations journal themselves; these
/// views record source observations and virtual ownership at the mutation API.
/// Output publication and script ownership retain their existing checkpoints.
#[derive(Debug, Default)]
pub(crate) struct RebuildTransaction {
    inventory: BTreeMap<PathKey, Option<ProjectFileState>>,
    prior_disk: BTreeMap<PathKey, Option<SourceContent>>,
    pipeline_key: Option<String>,
    virtual_backups: BTreeMap<PathKey, Option<ModuleNode>>,
}

impl RebuildTransaction {
    pub(super) fn take_backup(
        &mut self,
        backups: &mut BTreeMap<PathKey, ModuleNode>,
        path: &Utf8Path,
    ) -> Option<ModuleNode> {
        let prior = backups.remove_path(path)?;
        self.virtual_backups
            .entry(PathKey::from(path))
            .or_insert_with(|| Some(prior.clone()));
        Some(prior)
    }

    pub(super) fn cover(
        txn: Option<&mut Self>,
        backups: &mut BTreeMap<PathKey, ModuleNode>,
        original: &ModuleNode,
    ) {
        let path = &original.source_path;
        if backups.contains_path(path) {
            return;
        }
        if let Some(txn) = txn {
            txn.virtual_backups
                .entry(PathKey::from(path))
                .or_insert(None);
        }
        backups.insert(PathKey::from(path), original.clone());
    }

    pub(crate) fn replace_pipeline_key(&mut self, key: &mut String, next: String) {
        self.pipeline_key.get_or_insert_with(|| key.clone());
        *key = next;
    }

    pub(crate) fn record_source(&mut self, sources: &SourceCapture, path: &Utf8Path) {
        self.prior_disk
            .entry(PathKey::from(path))
            .or_insert_with(|| sources.view.saved(path).cloned());
        self.inventory
            .entry(PathKey::from(path))
            .or_insert_with(|| sources.file_states().get(path).cloned());
    }

    pub(super) fn rollback(self, session: &mut BuildHost) {
        let sources = session.record.change_inputs();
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
        for (path, prior) in self.virtual_backups {
            if let Some(original) = prior {
                session.generated.backups.insert(path, original);
            } else {
                session.generated.backups.remove(&path);
            }
        }
        // The registry is a projection of the graph. Rebuild it only on failure,
        // after graph restoration, instead of journaling its five indexes.
        session.output_registry =
            OutputRegistry::from_graph(&session.graph, &session.config, &session.targets);
        // Keep the source owner's monotonic revision while restoring observations.
        for (path, prior) in &self.prior_disk {
            sources.view.set_saved(path, prior.clone());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::graph::ModuleContent;
    use crate::BuildOptions;
    use salp_fs::MemFs;
    use std::collections::BTreeSet;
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
