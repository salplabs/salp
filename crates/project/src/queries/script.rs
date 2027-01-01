//! Script API compilation, linking and emission of a build session.
//! Filesystem discovery stays in the host; nothing here performs I/O.
use super::script_output::EntryOutput;
use super::SourceCapture;
use camino::{Utf8Path, Utf8PathBuf};
use salp_bundler::{
    Bundle, BundleError, BundleInput, CompiledBatch, CompiledModule, Compiler, EntryGraph,
    FlatLinkCache, LinkedBody, ModuleInput, ModuleOptions, ScopedLinkPlan,
};
use salp_fs::{PathKey, PathMapExt, PathSetExt, SharedSource};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};

/// The last compile of a module for one external set and output form, which
/// entries that import it share.
struct Compiled {
    external: BTreeSet<String>,
    options: ModuleOptions,
    source: salp_revision::Revision,
    module: Arc<CompiledModule>,
}

#[derive(Default)]
pub(crate) struct ScriptInputs {
    modules: BTreeMap<PathKey, Vec<Compiled>>,
    /// The last bundle of each entry that has no flat link cache.
    outputs: BTreeMap<PathKey, EntryOutput>,
    ownership: BTreeMap<PathKey, Arc<BTreeSet<PathKey>>>,
    ownership_revision: u64,
    observations: BTreeMap<PathKey, Arc<BTreeSet<(Utf8PathBuf, bool)>>>,
    /// Inverted index of `observations` for O(|changed| log M) affected-entry lookups.
    observed_files: BTreeMap<PathKey, BTreeSet<PathKey>>,
    observed_subtrees: BTreeMap<PathKey, BTreeSet<PathKey>>,
    /// Retained incremental import graphs per entry.
    graphs: BTreeMap<PathKey, Arc<EntryGraph>>,
    /// Retained incremental flat-bundle link caches per entry.
    flat_links: BTreeMap<PathKey, Arc<FlatLinkCache>>,
    skip_output: bool,
}

#[cfg(test)]
thread_local! {
    static SUBTREE_COMPARISONS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

fn overlaps(root: &PathKey, path: &Utf8Path) -> bool {
    #[cfg(test)]
    SUBTREE_COMPARISONS.set(SUBTREE_COMPARISONS.get() + 1);
    path.starts_with(root.as_path()) || root.as_path().starts_with(path)
}

impl ScriptInputs {
    fn index_observation(&mut self, entry: &PathKey, path: &Utf8Path, subtree: bool) {
        let key = PathKey::from(path);
        if subtree {
            self.observed_subtrees
                .entry(key)
                .or_default()
                .insert(entry.clone());
        } else {
            self.observed_files
                .entry(key)
                .or_default()
                .insert(entry.clone());
        }
    }

    fn unindex_entry(&mut self, entry: &PathKey, old: &BTreeSet<(Utf8PathBuf, bool)>) {
        for (path, subtree) in old {
            let key = PathKey::from(path.as_path());
            let map = if *subtree {
                &mut self.observed_subtrees
            } else {
                &mut self.observed_files
            };
            if let Some(entries) = map.get_mut(&key) {
                entries.remove(entry);
                if entries.is_empty() {
                    map.remove(&key);
                }
            }
        }
    }

    fn add_observation(&mut self, entry: PathKey, path: Utf8PathBuf, subtree: bool) {
        let obs = self.observations.entry(entry.clone()).or_default();
        if obs.contains(&(path.clone(), subtree)) {
            return;
        }
        Arc::make_mut(obs).insert((path.clone(), subtree));
        self.index_observation(&entry, &path, subtree);
    }

    fn replace_observations(&mut self, entry: PathKey, next: BTreeSet<(Utf8PathBuf, bool)>) {
        if self.observations.get(&entry).map(Arc::as_ref) == Some(&next) {
            return;
        }
        if let Some(old) = self.observations.remove(&entry) {
            self.unindex_entry(&entry, &old);
        }
        for (path, subtree) in &next {
            self.index_observation(&entry, path, *subtree);
        }
        self.observations.insert(entry, Arc::new(next));
    }

    fn rebuild_observation_index(&mut self) {
        self.observed_files.clear();
        self.observed_subtrees.clear();
        let pairs: Vec<(PathKey, Utf8PathBuf, bool)> = self
            .observations
            .iter()
            .flat_map(|(entry, obs)| {
                obs.iter()
                    .map(|(path, subtree)| (entry.clone(), path.clone(), *subtree))
            })
            .collect();
        for (entry, path, subtree) in pairs {
            self.index_observation(&entry, &path, subtree);
        }
    }
}

/// Compiler publication state. Compiled modules survive rollback, while source
/// ownership and retained graphs are restored and old resolution observations
/// remain retryable.
#[derive(Clone)]
pub struct ScriptCheckpoint {
    ownership: BTreeMap<PathKey, Arc<BTreeSet<PathKey>>>,
    ownership_revision: u64,
    observations: BTreeMap<PathKey, Arc<BTreeSet<(Utf8PathBuf, bool)>>>,
    graphs: BTreeMap<PathKey, Arc<EntryGraph>>,
    flat_links: BTreeMap<PathKey, Arc<FlatLinkCache>>,
}
impl SourceCapture {
    pub(crate) fn script_checkpoint(&self) -> ScriptCheckpoint {
        ScriptCheckpoint {
            ownership: self.scripts.ownership.clone(),
            ownership_revision: self.scripts.ownership_revision,
            observations: self.scripts.observations.clone(),
            graphs: self.scripts.graphs.clone(),
            flat_links: self.scripts.flat_links.clone(),
        }
    }
    pub(crate) fn rollback_scripts(&mut self, checkpoint: ScriptCheckpoint) {
        self.scripts.ownership = checkpoint.ownership;
        self.scripts.ownership_revision = checkpoint.ownership_revision;
        self.scripts.graphs = checkpoint.graphs;
        self.scripts.flat_links = checkpoint.flat_links;
        for (entry, observations) in checkpoint.observations {
            let slot = self.scripts.observations.entry(entry).or_default();
            if !Arc::ptr_eq(slot, &observations) {
                Arc::make_mut(slot).extend(observations.iter().cloned());
            }
        }
        self.scripts.rebuild_observation_index();
    }
    /// From now on follow the imports of scripts without writing their bundles.
    pub fn skip_script_output(&mut self) {
        self.scripts.skip_output = true;
    }
    pub(crate) fn clear_script_ownership(&mut self) {
        if !self.scripts.ownership.is_empty() {
            self.scripts.ownership.clear();
            self.scripts.ownership_revision = self.scripts.ownership_revision.wrapping_add(1);
        }
    }
    pub(crate) fn script_ownership_revision(&self) -> u64 {
        self.scripts.ownership_revision
    }
    pub(crate) fn script_ownership_snapshot(&self) -> BTreeMap<PathKey, Arc<BTreeSet<PathKey>>> {
        self.scripts.ownership.clone()
    }
    pub(crate) fn is_script_bundled_source(&self, path: &Utf8Path) -> bool {
        self.scripts
            .ownership
            .values()
            .any(|set| set.contains_path(path))
    }
    pub(crate) fn script_bundled_sources(&self) -> BTreeSet<PathKey> {
        self.scripts
            .ownership
            .values()
            .flat_map(|set| set.iter().cloned())
            .collect()
    }
    /// Discard what was kept for entries outside `paths`, and compiled modules
    /// no retained graph holds.
    pub(crate) fn retain_script_entries(&mut self, paths: &BTreeSet<PathKey>) {
        let removed: Vec<_> = self
            .scripts
            .observations
            .iter()
            .filter(|(path, _)| !paths.contains(*path))
            .map(|(path, obs)| (path.clone(), Arc::clone(obs)))
            .collect();
        for (path, obs) in removed {
            self.scripts.observations.remove(&path);
            self.scripts.unindex_entry(&path, &obs);
        }
        let prev_len = self.scripts.ownership.len();
        self.scripts
            .ownership
            .retain(|path, _| paths.contains(path));
        if self.scripts.ownership.len() != prev_len {
            self.scripts.ownership_revision = self.scripts.ownership_revision.wrapping_add(1);
        }
        self.scripts.graphs.retain(|path, _| paths.contains(path));
        self.scripts
            .flat_links
            .retain(|path, _| paths.contains(path));
        self.scripts.outputs.retain(|path, _| paths.contains(path));
        self.scripts.modules.retain(|_, compiled| {
            compiled.retain(|compiled| Arc::strong_count(&compiled.module) > 1);
            !compiled.is_empty()
        });
    }
    pub(crate) fn remove_script_entry(&mut self, path: &Utf8Path) {
        if self.scripts.ownership.remove_path(path).is_some() {
            self.scripts.ownership_revision = self.scripts.ownership_revision.wrapping_add(1);
        }
        self.scripts.graphs.remove_path(path);
        self.scripts.flat_links.remove_path(path);
        self.scripts.outputs.remove_path(path);
        let key = PathKey::from(path);
        if let Some(old) = self.scripts.observations.remove(&key) {
            self.scripts.unindex_entry(&key, &old);
        }
    }
    /// Each script entry with the paths its bundling looked at: `(path, subtree)`.
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn script_observations(
        &self,
    ) -> impl Iterator<Item = (&PathKey, &BTreeSet<(Utf8PathBuf, bool)>)> {
        self.scripts
            .observations
            .iter()
            .map(|(entry, obs)| (entry, obs.as_ref()))
    }

    /// The modules `entry` bundled last, with every path their imports led to.
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn script_graph(&self, entry: &Utf8Path) -> Option<&EntryGraph> {
        self.scripts.graphs.get_path(entry).map(Arc::as_ref)
    }

    /// Whether `changed` affects any script entry (O(log M) via inverted index).
    pub(crate) fn path_affects_script(&self, changed: &Utf8Path) -> bool {
        let key = PathKey::from(changed);
        if self.scripts.observed_files.contains_key(&key) {
            return true;
        }
        if self
            .scripts
            .observed_files
            .range(key.clone()..)
            .take_while(|(p, _)| p.as_str().starts_with(key.as_str()))
            .any(|(p, _)| p.as_path().starts_with(changed))
        {
            return true;
        }
        self.scripts
            .observed_subtrees
            .keys()
            .any(|root| overlaps(root, changed))
    }

    /// Entries whose resolution or candidate enumeration observed a changed path.
    pub(crate) fn script_affected_entries(&self, changed: &[Utf8PathBuf]) -> BTreeSet<PathKey> {
        let mut affected = BTreeSet::new();
        for path in changed {
            let key = PathKey::from(path.as_path());
            if let Some(entries) = self.scripts.observed_files.get(&key) {
                affected.extend(entries.iter().cloned());
            }
            for (observed, entries) in self
                .scripts
                .observed_files
                .range(key.clone()..)
                .take_while(|(p, _)| p.as_str().starts_with(key.as_str()))
            {
                if observed.as_path() != path.as_path() && observed.as_path().starts_with(path) {
                    affected.extend(entries.iter().cloned());
                }
            }
            for (root, entries) in &self.scripts.observed_subtrees {
                if overlaps(root, path) {
                    affected.extend(entries.iter().cloned());
                }
            }
        }
        affected
    }
}
/// Borrows the source store during asynchronous prepare effects.
/// Compiler calls are synchronous; no lock is held across a filesystem await.
pub struct ScriptSession<'a> {
    restricted_program: Option<&'a salp_bundler::RestrictedScriptProgram>,
    changed: Option<&'a [Utf8PathBuf]>,
    capture: Mutex<&'a mut SourceCapture>,
    observations: Mutex<BTreeMap<PathKey, BTreeSet<(Utf8PathBuf, bool)>>>,
    pending_graphs: Mutex<BTreeMap<PathKey, (Arc<EntryGraph>, bool)>>,
    pending_flat_links: Mutex<BTreeMap<PathKey, Option<Arc<FlatLinkCache>>>>,
}
impl<'a> ScriptSession<'a> {
    pub fn new(capture: &'a mut SourceCapture) -> Self {
        Self {
            restricted_program: None,
            changed: None,
            capture: Mutex::new(capture),
            observations: Mutex::new(BTreeMap::new()),
            pending_graphs: Mutex::new(BTreeMap::new()),
            pending_flat_links: Mutex::new(BTreeMap::new()),
        }
    }
    pub(crate) fn with_restricted_program(
        capture: &'a mut SourceCapture,
        program: &'a salp_bundler::RestrictedScriptProgram,
    ) -> Self {
        let mut session = Self::new(capture);
        session.restricted_program = Some(program);
        session
    }
    pub(crate) fn with_incremental(
        capture: &'a mut SourceCapture,
        program: &'a salp_bundler::RestrictedScriptProgram,
        changed: &'a [Utf8PathBuf],
    ) -> Self {
        let mut session = Self::with_restricted_program(capture, program);
        session.changed = Some(changed);
        session
    }
    fn compile_one(
        &self,
        path: &Utf8Path,
        source: &salp_revision::Revision,
        external: &BTreeSet<String>,
        options: ModuleOptions,
    ) -> Result<Arc<CompiledModule>, BundleError> {
        let mut capture = self.capture.lock().unwrap();
        let compiled = capture
            .scripts
            .modules
            .entry(PathKey::from(path))
            .or_default();
        let last = compiled
            .iter()
            .position(|last| last.options == options && last.external == *external);
        if let Some(last) = last {
            if compiled[last].source == *source {
                return Ok(Arc::clone(&compiled[last].module));
            }
        }
        let module = Arc::new(options.compile(path, source, external)?);
        match last {
            Some(last) => {
                compiled[last].source = source.clone();
                compiled[last].module = Arc::clone(&module);
            }
            None => compiled.push(Compiled {
                external: external.clone(),
                options,
                source: source.clone(),
                module: Arc::clone(&module),
            }),
        }
        Ok(module)
    }
    /// On success replace the previous trace. Failed prepares retain both traces,
    /// so creating a previously missing import can recover without a full build.
    ///
    /// Returns `true` when the entry's graph topology or observations changed.
    pub fn finish(&self, entry: &Utf8Path) -> bool {
        let trace = self
            .observations
            .lock()
            .unwrap()
            .remove_path(entry)
            .unwrap_or_default();
        let pending_graph = self.pending_graphs.lock().unwrap().remove_path(entry);
        let pending_flat = self.pending_flat_links.lock().unwrap().remove_path(entry);
        let entry_key = PathKey::from(entry.to_owned());
        let mut capture = self.capture.lock().unwrap();
        if let Some(flat_update) = pending_flat {
            match flat_update {
                Some(cache) => {
                    capture.scripts.outputs.remove(&entry_key);
                    capture.scripts.flat_links.insert(entry_key.clone(), cache);
                }
                None => {
                    capture.scripts.flat_links.remove(&entry_key);
                }
            }
        }
        match pending_graph {
            Some((graph, observations_changed)) => {
                if observations_changed {
                    let mut full_trace = trace;
                    full_trace.extend(graph.observations());
                    capture
                        .scripts
                        .replace_observations(entry_key.clone(), full_trace);
                    let next_sources: BTreeSet<PathKey> =
                        graph.bundled_sources().iter().map(PathKey::from).collect();
                    if capture.scripts.ownership.get(&entry_key).map(Arc::as_ref)
                        != Some(&next_sources)
                    {
                        capture
                            .scripts
                            .ownership
                            .insert(entry_key.clone(), Arc::new(next_sources));
                        capture.scripts.ownership_revision =
                            capture.scripts.ownership_revision.wrapping_add(1);
                    }
                } else {
                    // Fast path: topology did not change; keep existing observations
                    // and ownership intact (merge any manifest/entry probes if new).
                    for (path, subtree) in trace {
                        capture
                            .scripts
                            .add_observation(entry_key.clone(), path, subtree);
                    }
                    if !capture.scripts.ownership.contains_key(&entry_key) {
                        let sources =
                            Arc::new(graph.bundled_sources().iter().map(PathKey::from).collect());
                        capture.scripts.ownership.insert(entry_key.clone(), sources);
                        capture.scripts.ownership_revision =
                            capture.scripts.ownership_revision.wrapping_add(1);
                    }
                }
                capture.scripts.graphs.insert(entry_key, graph);
                observations_changed
            }
            None => {
                capture
                    .scripts
                    .replace_observations(entry_key.clone(), trace);
                if capture.scripts.ownership.remove(&entry_key).is_some() {
                    capture.scripts.ownership_revision =
                        capture.scripts.ownership_revision.wrapping_add(1);
                }
                capture.scripts.graphs.remove(&entry_key);
                capture.scripts.flat_links.remove(&entry_key);
                capture.scripts.outputs.remove(&entry_key);
                true
            }
        }
    }
}
impl Compiler for ScriptSession<'_> {
    fn restricted_program(&self) -> Option<&salp_bundler::RestrictedScriptProgram> {
        self.restricted_program
    }
    fn supports_parallel(&self) -> bool {
        cfg!(feature = "native")
    }
    fn compile_batch(
        &self,
        items: &[(&Utf8Path, &salp_revision::Revision)],
        external: &BTreeSet<String>,
        options: ModuleOptions,
    ) -> CompiledBatch {
        #[cfg(feature = "native")]
        if items.len() >= 2 {
            use rayon::prelude::*;
            return items
                .par_iter()
                .map(|(path, source)| options.compile(path, source, external).map(Arc::new))
                .collect::<Vec<_>>()
                .into();
        }
        items
            .iter()
            .map(|(path, source)| self.compile_one(path, source, external, options))
            .collect()
    }
    fn link_many_scoped(
        &self,
        items: &[(ModuleInput, usize, ScopedLinkPlan)],
        prefix: &str,
    ) -> Result<Vec<LinkedBody>, BundleError> {
        #[cfg(feature = "native")]
        if items.len() >= 2 {
            use rayon::prelude::*;
            return items
                .par_iter()
                .map(|(module, id, scoped)| {
                    salp_bundler::link_module_scoped(module, *id, prefix, scoped)
                })
                .collect();
        }
        items
            .iter()
            .map(|(module, id, scoped)| {
                salp_bundler::link_module_scoped(module, *id, prefix, scoped)
            })
            .collect()
    }
    fn supports_flat_link_cache(&self) -> bool {
        true
    }
    fn flat_link(&self, entry: &Utf8Path) -> Option<Arc<FlatLinkCache>> {
        self.capture
            .lock()
            .unwrap()
            .scripts
            .flat_links
            .get_path(entry)
            .cloned()
    }
    fn commit_flat_link(&self, entry: &Utf8Path, cache: Option<Arc<FlatLinkCache>>) {
        self.pending_flat_links
            .lock()
            .unwrap()
            .insert(PathKey::from(entry.to_owned()), cache);
    }
    fn has_source(&self, path: &Utf8Path) -> bool {
        self.capture.lock().unwrap().has_effective_source(path)
    }
    fn source(&self, path: &Utf8Path) -> Option<SharedSource> {
        self.capture.lock().unwrap().shared_effective_source(path)
    }
    fn source_paths_under(&self, root: &Utf8Path) -> Vec<Utf8PathBuf> {
        self.capture.lock().unwrap().effective_paths_under(root)
    }
    fn entry_graph(&self, entry: &Utf8Path) -> Option<Arc<EntryGraph>> {
        self.capture
            .lock()
            .unwrap()
            .scripts
            .graphs
            .get_path(entry)
            .cloned()
    }
    fn changed_paths(&self) -> Option<&[Utf8PathBuf]> {
        self.changed
    }
    fn commit_entry_graph(
        &self,
        entry: &Utf8Path,
        graph: Arc<EntryGraph>,
        observations_changed: bool,
    ) {
        if observations_changed {
            let obs = graph.observations();
            let entry_key = PathKey::from(entry.to_owned());
            {
                let mut local = self.observations.lock().unwrap();
                local
                    .entry(entry_key.clone())
                    .or_default()
                    .extend(obs.iter().cloned());
            }
            let mut capture = self.capture.lock().unwrap();
            for (path, subtree) in obs {
                capture
                    .scripts
                    .add_observation(entry_key.clone(), path, subtree);
            }
        }
        self.pending_graphs.lock().unwrap().insert(
            PathKey::from(entry.to_owned()),
            (graph, observations_changed),
        );
    }
    fn emit(&self, graph: &BundleInput) -> Result<Bundle, BundleError> {
        let mut capture = self.capture.lock().unwrap();
        capture
            .scripts
            .outputs
            .entry(PathKey::from(graph.source_entry.as_path()))
            .or_default()
            .emit(graph)
    }
    fn skips_output(&self) -> bool {
        self.capture.lock().unwrap().scripts.skip_output
    }
    fn observe(&self, entry: &Utf8Path, path: &Utf8Path, subtree: bool) {
        let entry_key = PathKey::from(entry.to_owned());
        let observation = (path.to_owned(), subtree);
        self.observations
            .lock()
            .unwrap()
            .entry(entry_key.clone())
            .or_default()
            .insert(observation.clone());
        self.capture.lock().unwrap().scripts.add_observation(
            entry_key,
            observation.0,
            observation.1,
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use salp_revision::Revision;
    #[test]
    fn single_and_parallel_compiles_only_generate_requested_maps() {
        let mut capture = SourceCapture::new();
        let session = ScriptSession::new(&mut capture);
        let items = [
            (
                Utf8Path::new("a.ts"),
                &Revision::from("export const x: number = 1;"),
            ),
            (
                Utf8Path::new("b.ts"),
                &Revision::from("export const y: number = 2;"),
            ),
        ];
        let external = BTreeSet::new();
        for batch in [&items[..1], &items[..]] {
            for mapped in [true, false, true] {
                for options in [
                    ModuleOptions::bundle(mapped),
                    ModuleOptions::standard(mapped),
                ] {
                    let results = session.compile_batch(batch, &external, options);
                    assert_eq!(results.len(), batch.len());
                    if batch.len() == 1 {
                        assert!(!results.spilled());
                    }
                    for ((path, source), result) in batch.iter().zip(results) {
                        let module = result.unwrap();
                        assert_eq!(module.map.is_empty(), !mapped);
                        assert_eq!(*module, options.compile(path, source, &external).unwrap());
                    }
                }
            }
        }
    }

    #[tokio::test]
    async fn unmapped_links_follow_import_changes_with_identical_printed_code() {
        use salp_bundler::{bundle, bundle_with_compiler, BundleOptions, SourceMapMode};
        let entry = Utf8Path::new("main.ts");
        let fs = salp_fs::MemFs::with_files([("dep.ts", "export const a = 1, b = 2;")]);
        let options = BundleOptions {
            source_map: SourceMapMode::Off,
            ..Default::default()
        };
        let mut capture = SourceCapture::new();
        for name in ["a", "b", "missing"] {
            let source = format!("import {{ {name} as x }} from './dep'; export const value = x;");
            capture.set_disk_sources(BTreeMap::from([(
                PathKey::from(entry),
                source.clone().into(),
            )]));
            let session = ScriptSession::new(&mut capture);
            let actual = bundle_with_compiler(
                &fs,
                entry,
                source.as_bytes(),
                &options,
                None,
                Some(&session),
            )
            .await;
            let cold = bundle(&fs, entry, source.as_bytes(), &options, None).await;
            assert_eq!(cold.is_err(), name == "missing");
            assert_eq!(
                actual.map_err(|e| e.to_string()),
                cold.map_err(|e| e.to_string())
            );
            session.finish(entry);
        }
    }

    #[tokio::test]
    async fn changing_map_mode_without_edits_matches_a_cold_bundle() {
        use salp_bundler::{bundle, bundle_with_compiler, BundleOptions, SourceMapMode};
        let entry = Utf8Path::new("main.ts");
        let fs = salp_fs::MemFs::with_files([("dep.ts", "export const value: number = 42;")]);
        for source in [
            "export { value } from './dep';",
            "export const load = () => import('./dep');",
        ] {
            let mut capture = SourceCapture::new();
            let mut session = ScriptSession::new(&mut capture);
            session.changed = Some(&[]);
            for source_map in [
                SourceMapMode::Off,
                SourceMapMode::External,
                SourceMapMode::Off,
                SourceMapMode::Inline,
            ] {
                let options = BundleOptions {
                    source_map,
                    ..Default::default()
                };
                let actual = bundle_with_compiler(
                    &fs,
                    entry,
                    source.as_bytes(),
                    &options,
                    None,
                    Some(&session),
                )
                .await
                .unwrap();
                session.finish(entry);
                let cold = bundle(&fs, entry, source.as_bytes(), &options, None)
                    .await
                    .unwrap();
                assert_eq!(actual, cold);
            }
        }
    }

    fn compile(session: &ScriptSession<'_>, path: &str, source: &str) -> Arc<CompiledModule> {
        let items = [(Utf8Path::new(path), &Revision::from(source))];
        let mut results =
            session.compile_batch(&items, &BTreeSet::new(), ModuleOptions::standard(true));
        results.pop().unwrap().unwrap()
    }

    #[test]
    fn unchanged_modules_share_one_compile_and_edits_replace_only_their_own() {
        let mut capture = SourceCapture::new();
        let session = ScriptSession::new(&mut capture);
        let (a, b) = ("BP/a.ts", "node_modules/demo/index.js");
        let first_a = compile(&session, a, "export const a: number = 1;");
        let first_b = compile(&session, b, "export const b = 2;");
        assert!(Arc::ptr_eq(
            &first_a,
            &compile(&session, a, "export const a: number = 1;")
        ));
        let next_b = compile(&session, b, "export const b = 3;");
        assert!(next_b.code.contains('3') && first_b.code.contains('2'));
        assert!(Arc::ptr_eq(
            &first_a,
            &compile(&session, a, "export const a: number = 1;")
        ));
        // The same text in another form, or with other externals, is another module.
        let source = Revision::from("export const b = 3;");
        let items = [(Utf8Path::new(b), &source)];
        let external = BTreeSet::from(["x".to_owned()]);
        for (external, options) in [
            (&BTreeSet::new(), ModuleOptions::standard(false)),
            (&external, ModuleOptions::standard(true)),
        ] {
            let other = session.compile_batch(&items, external, options);
            assert!(!Arc::ptr_eq(&next_b, other[0].as_ref().unwrap()));
        }
        // A module that failed compiles once its source is fixed.
        let broken = Revision::from("export const =");
        let items = [(Utf8Path::new(a), &broken)];
        let failed = session.compile_batch(&items, &BTreeSet::new(), ModuleOptions::standard(true));
        assert!(failed[0].is_err());
        assert!(compile(&session, a, "export const a = 4;")
            .code
            .contains('4'));
        drop(session);
        // A pack-inventory resync keeps modules outside the inventory.
        capture.set_disk_sources(BTreeMap::from([(
            PathKey::from(a),
            "export const a: number = 1;".into(),
        )]));
        let session = ScriptSession::new(&mut capture);
        assert!(Arc::ptr_eq(
            &next_b,
            &compile(&session, b, "export const b = 3;")
        ));
        drop(session);
        // Nothing else holds the other modules, so a full build lets them go.
        capture.retain_script_entries(&BTreeSet::new());
        let kept: Vec<_> = capture.scripts.modules.keys().cloned().collect();
        assert_eq!(kept, [PathKey::from(b)]);
    }

    #[tokio::test]
    async fn native_edits_keep_peer_chunks_and_flat_output_drops_them() {
        use salp_bundler::{bundle, bundle_with_compiler, BundleOptions};
        let (entry, a, b) = (
            Utf8Path::new("main.ts"),
            Utf8Path::new("a.ts"),
            Utf8Path::new("b.ts"),
        );
        let native = "import { b } from './b'; export const load = () => import('./a'); b;";
        let flat = "import { a } from './a'; import { b } from './b'; export const sum = a + b;";
        let options = BundleOptions::default();
        // Written into the retained chunks, so only a reused chunk can carry it.
        let mark = "/* kept */";
        let mut capture = SourceCapture::new();
        for (main, a_source, changed, is_native, kept) in [
            (native, "export const a = 1;", vec![], true, vec![]),
            (
                native,
                "export const a = 42;",
                vec![a.to_owned()],
                true,
                vec![b],
            ),
            (
                flat,
                "export const a = 42;",
                vec![entry.to_owned()],
                false,
                vec![],
            ),
        ] {
            let fs = salp_fs::MemFs::with_files([
                (entry.as_str(), main),
                (a.as_str(), a_source),
                (b.as_str(), "export const b = 2;"),
            ]);
            let mut session = ScriptSession::new(&mut capture);
            session.changed = Some(&changed);
            let bytes = main.as_bytes();
            let mut actual =
                bundle_with_compiler(&fs, entry, bytes, &options, None, Some(&session))
                    .await
                    .unwrap();
            session.finish(entry);
            drop(session);
            let mut marked = Vec::new();
            for chunk in actual.chunks.values_mut() {
                if let Some(code) = chunk.code.strip_suffix(mark) {
                    chunk.code = code.to_owned();
                    // Chunk names are hashes; the map names the module.
                    let map = chunk.map.as_deref().unwrap();
                    marked.extend(
                        [entry, a, b]
                            .into_iter()
                            .filter(|p| map.contains(p.as_str())),
                    );
                }
            }
            assert_eq!(marked, kept);
            let cold = bundle(&fs, entry, bytes, &options, None).await.unwrap();
            assert_eq!(actual, cold);
            assert_eq!(!actual.chunks.is_empty(), is_native);
            let key = PathKey::from(entry);
            assert_eq!(capture.scripts.outputs.contains_key(&key), is_native);
            assert_eq!(capture.scripts.flat_links.contains_key(&key), !is_native);
            if let Some(output) = capture.scripts.outputs.get_mut(&key) {
                for path in [a, b] {
                    let code = output.chunk_code_mut(path.as_str()).unwrap();
                    if !code.ends_with(mark) {
                        code.push_str(mark);
                    }
                }
            }
        }
    }

    #[test]
    fn an_entry_without_a_bundle_keeps_no_output() {
        let mut capture = SourceCapture::new();
        let entry = Utf8Path::new("BP/main.ts");
        for remove in [true, false] {
            capture
                .scripts
                .outputs
                .insert(PathKey::from(entry), EntryOutput::default());
            if remove {
                capture.remove_script_entry(entry);
            } else {
                capture.retain_script_entries(&BTreeSet::new());
            }
            assert!(capture.scripts.outputs.is_empty());
        }
    }

    #[tokio::test]
    async fn glob_events_compare_only_the_root_of_a_walk() {
        let fs = salp_fs::MemFs::with_files(
            (0..64).map(|i| (format!("BP/features/{i}/readme.txt"), "")),
        );
        let entry = Utf8Path::new("BP/main.ts");
        let mut capture = SourceCapture::new();
        let session = ScriptSession::new(&mut capture);
        salp_bundler::bundle_with_compiler(
            &fs,
            entry,
            br#"console.log(import.meta.globEager("./features/**/*.ts"));"#,
            &Default::default(),
            None,
            Some(&session),
        )
        .await
        .unwrap();
        session.finish(entry);
        drop(session);

        let changes = (0..128)
            .map(|i| Utf8PathBuf::from(format!("BP/elsewhere/{i}.ts")))
            .collect::<Vec<_>>();
        SUBTREE_COMPARISONS.set(0);
        assert!(changes
            .iter()
            .all(|path| !capture.path_affects_script(path)));
        assert!(capture.script_affected_entries(&changes).is_empty());
        assert_eq!(SUBTREE_COMPARISONS.get(), 2 * changes.len());
        assert_eq!(
            capture.script_affected_entries(&["BP/features/17/new.ts".into()]),
            BTreeSet::from([entry.into()])
        );
    }

    #[test]
    fn failed_probes_recover_and_successful_traces_replace_old_edges() {
        let mut capture = SourceCapture::new();
        let entry = Utf8Path::new("BP/main.ts");
        let missing = Utf8Path::new("node_modules/demo/missing.js");
        let session = ScriptSession::new(&mut capture);
        session.observe(entry, missing, false);
        drop(session); // failed prepare
        assert_eq!(
            capture.script_affected_entries(&[missing.into()]),
            BTreeSet::from([entry.into()])
        );
        let session = ScriptSession::new(&mut capture);
        session.observe(entry, Utf8Path::new("BP/features"), true);
        session.finish(entry);
        drop(session);
        assert!(capture
            .script_affected_entries(&[missing.into()])
            .is_empty());
        assert_eq!(
            capture.script_affected_entries(&["BP/features/new.ts".into()]),
            BTreeSet::from([entry.into()])
        );
        assert!(capture
            .script_affected_entries(&["BP/entity.json".into()])
            .is_empty());
        // Preparation succeeded, but publication fails later. Both the old
        // directory and the new missing probe must remain able to retry it.
        let checkpoint = capture.script_checkpoint();
        let session = ScriptSession::new(&mut capture);
        session.observe(entry, missing, false);
        session.finish(entry);
        drop(session);
        capture.rollback_scripts(checkpoint);
        assert_eq!(
            capture.script_affected_entries(&["BP/features/new.ts".into()]),
            BTreeSet::from([entry.into()])
        );
        assert_eq!(
            capture.script_affected_entries(&[missing.into()]),
            BTreeSet::from([entry.into()])
        );
    }
}
