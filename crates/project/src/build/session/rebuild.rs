use super::emit::OutputChanges;
use super::*;
use salp_fs::FileId;
use std::borrow::Cow;

impl BuildHost {
    pub(super) async fn rebuild_inner(
        &mut self,
        changed: &[Utf8PathBuf],
        pipeline: &dyn BuildPipeline,
        txn: &mut RebuildTransaction,
        publication: Publication,
    ) -> Result<RebuildResult, BuildError> {
        let schedule_started = Instant::now();
        let restricted_program = salp_bundler::RestrictedScriptProgram::default();
        let prev_ownership_rev = self.capture.script_ownership_revision();
        let prev_ownership = self.capture.script_ownership_snapshot();
        let affected_entries = self.capture.script_affected_entries(changed);
        let mut expanded = affected_entries.clone();
        // Track the real source-changed paths (excluding synthetic `affected_entries`
        // and `dependents` expansions) so incremental script graphs only inspect
        // paths that actually changed.
        let mut script_changed: Vec<Utf8PathBuf> = Vec::with_capacity(changed.len());
        // Track paths whose on-disk/overlay source actually changed so synthetic
        // `affected_entries`/`dependents` (e.g. `main.ts` when only a leaf script
        // was edited) do not get re-read and re-hashed from disk.
        let mut source_dirty: BTreeSet<PathKey> = BTreeSet::new();
        for path in changed {
            let affects_script = self.capture.path_affects_script(path);
            let is_directory = if self.capture.has_overlay(path) {
                false
            } else {
                self.source_fs.is_dir(path).await?
            };
            let had_children = self
                .capture
                .any_source_below(&salp_fs::canonical_path_str(path.as_str()));
            let in_pack = self.is_pack_path(path);
            let pack_scope =
                in_pack || self.exclusions.ignore().pack_sources().has_root_under(path);
            if pack_scope && (is_directory || had_children) {
                let dir_changes = self.directory_changes(path).await?;
                script_changed.extend(dir_changes.iter().cloned());
                if affects_script {
                    // `dir_changes` only lists pack files; scripts may also
                    // import files elsewhere below this directory.
                    script_changed.push(path.clone());
                }
                for dir_path in dir_changes {
                    let key = PathKey::from(dir_path);
                    source_dirty.insert(key.clone());
                    expanded.insert(key);
                }
            } else if affects_script && (is_directory || had_children) {
                script_changed.push(path.clone());
                for source in self.capture.effective_paths_under(path) {
                    let key = PathKey::from(source);
                    source_dirty.insert(key.clone());
                    expanded.insert(key);
                }
                // Refresh captured files; newly resolved candidates are read
                // by the effect phase without scanning an entire npm tree.
            } else if in_pack
                || affects_script
                || self
                    .graph
                    .get(path)
                    .is_some_and(|node| node.dependency_only)
                // A generator looked for it.
                || self.graph.imported_by(path).next().is_some()
            {
                script_changed.push(path.clone());
                let key = PathKey::from(path.clone());
                source_dirty.insert(key.clone());
                expanded.insert(key);
            }
        }
        // A direct notification bypasses the walker. A link can also have
        // switched from a source to output since the previous inventory.
        let aliases: BTreeSet<_> =
            stream::iter(source_dirty.iter().filter(|path| self.is_pack_path(path)))
                .map(|path| async {
                    self.exclusions
                        .contains_overlay(self.source_fs.as_ref(), path)
                        .await
                        .then(|| path.clone())
                })
                .buffer_unordered(SCAN_CONCURRENCY)
                .filter_map(std::future::ready)
                .collect()
                .await;
        if !aliases.is_empty() {
            if aliases.iter().any(|path| self.graph.get(path).is_some()) {
                let stats = self.full_rebuild(pipeline, publication, None).await?;
                return Ok(RebuildResult {
                    stats,
                    delta: RebuildGraphDelta::default(),
                });
            }
            for path in &aliases {
                expanded.remove(path);
                source_dirty.remove(path);
            }
            script_changed.retain(|path| !aliases.contains_path(path));
        }
        // Positive imports include script sources, npm metadata and manifests.
        // Reload script and generator owners rather than merely marking their old loaded payload dirty.
        let dependents: Vec<_> = expanded
            .iter()
            .flat_map(|path| self.graph.imported_by(path))
            .filter_map(|path| {
                let node = self.graph.get(&path)?;
                if !matches!(node.loader.as_str(), "generator" | "script") {
                    return None;
                }
                // A generated one has no source to reload; its generator emits
                // it again, and it then runs with the new import.
                Some(node.generated_by.as_deref().map_or(path, PathKey::from))
            })
            .collect();
        expanded.extend(dependents);
        let mut changed = expanded;
        pipeline
            .registry()
            .set_profile_enabled(self.options.profile);
        let pipeline_key = pipeline.registry().cache_key().to_owned();
        let pipeline_changed = pipeline_key != self.pipeline_key;
        if pipeline_changed {
            let plugin_paths = self
                .graph
                .iter()
                .filter(|(_, node)| {
                    node.finalized_by.is_none()
                        && ((!is_builtin_loader(&node.loader, pipeline.registry())
                            && node.loader != "passthrough")
                            || node.transformers.iter().any(|transformer| {
                                !is_builtin_transformer(&transformer.name, pipeline.registry())
                            }))
                })
                .map(|(path, _)| PathKey::from(path))
                .collect::<Vec<_>>();
            changed.extend(plugin_paths);
        }
        if changed.is_empty() && !pipeline_changed {
            return Ok(RebuildResult {
                stats: BuildStats {
                    files_discovered: self.graph.len(),
                    input_revision: self.capture.revision(),
                    ..Default::default()
                },
                delta: RebuildGraphDelta {
                    incremental: true,
                    ..Default::default()
                },
            });
        }
        // An extension can change which files its loaders read.
        let reassigned = pipeline_changed && {
            let loaders = prepare_loaders(&self.config, pipeline.registry())?;
            !loaders
                .iter()
                .map(|loader| &loader.config)
                .eq(self.loaders.iter().map(|loader| &loader.config))
        };
        if reassigned || pipeline_changed && pipeline.registry().has_project_global_hooks() {
            let stats = self.full_rebuild(pipeline, publication, None).await?;
            return Ok(RebuildResult {
                stats,
                delta: RebuildGraphDelta::default(),
            });
        }
        if pipeline_changed {
            txn.replace_pipeline_key(&mut self.pipeline_key, pipeline_key.clone());
        }
        // A manifest can redirect every artifact in its pack, including
        // unchanged files that an incremental emit would leave behind.
        if source_dirty
            .iter()
            .any(|path| self.targets.reads_manifest(&self.config, path))
            || self.requires_full_rebuild(&changed, pipeline)
        {
            let stats = self.full_rebuild(pipeline, publication, None).await?;
            return Ok(RebuildResult {
                stats,
                delta: RebuildGraphDelta::default(),
            });
        }
        self.expand_virtual_cowriters(&mut changed);
        // Hydrate only paths whose source actually changed (or that are not yet
        // captured), avoiding disk `metadata` + `read` + re-hash on untouched
        // synthetic `affected_entries` (like `main.ts` during a leaf edit).
        // After a rolled-back failure, re-hydrate all of `changed` so rolled-back
        // on-disk edits (e.g. an entry waiting for a missing import) recover.
        if self.rolled_back_sources {
            self.hydrate_rebuild_sources(&changed, txn).await?;
        } else {
            let mut hydrate_targets = source_dirty;
            for path in &changed {
                if !self.capture.has_effective_source(path) {
                    hydrate_targets.insert(path.clone());
                }
            }
            self.hydrate_rebuild_sources(&hydrate_targets, txn).await?;
        }
        let reads = pipeline.registry().prepare_reads(self.pack_files());
        self.reload_reading_users(&mut changed, &reads, pipeline);
        // Only snapshot the changed paths: ScriptSession serves host sources
        // directly from `SourceCapture` without copying the whole project.
        let snapshot = self.capture.snapshot_paths(&changed);

        let mut dirty = BTreeSet::new();
        let mut virtual_queue = VecDeque::new();
        let mut virtual_warnings = Vec::new();
        let mut left_out = BTreeMap::<_, Vec<_>>::new();
        // Changed paths enter as ids once. Files new in this rebuild have no
        // id yet; they join `refresh` and `dirty` after loading.
        let mut changed_ids = changed
            .iter()
            .map(|path| self.graph.file_id(path))
            .collect::<Vec<_>>();
        let mut refresh = changed_ids
            .iter()
            .flatten()
            .copied()
            .collect::<BTreeSet<_>>();
        let mut dependency_only_candidates = BTreeSet::new();
        // A changed file's children are replaced when it loads again; those
        // it emits unchanged keep their node and are not rebuilt (see
        // `mark_regenerated_children`).
        let previous_children = changed_ids
            .iter()
            .flatten()
            .flat_map(|&id| self.graph.children_of(id))
            .collect::<Vec<_>>();
        for &id in changed_ids.iter().flatten() {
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
            .iter()
            .any(|path| path.file_name() == Some("manifest.json"));
        // A deleted entry owns no scripts. Forget it before its former imports
        // load, so they check the manifest again instead of staying omitted.
        for path in changed.iter() {
            if snapshot.content(path).is_none() {
                self.capture.remove_script_entry(path);
            }
        }
        for (path, id) in changed.iter().zip(&mut changed_ids) {
            // An earlier changed file may have added this path, as a
            // dependency-only import.
            if id.is_none() {
                *id = self.graph.file_id(path);
            }
            let real_source_exists = snapshot.content(path).is_some();
            if self
                .graph
                .node_of(*id)
                .is_some_and(|node| node.generated_by.is_some())
                && real_source_exists
            {
                let stats = self.full_rebuild(pipeline, publication, None).await?;
                return Ok(RebuildResult {
                    stats,
                    delta: RebuildGraphDelta::default(),
                });
            }
            if self
                .graph
                .node_of(*id)
                .is_some_and(|node| node.generated_by.is_some())
                && RebuildTransaction::backups(Some(txn), &mut self.virtual_backups)
                    .remove(path)
                    .is_some()
            {
                continue;
            }
            if self
                .graph
                .node_of(*id)
                .is_some_and(|node| node.dependency_only)
            {
                if !real_source_exists {
                    self.remove_module(*id, &mut dependency_only_candidates);
                } else if let Some(bytes) = snapshot.bytes(path) {
                    if let Some(node) = id.and_then(|id| self.graph.node_at_mut(id)) {
                        node.replace_source_content(ModuleContent::javascript(
                            String::from_utf8_lossy(bytes),
                        ));
                    }
                }
                continue;
            }
            if !real_source_exists {
                self.remove_generated_children(path, txn);
                self.remove_module(*id, &mut dependency_only_candidates);
                continue;
            }
            if !self.is_pack_path(path) {
                continue;
            }
            let (loader, overlap) = match_loader(path, &self.loaders)?;
            // The host changes below while the loader is in use.
            let loader = loader.cloned();
            if overlap.is_some()
                || loader.as_ref().is_some_and(|loader| {
                    !is_builtin_loader(&loader.name, pipeline.registry())
                        && pipeline.registry().has_project_global_hooks()
                })
            {
                let stats = self.full_rebuild(pipeline, publication, None).await?;
                return Ok(RebuildResult {
                    stats,
                    delta: RebuildGraphDelta::default(),
                });
            }
            let source = snapshot
                .content(path)
                .expect("hydrated snapshot must contain remaining rebuild inputs");
            let Some(loader) = loader else {
                self.remove_generated_children(path, txn);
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
                && self.capture.is_script_bundled_source(path)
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
            // A queried load already applied the manifest rules.
            let queried = super::super::load::query_load(
                &mut self.capture,
                pipeline.registry(),
                Some(&loader),
                path,
                self.options.mode,
                &reads,
            )?;
            let (loaded, (imports, absent), script_topology_changed) = if let Some(loaded) = queried
            {
                (loaded, Default::default(), true)
            } else {
                let bytes = source.bytes();
                let script_session = crate::queries::ScriptSession::with_incremental(
                    &mut self.capture,
                    &restricted_program,
                    &script_changed,
                );
                let prepared = pipeline
                    .prepare_load(
                        self.source_fs.as_ref(),
                        &loader.name,
                        path,
                        bytes,
                        &PrepareContext::new()
                            .with_load(self.options.mode, loader.options.as_ref(), Some(&snapshot))
                            .with_compiler(&script_session),
                    )
                    .await;
                let topology_changed = if prepared.is_ok() {
                    script_session.finish(path)
                } else {
                    true
                };
                drop(script_session);
                let prepared = prepared?;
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
                    self.options.mode,
                    &loader.options.clone().unwrap_or_default(),
                )?;
                super::super::load::finish_load(
                    pipeline.registry(),
                    &loader,
                    path,
                    salp_pipeline::TransformerSource::Bytes(bytes),
                    &reads,
                    &mut loaded,
                )?;
                (
                    loaded,
                    (prepared.imports, prepared.absent),
                    topology_changed,
                )
            };
            self.remove_generated_children(path, txn);
            let virtual_files = loaded.virtual_files.clone();
            if matches!(loader.name.as_str(), "generator" | "script") {
                let module = insert_loaded_owned(
                    &mut self.graph,
                    path.clone().into_path_buf(),
                    &loader.name,
                    loaded,
                    None,
                );
                *id = Some(module);
                if loader.name == "generator" || script_topology_changed {
                    super::super::load::record_script_imports(
                        &mut self.graph,
                        module,
                        &imports,
                        &absent,
                        self.source_fs.as_ref(),
                        &mut self.capture,
                        Some(txn),
                    )
                    .await?;
                }
                mark_children(&self.graph, *id, &mut refresh, &mut dirty);
            } else {
                *id = Some(insert_loaded(
                    &mut self.graph,
                    path.clone().into_path_buf(),
                    &loader.name,
                    loaded,
                ));
            }
            virtual_queue.extend(virtual_files.into_iter().map(|file| VirtualWork {
                producer: path.clone().into_path_buf(),
                root: path.clone().into_path_buf(),
                path: file.path.to_string(),
                bytes: file.bytes,
            }));
            mark_children(&self.graph, *id, &mut refresh, &mut dirty);
        }

        drop(restricted_program);
        process_virtual_inputs(
            &mut virtual_queue,
            &mut self.capture,
            self.source_fs.as_ref(),
            &self.config,
            &self.loaders,
            pipeline,
            self.options.mode,
            &reads,
            &mut self.graph,
            &mut self.virtual_backups,
            &mut self.virtual_writers,
            &mut virtual_warnings,
            Some(txn),
        )
        .await?;
        for &id in &changed_ids {
            mark_regenerated_children(&self.graph, id, &mut refresh, &mut dirty);
        }
        // A former child that is no longer emitted, or was replaced by the
        // authored file it had covered, is rebuilt too.
        for child in previous_children {
            if !self.graph.kept_since_rebuild(child) {
                refresh.insert(child);
                dirty.insert(child);
            }
        }

        let ownership_changed = self.capture.script_ownership_revision() != prev_ownership_rev;
        let bundled_sources = if ownership_changed || !left_out.is_empty() {
            self.capture.script_bundled_sources()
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
                    if node.source_omitted {
                        let stats = self.full_rebuild(pipeline, publication, None).await?;
                        return Ok(RebuildResult {
                            stats,
                            delta: RebuildGraphDelta::default(),
                        });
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
            // Ownership set did not change, so only newly reloaded non-script
            // changed paths (e.g. a bundled JSON or legacy TS file) need their
            // omitted flag re-applied in O(|changed|).
            for path in &changed {
                let is_pack_manifest =
                    self.config.packs.values().any(|root| {
                        PathKey::from(Utf8Path::new(root).join("manifest.json")) == *path
                    });
                if is_pack_manifest || !self.capture.is_script_bundled_source(path) {
                    continue;
                }
                if self
                    .graph
                    .get(path)
                    .is_some_and(|node| node.loader == "script" && !node.source_omitted)
                {
                    continue;
                }
                let paths = std::iter::once(path.clone())
                    .chain(self.graph.generated_children(path))
                    .collect::<Vec<_>>();
                for p in paths {
                    if let Some(node) = self.graph.get_mut(&p) {
                        node.omitted = true;
                        node.source_omitted = true;
                    }
                }
            }
        }
        // Files new in this rebuild got their ids while loading.
        refresh.extend(changed_ids.iter().flatten());
        dirty.extend(changed_ids.iter().flatten());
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
        for &id in changed_ids.iter().flatten() {
            self.graph.collect_dependents_of(id, &mut dirty);
        }
        let schedule_ms = schedule_started.elapsed().as_millis();
        let refresh_count = refresh.len();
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
            .iter()
            .zip(&changed_ids)
            .filter(|(_, id)| self.graph.node_of(**id).is_some())
            .map(|(path, _)| path.clone())
            .collect::<BTreeSet<_>>();

        let mut warnings = virtual_warnings;
        warnings.extend(super::super::load::left_out_scripts(
            &self.config,
            left_out,
            &bundled_sources,
        ));
        let input_revision = self.capture.revision();
        let mut stats = self
            .prepare_dirty(
                OutputChanges {
                    dirty: &dirty,
                    changed_resolved: &evaluation.changed_resolved,
                    warnings,
                },
                input_revision,
                pipeline,
            )
            .await?;
        stats.input_revision = input_revision;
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
        let sources = self.capture.shared_file_states();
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
            .filter(|path| self.graph.contains(path) != self.capture.has_effective_source(path))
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

/// Refresh and rebuild what `id` generated in this rebuild, except files it
/// emitted again unchanged, which kept their previous node.
fn mark_regenerated_children(
    graph: &ModuleGraph,
    id: Option<FileId>,
    refresh: &mut BTreeSet<FileId>,
    dirty: &mut BTreeSet<FileId>,
) {
    let Some(id) = id else {
        return;
    };
    for child in graph.children_of(id) {
        if !graph.kept_since_rebuild(child) {
            refresh.insert(child);
            dirty.insert(child);
        }
    }
}

/// Refresh and rebuild every module that `id` generated.
fn mark_children(
    graph: &ModuleGraph,
    id: Option<FileId>,
    refresh: &mut BTreeSet<FileId>,
    dirty: &mut BTreeSet<FileId>,
) {
    let Some(id) = id else {
        return;
    };
    for child in graph.children_of(id) {
        refresh.insert(child);
        dirty.insert(child);
    }
}
