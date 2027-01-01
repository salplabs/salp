//! Pack-level hooks over an immutable view of transformed outputs.

use super::{
    evaluate::{Evaluation, Transformed},
    *,
};
use salp_fs::{project_child, FileId, PathKey};

/// The built-in finalizer writing Bedrock's pack inventories.
pub(super) const PACK_CONTENTS: &str = "packContents";

impl BuildHost {
    pub(crate) fn finalize_modules(
        &mut self,
        dirty: &mut BTreeSet<FileId>,
        pipeline: &dyn BuildPipeline,
        transformed: Transformed,
        mut changed_resolved: BTreeSet<PathKey>,
    ) -> Result<Evaluation, BuildError> {
        use salp_pipeline::{FileGlobs, FinalizeCx, FinalizePack};

        let started = Instant::now();
        let registry = pipeline.registry();
        let empty_options = BTreeMap::new();

        // Fast path: when no output path was added, removed, or toggled in
        // visibility, verify cached finalizer runs directly against their
        // recorded `reads` in O(|reads|) without scanning every pack member.
        if changed_resolved.is_empty()
            && transformed.visibility_changed.is_empty()
            && !self.finalizer_runs.is_empty()
            && self.graph.rebuild_changes().all(|(_, prior, current)| {
                matches!(
                    (prior.as_deref(), current),
                    (Some(a), Some(b))
                        if a.output_path == b.output_path
                            && a.omitted == b.omitted
                            && a.finalized_by == b.finalized_by
                )
            })
        {
            let mut configured_count = 0usize;
            let mut all_valid = true;
            'check: for (pack_id, root) in &self.config.packs {
                let root = salp_fs::canonical_path_str(root).into_owned();
                let root_path = Utf8Path::new(if root == "." { "" } else { &root });
                for (index, config) in self
                    .config
                    .salp
                    .build
                    .finalizers
                    .iter()
                    .flatten()
                    .enumerate()
                {
                    if !config
                        .packs
                        .as_ref()
                        .is_none_or(|packs| packs.contains(pack_id))
                    {
                        continue;
                    }
                    configured_count += 1;
                    let key = (index, pack_id.clone());
                    let Some(run) = self.finalizer_runs.get(&key) else {
                        all_valid = false;
                        break 'check;
                    };
                    let owner = format!("{}@{pack_id}", config.name);
                    let Some(revision) = registry.finalizer_revision(&config.name) else {
                        all_valid = false;
                        break 'check;
                    };
                    let options = config.options.as_ref().unwrap_or(&empty_options);
                    if run.owner.as_ref() != owner
                        || run.root != root
                        || &run.options != options
                        || run.globs != config.files
                        || run.revision != revision
                    {
                        all_valid = false;
                        break 'check;
                    }
                    for (rel_path, input) in &run.reads {
                        let logical = project_child(root_path, rel_path);
                        let matched = self
                            .output_registry
                            .source_owners(&logical)
                            .iter()
                            .find_map(|&id| {
                                let node = self.graph.node_at(id)?;
                                (node.finalized_by.is_none() && !node.omitted)
                                    .then_some(&node.content)
                            })
                            .is_some_and(|content| input.matches(content));
                        if !matched {
                            all_valid = false;
                            break 'check;
                        }
                    }
                }
            }
            if all_valid && configured_count == self.finalizer_runs.len() {
                return Ok(Evaluation {
                    changed_resolved,
                    transform_ms: transformed.elapsed_ms,
                    finalize_ms: started.elapsed().as_millis(),
                    finalize_count: 0,
                });
            }
        }

        let mut count = 0;
        let mut next = BTreeMap::new();
        let mut updates = Vec::new();
        let mut claimed = BTreeMap::new();

        for (pack_id, root) in &self.config.packs {
            let root = salp_fs::canonical_path_str(root).into_owned();
            let configs = self
                .config
                .salp
                .build
                .finalizers
                .iter()
                .flatten()
                .enumerate()
                .filter(|(_, config)| {
                    config
                        .packs
                        .as_ref()
                        .is_none_or(|packs| packs.contains(pack_id))
                })
                .collect::<Vec<_>>();
            if configs.is_empty() {
                continue;
            }
            // The pack inventory lists what other finalizers wrote, so it
            // runs after them.
            let mut configs = configs;
            configs.sort_by_key(|(_, config)| config.name == PACK_CONTENTS);
            let mut finalized: Vec<String> = Vec::new();

            // Freeze the pre-finalizer view. Retained finalizer outputs do not
            // participate.
            let root_path = Utf8Path::new(if root == "." { "" } else { &root });
            let members: BTreeMap<String, FileId> = self
                .output_registry
                .pack_outputs(&root)
                .filter_map(|(logical, id)| {
                    let logical = Utf8Path::new(logical);
                    if self.graph.node_at(id)?.finalized_by.is_some()
                        || salp_project_config::output::find_pack_id(&self.config, logical)
                            != Some(pack_id)
                    {
                        return None;
                    }
                    let relative = logical.strip_prefix(root_path).ok()?;
                    (!relative.as_str().is_empty()).then(|| (relative.to_string(), id))
                })
                .collect();
            let reader = |path: &str| {
                let node = self.graph.node_at(*members.get(path)?)?;
                Some(node.content.clone())
            };
            for (index, config) in configs {
                registry.check_cancelled()?;
                let name = &config.name;
                let owner: Arc<str> = format!("{name}@{pack_id}").into();
                let key = (index, pack_id.clone());
                let revision = registry
                    .finalizer_revision(name)
                    .ok_or_else(|| BuildError::Other(format!("unknown finalizer `{name}`")))?;
                let globs = config.files.as_deref().map(FileGlobs::new).transpose()?;
                let files = globs.as_ref().or_else(|| registry.finalizer_files(name));
                let mut paths = members
                    .keys()
                    .filter(|path| files.is_none_or(|globs| globs.matches(path)))
                    .cloned()
                    .collect::<Vec<_>>();
                if name == PACK_CONTENTS {
                    paths.extend(
                        finalized
                            .iter()
                            .filter(|path| files.is_none_or(|globs| globs.matches(path)))
                            .cloned(),
                    );
                    paths.sort();
                    paths.dedup();
                }
                let options = config.options.as_ref().unwrap_or(&empty_options);
                let cached = self.finalizer_runs.get(&key).filter(|run| {
                    run.owner == owner
                        && run.root == root
                        && &run.options == options
                        && run.globs == config.files
                        && run.revision == revision
                        && run.files == paths
                        && run.reads.iter().all(|(path, input)| {
                            reader(path).is_some_and(|content| input.matches(&content))
                        })
                });
                let run = if let Some(run) = cached {
                    Arc::clone(run)
                } else {
                    count += 1;
                    let mut cx = FinalizeCx::new(
                        FinalizePack {
                            id: pack_id,
                            root: &root,
                            files: &paths,
                        },
                        options,
                        &reader,
                    );
                    let written = registry.finalize(name, &mut cx)?;
                    let mut outputs = BTreeSet::new();
                    for file in written {
                        validate_finalizer_path(&owner, &file.path)?;
                        let output = project_child(root_path, &file.path);
                        if salp_project_config::output::find_pack_id(&self.config, &output)
                            != Some(pack_id)
                        {
                            return Err(BuildError::Other(format!(
                                "finalizer `{owner}` cannot write `{output}` into another pack"
                            )));
                        }
                        if !outputs.insert(output.clone()) {
                            return Err(BuildError::Other(format!(
                                "finalizer `{owner}` returned duplicate output `{output}`"
                            )));
                        }
                        let mut node = ModuleNode::new(
                            finalizer_source(&output),
                            output,
                            "finalizer".into(),
                            file.content,
                            Vec::new(),
                            false,
                        );
                        node.finalized_by = Some(Arc::clone(&owner));
                        updates.push(node);
                    }
                    Arc::new(FinalizerRun {
                        owner: Arc::clone(&owner),
                        root: root.clone(),
                        options: options.clone(),
                        globs: config.files.clone(),
                        revision: revision.to_owned(),
                        reads: cx
                            .into_reads()
                            .into_iter()
                            .filter_map(|path| Some((path.clone(), ReadInput::new(reader(&path)?))))
                            .collect(),
                        files: paths,
                        outputs,
                    })
                };
                for output in &run.outputs {
                    if self
                        .output_registry
                        .source_owners(output)
                        .iter()
                        .any(|&id| {
                            self.graph
                                .node_at(id)
                                .is_some_and(|node| !node.omitted && node.finalized_by.is_none())
                        })
                    {
                        return Err(BuildError::Other(format!(
                            "finalizer `{owner}` cannot overwrite build output `{output}`"
                        )));
                    }
                    if let Some(previous) = claimed.insert(output.clone(), Arc::clone(&owner)) {
                        return Err(BuildError::Other(format!(
                            "finalizers `{previous}` and `{owner}` both write `{output}`"
                        )));
                    }
                }
                finalized.extend(
                    run.outputs.iter().filter_map(|output| {
                        Some(output.strip_prefix(root_path).ok()?.to_string())
                    }),
                );
                next.insert(key, run);
            }
        }

        for output in self.finalizer_runs.values().flat_map(|run| &run.outputs) {
            if !claimed.contains_key(output) {
                if let Some(id) = self.graph.file_id(&finalizer_source(output)) {
                    self.graph.remove_at(id);
                    self.output_registry
                        .remove_source(id, &mut changed_resolved);
                }
            }
        }
        for node in updates {
            let id = self.graph.insert(node);
            dirty.insert(id);
            self.output_registry.upsert_node(
                id,
                self.graph.node_at(id).expect("finalizer output"),
                &self.config,
                &self.targets,
                &mut changed_resolved,
            );
        }
        self.finalizer_runs = next;

        Ok(Evaluation {
            changed_resolved,
            transform_ms: transformed.elapsed_ms,
            finalize_ms: started.elapsed().as_millis(),
            finalize_count: count,
        })
    }
}

#[derive(Debug)]
pub(crate) struct FinalizerRun {
    owner: Arc<str>,
    root: String,
    options: BTreeMap<String, serde_json::Value>,
    globs: Option<Vec<String>>,
    revision: String,
    files: Vec<String>,
    reads: BTreeMap<String, ReadInput>,
    outputs: BTreeSet<Utf8PathBuf>,
}

#[derive(Debug)]
struct ReadInput {
    content: ModuleContent,
    hash: [u8; 32],
}

impl ReadInput {
    fn new(content: ModuleContent) -> Self {
        let hash = Self::fingerprint(&content);
        Self { content, hash }
    }

    fn matches(&self, content: &ModuleContent) -> bool {
        self.content.shares_content_with(content) || self.hash == Self::fingerprint(content)
    }

    fn fingerprint(content: &ModuleContent) -> [u8; 32] {
        use sha2::{Digest, Sha256};
        let mut hash = Sha256::new();
        hash.update([u8::from(
            content.kind() == salp_pipeline::ContentKind::Bytes,
        )]);
        // Source text stands for its parse, so an unread file is not parsed.
        hash.update(content.raw_bytes());
        hash.finalize().into()
    }
}

fn finalizer_source(output: &Utf8Path) -> Utf8PathBuf {
    // A NUL cannot occur in an authored filesystem path. Do not insert the
    // output under its logical path, where a transform could import it.
    format!("\0finalizer/{output}").into()
}

fn validate_finalizer_path(owner: &str, path: &str) -> Result<(), BuildError> {
    if path.contains(['\\', ':', '\0'])
        || path.split('/').any(|part| matches!(part, "" | "." | ".."))
    {
        return Err(BuildError::Other(format!(
            "finalizer `{owner}` returned invalid pack-relative path `{path}`"
        )));
    }
    Ok(())
}
