//! Script API compilation, linking and emission of a build session.
//! Filesystem discovery stays in the host; nothing here performs I/O.
use super::script_output::EntryOutput;
use super::SourceCapture;
use camino::{Utf8Path, Utf8PathBuf};
use salp_bundler::{
    Bundle, BundleError, CompiledBatch, CompiledModule, Compiler, EntryEmission, EntryGraph,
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

/// All results retained for one entry. Failed attempts can add probes even
/// when no graph has ever been published.
#[derive(Clone, Default)]
pub(crate) struct ScriptEntry {
    pub(crate) probes: Arc<BTreeSet<(Utf8PathBuf, bool)>>,
    pub(crate) graph: Option<Arc<EntryGraph>>,
    ownership: Option<Arc<BTreeSet<PathKey>>>,
    output: ScriptOutput,
}

#[derive(Clone, Default)]
enum ScriptOutput {
    #[default]
    None,
    Flat(Arc<FlatLinkCache>),
    // Pure stages keyed by their complete inputs can be shared with a checkpoint.
    Emitted(Arc<Mutex<EntryOutput>>),
}

#[derive(Default)]
pub(crate) struct ScriptInputs {
    modules: BTreeMap<PathKey, Vec<Compiled>>,
    ownership_revision: u64,
    entries: BTreeMap<PathKey, ScriptEntry>,
    observed: Observations,
    skip_output: bool,
}

#[derive(Default)]
struct Observations {
    files: BTreeMap<PathKey, BTreeSet<PathKey>>,
    subtrees: BTreeMap<PathKey, BTreeSet<PathKey>>,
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

impl Observations {
    fn index(&mut self, subtree: bool) -> &mut BTreeMap<PathKey, BTreeSet<PathKey>> {
        if subtree {
            &mut self.subtrees
        } else {
            &mut self.files
        }
    }

    fn add(&mut self, entry: &PathKey, (path, subtree): &(Utf8PathBuf, bool)) {
        self.index(*subtree)
            .entry(PathKey::from(path.as_path()))
            .or_default()
            .insert(entry.clone());
    }

    fn remove(&mut self, entry: &Utf8Path, probes: &BTreeSet<(Utf8PathBuf, bool)>) {
        for (path, subtree) in probes {
            let map = self.index(*subtree);
            if let Some(entries) = map.get_path_mut(path) {
                entries.remove_path(entry);
                if entries.is_empty() {
                    map.remove_path(path);
                }
            }
        }
    }
}

impl ScriptInputs {
    fn extend(&mut self, entry: &PathKey, probes: BTreeSet<(Utf8PathBuf, bool)>) {
        for probe in probes {
            if self
                .entries
                .get(entry)
                .is_some_and(|reads| reads.probes.contains(&probe))
            {
                continue;
            }
            self.observed.add(entry, &probe);
            let reads = self.entries.entry(entry.clone()).or_default();
            Arc::make_mut(&mut reads.probes).insert(probe);
        }
    }

    fn publish(&mut self, entry: PathKey, pending: PendingEntry) -> bool {
        let changed = pending.staged.as_ref().is_none_or(|update| update.changed);
        if changed {
            let held = self.entries.entry(entry.clone()).or_default();
            if *held.probes != pending.probes {
                self.observed.remove(&entry, &held.probes);
                for probe in &pending.probes {
                    self.observed.add(&entry, probe);
                }
                held.probes = Arc::new(pending.probes);
            }
        } else {
            self.extend(&entry, pending.probes);
        }
        let held = self.entries.entry(entry).or_default();
        if changed || held.ownership.is_none() {
            let sources = pending.staged.as_ref().map(|update| {
                update
                    .graph
                    .bundled_sources()
                    .iter()
                    .map(PathKey::from)
                    .collect()
            });
            if held.ownership.as_deref() != sources.as_ref() {
                held.ownership = sources.map(Arc::new);
                self.ownership_revision = self.ownership_revision.wrapping_add(1);
            }
        }
        (held.graph, held.output) = match pending.staged {
            Some(update) => (Some(update.graph), update.output),
            None => (None, ScriptOutput::None),
        };
        changed
    }

    fn remove(&mut self, path: &Utf8Path) {
        if let Some(old) = self.entries.remove_path(path) {
            self.observed.remove(path, &old.probes);
            if old.ownership.is_some() {
                self.ownership_revision = self.ownership_revision.wrapping_add(1);
            }
        }
    }
}

/// Compiler publication state. Compiled modules survive rollback, while source
/// ownership and retained graphs are restored and old resolution observations
/// remain retryable.
#[derive(Clone)]
pub(crate) struct ScriptCheckpoint {
    ownership_revision: u64,
    entries: BTreeMap<PathKey, ScriptEntry>,
}
impl SourceCapture {
    pub(crate) fn script_checkpoint(&self) -> ScriptCheckpoint {
        ScriptCheckpoint {
            ownership_revision: self.scripts.ownership_revision,
            entries: self.scripts.entries.clone(),
        }
    }
    pub(crate) fn rollback_scripts(&mut self, checkpoint: ScriptCheckpoint) {
        let scripts = &mut self.scripts;
        scripts.ownership_revision = checkpoint.ownership_revision;
        let failed = std::mem::replace(&mut scripts.entries, checkpoint.entries);
        for (entry, reads) in failed {
            let previous = &mut scripts.entries.entry(entry).or_default().probes;
            if !Arc::ptr_eq(previous, &reads.probes) {
                Arc::make_mut(previous).extend(reads.probes.iter().cloned());
            }
        }
        scripts.observed = Observations::default();
        for (entry, reads) in &scripts.entries {
            for probe in reads.probes.iter() {
                scripts.observed.add(entry, probe);
            }
        }
    }
    /// From now on follow the imports of scripts without writing their bundles.
    pub fn skip_script_output(&mut self) {
        self.scripts.skip_output = true;
    }
    pub(crate) fn clear_script_ownership(&mut self) {
        let mut cleared = false;
        for entry in self.scripts.entries.values_mut() {
            cleared |= entry.ownership.take().is_some();
        }
        if cleared {
            self.scripts.ownership_revision = self.scripts.ownership_revision.wrapping_add(1);
        }
    }
    pub(crate) fn script_ownership_revision(&self) -> u64 {
        self.scripts.ownership_revision
    }
    pub(crate) fn script_ownership_snapshot(&self) -> BTreeMap<PathKey, Arc<BTreeSet<PathKey>>> {
        self.scripts
            .entries
            .iter()
            .filter_map(|(path, entry)| Some((path.clone(), entry.ownership.clone()?)))
            .collect()
    }
    /// The sources of each bundled entry. Every helper script has a record, too, but owns nothing:
    /// collect these once to look up many files.
    pub(crate) fn script_owned_sources(&self) -> impl Iterator<Item = &BTreeSet<PathKey>> {
        let entries = self.scripts.entries.values();
        entries.filter_map(|entry| entry.ownership.as_deref())
    }
    pub(crate) fn is_script_bundled_source(&self, path: &Utf8Path) -> bool {
        self.script_owned_sources()
            .any(|sources| sources.contains_path(path))
    }
    pub(crate) fn script_bundled_sources(&self) -> BTreeSet<PathKey> {
        self.script_owned_sources().flatten().cloned().collect()
    }
    /// Discard what was kept for entries outside `paths`, and compiled modules
    /// no retained graph holds.
    pub(crate) fn retain_script_entries(&mut self, paths: &BTreeSet<PathKey>) {
        let removed: Vec<_> = self
            .scripts
            .entries
            .keys()
            .filter(|path| !paths.contains(*path))
            .cloned()
            .collect();
        for path in removed {
            self.scripts.remove(&path);
        }
        self.scripts.modules.retain(|_, compiled| {
            compiled.retain(|compiled| Arc::strong_count(&compiled.module) > 1);
            !compiled.is_empty()
        });
    }
    pub(crate) fn remove_script_entry(&mut self, path: &Utf8Path) {
        self.scripts.remove(path);
    }
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn script_reads(&self) -> impl Iterator<Item = (&PathKey, &ScriptEntry)> {
        self.scripts.entries.iter()
    }

    pub(crate) fn script_graph(&self, entry: &Utf8Path) -> Option<&EntryGraph> {
        self.scripts.entries.get_path(entry)?.graph.as_deref()
    }

    /// The entries that tested `changed` or a path below it, or that listed a
    /// folder containing it or below it.
    fn script_observers<'a>(
        &'a self,
        changed: &'a Utf8Path,
    ) -> impl Iterator<Item = &'a BTreeSet<PathKey>> {
        let key = PathKey::from(changed);
        let files = self.scripts.observed.files.range(key.clone()..);
        let files = files
            .take_while(move |(path, _)| path.as_str().starts_with(key.as_str()))
            .filter(move |(path, _)| path.starts_with(changed));
        let subtrees = self.scripts.observed.subtrees.iter();
        files
            .chain(subtrees.filter(move |(root, _)| overlaps(root, changed)))
            .map(|(_, entries)| entries)
    }

    pub(crate) fn path_affects_script(&self, changed: &Utf8Path) -> bool {
        self.script_observers(changed).next().is_some()
    }

    pub(crate) fn script_affected_entries(&self, changed: &[Utf8PathBuf]) -> BTreeSet<PathKey> {
        let observers = changed.iter().flat_map(|path| self.script_observers(path));
        observers.flatten().cloned().collect()
    }
}

#[derive(Default)]
struct PendingEntry {
    probes: BTreeSet<(Utf8PathBuf, bool)>,
    staged: Option<StagedEntry>,
}

struct StagedEntry {
    graph: Arc<EntryGraph>,
    changed: bool,
    output: ScriptOutput,
}

/// Compiles the scripts of a build and records what they read. Compiler calls
/// are synchronous, so no lock is held while waiting for the filesystem.
pub(crate) struct ScriptSession<'a> {
    restricted_program: Option<&'a salp_bundler::RestrictedScriptProgram>,
    changed: Option<&'a [Utf8PathBuf]>,
    capture: Mutex<&'a mut SourceCapture>,
    pending: Mutex<BTreeMap<PathKey, PendingEntry>>,
}

impl Drop for ScriptSession<'_> {
    fn drop(&mut self) {
        // If the build failed, `publish_entry` wasn't called. Keep the tested paths,
        // so that creating a missing file runs the entry again, but drop the
        // graph.
        let (Ok(pending), Ok(capture)) = (self.pending.get_mut(), self.capture.get_mut()) else {
            return;
        };
        for (entry, reads) in std::mem::take(pending) {
            capture.scripts.extend(&entry, reads.probes);
        }
    }
}

impl<'a> ScriptSession<'a> {
    pub(crate) fn new(capture: &'a mut SourceCapture) -> Self {
        Self {
            restricted_program: None,
            changed: None,
            capture: Mutex::new(capture),
            pending: Mutex::new(BTreeMap::new()),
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
    pub(crate) fn publish_entry(&self, entry: &Utf8Path) -> bool {
        let pending = self.pending.lock().unwrap().remove_path(entry);
        let mut capture = self.capture.lock().unwrap();
        match pending {
            Some(update) => capture.scripts.publish(PathKey::from(entry), update),
            None => {
                capture.remove_script_entry(entry);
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
        match &self
            .capture
            .lock()
            .unwrap()
            .scripts
            .entries
            .get_path(entry)?
            .output
        {
            ScriptOutput::Flat(links) => Some(Arc::clone(links)),
            _ => None,
        }
    }
    fn has_source(&self, path: &Utf8Path) -> bool {
        self.capture.lock().unwrap().view.content(path).is_some()
    }
    fn source(&self, path: &Utf8Path) -> Option<SharedSource> {
        self.capture.lock().unwrap().view.content(path).cloned()
    }
    fn source_paths_under(&self, root: &Utf8Path) -> Vec<Utf8PathBuf> {
        self.capture.lock().unwrap().effective_paths_under(root)
    }
    fn entry_graph(&self, entry: &Utf8Path) -> Option<Arc<EntryGraph>> {
        self.capture
            .lock()
            .unwrap()
            .scripts
            .entries
            .get_path(entry)?
            .graph
            .clone()
    }
    fn changed_paths(&self) -> Option<&[Utf8PathBuf]> {
        self.changed
    }
    fn stage_entry(
        &self,
        entry: &Utf8Path,
        graph: Arc<EntryGraph>,
        observations_changed: bool,
        output: EntryEmission<'_>,
    ) -> Result<Bundle, BundleError> {
        let mut entries = self.pending.lock().unwrap();
        let pending = entries.entry(PathKey::from(entry)).or_default();
        if observations_changed {
            pending.probes.extend(graph.observations());
        }
        let (bundle, output) = match output {
            EntryEmission::Skipped(bundle) => (bundle, ScriptOutput::None),
            EntryEmission::Flat(bundle, links) => (bundle, ScriptOutput::Flat(links)),
            EntryEmission::Emit(input) => {
                let previous = self.capture.lock().unwrap();
                let stages = match previous
                    .scripts
                    .entries
                    .get_path(entry)
                    .map(|held| &held.output)
                {
                    Some(ScriptOutput::Emitted(stages)) => Arc::clone(stages),
                    _ => Arc::default(),
                };
                drop(previous);
                let bundle = stages.lock().unwrap().emit(input)?;
                (bundle, ScriptOutput::Emitted(stages))
            }
        };
        pending.staged = Some(StagedEntry {
            graph,
            changed: observations_changed,
            output,
        });
        Ok(bundle)
    }
    fn skips_output(&self) -> bool {
        self.capture.lock().unwrap().scripts.skip_output
    }
    fn observe(&self, entry: &Utf8Path, path: &Utf8Path, subtree: bool) {
        self.pending
            .lock()
            .unwrap()
            .entry(PathKey::from(entry))
            .or_default()
            .probes
            .insert((path.to_owned(), subtree));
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
            session.publish_entry(entry);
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
                session.publish_entry(entry);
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
            (
                native,
                "export const a = 43;",
                vec![a.to_owned()],
                true,
                vec![b],
            ),
        ] {
            let checkpoint = (!is_native).then(|| capture.script_checkpoint());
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
            session.publish_entry(entry);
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
            let output = &capture.scripts.entries[&key].output;
            assert_eq!(matches!(output, ScriptOutput::Emitted(_)), is_native);
            assert_eq!(matches!(output, ScriptOutput::Flat(_)), !is_native);
            if let ScriptOutput::Emitted(stages) = output {
                let mut output = stages.lock().unwrap();
                for path in [a, b] {
                    let code = output.chunk_code_mut(path.as_str()).unwrap();
                    if !code.ends_with(mark) {
                        code.push_str(mark);
                    }
                }
            }
            // A later failure must restore the chunks of the published graph.
            if let Some(checkpoint) = checkpoint {
                capture.rollback_scripts(checkpoint);
            }
        }
    }

    #[test]
    fn an_entry_without_a_bundle_keeps_no_output() {
        let mut capture = SourceCapture::new();
        let entry = Utf8Path::new("BP/main.ts");
        for remove in [true, false] {
            capture.scripts.entries.insert(
                PathKey::from(entry),
                ScriptEntry {
                    output: ScriptOutput::Emitted(Arc::default()),
                    ..Default::default()
                },
            );
            if remove {
                capture.remove_script_entry(entry);
            } else {
                capture.retain_script_entries(&BTreeSet::new());
            }
            assert!(capture.scripts.entries.is_empty());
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
        session.publish_entry(entry);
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
        session.publish_entry(entry);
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
        session.publish_entry(entry);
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
