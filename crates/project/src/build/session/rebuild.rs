use super::emit::OutputChanges;
use super::*;
use salp_fs::FileId;
use std::borrow::Cow;

pub(super) enum Reload {
    Full,
    Retry(BTreeSet<PathKey>),
    Ready(Loaded),
}

pub(super) enum Loaded {
    Unchanged,
    Modules {
        dirty: BTreeSet<FileId>,
        changed: BTreeMap<PathKey, Option<FileId>>,
        warnings: Vec<String>,
        refresh_count: usize,
    },
}

pub(super) struct RebuildPlan<'a> {
    sources: BTreeSet<PathKey>,
    script_changed: Vec<Utf8PathBuf>,
    reads: salp_pipeline::TransformerReads<'a>,
    pipeline_key: Option<String>,
    deleted_backups: Vec<PathKey>,
}

impl BuildHost {
    /// A full build is required when the previous graph no longer describes
    /// the loaders or the destinations of the packs.
    pub(super) async fn plan_rebuild<'a>(
        &self,
        changed: &[Utf8PathBuf],
        pipeline: &'a dyn BuildPipeline,
        additional: &BTreeSet<PathKey>,
    ) -> Result<Option<RebuildPlan<'a>>, BuildError> {
        let mut sources = self.record.inputs().script_affected_entries(changed);
        // Script graphs only inspect files with changed contents.
        let mut script_changed: Vec<Utf8PathBuf> = Vec::with_capacity(changed.len());
        for path in changed {
            if self.is_pack_path(path)
                || self.record.inputs().path_affects_script(path)
                || self
                    .graph
                    .get(path)
                    .is_some_and(|node| node.dependency_only)
                // A generator looked for it.
                || self.graph.imported_by(path).next().is_some()
            {
                script_changed.push(path.clone());
                sources.insert(path.into());
            }
        }
        // A direct notification bypasses the walker. A link can also have
        // switched from a source to output since the previous inventory.
        let (exclusions, fs) = (&self.exclusions, self.source_fs.as_ref());
        let aliases: BTreeSet<_> =
            stream::iter(script_changed.iter().filter(|path| self.is_pack_path(path)))
                .map(|path| async move {
                    let output = exclusions.contains_overlay(fs, path).await;
                    output.then(|| PathKey::from(path))
                })
                .buffer_unordered(SCAN_CONCURRENCY)
                .filter_map(std::future::ready)
                .collect()
                .await;
        if !aliases.is_empty() {
            if aliases.iter().any(|path| self.graph.get(path).is_some()) {
                return Ok(None);
            }
            for path in &aliases {
                sources.remove(path);
            }
            script_changed.retain(|path| !aliases.contains_path(path));
        }
        pipeline
            .registry()
            .set_profile_enabled(self.options.profile);
        let pipeline_key = pipeline.registry().cache_key();
        let pipeline_changed = pipeline_key != self.pipeline_key;
        if pipeline_changed {
            sources.extend(
                self.graph
                    .iter()
                    .filter(|(_, node)| {
                        node.finalized_by.is_none()
                            && ((!is_builtin_loader(&node.loader, pipeline.registry())
                                && node.loader != "passthrough")
                                || node.transformers.iter().any(|transformer| {
                                    !is_builtin_transformer(&transformer.name, pipeline.registry())
                                }))
                    })
                    .map(|(path, _)| PathKey::from(path)),
            );
        }
        // An extension can change which files its loaders read.
        let reassigned = pipeline_changed && {
            let loaders = prepare_loaders(&self.config, pipeline.registry())?;
            !loaders
                .iter()
                .map(|loader| &loader.config)
                .eq(self.loaders.iter().map(|loader| &loader.config))
        };
        // A manifest can redirect unchanged outputs too.
        if reassigned
            || pipeline_changed && pipeline.registry().has_project_global_hooks()
            || script_changed
                .iter()
                .any(|path| self.targets.reads_manifest(&self.config, path))
        {
            return Ok(None);
        }
        let mut deleted_backups = Vec::new();
        for path in &script_changed {
            if self
                .graph
                .get(path)
                .is_some_and(|node| node.generated_by.is_some())
            {
                if self.record.inputs().view.content(path).is_some() {
                    return Ok(None);
                }
                if self.generated.backups.contains_path(path) {
                    deleted_backups.push(PathKey::from(path));
                }
            }
        }
        let reads = pipeline.registry().prepare_reads(self.pack_files());
        self.reload_reading_users(&mut sources, &reads, pipeline);
        sources.extend(additional.iter().cloned());
        let Some(sources) = self.rebuild_sources(sources) else {
            return Ok(None);
        };
        if self.requires_full_rebuild(&sources, pipeline) {
            return Ok(None);
        }
        Ok(Some(RebuildPlan {
            sources,
            script_changed,
            reads,
            deleted_backups,
            pipeline_key: pipeline_changed.then(|| pipeline_key.to_owned()),
        }))
    }

    /// Every reason to reload a module enters the same worklist. Generated
    /// modules are recreated by their root. A shared output needs all writers
    /// in source order, even those hidden by the last write.
    fn rebuild_sources(&self, seeds: BTreeSet<PathKey>) -> Option<BTreeSet<PathKey>> {
        let graph = &self.graph;
        let mut visited = BTreeSet::new();
        let mut sources = BTreeSet::new();
        let mut pending = seeds.into_iter().collect::<Vec<_>>();
        while let Some(path) = pending.pop() {
            if !visited.insert(path.clone()) {
                continue;
            }
            let root = graph
                .get(&path)
                .and_then(|node| node.generated_by.as_deref());
            let id = graph.file_id(&path);
            // A generated file covers a source here, or a deleted generator
            // whose files still exist. Only a full build loads both.
            if root.is_some()
                && (self.record.inputs().view.content(&path).is_some()
                    || id.is_some_and(|id| graph.written_by(id).next().is_some()))
            {
                return None;
            }
            if let Some(id) = id {
                for reader in graph.importers_of(id) {
                    if graph
                        .node_at(reader)
                        .is_some_and(|node| node.loader_reads(&path))
                    {
                        pending.push(graph.key_of(reader));
                    }
                }
                for output in graph.written_by(id) {
                    for writer in graph.writers_of(output) {
                        if writer != id && !visited.contains_path(graph.path_of(writer)) {
                            pending.push(graph.key_of(writer));
                        }
                    }
                }
            }
            match root {
                Some(root) => pending.push(PathKey::from(root)),
                None => {
                    sources.insert(path);
                }
            }
        }
        Some(sources)
    }

    pub(super) async fn load_rebuild(
        &mut self,
        plan: RebuildPlan<'_>,
        pipeline: &dyn BuildPipeline,
        txn: &mut RebuildTransaction,
        additional: &BTreeSet<PathKey>,
    ) -> Result<Reload, BuildError> {
        let RebuildPlan {
            sources: changed,
            script_changed,
            reads,
            pipeline_key,
            deleted_backups,
        } = plan;
        if changed.is_empty() && pipeline_key.is_none() && deleted_backups.is_empty() {
            return Ok(Reload::Ready(Loaded::Unchanged));
        }
        if let Some(key) = pipeline_key {
            txn.replace_pipeline_key(&mut self.pipeline_key, key);
        }
        for path in deleted_backups {
            txn.take_backup(&mut self.generated.backups, &path);
        }
        let prev_ownership_rev = self.record.inputs().script_ownership_revision();
        let prev_ownership = self.record.inputs().script_ownership_snapshot();
        // Scripts can add inputs during the rebuild, which continues with the
        // sources as they are now.
        let inputs = LoadInputs {
            snapshot: self.record.inputs().snapshot(),
            program: salp_bundler::RestrictedScriptProgram::default(),
            reads,
            script_changed,
        };

        let mut dirty = BTreeSet::new();
        let mut virtual_queue = LoadQueue::default();
        let mut virtual_warnings = Vec::new();
        let mut left_out = BTreeMap::<_, Vec<_>>::new();
        let mut changed = changed
            .into_iter()
            .map(|path| {
                let id = self.graph.file_id(&path);
                (path, id)
            })
            .collect::<BTreeMap<_, _>>();
        let mut refresh = BTreeSet::new();
        let mut dependency_only_candidates = BTreeSet::new();
        for &id in changed.values().flatten() {
            refresh.insert(id);
            refresh.extend(self.graph.importers_of(id));
            refresh.extend(self.graph.referencers_of(id));
            dirty.insert(id);
            self.graph.collect_dependents_of(id, &mut dirty);
        }
        // Remove only the old edges belonging to nodes whose dependency list
        // may change. Other graph nodes retain their reverse edges intact.
        for &id in &refresh {
            for import in self.graph.clear_import_refs_at(id) {
                if self
                    .graph
                    .node_at(import)
                    .is_some_and(|node| node.dependency_only)
                {
                    dependency_only_candidates.insert(import);
                }
            }
        }
        let manifest_changed = changed
            .keys()
            .any(|path| path.file_name() == Some("manifest.json"));
        // A deleted entry owns no scripts. Forget it before its former imports
        // load, so they check the manifest again instead of staying omitted.
        for path in changed.keys() {
            if inputs.snapshot.content(path).is_none() {
                self.record.change_inputs().remove_script_entry(path);
            }
        }
        for (path, id) in &mut changed {
            // An earlier changed file may have added this path, as a
            // dependency-only import.
            if id.is_none() {
                *id = self.graph.file_id(path);
            }
            let Some(source) = inputs.snapshot.content(path) else {
                self.generated.retire(&mut self.graph, path, txn);
                self.remove_module(*id, &mut dependency_only_candidates);
                continue;
            };
            // An earlier loader can have registered a pack source as an import.
            // Only imports outside the packs stay dependency-only.
            if !self.is_pack_path(path) {
                if let Some(node) = id
                    .and_then(|id| self.graph.node_at_mut(id))
                    .filter(|node| node.dependency_only)
                {
                    node.replace_source_content(ModuleContent::shared_javascript(source.clone()));
                }
                continue;
            }
            let (loader, overlap) = match_loader(path, &self.loaders)?;
            if overlap.is_some()
                || loader.is_some_and(|loader| {
                    !is_builtin_loader(&loader.name, pipeline.registry())
                        && pipeline.registry().has_project_global_hooks()
                })
            {
                return Ok(Reload::Full);
            }
            let Some(loader) = loader else {
                self.generated.retire(&mut self.graph, path, txn);
                *id = Some(self.graph.insert(ModuleNode::new(
                    path.to_path_buf(),
                    path.to_path_buf(),
                    "passthrough".into(),
                    crate::graph::ModuleContent::Bytes(source.clone()),
                    vec![],
                    true,
                )));
                continue;
            };
            // An existing omitted non-entry script bundled by an active entry
            // stays omitted across body-only edits (its entry is already in
            // `changed`), so skip redundant manifest parsing and load churn.
            if loader.name == "script"
                && !manifest_changed
                && !additional.contains(path)
                && !loader
                    .options
                    .as_ref()
                    .and_then(|o| o.get("entry"))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false)
                && self.graph.node_of(*id).is_some_and(|node| {
                    node.loader == "script"
                        && node.source_omitted
                        && node.omitted
                        && node.transformers.is_empty()
                })
                && self.record.inputs().is_script_bundled_source(path)
            {
                if let Some(nid) = *id {
                    if self.graph.importers_of(nid).next().is_none()
                        && self.graph.referencers_of(nid).next().is_none()
                    {
                        dirty.remove(&nid);
                        refresh.remove(&nid);
                        *id = None;
                    }
                }
                continue;
            }
            let mut loads = LoadGraph {
                pipeline,
                graph: &mut self.graph,
                capture: self.record.change_inputs(),
                source_fs: self.source_fs.as_ref(),
                generated: &mut self.generated,
                warnings: &mut virtual_warnings,
                txn: Some(txn),
                queue: &mut virtual_queue,
            };
            *id = Some(
                loads
                    .reload_source(
                        path,
                        loader,
                        source,
                        &inputs,
                        self.options.mode,
                        &mut left_out,
                    )
                    .await?,
            );
        }

        drop(inputs.program);
        LoadGraph {
            pipeline,
            graph: &mut self.graph,
            capture: self.record.change_inputs(),
            source_fs: self.source_fs.as_ref(),
            generated: &mut self.generated,
            warnings: &mut virtual_warnings,
            txn: Some(txn),
            queue: &mut virtual_queue,
        }
        .process_virtual_inputs(
            &self.config,
            &self.loaders,
            self.options.mode,
            &inputs.reads,
        )
        .await?;
        // A newly shared output needs the same source order as a cold build.
        // Discover all such writers before evaluating or publishing anything.
        let mut missing = self
            .graph
            .new_cowriters()
            .filter(|&id| !changed.contains_path(self.graph.path_of(id)))
            .map(|id| self.graph.key_of(id))
            .collect::<BTreeSet<_>>();
        let ownership_changed =
            self.record.inputs().script_ownership_revision() != prev_ownership_rev;
        let bundled_sources = if ownership_changed || !left_out.is_empty() {
            self.record.inputs().script_bundled_sources()
        } else {
            BTreeSet::new()
        };
        if ownership_changed {
            let previous_bundled_sources: BTreeSet<PathKey> = prev_ownership
                .values()
                .flat_map(|set| set.iter().cloned())
                .collect();
            for source in previous_bundled_sources.difference(&bundled_sources) {
                let Some(node) = self.graph.get(source).filter(|node| !node.dependency_only) else {
                    continue;
                };
                if node.loader == "script" {
                    // A bundle can hide a warning about a missing script module.
                    // Check the manifest again when the last importer goes away.
                    if node.source_omitted && !additional.contains(source) {
                        missing.insert(source.clone());
                    }
                    continue;
                }
                let paths = std::iter::once(source.clone())
                    .chain(self.graph.generated_children(source))
                    .collect::<Vec<_>>();
                for path in paths {
                    if let Some(node) = self.graph.get_mut(&path) {
                        node.source_omitted = false;
                        node.omitted = false;
                    }
                    dirty.extend(self.graph.file_id(&path));
                }
            }
            for source in &bundled_sources {
                if !self
                    .graph
                    .get(source)
                    .is_some_and(|node| !node.source_omitted && node.loader != "script")
                {
                    continue;
                }
                let paths = std::iter::once(source.clone())
                    .chain(self.graph.generated_children(source))
                    .collect::<Vec<_>>();
                dirty.extend(paths.iter().filter_map(|path| self.graph.file_id(path)));
            }
            super::super::load::omit_bundled_sources(
                &mut self.graph,
                &bundled_sources,
                &self.config,
            );
        } else {
            let owned = self.record.inputs().script_owned_sources();
            let owned = owned.collect::<Vec<_>>();
            let reloaded = changed
                .keys()
                .filter(|path| owned.iter().any(|sources| sources.contains(*path)))
                .cloned()
                .collect::<BTreeSet<_>>();
            if !reloaded.is_empty() {
                super::super::load::omit_bundled_sources(&mut self.graph, &reloaded, &self.config);
            }
        }
        if !missing.is_empty() {
            return Ok(Reload::Retry(missing));
        }
        // Files new in this rebuild got their ids while loading.
        refresh.extend(changed.values().flatten());
        dirty.extend(changed.values().flatten());
        // The journal also sees virtual paths that were created, removed or
        // given new content, including replacements of authored files. Their
        // importers depend on the virtual path, independently of the
        // producer that emitted it. A node only touched, or emitted again
        // unchanged, leaves them alone.
        let mut virtual_dependents = BTreeSet::new();
        for (id, prior, current) in self.graph.rebuild_changes() {
            let prior = prior.as_deref();
            let generated = prior.is_some_and(|node| node.generated_by.is_some())
                || current.is_some_and(|node| node.generated_by.is_some());
            let changed = match (prior, current) {
                (Some(prior), Some(current)) => {
                    prior.generated_by != current.generated_by || !prior.same_source(current)
                }
                (None, None) => false,
                _ => true,
            };
            if generated && !self.graph.kept_since_rebuild(id) {
                refresh.insert(id);
                dirty.insert(id);
            }
            if generated && changed {
                self.graph
                    .collect_dependents_of(id, &mut virtual_dependents);
                for referencer in self.graph.referencers_of(id) {
                    refresh.insert(referencer);
                    if virtual_dependents.insert(referencer) {
                        self.graph
                            .collect_dependents_of(referencer, &mut virtual_dependents);
                    }
                }
            }
        }
        dirty.extend(virtual_dependents);
        self.graph.collect_dependencies_at(refresh.iter().copied());
        let stale_dependency_only = dependency_only_candidates
            .into_iter()
            .filter(|&id| {
                self.graph
                    .node_at(id)
                    .is_some_and(|node| node.dependency_only)
                    && !self.graph.is_imported_at(id)
            })
            .collect::<Vec<_>>();
        for id in stale_dependency_only {
            self.graph.remove_at(id);
        }
        for &id in changed.values().flatten() {
            self.graph.collect_dependents_of(id, &mut dirty);
        }
        let mut warnings = virtual_warnings;
        warnings.extend(super::super::load::left_out_scripts(
            &self.config,
            left_out,
            &bundled_sources,
        ));
        Ok(Reload::Ready(Loaded::Modules {
            dirty,
            changed,
            warnings,
            refresh_count: refresh.len(),
        }))
    }

    pub(super) async fn evaluate_rebuild(
        &mut self,
        loaded: Loaded,
        pipeline: &dyn BuildPipeline,
        schedule_ms: u128,
    ) -> Result<RebuildResult, BuildError> {
        let Loaded::Modules {
            mut dirty,
            changed,
            warnings,
            refresh_count,
        } = loaded
        else {
            return Ok(RebuildResult {
                stats: BuildStats {
                    files_discovered: self.graph.len(),
                    input_revision: self.record.inputs().revision(),
                    ..Default::default()
                },
                delta: RebuildGraphDelta {
                    incremental: true,
                    ..Default::default()
                },
            });
        };
        let evaluation = self.transform_and_finalize(&mut dirty, pipeline)?;

        let mut added = BTreeSet::new();
        let mut removed = BTreeSet::new();
        for (path, prior, current) in self.graph.rebuild_changes() {
            match (prior, current) {
                (None, Some(node)) => {
                    added.insert(if node.finalized_by.is_some() {
                        PathKey::from(node.output_path.as_path())
                    } else {
                        self.graph.key_of(path)
                    });
                }
                (Some(node), None) => {
                    if node.finalized_by.is_some() {
                        removed.insert(PathKey::from(node.output_path.as_path()));
                    } else {
                        removed.insert(self.graph.key_of(path));
                    }
                }
                _ => {}
            }
        }
        let dirty_count = dirty.len();
        let changed_paths = changed
            .into_iter()
            .filter(|(_, id)| self.graph.node_of(*id).is_some())
            .map(|(path, _)| path)
            .collect::<BTreeSet<_>>();

        let mut stats = self
            .prepare_dirty(
                OutputChanges {
                    dirty: &dirty,
                    changed_resolved: &evaluation.changed_resolved,
                    verified: false,
                    warnings,
                },
                pipeline,
            )
            .await?;
        if self.options.profile {
            let mut profile = stats.profile.take().unwrap_or_default();
            profile.dirty_count = dirty_count;
            profile.refresh_count = refresh_count;
            profile.finalize_count = evaluation.finalize_count;
            profile.schedule_ms = schedule_ms;
            profile.transform_ms = evaluation.transform_ms;
            profile.finalize_ms = evaluation.finalize_ms;
            profile.plugin_hooks = pipeline.registry().hook_profile();
            stats.profile = Some(profile);
        }
        Ok(RebuildResult {
            stats,
            delta: RebuildGraphDelta {
                added,
                removed,
                changed: changed_paths,
                incremental: true,
            },
        })
    }
}

impl BuildHost {
    /// Lists every source now in the packs, text or not, in path order: what a
    /// full build would discover. That visits the whole project, so call it
    /// only for hooks that read it.
    fn pack_files<'a>(&self) -> impl FnOnce() -> Cow<'a, [Utf8PathBuf]> + Send {
        let sources = self.record.inputs().shared_file_states();
        let ignore = self.exclusions.ignore().clone();
        move || {
            let paths = sources.as_map().keys().map(|path| path.as_path());
            let files = paths.filter(|path| ignore.is_pack_source_path(path));
            files.map(Utf8Path::to_path_buf).collect()
        }
    }

    /// A binding that reads project files took their paths as arguments when
    /// each user loaded. Reload the users whose arguments no longer match
    /// `files`, as one of them appeared or went.
    fn reload_reading_users(
        &self,
        changed: &mut BTreeSet<PathKey>,
        files: &salp_pipeline::TransformerReads<'_>,
        pipeline: &dyn BuildPipeline,
    ) {
        // Editing a file changes nobody's arguments.
        let listed = changed
            .iter()
            .filter(|path| {
                self.graph.contains(path) != self.record.inputs().view.content(path).is_some()
            })
            .collect::<Vec<_>>();
        let mut users = Vec::new();
        for binding in pipeline.registry().reading_bindings() {
            let Some(reads) = &binding.reads else {
                continue;
            };
            if !listed.iter().any(|path| reads.is_match(path.as_str())) {
                continue;
            }
            let read = files.matching_files(&binding.name);
            users.extend(
                self.graph
                    .iter()
                    .filter(|(path, node)| {
                        !reads.is_match(path.as_str())
                            && node.transformers.iter().any(|transformer| {
                                transformer.name == binding.name && transformer.arguments != read
                            })
                    })
                    .map(|(path, _)| PathKey::from(path)),
            );
        }
        changed.extend(users);
    }

    /// Remove the module of `id` and keep its dependency-only imports as
    /// cleanup candidates.
    fn remove_module(&mut self, id: Option<FileId>, candidates: &mut BTreeSet<FileId>) {
        let Some(id) = id else {
            return;
        };
        let imports = self.graph.imports_of(id).to_vec();
        if self.graph.remove_at(id).is_none() {
            return;
        }
        candidates.extend(imports.into_iter().filter(|&import| {
            self.graph
                .node_at(import)
                .is_some_and(|node| node.dependency_only)
        }));
    }
}

struct LoadInputs<'a> {
    snapshot: salp_workspace::SourceSnapshot,
    program: salp_bundler::RestrictedScriptProgram,
    script_changed: Vec<Utf8PathBuf>,
    reads: salp_pipeline::TransformerReads<'a>,
}

impl LoadGraph<'_> {
    async fn reload_source(
        &mut self,
        path: &PathKey,
        loader: &salp_project_config::LoaderConfig,
        source: &salp_workspace::SourceContent,
        inputs: &LoadInputs<'_>,
        mode: BuildMode,
        left_out: &mut BTreeMap<Utf8PathBuf, Vec<Utf8PathBuf>>,
    ) -> Result<FileId, BuildError> {
        let pipeline = self.pipeline;
        // A queried load already applied the manifest rules.
        let queried = super::super::load::query_load(
            self.capture,
            pipeline.registry(),
            loader,
            path,
            source.revision(),
            mode,
            &inputs.reads,
        )?;
        let (loaded, prepared) = if let Some(loaded) = queried {
            (loaded, None)
        } else {
            let bytes = source.bytes();
            let script_session = crate::queries::ScriptSession::with_incremental(
                self.capture,
                &inputs.program,
                &inputs.script_changed,
            );
            let prepared = pipeline
                .prepare_load(
                    self.source_fs,
                    &loader.name,
                    path,
                    bytes,
                    &PrepareContext::new()
                        .with_load(mode, loader.options.as_ref(), Some(&inputs.snapshot))
                        .with_compiler(&script_session),
                )
                .await?;
            let topology_changed = script_session.publish_entry(path);
            drop(script_session);
            if let Some(manifest) = prepared.no_script_module.clone() {
                left_out
                    .entry(manifest)
                    .or_default()
                    .push(path.clone().into_path_buf());
            }
            let mut loaded = prepared.finish(
                pipeline.registry(),
                &loader.name,
                path,
                bytes,
                mode,
                &loader.options.clone().unwrap_or_default(),
            )?;
            super::super::load::finish_load(
                pipeline.registry(),
                loader,
                path,
                salp_pipeline::TransformerSource::Bytes(bytes),
                &inputs.reads,
                &mut loaded,
            )?;
            (
                loaded,
                (topology_changed
                    || pipeline.registry().builtin_loader(&loader.name)
                        != Some(BuiltinLoader::Script))
                .then_some(prepared),
            )
        };
        self.apply(
            path.to_path_buf(),
            Origin::Source(None),
            LoadedModule {
                name: &loader.name,
                output: loaded,
                reads: prepared.as_ref(),
            },
        )
        .await
    }
}
