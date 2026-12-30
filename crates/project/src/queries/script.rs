//! Compiler-owned Script API inputs and pure Oxc queries.
//! Filesystem discovery stays in the host; these queries never perform I/O.
use crate::queries::{Db, SourceCapture, SourceFile};
use camino::{Utf8Path, Utf8PathBuf};
use salp_bundler::{
    Bundle, BundleError, BundleInput, CompiledBatch, CompiledModule, Compiler, EntryGraph,
    FlatLinkCache, LinkedBody, ModuleInput, ModuleOptions, ScopedLinkPlan,
};
use salp_fs::{PathKey, PathMapExt, PathSetExt, SharedSource};
use salsa::Setter;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};

#[derive(Debug, Clone, PartialEq, Eq, Hash, salsa::SalsaValue)]
pub struct ModuleValue(pub Arc<CompiledModule>);
#[derive(Debug, Clone, PartialEq, Eq, Hash, salsa::SalsaValue)]
pub struct GraphValue(pub BundleInput);
#[derive(Debug, Clone, PartialEq, Eq, Hash, salsa::SalsaValue)]
pub struct BundleValue(pub Bundle);
#[salsa::input]
pub struct ScriptModule {
    pub source: SourceFile,
    #[returns(ref)]
    pub external: BTreeSet<String>,
    pub options: ModuleOptions,
}
#[salsa::input]
pub struct ScriptEntry {
    #[returns(ref)]
    pub links: Vec<ScriptLinkModule>,
    #[returns(ref)]
    pub chunks: Vec<ScriptChunk>,
    #[returns(ref)]
    pub graph: GraphValue,
}
#[salsa::tracked]
pub fn script_module(db: &dyn Db, input: ScriptModule) -> Result<ModuleValue, String> {
    let source = input.source(db);
    input
        .options(db)
        .compile(
            Utf8Path::new(source.path(db)),
            source.revision(db),
            input.external(db),
        )
        .map(|compiled| ModuleValue(Arc::new(compiled)))
        .map_err(|error| error.to_string())
}
#[salsa::tracked]
pub fn script_bundle(db: &dyn Db, entry: ScriptEntry) -> Result<BundleValue, String> {
    // Both input slices are published in graph order. Only the identity
    // of a retained module is path-based, not its position in this bundle.
    let chunks = entry.chunks(db);
    let queries = QueryLinker {
        db,
        modules: entry.links(db),
    };
    salp_bundler::emit_bundle_with_queries(
        &entry.graph(db).0,
        Some(&|id| {
            let chunk = chunks[id];
            let body = script_chunk(db, chunk)
                .as_ref()
                .map_err(|error| BundleError::Message(error.clone()))?;
            Ok((chunk.input(db).0.outputs[0].clone(), body.0.clone()))
        }),
        &queries,
    )
    .map(BundleValue)
    .map_err(|error| error.to_string())
}

#[derive(Clone, Default)]
pub(crate) struct ScriptInputs {
    modules: BTreeMap<PathKey, Vec<(BTreeSet<String>, ModuleOptions, ScriptModule)>>,
    entries: BTreeMap<PathKey, ScriptEntry>,
    chunks: BTreeMap<PathKey, ScriptChunk>,
    links: BTreeMap<(PathKey, Arc<str>), ScriptLinkModule>,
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

/// Compiler publication state. Query memos survive rollback, while source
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
    pub fn script_checkpoint(&self) -> ScriptCheckpoint {
        ScriptCheckpoint {
            ownership: self.scripts.ownership.clone(),
            ownership_revision: self.scripts.ownership_revision,
            observations: self.scripts.observations.clone(),
            graphs: self.scripts.graphs.clone(),
            flat_links: self.scripts.flat_links.clone(),
        }
    }
    pub fn rollback_scripts(&mut self, checkpoint: ScriptCheckpoint) {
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
    pub fn clear_script_ownership(&mut self) {
        if !self.scripts.ownership.is_empty() {
            self.scripts.ownership.clear();
            self.scripts.ownership_revision = self.scripts.ownership_revision.wrapping_add(1);
        }
    }
    pub fn script_ownership_revision(&self) -> u64 {
        self.scripts.ownership_revision
    }
    pub fn script_ownership_snapshot(&self) -> BTreeMap<PathKey, Arc<BTreeSet<PathKey>>> {
        self.scripts.ownership.clone()
    }
    pub fn is_script_bundled_source(&self, path: &Utf8Path) -> bool {
        self.scripts
            .ownership
            .values()
            .any(|set| set.contains_path(path))
    }
    pub fn script_bundled_sources(&self) -> BTreeSet<PathKey> {
        self.scripts
            .ownership
            .values()
            .flat_map(|set| set.iter().cloned())
            .collect()
    }
    /// Keep query identities for reuse, but discard inactive publication traces.
    pub fn retain_script_entries(&mut self, paths: &BTreeSet<PathKey>) {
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
    }
    pub fn remove_script_entry(&mut self, path: &Utf8Path) {
        if self.scripts.ownership.remove_path(path).is_some() {
            self.scripts.ownership_revision = self.scripts.ownership_revision.wrapping_add(1);
        }
        self.scripts.graphs.remove_path(path);
        self.scripts.flat_links.remove_path(path);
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
            .any(|root| changed.starts_with(root.as_path()) || root.as_path().starts_with(changed))
    }

    /// Entries whose resolution or candidate enumeration observed a changed path.
    pub fn script_affected_entries(&self, changed: &[Utf8PathBuf]) -> BTreeSet<PathKey> {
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
                if path.starts_with(root.as_path()) || root.as_path().starts_with(path) {
                    affected.extend(entries.iter().cloned());
                }
            }
        }
        affected
    }
}
/// Borrows the existing authoritative database during asynchronous prepare effects.
/// Query calls are synchronous; no lock is held across a filesystem await.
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
    pub fn with_restricted_program(
        capture: &'a mut SourceCapture,
        program: &'a salp_bundler::RestrictedScriptProgram,
    ) -> Self {
        let mut session = Self::new(capture);
        session.restricted_program = Some(program);
        session
    }
    pub fn with_incremental(
        capture: &'a mut SourceCapture,
        program: &'a salp_bundler::RestrictedScriptProgram,
        changed: &'a [Utf8PathBuf],
    ) -> Self {
        let mut session = Self::with_restricted_program(capture, program);
        session.changed = Some(changed);
        session
    }
    fn compile_query(
        &self,
        path: &Utf8Path,
        source: &Arc<str>,
        from_host: bool,
        external: &BTreeSet<String>,
        options: ModuleOptions,
    ) -> Result<Arc<CompiledModule>, BundleError> {
        let mut capture = self.capture.lock().unwrap();
        let file = if from_host {
            match capture.file(path.as_str()) {
                Some(file)
                    if file
                        .revision(capture.db())
                        .contiguous()
                        .is_some_and(|text| std::ptr::eq(text, source.as_ref())) =>
                {
                    file
                }
                _ => capture.retain_source(path.as_str(), source),
            }
        } else {
            capture.retain_source(path.as_str(), source)
        };
        let path_key = PathKey::from(path);
        let module = match capture
            .scripts
            .modules
            .get(&path_key)
            .and_then(|list| {
                list.iter()
                    .find(|(ext, mode, _)| ext == external && *mode == options)
            })
            .map(|(_, _, input)| *input)
        {
            Some(input) => input,
            None => {
                let input = ScriptModule::new(capture.db(), file, external.clone(), options);
                capture.scripts.modules.entry(path_key).or_default().push((
                    external.clone(),
                    options,
                    input,
                ));
                input
            }
        };
        script_module(capture.db(), module)
            .clone()
            .map(|value| value.0)
            .map_err(BundleError::Message)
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
        items: &[(&Utf8Path, &Arc<str>, bool)],
        external: &BTreeSet<String>,
        options: ModuleOptions,
    ) -> CompiledBatch {
        #[cfg(feature = "native")]
        if items.len() >= 2 {
            use rayon::prelude::*;
            return items
                .par_iter()
                .map(|(path, source, _)| options.compile(path, source, external).map(Arc::new))
                .collect::<Vec<_>>()
                .into();
        }
        items
            .iter()
            .map(|(path, source, from_host)| {
                self.compile_query(path, source, *from_host, external, options)
            })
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
        let chunks = salp_bundler::native_chunk_inputs(graph)
            .into_iter()
            .map(|request| {
                let path = request.outputs[0].clone();
                let value = ChunkValue(request);
                match capture.scripts.chunks.get_path(&path).copied() {
                    Some(input) => {
                        if *input.input(capture.db()) != value {
                            input.set_input(capture.db_mut()).to(value);
                        }
                        input
                    }
                    None => {
                        let input = ScriptChunk::new(capture.db(), value);
                        capture.scripts.chunks.insert(PathKey::from(path), input);
                        input
                    }
                }
            })
            .collect::<Vec<_>>();
        let entry_key = PathKey::from(graph.source_entry.as_path());
        let links = salp_bundler::link_inputs(graph)
            .into_iter()
            .map(|request| {
                let key = (entry_key.clone(), Arc::clone(&request.module.path));
                let value = NormalizeValue(request);
                match capture.scripts.links.get(&key).copied() {
                    Some(input) => {
                        if *input.input(capture.db()) != value {
                            input.set_input(capture.db_mut()).to(value);
                        }
                        input
                    }
                    None => {
                        let input = ScriptLinkModule::new(capture.db(), value);
                        capture.scripts.links.insert(key, input);
                        input
                    }
                }
            })
            .collect::<Vec<_>>();
        let entry = match capture.scripts.entries.get(&entry_key).copied() {
            Some(input) => {
                if *input.links(capture.db()) != links {
                    input.set_links(capture.db_mut()).to(links);
                }
                if *input.chunks(capture.db()) != chunks {
                    input.set_chunks(capture.db_mut()).to(chunks);
                }
                if input.graph(capture.db()).0 != *graph {
                    input
                        .set_graph(capture.db_mut())
                        .to(GraphValue(graph.clone()));
                }
                input
            }
            None => {
                let input =
                    ScriptEntry::new(capture.db(), links, chunks, GraphValue(graph.clone()));
                capture.scripts.entries.insert(entry_key, input);
                input
            }
        };
        script_bundle(capture.db(), entry)
            .clone()
            .map(|value| value.0)
            .map_err(BundleError::Message)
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

#[derive(Debug, Clone, PartialEq, Eq, Hash, salsa::SalsaValue)]
pub struct ChunkValue(pub salp_bundler::ChunkInput);
#[derive(Debug, Clone, PartialEq, Eq, Hash, salsa::SalsaValue)]
pub struct ChunkOutput(pub salp_bundler::BundleChunk);
#[salsa::input]
pub struct ScriptChunk {
    #[returns(ref)]
    pub input: ChunkValue,
}
#[salsa::tracked]
pub fn script_chunk(db: &dyn Db, chunk: ScriptChunk) -> Result<ChunkOutput, String> {
    salp_bundler::emit_chunk(&chunk.input(db).0)
        .map(ChunkOutput)
        .map_err(|error| error.to_string())
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, salsa::SalsaValue)]
pub struct NormalizeValue(pub salp_bundler::NormalizeInput);
#[derive(Debug, Clone, PartialEq, Eq, Hash, salsa::SalsaValue)]
pub struct NormalizedValue(pub salp_bundler::ModuleInput);
#[derive(Debug, Clone, PartialEq, Eq, Hash, salsa::SalsaValue)]
pub struct AnalysisValue(pub salp_bundler::ModuleAnalysis);
#[derive(Debug, Clone, PartialEq, Eq, Hash, salsa::SalsaValue)]
pub struct LinkedValue(pub salp_bundler::LinkedBody);
#[derive(Debug, Clone, PartialEq, Eq, Hash, salsa::SalsaValue)]
pub struct ExternalValue(pub salp_bundler::Externals);
#[derive(Debug, Clone, PartialEq, Eq, Hash, salsa::SalsaValue)]
pub struct ScopedPlanValue(pub ScopedLinkPlan);
#[salsa::input]
pub struct ScriptLinkModule {
    #[returns(ref)]
    pub input: NormalizeValue,
}
#[salsa::interned]
struct ExternalSettings {
    #[returns(ref)]
    pub value: ExternalValue,
}
#[salsa::interned]
struct PlanSettings {
    #[returns(ref)]
    pub value: ScopedPlanValue,
}
#[salsa::tracked]
fn script_normalize(db: &dyn Db, module: ScriptLinkModule) -> Result<NormalizedValue, String> {
    use salp_bundler::LinkQueries;
    salp_bundler::DirectLinkQueries
        .normalize(&module.input(db).0)
        .map(NormalizedValue)
        .map_err(|error| error.to_string())
}
// A module without a default export is already in its final form. Borrow
// the prepared input directly for both interface analysis and body linking.
fn link_input(
    db: &dyn Db,
    module: ScriptLinkModule,
) -> Result<(&ModuleInput, usize, &str), String> {
    let input = &module.input(db).0;
    let normalized = if input.module.has_default_export {
        &script_normalize(db, module)
            .as_ref()
            .map_err(Clone::clone)?
            .0
    } else {
        &input.module
    };
    Ok((normalized, input.id, &input.prefix))
}

#[salsa::tracked]
fn script_interface(
    db: &dyn Db,
    module: ScriptLinkModule,
    settings: ExternalSettings<'_>,
) -> Result<AnalysisValue, String> {
    use salp_bundler::LinkQueries;
    let (normalized, id, prefix) = link_input(db, module)?;
    salp_bundler::DirectLinkQueries
        .analyze(normalized, id, prefix, &settings.value(db).0)
        .map(AnalysisValue)
        .map_err(|error| error.to_string())
}
#[salsa::tracked]
fn script_link_body(
    db: &dyn Db,
    module: ScriptLinkModule,
    settings: PlanSettings<'_>,
) -> Result<LinkedValue, String> {
    let (normalized, id, prefix) = link_input(db, module)?;
    salp_bundler::link_module_scoped(normalized, id, prefix, &settings.value(db).0)
        .map(LinkedValue)
        .map_err(|error| error.to_string())
}
struct QueryLinker<'a> {
    db: &'a dyn Db,
    modules: &'a [ScriptLinkModule],
}
impl salp_bundler::LinkQueries for QueryLinker<'_> {
    fn normalize(
        &self,
        input: &salp_bundler::NormalizeInput,
    ) -> Result<salp_bundler::ModuleInput, BundleError> {
        script_normalize(self.db, self.modules[input.id])
            .clone()
            .map(|value| value.0)
            .map_err(BundleError::Message)
    }
    fn analyze(
        &self,
        _module: &salp_bundler::ModuleInput,
        id: usize,
        _prefix: &str,
        externals: &salp_bundler::Externals,
    ) -> Result<salp_bundler::ModuleAnalysis, BundleError> {
        let settings = ExternalSettings::new(self.db, ExternalValue(externals.clone()));
        script_interface(self.db, self.modules[id], settings)
            .clone()
            .map(|value| value.0)
            .map_err(BundleError::Message)
    }
    fn link(
        &self,
        module: &salp_bundler::ModuleInput,
        id: usize,
        _prefix: &str,
        plan: &salp_bundler::LinkPlan,
    ) -> Result<salp_bundler::LinkedBody, BundleError> {
        // A body only consumes surfaces named by its own dependency edges.
        // Store sparse `(id -> Arc<Surface>)` so cost is O(degree), not O(N).
        let surfaces = module
            .dependencies
            .values()
            .flatten()
            .copied()
            .map(|id| (id, Arc::clone(&plan.surfaces[id])))
            .collect();
        let externals = plan
            .externals
            .iter()
            .filter(|((source, _), _)| module.dependencies.get(source).is_some_and(Option::is_none))
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect();
        let scoped = ScopedLinkPlan {
            surfaces,
            externals,
        };
        let settings = PlanSettings::new(self.db, ScopedPlanValue(scoped));
        script_link_body(self.db, self.modules[id], settings)
            .clone()
            .map(|value| value.0)
            .map_err(BundleError::Message)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };

    fn capture_with_counter() -> (SourceCapture, Arc<AtomicUsize>) {
        let executions = Arc::new(AtomicUsize::new(0));
        let counter = executions.clone();
        let db = crate::queries::SalpDatabase::with_events(Box::new(move |event| {
            if matches!(event.kind, salsa::EventKind::WillExecute { .. }) {
                counter.fetch_add(1, Ordering::Relaxed);
            }
        }));
        (SourceCapture::with_database(db), executions)
    }

    #[test]
    fn module_queries_and_parallel_batches_only_generate_requested_maps() {
        let (mut capture, _) = capture_with_counter();
        let session = ScriptSession::new(&mut capture);
        let items = [
            (
                Utf8Path::new("a.ts"),
                &Arc::from("export const x: number = 1;"),
                false,
            ),
            (
                Utf8Path::new("b.ts"),
                &Arc::from("export const y: number = 2;"),
                false,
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
                    for ((path, source, _), result) in batch.iter().zip(results) {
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
        let (mut capture, _) = capture_with_counter();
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
            let (mut capture, _) = capture_with_counter();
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

    fn compile(session: &ScriptSession<'_>, path: &str, source: &str) -> CompiledModule {
        let items = [(Utf8Path::new(path), &Arc::from(source), false)];
        let mut results =
            session.compile_batch(&items, &BTreeSet::new(), ModuleOptions::standard(true));
        Arc::unwrap_or_clone(results.pop().unwrap().unwrap())
    }

    #[test]
    fn module_queries_reuse_identities_and_only_recompile_changed_sources() {
        let (mut capture, executions) = capture_with_counter();
        let session = ScriptSession::new(&mut capture);
        let a = "BP/a.ts";
        let b = "node_modules/demo/index.js";
        compile(&session, a, "export const a: number = 1;");
        compile(&session, b, "export const b = 2;");
        assert_eq!(executions.swap(0, Ordering::Relaxed), 2);
        compile(&session, a, "export const a: number = 1;");
        compile(&session, b, "export const b = 2;");
        assert_eq!(executions.swap(0, Ordering::Relaxed), 0);
        compile(&session, b, "export const b = 3;");
        compile(&session, a, "export const a: number = 1;");
        assert_eq!(executions.swap(0, Ordering::Relaxed), 1);
        drop(session);
        // A pack-inventory resync must not discard npm query identities.
        capture.set_disk_sources(std::collections::BTreeMap::from([(
            PathKey::from("BP/a.ts"),
            "export const a: number = 1;".into(),
        )]));
        let session = ScriptSession::new(&mut capture);
        compile(&session, b, "export const b = 3;");
        assert_eq!(executions.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn native_chunks_reuse_peer_emission_when_only_one_body_changes() {
        let (mut capture, executions) = capture_with_counter();
        let session = ScriptSession::new(&mut capture);
        let paths = ["BP/scripts/main.ts", "BP/scripts/a.ts", "BP/scripts/b.ts"];
        let sources = [
            "export const load = () => import('./a.js');",
            "export const a = 1;",
            "export const b = 2;",
        ];
        let compiled = paths
            .iter()
            .zip(sources)
            .map(|(path, source)| compile(&session, path, source))
            .collect::<Vec<_>>();
        let mut graph = BundleInput {
            modules: paths
                .iter()
                .zip(compiled)
                .map(|(path, compiled)| salp_bundler::ModuleInput {
                    path: Arc::from(*path),
                    computed: compiled.computed,
                    has_default_export: compiled.has_default_export,
                    code: compiled.code,
                    map: compiled.map,
                    exports: compiled.exports,
                    link_template: compiled.link_template,
                    dependencies: Arc::new(BTreeMap::new()),
                })
                .collect(),
            order: vec![1, 2, 0],
            cyclic: false,
            native: true,
            imports: BTreeSet::new(),
            entry: 0,
            source_entry: paths[0].into(),
            options: Default::default(),
        };
        Arc::make_mut(&mut graph.modules[0].dependencies).insert("./a.js".into(), Some(1));
        session.emit(&graph).unwrap();
        // Three compiles, three link bodies (normalize + analyze skipped via
        // pre-scanned ExportSummary), one entry, and three chunk emissions.
        assert_eq!(executions.swap(0, Ordering::Relaxed), 10);
        session.emit(&graph).unwrap();
        assert_eq!(executions.swap(0, Ordering::Relaxed), 0);
        let changed = compile(&session, paths[1], "export const a = 42;");
        graph.modules[1].code = changed.code;
        graph.modules[1].map = changed.map;
        graph.modules[1].exports = changed.exports;
        session.emit(&graph).unwrap();
        // One compile, one entry, only the changed module's link body and chunk emission.
        assert_eq!(executions.swap(0, Ordering::Relaxed), 4);
        // Changing an unrelated export signature must not parse peer bodies.
        let changed = compile(&session, paths[2], "export const renamed = 2;");
        graph.modules[2].code = changed.code;
        graph.modules[2].map = changed.map;
        graph.modules[2].exports = changed.exports;
        session.emit(&graph).unwrap();
        assert_eq!(executions.swap(0, Ordering::Relaxed), 4);
        // Inserting a peer before existing modules changes traversal IDs, but
        // local chunk routing must preserve every unchanged emission memo.
        let extra = compile(&session, "BP/scripts/extra.ts", "export const extra = 3;");
        graph.modules.insert(
            1,
            salp_bundler::ModuleInput {
                path: Arc::from("BP/scripts/extra.ts"),
                code: extra.code,
                map: extra.map,
                exports: extra.exports,
                link_template: extra.link_template,
                has_default_export: extra.has_default_export,
                dependencies: Arc::new(BTreeMap::new()),
                computed: extra.computed,
            },
        );
        Arc::make_mut(&mut graph.modules[0].dependencies).insert("./a.js".into(), Some(2));
        graph.order = vec![1, 2, 3, 0];
        assert_eq!(
            session.emit(&graph).unwrap(),
            salp_bundler::emit_bundle(&graph).unwrap()
        );
        // Only the new module's compile + chunk + renumbered link bodies + entry run;
        // unchanged peers keep their chunk emission memos.
        assert_eq!(executions.swap(0, Ordering::Relaxed), 7);

        // A module without a pre-scanned interface needs analysis but no
        // normalization. Only the entry, interface, link body and chunk run.
        graph.modules[1].exports = None;
        assert_eq!(
            session.emit(&graph).unwrap(),
            salp_bundler::emit_bundle(&graph).unwrap()
        );
        assert_eq!(executions.swap(0, Ordering::Relaxed), 4);

        // Moving the entry must keep every local route valid.
        graph.modules.swap(0, 3);
        graph.entry = 3;
        graph.order = vec![1, 2, 0, 3];
        assert_eq!(
            session.emit(&graph).unwrap(),
            salp_bundler::emit_bundle(&graph).unwrap()
        );
    }

    #[test]
    fn flat_linking_reuses_peers_but_revalidates_changed_exports() {
        let (mut capture, executions) = capture_with_counter();
        let session = ScriptSession::new(&mut capture);
        let paths = ["BP/main.ts", "BP/leaf.ts"];
        let sources = [
            "import {value} from './leaf.js'; export const check = () => value;",
            "export const value = 1;",
        ];
        let modules = paths
            .iter()
            .zip(sources)
            .map(|(path, source)| {
                let compiled = compile(&session, path, source);
                salp_bundler::ModuleInput {
                    path: Arc::from(*path),
                    code: compiled.code,
                    map: compiled.map,
                    exports: compiled.exports,
                    link_template: compiled.link_template,
                    has_default_export: compiled.has_default_export,
                    computed: compiled.computed,
                    dependencies: Arc::new(BTreeMap::new()),
                }
            })
            .collect();
        let mut graph = BundleInput {
            modules,
            order: vec![1, 0],
            cyclic: false,
            native: false,
            imports: BTreeSet::new(),
            entry: 0,
            source_entry: paths[0].into(),
            options: Default::default(),
        };
        Arc::make_mut(&mut graph.modules[0].dependencies).insert("./leaf.js".into(), Some(1));
        session.emit(&graph).unwrap();
        // 2 compiles + 2 link bodies + 1 entry (normalize/analyze skipped via ExportSummary).
        assert_eq!(executions.swap(0, Ordering::Relaxed), 5);
        let changed = compile(&session, paths[1], "export const value = 2;");
        graph.modules[1].code = changed.code;
        graph.modules[1].map = changed.map;
        graph.modules[1].exports = changed.exports;
        assert!(session.emit(&graph).unwrap().code.contains("2"));
        // Compile + entry + link body for the changed leaf only; importer retains its memo.
        assert_eq!(executions.swap(0, Ordering::Relaxed), 3);
        let changed = compile(&session, paths[1], "export const other = 3;");
        graph.modules[1].code = changed.code;
        graph.modules[1].map = changed.map;
        graph.modules[1].exports = changed.exports;
        assert!(session
            .emit(&graph)
            .unwrap_err()
            .to_string()
            .contains("does not export `value`"));
        let changed = compile(&session, paths[1], "export const value = 4;");
        graph.modules[1].code = changed.code;
        graph.modules[1].map = changed.map;
        graph.modules[1].exports = changed.exports;
        assert!(session.emit(&graph).unwrap().code.contains("4"));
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
