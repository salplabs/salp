//! Shared transform and finalization phases for cold and retained builds.
use super::*;
use salp_fs::{FileId, PathKey};

pub(crate) struct Evaluation {
    pub changed_resolved: BTreeSet<PathKey>,
    pub transform_ms: u128,
    pub finalize_ms: u128,
    pub finalize_count: usize,
}

pub(crate) struct Transformed {
    pub(super) visibility_changed: BTreeSet<FileId>,
    pub(super) elapsed_ms: u128,
}

impl BuildHost {
    pub(crate) fn transform_modules(
        &mut self,
        dirty: &BTreeSet<FileId>,
        pipeline: &dyn BuildPipeline,
    ) -> Result<Transformed, BuildError> {
        let active = dirty
            .iter()
            .copied()
            .filter(|&id| self.graph.node_at(id).is_some())
            .collect::<Vec<_>>();
        for &id in &active {
            if let Some(node) = self.graph.node_at_mut(id) {
                node.reset_content_from_source();
            }
        }
        let transform_started = Instant::now();
        let levels = self.graph.levels_of(active)?;
        for level in levels {
            apply_transform_level(&mut self.graph, &level, pipeline)?;
        }
        // Evaluate visibility from every retained omission owner. When an owner
        // changes or disappears, its former targets must be reconsidered too.
        let affected: BTreeSet<_> = dirty
            .iter()
            .copied()
            .chain(
                self.graph
                    .rebuild_changes()
                    .flat_map(|(_, prior, current)| {
                        prior
                            .as_deref()
                            .into_iter()
                            .chain(current)
                            .flat_map(|node| &node.omitted_dependencies)
                            .filter_map(|path| self.graph.file_id(path))
                    }),
            )
            .collect();
        let mut visibility_changed = BTreeSet::new();
        for id in affected {
            let omitted = self.graph.is_omitted(id);
            if self
                .graph
                .node_at(id)
                .is_some_and(|node| node.omitted != omitted)
            {
                self.graph.node_at_mut(id).unwrap().omitted = omitted;
                visibility_changed.insert(id);
            }
        }
        Ok(Transformed {
            visibility_changed,
            elapsed_ms: transform_started.elapsed().as_millis(),
        })
    }

    pub(super) fn transform_and_finalize(
        &mut self,
        dirty: &mut BTreeSet<FileId>,
        pipeline: &dyn BuildPipeline,
    ) -> Result<Evaluation, BuildError> {
        let transformed = self.transform_modules(dirty, pipeline)?;

        let mut changed_resolved = BTreeSet::new();
        // Restored outputs must be encoded even if their content did not change.
        dirty.extend(
            transformed
                .visibility_changed
                .iter()
                .copied()
                .filter(|&id| self.graph.node_at(id).is_some_and(|node| !node.omitted)),
        );
        let sync: BTreeSet<FileId> = self
            .graph
            .rebuild_changes()
            .map(|(id, _, _)| id)
            .chain(dirty.iter().copied())
            .chain(transformed.visibility_changed.iter().copied())
            .collect();
        for id in sync {
            match self.graph.node_at(id) {
                Some(node) => {
                    self.output_registry.upsert_node(
                        id,
                        node,
                        &self.config,
                        &self.targets,
                        &mut changed_resolved,
                    );
                }
                None => {
                    self.output_registry
                        .remove_source(id, &mut changed_resolved);
                }
            }
        }

        self.finalize_modules(dirty, pipeline, transformed, changed_resolved)
    }
}
