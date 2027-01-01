use super::*;
use crate::build::encode;
use salp_export::PackLabel;
use salp_fs::{
    any_within_sorted, project_child, project_path, FileId, PathKey, PathStr, PathSubtreeExt,
    SharedSource,
};
use salp_project_config::target::BrandedPack;

#[derive(Debug)]
pub(crate) struct CommittedOutput {
    pub stats: BuildStats,
    #[cfg(not(target_arch = "wasm32"))]
    pub partial: Option<crate::build::partial::PartialPlan>,
    #[cfg(not(target_arch = "wasm32"))]
    pub rewrite: bool,
}

pub(crate) struct OutputChanges<'a> {
    pub(super) dirty: &'a BTreeSet<FileId>,
    pub(super) changed_resolved: &'a BTreeSet<PathKey>,
    /// The sources and the encoder are the same as in the last published build,
    /// so its outputs can be reused.
    pub(super) verified: bool,
    /// What loading already warned about; strict mode counts it too.
    pub(super) warnings: Vec<String>,
}

impl BuildHost {
    pub(super) async fn prepare_dirty(
        &mut self,
        changes: OutputChanges<'_>,
        pipeline: &dyn BuildPipeline,
    ) -> Result<BuildStats, BuildError> {
        let OutputChanges {
            dirty,
            changed_resolved,
            verified,
            warnings,
        } = changes;
        let validate_started = Instant::now();
        let mut stats = BuildStats {
            input_revision: self.record.inputs().revision(),
            files_discovered: self.graph.len(),
            profile: self.options.profile.then(BuildProfile::default),
            warnings,
            ..Default::default()
        };
        // Validate collisions only for dirty / ownership-changed resolved
        // outputs. Owner sets still include unchanged modules that share a path.
        let mut check_resolved = changed_resolved.clone();
        for &id in dirty {
            if let Some(mapping) = self.output_registry.mapping_for(id) {
                // Every destination, not only the first, can collide.
                check_resolved.extend(mapping.resolved_paths().cloned());
            }
        }
        for resolved in &check_resolved {
            let owners = self.output_registry.resolved_owners(resolved);
            if owners.len() > 1 {
                return Err(BuildError::OutputCollision {
                    output: resolved.clone().into_path_buf(),
                    sources: owners
                        .iter()
                        .map(|&owner| self.graph.path_of(owner).to_path_buf())
                        .collect(),
                });
            }
        }
        // Resolve all outputs that may be pruned before mutating the output
        // filesystem. A full build remains responsible for broad orphan
        // pruning.
        // The registry tracks both old and new resolved identities. Content-only
        // edits leave this set empty; omitted logical owners cannot keep stale
        // files alive or delete an unchanged visible co-owner's output.
        let output_removals = changed_resolved
            .iter()
            .filter(|path| self.output_registry.resolved_owners(path).is_empty())
            .cloned()
            .collect::<BTreeSet<_>>();
        let inputs = self.output_inputs(dirty, changed_resolved, &mut stats)?;
        let mut pending = self
            .prepare_output_batch(
                inputs,
                output_removals,
                Default::default(),
                verified,
                pipeline,
                &mut stats,
            )
            .await?;
        if let Some(profile) = &mut stats.profile {
            profile.emit_validate_ms = validate_started.elapsed().as_millis();
        }
        if let Some(previous) = self.pending_output.take() {
            pending.inherit_unpublished(previous);
        }
        // A removal cancels a prepared write even if it never reached disk.
        // Only previously published paths can be pruned from the destination.
        pending
            .removals
            .retain(|path| self.cache.was_published(path));
        stats.files_written = pending.writes.len();
        pending.stats = stats.clone();
        self.pending_output = Some(pending);
        self.record.issue_permit(&self.output_session_id);
        Ok(stats)
    }

    /// Encode inputs of the selected modules, using the same diagnostics in
    /// every build. Their emit paths come from the registry, which resolved
    /// them when the modules were registered. `changed_resolved` names outputs
    /// whose owners changed.
    pub(crate) fn output_inputs(
        &self,
        ids: &BTreeSet<FileId>,
        changed_resolved: &BTreeSet<PathKey>,
        stats: &mut BuildStats,
    ) -> Result<Vec<encode::EncodeInput>, BuildError> {
        let mut inputs = Vec::new();
        // A destination with a channel identity rewrites every manifest it holds
        // together, so their built bytes are always at hand.
        let mut together = self.identity_manifest_ids();
        together.extend(self.affected_pack_names(ids, changed_resolved));
        let ids = if together.is_subset(ids) {
            std::borrow::Cow::Borrowed(ids)
        } else {
            std::borrow::Cow::Owned(ids.union(&together).copied().collect())
        };
        for &id in ids.iter() {
            let Some(node) = self.graph.node_at(id) else {
                continue;
            };
            stats.files_rebuilt += 1;
            if node.omitted {
                stats.files_omitted += 1;
                continue;
            }
            let mapping = self.output_registry.mapping_for(id);
            let Some(resolved) = mapping.and_then(|mapping| mapping.resolved.as_ref()) else {
                stats.files_omitted += 1;
                stats.warnings.push(format!(
                    "No target directory specified for path `{}`; omitting from build.",
                    node.output_path
                ));
                continue;
            };
            let source = if node.finalized_by.is_some() {
                &node.output_path
            } else {
                &node.source_path
            };
            let also = mapping
                .map(|mapping| mapping.also.clone())
                .unwrap_or_default();
            let source = salp_fs::canonical_path_str(source.as_str());
            if let Some(resolved) = std::iter::once(resolved)
                .chain(also.iter())
                .find(|resolved| resolved.as_str() == source)
            {
                return Err(BuildError::Other(format!(
                    "Output path `{resolved}` resolves to its source file. Configure a separate build target."
                )));
            }
            inputs.push(encode::EncodeInput {
                source: id,
                target_path: resolved.clone(),
                also,
            });
        }
        Ok(inputs)
    }

    fn identity_manifest_ids(&self) -> BTreeSet<FileId> {
        self.targets
            .identity_manifests(&self.config)
            .iter()
            .filter_map(|manifest| self.graph.file_id(&manifest.source))
            .collect()
    }

    /// Modules emitting a labeled pack's manifest.
    fn manifest_ids(&self, pack: &BrandedPack) -> &[FileId] {
        self.output_registry
            .source_owners(&project_child(Utf8Path::new(&pack.root), "manifest.json"))
    }

    /// Modules emitting a labeled pack's language files.
    fn lang_ids(&self, pack: &BrandedPack) -> Vec<FileId> {
        let texts = project_child(Utf8Path::new(&pack.root), "texts");
        self.output_registry
            .pack_outputs(texts.as_str())
            .filter(|(path, _)| {
                let path = Utf8Path::new(path);
                path.parent() == Some(&texts) && path.extension() == Some("lang")
            })
            .map(|(_, id)| id)
            .collect()
    }

    /// Which file carries a labeled pack's name depends on its manifest and
    /// language files together, so a change to one emits all of them again.
    fn affected_pack_names(
        &self,
        ids: &BTreeSet<FileId>,
        changed_resolved: &BTreeSet<PathKey>,
    ) -> Vec<FileId> {
        let mut affected = Vec::new();
        for pack in self.targets.branded_packs(&self.config) {
            let mut names = self.lang_ids(&pack);
            names.extend(self.manifest_ids(&pack));
            let changed = names.iter().any(|id| ids.contains(id))
                || changed_resolved
                    .iter()
                    .filter_map(|path| pack.inside(path.as_str()))
                    .any(salp_export::names_pack)
                // Its manifest is emitted every time, and a session without a
                // full build doesn't know the language files' text yet.
                || pack.has_identity && !self.built.complete;
            if changed {
                affected.extend(names);
            }
        }
        affected
    }

    /// Put the profile's label on the name and icon of packs in destinations
    /// that take one. `built` holds this batch's outputs as authored.
    fn apply_brand(
        &self,
        outputs: &mut [encode::PreparedOutput],
        built: &BTreeMap<PathKey, SharedSource>,
    ) {
        let Some(label) = self.targets.label() else {
            return;
        };
        // The newest authored bytes of an output, published or not.
        let authored = |id: FileId| {
            let path = self.graph.node_at(id)?.output_path.as_path();
            let path = PathKey::from(path);
            let bytes = built
                .get(&path)
                .or_else(|| self.pending_output.as_ref()?.built.get(&path))
                .or_else(|| self.built.files.get(&path))?;
            Some(bytes.bytes())
        };
        for pack in self.targets.branded_packs(&self.config) {
            let found = outputs
                .iter()
                .enumerate()
                .filter(|(_, output)| {
                    // Names are cheaper to rule out than folders.
                    let path = output.input.target_path.as_str();
                    (path.ends_with(".lang")
                        || path.ends_with("/manifest.json")
                        || path.ends_with("/pack_icon.png"))
                        && pack.inside(path).is_some()
                })
                .map(|(index, _)| index)
                .collect::<Vec<_>>();
            if found.is_empty() {
                continue;
            }
            let manifest = self.manifest_ids(&pack).iter();
            let names = PackLabel::new(
                label,
                manifest.copied().find_map(authored),
                self.lang_ids(&pack).into_iter().filter_map(authored),
            );
            // Every destination gets the same labeled bytes.
            let mut labeled = BTreeMap::new();
            for index in found {
                let input = &outputs[index].input;
                let Some((bytes, record)) = labeled.entry(input.source).or_insert_with(|| {
                    let inside = pack.inside(input.target_path.as_str())?;
                    let bytes = names.file(inside, outputs[index].bytes.bytes())?;
                    let record = crate::cache::CachedOutput::from_bytes(&bytes);
                    Some((SharedSource::Binary(bytes.into()), record))
                }) else {
                    continue;
                };
                self.replace_bytes(&mut outputs[index], bytes.clone(), *record);
            }
        }
    }

    /// Give a prepared output the bytes one destination gets instead of the
    /// built ones, and compare those with what is published.
    fn replace_bytes(
        &self,
        output: &mut encode::PreparedOutput,
        bytes: SharedSource,
        record: crate::cache::CachedOutput,
    ) {
        let input = encode::EncodeInput {
            source: output.input.source,
            target_path: std::mem::take(&mut output.input.target_path),
            also: Box::default(),
        };
        *output = self.prepared_output(input, bytes, record);
    }

    /// Pack folders in development-pack destinations that are links.
    #[cfg(not(target_arch = "wasm32"))]
    fn linked_pack_folders(&self) -> Vec<Utf8PathBuf> {
        let Some(root) = self.output_fs.native_root() else {
            return Vec::new();
        };
        let mut folders = Vec::new();
        for pack in self.config.packs.values() {
            let manifest = project_child(
                Utf8Path::new(pack.trim_start_matches("./")),
                "manifest.json",
            );
            self.targets
                .for_each_destination_path(&self.config, &manifest, |destination, path| {
                    if !matches!(
                        destination.layout,
                        salp_project_config::target::Layout::DevelopmentPacks { .. }
                    ) {
                        return;
                    }
                    let Some(folder) = path.parent() else {
                        return;
                    };
                    let linked = std::fs::symlink_metadata(root.join(folder.as_std_path()))
                        .is_ok_and(|metadata| metadata.file_type().is_symlink());
                    if linked {
                        folders.push(folder.to_owned());
                    }
                });
        }
        folders.sort();
        folders.dedup();
        folders
    }

    /// Give manifests in destinations with a channel identity that identity.
    #[cfg(not(target_arch = "wasm32"))]
    fn apply_channel_identities(
        &self,
        outputs: &mut [encode::PreparedOutput],
        prunable: &BTreeSet<PathKey>,
    ) -> Result<(), BuildError> {
        let manifests = self.targets.identity_manifests(&self.config);
        if manifests.is_empty() {
            return Ok(());
        }
        let mut rewritten = Vec::new();
        let cache = &self.cache;
        crate::build::identity::apply(
            &manifests,
            outputs,
            prunable,
            |output| cache.matches_record(&output.input.target_path, &output.record),
            |index, bytes| rewritten.push((index, bytes)),
        )?;
        for (index, bytes) in rewritten {
            let record = crate::cache::CachedOutput::from_bytes(&bytes);
            let bytes = SharedSource::Binary(bytes.into());
            self.replace_bytes(&mut outputs[index], bytes, record);
        }
        Ok(())
    }

    /// The source an output may be cloned from: a large passthrough file the
    /// pipeline copies unchanged, on a filesystem that shares the output's root.
    fn clone_source(
        &self,
        id: FileId,
        record: &crate::cache::CachedOutput,
        pipeline: &dyn BuildPipeline,
    ) -> Option<encode::CloneSource> {
        if record.length < encode::CLONE_THRESHOLD as u64
            || self.source_fs.native_root()? != self.output_fs.native_root()?
        {
            return None;
        }
        let node = self.graph.node_at(id)?;
        if !node.passthrough
            || node.finalized_by.is_some()
            || !matches!(node.content, ModuleContent::Bytes(_))
            || !pipeline.registry().copies_passthrough(&node.loader)
        {
            return None;
        }
        // A clone copies the file on disk, never an unsaved edit of it.
        if self.record.inputs().has_overlay(&node.source_path) {
            return None;
        }
        let state = self.record.inputs().file_states().get(&node.source_path)?;
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .ok()?
            .as_nanos();
        let settled = state
            .modified_ns
            .is_some_and(|modified| modified.saturating_add(encode::CLONE_SETTLED_NS) < now);
        // A destination's own label or identity makes its bytes differ.
        let same = state.length == record.length
            && salp_cache::parse_hash(&state.fingerprint) == Some(record.fingerprint);
        (settled && same).then(|| encode::CloneSource {
            from: node.source_path.clone(),
            length: state.length,
            modified_ns: state.modified_ns,
        })
    }

    fn prepared_output(
        &self,
        input: encode::EncodeInput,
        bytes: SharedSource,
        record: crate::cache::CachedOutput,
    ) -> encode::PreparedOutput {
        let memory_changed = self
            .options
            .memory_outputs
            .as_ref()
            .map(|state| state.needs_write_encoded(&input.target_path, &record))
            .unwrap_or(true);
        encode::PreparedOutput {
            cache_match: memory_changed
                && !self.options.no_cache
                && self.cache.matches_record(&input.target_path, &record),
            input,
            bytes,
            record,
            memory_changed,
        }
    }

    /// Encode the outputs, check them for collisions, validate them and prepare
    /// the commit. `early` contains outputs that the loader already encoded. If
    /// `verified`, outputs of the last published build are reused. Pack labels
    /// and destinations are applied afterwards.
    pub(crate) async fn prepare_output_batch(
        &mut self,
        inputs: Vec<encode::EncodeInput>,
        #[cfg_attr(target_arch = "wasm32", allow(unused_mut))] mut prunable: BTreeSet<PathKey>,
        mut early: encode::EarlyOutputs,
        verified: bool,
        pipeline: &dyn BuildPipeline,
        stats: &mut BuildStats,
    ) -> Result<encode::PendingOutputCommit, BuildError> {
        let encode_started = Instant::now();
        let encode_calls = inputs.len();
        let registry = pipeline.registry();
        let mode = self.options.mode;
        let graph = &self.graph;
        let verified = (verified && self.built.complete).then_some(&self.built.files);

        enum Encoding {
            Done(SharedSource, Option<crate::cache::CachedOutput>),
            /// By the standard encoder, which runs on any thread.
            Builtin,
            /// By the loader's own encoder, one after the other.
            Loader,
        }

        let mut plans = Vec::with_capacity(encode_calls);
        let mut builtin_count = 0;
        for input in inputs {
            let node = graph
                .node_at(input.source)
                .expect("encode inputs are graph modules");
            let builtin = registry.uses_builtin_encoder(&node.loader);
            let copied = node.finalized_by.is_none()
                && node.passthrough
                && match &node.content {
                    ModuleContent::Bytes(_) => registry.copies_passthrough(&node.loader),
                    ModuleContent::Source { passthrough, .. }
                    | ModuleContent::Document { passthrough, .. } => *passthrough && builtin,
                    _ => false,
                };
            let encoding = if self.options.evaluate_only && builtin {
                // Outputs still take their place, to find two in one.
                Encoding::Done("".into(), None)
            } else if copied {
                registry.check_cancelled()?;
                // The output is the source itself.
                let bytes = salp_pipeline::encode_content_shared(&node.content, mode);
                // What a builtin loader passes through is the source, which
                // the capture hashed already, less a byte order mark.
                let authored = node.generated_by.is_none()
                    && registry
                        .builtin_loader(&node.loader)
                        .is_some_and(|builtin| builtin.capabilities().query_owned);
                let record = authored
                    .then(|| self.record.inputs().file_states().get(&node.source_path))
                    .flatten()
                    .filter(|state| state.length == bytes.bytes().len() as u64)
                    .and_then(|state| {
                        Some(crate::cache::CachedOutput {
                            length: state.length,
                            fingerprint: salp_cache::parse_hash(&state.fingerprint)?,
                        })
                    });
                Encoding::Done(bytes, record)
            } else if let Some(bytes) = verified
                .filter(|_| builtin && matches!(node.content, ModuleContent::Source { .. }))
                .and_then(|files| files.get_path(&node.output_path))
            {
                registry.check_cancelled()?;
                Encoding::Done(bytes.clone(), None)
            } else if let Some(early) = early.remove(&input.source).filter(|early| {
                node.finalized_by.is_none()
                    && node.transformers.is_empty()
                    && early.content.shares_content_with(&node.content)
            }) {
                Encoding::Done(early.bytes, Some(early.record))
            } else if node.finalized_by.is_some() || builtin {
                // No loader owns a finalizer's file: the standard encoder
                // formats its JSON for the compile mode.
                builtin_count += 1;
                Encoding::Builtin
            } else {
                Encoding::Loader
            };
            plans.push((input, encoding));
        }

        let parallel = cfg!(feature = "native") && builtin_count >= crate::build::PARALLEL_MODULES;
        let encode_builtin = |(input, encoding): &mut (encode::EncodeInput, Encoding)| {
            if matches!(encoding, Encoding::Builtin) {
                registry.check_cancelled()?;
                let node = graph
                    .node_at(input.source)
                    .expect("encode inputs are graph modules");
                let bytes = pipeline.encode_builtin(
                    &self.config.packs,
                    &node.output_path,
                    &node.content,
                    mode,
                );
                let record = parallel.then(|| crate::cache::CachedOutput::from_bytes(&bytes));
                *encoding = Encoding::Done(bytes, record);
            }
            Ok::<_, BuildError>(())
        };
        #[cfg(feature = "native")]
        if parallel {
            use rayon::prelude::*;
            plans.par_iter_mut().try_for_each(encode_builtin)?;
        } else {
            plans.iter_mut().try_for_each(encode_builtin)?;
        }
        #[cfg(not(feature = "native"))]
        plans.iter_mut().try_for_each(encode_builtin)?;

        drop(early);
        let mut encoded = Vec::with_capacity(plans.len());
        for (input, encoding) in plans {
            let (bytes, record) = match encoding {
                Encoding::Done(bytes, record) => (bytes, record),
                Encoding::Builtin | Encoding::Loader => {
                    let node = graph
                        .node_at(input.source)
                        .expect("encode inputs are graph modules");
                    let Some(bytes) = encode::encode_module(
                        pipeline,
                        &self.config.packs,
                        &node.output_path,
                        &node.loader,
                        &node.content,
                        mode,
                    )?
                    else {
                        stats.files_omitted += 1;
                        continue;
                    };
                    (bytes, None)
                }
            };
            encoded.push((input, bytes, record));
        }
        self.graph
            .close_documents(encoded.iter().map(|(input, ..)| input.source));
        let fingerprint = |(input, bytes, record): (
            encode::EncodeInput,
            SharedSource,
            Option<crate::cache::CachedOutput>,
        )| {
            let record =
                record.unwrap_or_else(|| crate::cache::CachedOutput::from_bytes(bytes.bytes()));
            (input, bytes, record)
        };
        #[cfg(feature = "native")]
        let hashed: Vec<_> = if crate::cache::should_hash_in_parallel(
            encoded
                .iter()
                .filter(|(_, _, record)| record.is_none())
                .map(|(_, bytes, _)| bytes.bytes().len()),
        ) {
            use rayon::prelude::*;
            encoded.into_par_iter().map(fingerprint).collect()
        } else {
            encoded.into_iter().map(fingerprint).collect()
        };
        #[cfg(not(feature = "native"))]
        let hashed: Vec<_> = encoded.into_iter().map(fingerprint).collect();
        let mut outputs = Vec::with_capacity(hashed.len());
        for (mut input, bytes, record) in hashed {
            let also = std::mem::take(&mut input.also);
            for target_path in also.iter() {
                let input = encode::EncodeInput {
                    source: input.source,
                    target_path: target_path.clone(),
                    also: Box::default(),
                };
                outputs.push(self.prepared_output(input, bytes.clone(), record));
            }
            outputs.push(self.prepared_output(input, bytes, record));
        }
        if let Some(profile) = &mut stats.profile {
            profile.encode_ms = encode_started.elapsed().as_millis();
            profile.encode_calls = encode_calls;
        }
        // Built packs keep the authored bytes, before any destination identity.
        let mut built = BTreeMap::new();
        for output in &outputs {
            if let Some(mapping) = self.output_registry.mapping_for(output.input.source) {
                built
                    .entry(mapping.logical.clone())
                    .or_insert_with(|| output.bytes.clone());
            } else if let Some(node) = self.graph.node_at(output.input.source) {
                built
                    .entry(PathKey::from(node.output_path.as_path()))
                    .or_insert_with(|| output.bytes.clone());
            }
        }
        // A pack folder that is a link, such as one a developer pointed at
        // the project's sources, is theirs: leave it and what it links to alone.
        #[cfg(not(target_arch = "wasm32"))]
        for folder in self.linked_pack_folders() {
            outputs.retain(|output| !output.input.target_path.starts_with(&folder));
            prunable.retain(|path| !path.as_path().starts_with(&folder));
            stats.warnings.push(format!(
                "{folder} is a link, so Salp leaves it alone; Minecraft reads the folder it links to"
            ));
        }
        // Before identities: a server's versions follow what its clients download.
        self.apply_brand(&mut outputs, &built);
        #[cfg(not(target_arch = "wasm32"))]
        self.apply_channel_identities(&mut outputs, &prunable)?;
        // In target order, sources sharing an output are neighbours and each
        // pack's outputs are one range; records and writes keep the order.
        #[inline]
        fn target(output: &encode::PreparedOutput) -> &PathStr {
            output.input.target_path.as_path_str()
        }
        let mut order = (0..outputs.len()).collect::<Vec<_>>();
        order.sort_by(|&left, &right| target(&outputs[left]).cmp(target(&outputs[right])));
        if let Some(run) = order
            .chunk_by(|&left, &right| target(&outputs[left]) == target(&outputs[right]))
            .find(|run| run.len() > 1)
        {
            return Err(BuildError::OutputCollision {
                output: outputs[run[0]].input.target_path.to_path_buf(),
                sources: run
                    .iter()
                    .map(|&index| {
                        self.graph
                            .path_of(outputs[index].input.source)
                            .to_path_buf()
                    })
                    .collect(),
            });
        }
        let validation_started = Instant::now();
        let (ownership_result, validation_result) = if self.options.trust_output {
            let ownership = self
                .validate_pack_ownership(None, |destination| {
                    any_within_sorted(
                        &order,
                        |&index| target(&outputs[index]).as_str(),
                        destination,
                    ) || prunable.any_within(destination)
                })
                .await;
            let validations = outputs.iter().map(|output| output.cache_match).collect();
            (ownership, Ok((validations, Vec::new())))
        } else {
            let ownership_fut = self.validate_pack_ownership(None, |destination| {
                any_within_sorted(
                    &order,
                    |&index| target(&outputs[index]).as_str(),
                    destination,
                ) || prunable.any_within(destination)
            });
            let validate_fut =
                encode::validate_outputs_readonly(self.output_fs.clone(), &outputs, &self.cache);
            futures_util::future::join(ownership_fut, validate_fut).await
        };
        ownership_result?;
        let (validations, observed) = validation_result?;
        for (index, modified) in observed {
            self.cache
                .observe(&outputs[index].input.target_path, modified);
        }
        if let Some(profile) = &mut stats.profile {
            profile.output_validation_ms = validation_started.elapsed().as_millis();
        }
        let mut records = Vec::with_capacity(outputs.len());
        let mut current_outputs = Vec::with_capacity(outputs.len());
        let mut writes = Vec::new();
        let mut clones = BTreeMap::new();
        let mut outputs = outputs
            .into_iter()
            .zip(validations)
            .map(Some)
            .collect::<Vec<_>>();
        for index in order {
            let (output, cached) = outputs[index].take().expect("each output once");
            if !output.memory_changed || cached {
                stats.files_cached += 1;
            } else {
                if let Some(source) =
                    self.clone_source(output.input.source, &output.record, pipeline)
                {
                    clones.insert(output.input.target_path.clone(), source);
                }
                writes.push((output.input.target_path.to_path_buf(), output.bytes));
            }
            current_outputs.push(output.input.target_path.clone());
            records.push((output.input.target_path.into_path_buf(), output.record));
        }
        if self.options.strict && !stats.warnings.is_empty() {
            return Err(BuildError::Strict {
                warnings: std::mem::take(&mut stats.warnings),
            });
        }
        stats.files_written = writes.len();
        // `current_outputs` is already in `PathKey` order, so the set builds in one pass.
        let current_outputs = current_outputs.into_iter().collect::<BTreeSet<_>>();
        Ok(encode::PendingOutputCommit {
            stats: stats.clone(),
            writes,
            rewrite: false,
            #[cfg(not(target_arch = "wasm32"))]
            partial: None,
            clones,
            built,
            complete: false,
            removals: prunable.difference(&current_outputs).cloned().collect(),
            current_outputs,
            records,
        })
    }

    /// Ordinary builds compose preparation with this same permit-gated commit.
    pub(crate) async fn publish_prepared(
        &mut self,
        pipeline: &dyn BuildPipeline,
    ) -> Result<BuildStats, BuildError> {
        let identity = self.record.permit().cloned().ok_or_else(|| {
            BuildError::Other("No prepared build is waiting for publication".into())
        })?;
        let gate = OutputCommitPermit::new(identity, || {
            pipeline
                .registry()
                .check_cancelled()
                .map_err(BuildError::from)
        });
        Ok(self.commit_pending_output(&gate).await?.stats)
    }

    /// Publish a previously prepared output commit after the host authorizes.
    ///
    /// Identity and cancel checks run **before** the pending commit is taken so
    /// a stale/cancelled permit leaves `pending_output` retryable. On write or
    /// rollback failure the pending commit is restored for a fresh permit.
    pub(crate) async fn commit_pending_output(
        &mut self,
        permit: &OutputCommitPermit<'_>,
    ) -> Result<CommittedOutput, BuildError> {
        {
            let pending = self.pending_output.as_ref().ok_or_else(|| {
                BuildError::Other("No prepared output commit is waiting for publication".into())
            })?;
            if self.record.permit() != Some(permit.identity()) {
                return Err(BuildError::StaleRevision {
                    session: permit.identity().session.clone(),
                    revision: permit.identity().revision,
                });
            }
            // Re-check cancel/live state before consuming the prepared commit.
            permit.authorize()?;
            // Every pending write is also a current output, inherited ones too.
            self.validate_pack_ownership(Some(&pending.removals), |destination| {
                pending.current_outputs.any_within(destination)
                    || pending.removals.any_within(destination)
            })
            .await?;
            // A link can also appear while a prepared build waits.
            #[cfg(not(target_arch = "wasm32"))]
            if !pending.writes.is_empty() || !pending.removals.is_empty() {
                crate::build::output_guard::check_outputs(
                    self.output_fs.as_ref(),
                    &self.config,
                    &self.targets,
                )?;
            }
            let writes = pending.writes.iter();
            self.cache
                .note_publishing(
                    self.source_fs.as_ref(),
                    self.output_fs.as_ref(),
                    writes.map(|(path, bytes)| (path.as_path(), bytes.bytes())),
                )
                .await;
        }
        let pending = self
            .pending_output
            .take()
            .expect("pending_output checked above");
        let mut stats = pending.stats.clone();
        let write_started = Instant::now();
        match commit_outputs(
            self.output_fs.clone(),
            &pending.writes,
            &pending.removals,
            &pending.clones,
            &self.respelled_outputs(&pending),
            pending.rewrite,
            permit,
        )
        .await
        {
            Ok(pruned) => {
                stats.files_pruned += pruned;
                stats.published = crate::build::types::PublishedDestination::report(
                    &self.targets,
                    pending.writes.iter().map(|(path, _)| path.as_path()),
                    pending.removals.iter().map(|path| path.as_path()),
                );
                let cache_started = stats.profile.as_ref().map(|_| Instant::now());
                if let Some(state) = &self.options.memory_outputs {
                    for (path, record) in &pending.records {
                        state.record_encoded(path, *record);
                    }
                    for path in &pending.removals {
                        state.remove(path);
                    }
                }
                for (path, _) in &pending.writes {
                    self.cache.forget_time(path);
                }
                self.cache
                    .record_published(&pending.records, &pending.removals);
                if let (Some(profile), Some(started)) = (&mut stats.profile, cache_started) {
                    profile.cache_ms = started.elapsed().as_millis();
                }
                // Inherited outputs may belong to sources removed since, and a
                // module can stop emitting without removing anything.
                let detached = self.output_registry.take_detached();
                if pending.complete {
                    self.built.files = pending.built;
                    self.built.complete = true;
                } else if self.built.complete {
                    for (path, bytes) in pending.built {
                        if self.output_registry.has_live_logical_output(&path) {
                            self.built.files.insert(path, bytes);
                        } else {
                            self.built.files.remove(&path);
                        }
                    }
                }
                if self.built.complete {
                    if let Some(paths) = detached.filter(|_| !pending.complete) {
                        for path in paths {
                            if !self.output_registry.has_live_logical_output(&path) {
                                self.built.files.remove(&path);
                            }
                        }
                    } else {
                        self.built
                            .files
                            .retain(|path, _| self.output_registry.has_live_logical_output(path));
                    }
                }
                // Permission to replace foreign packs covers one publication; the
                // cache owns what it replaced from now on.
                self.options.overwrite.clear();
                if let Some(profile) = &mut stats.profile {
                    profile.write_ms = write_started.elapsed().as_millis();
                    profile.emit_write_ms = profile.write_ms;
                }
                Ok(CommittedOutput {
                    stats,
                    #[cfg(not(target_arch = "wasm32"))]
                    partial: pending.partial,
                    #[cfg(not(target_arch = "wasm32"))]
                    rewrite: pending.rewrite,
                })
            }
            Err(error) => {
                // Keep prepared outputs for a subsequent permit after cancel,
                // stale identity, or a rolled-back write failure.
                self.pending_output = Some(pending);
                Err(error)
            }
        }
    }

    /// Outputs that stay as they are and whose names differ from a removed one
    /// only in case.
    fn respelled_outputs(&self, pending: &encode::PendingOutputCommit) -> Vec<PathKey> {
        if pending.removals.is_empty() {
            return Vec::new();
        }
        let removed = pending
            .removals
            .iter()
            .map(|path| salp_fs::caseless(path))
            .collect::<BTreeSet<_>>();
        let known = self.cache.entries_under(Utf8Path::new(""));
        let mut respelled = pending
            .records
            .iter()
            .map(|(path, _)| path.as_path())
            .chain(known.map(|(path, _)| Utf8Path::new(path)))
            .filter(|path| removed.contains(&salp_fs::caseless(path)))
            .map(PathKey::from)
            .collect::<BTreeSet<_>>();
        for path in pending.writes.iter().map(|(path, _)| PathKey::from(path)) {
            respelled.remove(&path);
        }
        respelled.difference(&pending.removals).cloned().collect()
    }

    /// Check each configured pack before any output writes or removals. Recheck
    /// at commit because a foreign pack can arrive while a prepared build waits.
    async fn validate_pack_ownership(
        &self,
        removals: Option<&BTreeSet<PathKey>>,
        affected: impl Fn(&str) -> bool,
    ) -> Result<(), BuildError> {
        validate_pack_ownership(
            &self.config,
            &self.targets,
            &self.options,
            self.output_fs.as_ref(),
            &self.cache,
            removals,
            affected,
        )
        .await
    }

    pub(crate) fn discard_pending_output(&mut self) {
        if self.pending_output.take().is_some() {
            self.record.change_inputs();
        }
    }

    /// Make sure that there is a pending output and a permit to commit it, even
    /// if a rebuild had nothing to encode. Outputs that aren't committed yet
    /// are kept.
    pub(crate) fn ensure_pending_output(&mut self, stats: &mut BuildStats) {
        if self.record.permit().is_none() {
            self.record.issue_permit(&self.output_session_id);
        }
        stats.input_revision = self.record.inputs().revision();
        if let Some(pending) = self.pending_output.as_mut() {
            stats.files_written = pending.writes.len();
            pending.stats = stats.clone();
            return;
        }
        self.pending_output = Some(encode::PendingOutputCommit {
            stats: stats.clone(),
            writes: Vec::new(),
            rewrite: false,
            #[cfg(not(target_arch = "wasm32"))]
            partial: None,
            clones: BTreeMap::new(),
            built: BTreeMap::new(),
            complete: false,
            current_outputs: BTreeSet::new(),
            removals: BTreeSet::new(),
            records: Vec::new(),
        });
    }
}

/// Fail when an affected output lies in a destination pack Salp didn't write.
/// A pack is Salp's when the cache owns its manifest bytes or, in development
/// layouts, when its manifest names the built pack's UUID.
pub(crate) async fn validate_pack_ownership(
    config: &ProjectConfig,
    targets: &OutputTargets,
    options: &BuildOptions,
    output_fs: &dyn ProjectFs,
    cache: &BuildCache,
    removals: Option<&BTreeSet<PathKey>>,
    affected: impl Fn(&str) -> bool,
) -> Result<(), BuildError> {
    let mut manifests = Vec::new();
    for (pack, root) in &config.packs {
        let source = project_path(Utf8PathBuf::from(root).join("manifest.json"));
        targets.for_each_destination_path(config, &source, |destination, manifest| {
            let development = matches!(
                destination.layout,
                salp_project_config::target::Layout::DevelopmentPacks { .. }
            );
            manifests.push((pack, destination, development, manifest));
        });
    }
    // A shared root may still have cached outputs of a pack that now goes
    // elsewhere. Check its manifest before pruning those outputs, unless
    // another pack is built to the same folder now and answers for it.
    let mut former = Vec::new();
    for destination in targets.destinations() {
        use salp_project_config::target::{Layout, ProjectRoots};
        let Layout::Project {
            roots: ProjectRoots::PerPack { root, packs },
        } = &destination.layout
        else {
            continue;
        };
        for pack in config.packs.keys().filter(|pack| !packs.contains(*pack)) {
            let Some(folder) = targets.project_pack_folder(pack) else {
                continue;
            };
            let manifest = project_path(root.join(folder).join("manifest.json"));
            if cache.entries_under(&manifest).next().is_some()
                && !manifests.iter().any(|(_, _, _, known)| *known == manifest)
            {
                former.push((pack, destination, false, manifest));
            }
        }
    }
    manifests.append(&mut former);
    // A former pack may have had no manifest when we published its files.
    // The new pack or another destination can be nested under that former
    // folder. Check every enclosing manifest within any owned output root.
    let mut previous = BTreeSet::new();
    // With [packType], the new folder can sit inside the old one and
    // reuse a file there. Such a write leaves no removal to check.
    let renamed = options
        .targets
        .pack_folder
        .as_ref()
        .is_some_and(|name| name.uses_kind());
    if let Some(paths) = removals.filter(|paths| renamed || !paths.is_empty()) {
        let parents = manifests.iter().filter_map(|(_, _, _, manifest)| {
            let folder = manifest.parent()?;
            (renamed && affected(&salp_fs::canonical_path_str(folder.as_str())))
                .then_some(manifest.as_path())
        });
        let roots = targets.owned_roots();
        for path in paths.iter().map(|path| path.as_path()).chain(parents) {
            for dir in path.ancestors().skip(1) {
                if !roots
                    .iter()
                    .any(|root| dir.starts_with(root) || root.as_str() == "." && !dir.is_absolute())
                {
                    break;
                }
                if !previous.insert(project_path(dir.join("manifest.json"))) {
                    // This directory and its ancestors are already covered.
                    break;
                }
            }
            if crate::cache::is_manifest(path) {
                previous.insert(path.to_path_buf());
            }
        }
    }
    for path in &previous {
        if manifests.iter().any(|(_, _, _, known)| path == known) {
            continue;
        }
        let bytes = match output_fs.read(path).await {
            Ok(bytes) => bytes,
            Err(salp_fs::FsError::NotFound { .. }) => continue,
            Err(error) => return Err(error.into()),
        };
        if !cache.owns_bytes(path, &bytes) && !cache.owns_respelled(path, &bytes) {
            return Err(BuildError::Other(format!(
                "A different pack now occupies a previous output folder. Move its manifest and pack files before rebuilding: {path}"
            )));
        }
    }
    for (pack, destination, development, manifest) in manifests {
        let identity = destination.identity.as_ref();
        let selector = destination.overwrite_id();
        if options
            .overwrite
            .iter()
            .any(|rule| rule.allows(pack, &destination.id) || rule.allows(pack, &selector))
        {
            continue;
        }
        let pack_dir = manifest.parent().expect("manifest has parent");
        if !affected(&salp_fs::canonical_path_str(pack_dir.as_str())) {
            continue;
        }
        let bytes = match output_fs.read(&manifest).await {
            Ok(bytes) => bytes,
            Err(salp_fs::FsError::NotFound { .. }) => continue,
            Err(error) => return Err(error.into()),
        };
        if cache.owns_bytes(&manifest, &bytes) || cache.owns_respelled(&manifest, &bytes) {
            continue;
        }
        if development
            && targets.pack_uuid(pack).is_some_and(|uuid| {
                let found = salp_project_config::target::manifest_uuid(&bytes);
                found.as_deref() == Some(uuid)
                    || found.is_some() && found == channel_uuid(identity, uuid)
            })
        {
            continue;
        }
        return Err(BuildError::UnmanagedOutputPack {
            manifest,
            pack: pack.clone(),
            destination: selector,
        });
    }
    Ok(())
}

/// The UUID a destination's channel identity gives a pack authored as `uuid`.
fn channel_uuid(
    identity: Option<&salp_project_config::target::ChannelIdentity>,
    uuid: &str,
) -> Option<String> {
    #[cfg(not(target_arch = "wasm32"))]
    return crate::build::identity::channel_uuid(identity?, uuid);
    #[cfg(target_arch = "wasm32")]
    {
        let _ = (identity, uuid);
        None
    }
}
