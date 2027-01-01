//! Module graph: nodes, dependency edges, Kahn levels.

use std::collections::{BTreeMap, BTreeSet};
use std::ops::{Deref, DerefMut};
use std::sync::Arc;

use camino::{Utf8Path, Utf8PathBuf};
use salp_fs::{FileId, PathKey, PathTable};
use thiserror::Error;

pub use salp_pipeline::{resolve_relative, AppliedTransformer, ContentKind, ModuleContent};

#[derive(Debug, Error, PartialEq, Eq)]
#[error("circular dependency among: {0}")]
pub struct CycleError(pub String);

/// Hot content columns shared across cheap `ModuleNode` clones (journal,
/// registry upserts, virtual backups). Mutations go through [`Arc::make_mut`].
#[derive(Debug, Clone)]
pub struct ModuleContents {
    /// Loader result before transformers are applied. Development sessions
    /// restore this before rebuilding a dirty subgraph.
    pub source_content: ModuleContent,
    pub content: ModuleContent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Import {
    Loader,
    Transformer,
}

#[derive(Debug, Clone)]
pub struct ModuleNode {
    pub source_path: Utf8PathBuf,
    pub output_path: Utf8PathBuf,
    pub loader: String,
    contents: Arc<ModuleContents>,
    pub transformers: Vec<AppliedTransformer>,
    pub omitted: bool,
    pub passthrough: bool,
    pub source_omitted: bool,
    pub(crate) transform_omitted: bool,
    pub(crate) omitted_dependencies: BTreeSet<PathKey>,
    /// Script-only dependency retained for incremental invalidation; never an output.
    pub dependency_only: bool,
    /// Generator-owned virtual modules are tagged with their generator path
    /// so a changed generator can replace only its previous children.
    pub generated_by: Option<Utf8PathBuf>,
    /// A file a finalizer wrote: the run that owns it, `<finalizer>@<pack>`.
    /// Its source path is synthetic and never a project file.
    pub finalized_by: Option<Arc<str>>,
    /// Resolved dependency paths (edges this module imports). Change them
    /// through `set_imports_at` so the reverse index follows.
    imports: BTreeMap<PathKey, Import>,
}

impl ModuleNode {
    pub fn imports(&self) -> impl Iterator<Item = &PathKey> {
        self.imports.keys()
    }

    pub(crate) fn loader_reads(&self, path: &PathKey) -> bool {
        self.imports.get(path) == Some(&Import::Loader)
    }

    /// Whether `other` was loaded from the same source content: the same
    /// shared contents, or equal bytes after a reload.
    pub(crate) fn same_source(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.contents, &other.contents)
            || self
                .contents
                .source_content
                .same_content(&other.contents.source_content)
    }
}

impl Deref for ModuleNode {
    type Target = ModuleContents;

    fn deref(&self) -> &Self::Target {
        &self.contents
    }
}

impl DerefMut for ModuleNode {
    fn deref_mut(&mut self) -> &mut Self::Target {
        Arc::make_mut(&mut self.contents)
    }
}

impl ModuleNode {
    pub(crate) fn script_dependency(path: Utf8PathBuf, source: salp_fs::SharedSource) -> Self {
        let mut node = Self::new(
            path.clone(),
            path,
            "scriptDependency".into(),
            ModuleContent::shared_javascript(source),
            vec![],
            true,
        );
        node.omitted = true;
        node.source_omitted = true;
        node.dependency_only = true;
        node
    }

    /// Reset transform output to the loader snapshot.
    pub(crate) fn reset_content_from_source(&mut self) {
        // A fresh load may still hold the parse it made for the transform.
        let held = &self.contents;
        if held.content.shares_content_with(&held.source_content) {
            return;
        }
        let contents = Arc::make_mut(&mut self.contents);
        contents.content = contents.source_content.clone();
    }

    /// Replace both source and live content (script dependency refresh).
    pub(crate) fn replace_source_content(&mut self, content: ModuleContent) {
        let contents = Arc::make_mut(&mut self.contents);
        contents.source_content = content.clone();
        contents.content = content;
    }

    #[cfg(test)]
    fn contents_ptr_eq(a: &Self, b: &Self) -> bool {
        Arc::ptr_eq(&a.contents, &b.contents)
    }

    pub fn new(
        source_path: Utf8PathBuf,
        output_path: Utf8PathBuf,
        loader: String,
        content: ModuleContent,
        transformers: Vec<AppliedTransformer>,
        passthrough: bool,
    ) -> Self {
        // Whoever reads `content` next, a transform or the encoder, replaces it
        // and drops the parse.
        let source_content = content.closed();
        Self {
            source_path,
            output_path,
            loader,
            contents: Arc::new(ModuleContents {
                source_content,
                content,
            }),
            transformers,
            omitted: false,
            passthrough,
            source_omitted: false,
            transform_omitted: false,
            omitted_dependencies: BTreeSet::new(),
            dependency_only: false,
            generated_by: None,
            finalized_by: None,
            imports: BTreeMap::new(),
        }
    }
}

/// Module graph keyed by interned paths.
///
/// Nodes live in a slot per [`FileId`]. Reverse indexes are ordered sets of
/// `(target, source)` id pairs, so the sources of one target are a contiguous
/// range and updating an edge never allocates a per-target set.
#[derive(Debug, Clone, Default)]
pub struct ModuleGraph {
    paths: PathTable,
    nodes: Vec<Option<ModuleNode>>,
    len: usize,
    /// First value of each mutated path during a retained rebuild.
    journal: Option<BTreeMap<FileId, Option<Box<ModuleNode>>>>,
    /// Each module's resolved transformer arguments, resolved once on insert.
    references: Vec<Vec<FileId>>,
    /// Per-stage ordered resolved transformer argument ids, so evaluation reads
    /// dependencies directly by `FileId` without re-resolving relative paths.
    stage_args: Vec<Vec<Vec<FileId>>>,
    /// Each module's indexed import targets, so edge updates and scheduling
    /// never look its `imports` paths up again.
    imports: Vec<Vec<FileId>>,
    /// (resolved transformer argument, referencing module).
    reference_by_arg: BTreeSet<(FileId, FileId)>,
    /// (import target, importing module).
    imported_by: BTreeSet<(FileId, FileId)>,
    /// (omitted dependency, transformer owner).
    omitted_by: BTreeSet<(FileId, FileId)>,
    /// (generator source, module with `generated_by` set to it).
    generated_children: BTreeSet<(FileId, FileId)>,
    /// Every virtual write, including writers hidden by a later one.
    writers: BTreeSet<(FileId, FileId)>,
    written: BTreeSet<(FileId, FileId)>,
    /// Edges added or removed an odd number of times in this transaction.
    changed_writes: BTreeSet<(FileId, FileId)>,
    /// Ids that lost a node or an edge since the last [`Self::reclaim`] and
    /// may no longer be referenced.
    vacated: Vec<FileId>,
    /// Modules rebuilt since the last [`Self::take_changed_outputs`]; `None`
    /// before the first, when all count as changed.
    rebuilt: Option<BTreeSet<FileId>>,
}

/// Sources paired with `target` in a reverse index.
fn sources_of(
    index: &BTreeSet<(FileId, FileId)>,
    target: FileId,
) -> impl Iterator<Item = FileId> + '_ {
    index
        .range((target, FileId::MIN)..=(target, FileId::MAX))
        .map(|&(_, source)| source)
}

impl ModuleGraph {
    /// Empty graph whose path table is seeded with `sources`; the returned
    /// ids let loading insert by id instead of looking each path up.
    pub(crate) fn with_sources<I>(sources: I) -> (Self, Vec<FileId>)
    where
        I: IntoIterator,
        I::Item: AsRef<str>,
    {
        let (paths, ids) = PathTable::from_paths(sources);
        (
            Self {
                paths,
                ..Self::default()
            },
            ids,
        )
    }

    pub fn len(&self) -> usize {
        self.len
    }

    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    pub fn contains(&self, path: &Utf8Path) -> bool {
        self.id(path).is_some()
    }

    /// Modules with their canonical source paths, in no particular order.
    pub fn iter(&self) -> impl Iterator<Item = (&Utf8Path, &ModuleNode)> {
        self.paths
            .ids()
            .zip(&self.nodes)
            .filter_map(|(id, node)| node.as_ref().map(|node| (self.paths.path(id), node)))
    }

    pub fn nodes(&self) -> impl Iterator<Item = &ModuleNode> {
        self.nodes.iter().flatten()
    }

    /// Canonical source paths of all modules, in no particular order.
    pub fn keys(&self) -> impl Iterator<Item = PathKey> + '_ {
        self.live_ids().map(|id| self.paths.key(id))
    }

    /// Id of `path` if the graph has ever seen it, even without a module now.
    /// Removed modules and paths named as imports or arguments keep theirs.
    pub(crate) fn file_id(&self, path: &Utf8Path) -> Option<FileId> {
        self.paths.get(path.as_str())
    }

    pub(crate) fn path_of(&self, id: FileId) -> &Utf8Path {
        self.paths.path(id)
    }

    pub(crate) fn key_of(&self, id: FileId) -> PathKey {
        self.paths.key(id)
    }

    /// Modules importing `id`.
    pub(crate) fn importers_of(&self, id: FileId) -> impl Iterator<Item = FileId> + '_ {
        sources_of(&self.imported_by, id)
    }

    /// Modules naming `id` as a transformer argument.
    pub(crate) fn referencers_of(&self, id: FileId) -> impl Iterator<Item = FileId> + '_ {
        sources_of(&self.reference_by_arg, id)
    }

    /// Modules generated by `id`.
    pub(crate) fn children_of(&self, id: FileId) -> impl Iterator<Item = FileId> + '_ {
        sources_of(&self.generated_children, id)
    }

    pub(crate) fn writers_of(&self, output: FileId) -> impl Iterator<Item = FileId> + '_ {
        sources_of(&self.writers, output)
    }

    pub(crate) fn written_by(&self, root: FileId) -> impl Iterator<Item = FileId> + '_ {
        sources_of(&self.written, root)
    }

    pub(crate) fn new_cowriters(&self) -> impl Iterator<Item = FileId> + '_ {
        self.changed_writes
            .iter()
            .filter(|edge| self.written.contains(edge))
            .flat_map(|&(root, output)| self.writers_of(output).filter(move |&other| other != root))
    }

    pub(crate) fn register_write(&mut self, root: &Utf8Path, output: &Utf8Path) -> FileId {
        let root = self.paths.intern(root.as_str());
        let output = self.paths.intern(output.as_str());
        if !self.written.contains(&(root, output)) {
            self.toggle_write(root, output);
        }
        output
    }

    pub(crate) fn retire_writes(&mut self, root: FileId) {
        while let Some(&(_, output)) = self
            .written
            .range((root, FileId::MIN)..=(root, FileId::MAX))
            .next()
        {
            self.toggle_write(root, output);
        }
    }

    fn toggle_write(&mut self, root: FileId, output: FileId) {
        if self.written.remove(&(root, output)) {
            self.writers.remove(&(output, root));
            self.vacated.extend([root, output]);
        } else {
            self.written.insert((root, output));
            self.writers.insert((output, root));
        }
        if self.journal.is_some() && !self.changed_writes.remove(&(root, output)) {
            self.changed_writes.insert((root, output));
        }
    }

    /// Add every transitive importer of `id` to `output`.
    pub(crate) fn collect_dependents_of(&self, id: FileId, output: &mut BTreeSet<FileId>) {
        let mut pending = vec![id];
        while let Some(target) = pending.pop() {
            for dependent in self.importers_of(target) {
                if output.insert(dependent) {
                    pending.push(dependent);
                }
            }
        }
    }

    pub(crate) fn node_at(&self, id: FileId) -> Option<&ModuleNode> {
        self.node(id)
    }

    /// The module of `id`, when there is an id and a module.
    pub(crate) fn node_of(&self, id: Option<FileId>) -> Option<&ModuleNode> {
        self.node(id?)
    }

    /// Resolved transformer arguments of `id` (`@extend(./base.json)`).
    pub(crate) fn references_of(&self, id: FileId) -> &[FileId] {
        self.references.get(id.index()).map_or(&[], Vec::as_slice)
    }

    /// Ordered resolved transformer arguments for one stage of `id`.
    pub(crate) fn stage_args_of(&self, id: FileId, stage: usize) -> &[FileId] {
        self.stage_args
            .get(id.index())
            .and_then(|stages| stages.get(stage))
            .map_or(&[], Vec::as_slice)
    }

    /// Every module `id` reads, directly or through others, excluding itself.
    pub(crate) fn inputs_of(&self, id: FileId) -> BTreeSet<FileId> {
        let mut seen = BTreeSet::new();
        let mut stack = vec![id];
        while let Some(next) = stack.pop() {
            for input in self.imports_of(next).iter().chain(self.references_of(next)) {
                if *input != id && seen.insert(*input) {
                    stack.push(*input);
                }
            }
        }
        seen
    }

    /// Indexed import targets of `id`.
    pub(crate) fn imports_of(&self, id: FileId) -> &[FileId] {
        self.imports.get(id.index()).map_or(&[], Vec::as_slice)
    }

    pub(crate) fn is_imported_at(&self, id: FileId) -> bool {
        self.importers_of(id).next().is_some()
    }

    pub(crate) fn node_at_mut(&mut self, id: FileId) -> Option<&mut ModuleNode> {
        self.record_at(id);
        self.nodes.get_mut(id.index())?.as_mut()
    }

    /// Drop the parses of modules that were written: their text stays. The
    /// content is the same, so a rollback has nothing to restore.
    pub(crate) fn close_documents(&mut self, ids: impl IntoIterator<Item = FileId>) {
        for id in ids {
            let node = self.nodes.get_mut(id.index()).and_then(Option::as_mut);
            if let Some(node) =
                node.filter(|node| matches!(node.content, ModuleContent::Document { .. }))
            {
                node.content = node.content.closed();
            }
        }
    }

    pub(crate) fn live_ids(&self) -> impl Iterator<Item = FileId> + '_ {
        self.paths
            .ids()
            .filter(|id| matches!(self.nodes.get(id.index()), Some(Some(_))))
    }

    /// Id of the module at `path`, if there is one.
    fn id(&self, path: &Utf8Path) -> Option<FileId> {
        self.paths
            .get(path.as_str())
            .filter(|id| self.node(*id).is_some())
    }

    fn node(&self, id: FileId) -> Option<&ModuleNode> {
        self.nodes.get(id.index())?.as_ref()
    }

    fn take(&mut self, id: FileId) -> Option<ModuleNode> {
        let node = self.nodes.get_mut(id.index())?.take()?;
        self.len -= 1;
        Some(node)
    }

    fn put(&mut self, id: FileId, node: ModuleNode) {
        if self.nodes.len() <= id.index() {
            self.nodes.resize_with(id.index() + 1, || None);
        }
        debug_assert!(self.nodes[id.index()].is_none());
        self.nodes[id.index()] = Some(node);
        self.len += 1;
    }

    /// The node `path` held when the running rebuild began.
    pub(crate) fn rebuild_prior(&self, path: &Utf8Path) -> Option<&ModuleNode> {
        let id = self.file_id(path)?;
        self.journal.as_ref()?.get(&id)?.as_deref()
    }

    /// Whether the node at `id` is the one it held when the running rebuild
    /// began, put back unchanged after it was removed.
    pub(crate) fn kept_since_rebuild(&self, id: FileId) -> bool {
        let prior = self
            .journal
            .as_ref()
            .and_then(|journal| journal.get(&id))
            .and_then(|prior| prior.as_deref());
        match (prior, self.node(id)) {
            (Some(prior), Some(current)) => Arc::ptr_eq(&prior.contents, &current.contents),
            _ => false,
        }
    }

    pub(crate) fn begin_rebuild(&mut self) {
        assert!(self.journal.is_none(), "nested graph rebuild");
        self.journal = Some(BTreeMap::new());
    }

    /// Modules mutated in the current rebuild with their first and current values.
    pub(crate) fn rebuild_changes(
        &self,
    ) -> impl Iterator<Item = (FileId, &Option<Box<ModuleNode>>, Option<&ModuleNode>)> {
        self.journal
            .iter()
            .flat_map(|journal| journal.iter())
            .map(|(&id, prior)| (id, prior, self.node(id)))
    }

    pub(crate) fn finish_rebuild(&mut self, rollback: bool) {
        let Some(journal) = self.journal.take() else {
            return;
        };
        let writes = std::mem::take(&mut self.changed_writes);
        if rollback {
            for (root, output) in writes {
                self.toggle_write(root, output);
            }
            for (id, prior) in journal {
                match prior {
                    Some(node) => {
                        self.insert(*node);
                    }
                    None => {
                        if let Some(node) = self.take(id) {
                            self.unindex_node(id, &node);
                        }
                    }
                }
            }
        } else if let Some(rebuilt) = &mut self.rebuilt {
            rebuilt.extend(journal.into_keys());
        }
    }

    /// The modules rebuilt since the last call and all that read them, whether
    /// they still exist or not. `None` when that is every module.
    pub(crate) fn take_changed_outputs(&mut self) -> Option<BTreeSet<FileId>> {
        let mut changed = self.rebuilt.replace(BTreeSet::new())?;
        let mut pending = changed.iter().copied().collect::<Vec<_>>();
        while let Some(id) = pending.pop() {
            let readers = self
                .importers_of(id)
                .chain(self.referencers_of(id))
                .chain(self.children_of(id));
            pending.extend(readers.filter(|&reader| changed.insert(reader)));
        }
        Some(changed)
    }

    /// Journal the first value of `id` in a retained rebuild. A path that was
    /// never interned has no prior value, and inserting it journals it then.
    fn record_at(&mut self, id: FileId) {
        if let Some(journal) = &mut self.journal {
            journal
                .entry(id)
                .or_insert_with(|| self.nodes.get(id.index()).cloned().flatten().map(Box::new));
        }
    }

    #[cfg(test)]
    fn reference_modules(&self, target: &Utf8Path) -> BTreeSet<PathKey> {
        self.paths
            .get(target.as_str())
            .into_iter()
            .flat_map(|target| sources_of(&self.reference_by_arg, target))
            .map(|source| self.paths.key(source))
            .collect()
    }

    /// Modules that import `path`.
    pub(crate) fn imported_by(&self, path: &Utf8Path) -> impl Iterator<Item = PathKey> + '_ {
        self.paths
            .get(path.as_str())
            .into_iter()
            .flat_map(|target| sources_of(&self.imported_by, target))
            .map(|source| self.paths.key(source))
    }

    /// Modules whose `generated_by` points at `generator`.
    pub(crate) fn generated_children(
        &self,
        generator: &Utf8Path,
    ) -> impl Iterator<Item = PathKey> + '_ {
        self.paths
            .get(generator.as_str())
            .into_iter()
            .flat_map(|generator| sources_of(&self.generated_children, generator))
            .map(|child| self.paths.key(child))
    }

    /// Insert or replace the module at its source path; returns its id.
    pub fn insert(&mut self, node: ModuleNode) -> FileId {
        let id = self.paths.intern(node.source_path.as_str());
        self.insert_at(id, node);
        id
    }

    /// [`Self::insert`] for a node whose source path has id `id`.
    pub(crate) fn insert_at(&mut self, id: FileId, node: ModuleNode) {
        debug_assert_eq!(
            self.paths.get(node.source_path.as_str()),
            Some(id),
            "{}",
            node.source_path
        );
        self.record_at(id);
        if let Some(old) = self.take(id) {
            self.unindex_node(id, &old);
        }
        self.index_node(id, &node);
        self.put(id, node);
    }

    pub fn remove(&mut self, path: &Utf8Path) -> Option<ModuleNode> {
        self.remove_at(self.id(path)?)
    }

    pub(crate) fn remove_at(&mut self, id: FileId) -> Option<ModuleNode> {
        self.node(id)?;
        self.record_at(id);
        let node = self.take(id)?;
        self.unindex_node(id, &node);
        self.vacated.push(id);
        Some(node)
    }

    pub fn get(&self, path: &Utf8Path) -> Option<&ModuleNode> {
        self.node(self.id(path)?)
    }

    pub fn get_mut(&mut self, path: &Utf8Path) -> Option<&mut ModuleNode> {
        let id = self.id(path)?;
        self.node_at_mut(id)
    }

    pub(crate) fn set_imports_at(&mut self, id: FileId, reads: &salp_pipeline::PreparedLoad) {
        let Some(node) = self.node_at_mut(id) else {
            return;
        };
        node.imports.clear();
        for path in reads.imports.keys().chain(&reads.absent) {
            node.imports.insert(PathKey::from(path), Import::Loader);
        }
        // Unchanged generated modules can keep their transformed contents.
        // They will skip the later pass over dirty modules.
        self.collect_dependencies_of(id);
    }

    /// Drop the reverse edges of `id` before its imports are recomputed. Returns
    /// their targets, which may now have no importer left.
    pub(crate) fn clear_import_refs_at(&mut self, id: FileId) -> Vec<FileId> {
        self.record_at(id);
        let cleared = self
            .imports
            .get_mut(id.index())
            .map(std::mem::take)
            .unwrap_or_default();
        for &target in &cleared {
            self.imported_by.remove(&(target, id));
        }
        self.vacated.extend_from_slice(&cleared);
        cleared
    }

    /// Resolve relative dependency args onto each module's `imports` set.
    pub(crate) fn collect_dependencies(&mut self) {
        let ids = self.live_ids().collect::<Vec<_>>();
        for id in ids {
            self.collect_dependencies_of(id);
        }
    }

    /// Recompute the imports of these modules only, so the others keep theirs
    /// in a rebuild. Ids without a module are skipped.
    pub(crate) fn collect_dependencies_at(&mut self, ids: impl IntoIterator<Item = FileId>) {
        for id in ids {
            if self.node(id).is_some() {
                self.collect_dependencies_of(id);
            }
        }
    }

    fn collect_dependencies_of(&mut self, id: FileId) {
        // A missing loader input still matters if it appears later. Resolve
        // transformer arguments again against the current set of modules.
        self.clear_import_refs_at(id);
        let mut imports = std::mem::take(&mut self.nodes[id.index()].as_mut().unwrap().imports);
        imports.retain(|_, kind| *kind == Import::Loader);
        let mut targets = imports
            .keys()
            .map(|import| self.paths.intern(import.as_str()))
            .collect::<Vec<_>>();
        for &target in &self.references[id.index()] {
            if self.node(target).is_some() {
                imports
                    .entry(self.paths.key(target))
                    .or_insert(Import::Transformer);
                targets.push(target);
            }
        }
        if let Some(node) = self.node_at_mut(id) {
            node.imports = imports;
        }
        self.index_imports(id, targets);
    }

    fn index_node(&mut self, id: FileId, node: &ModuleNode) {
        let path = &node.source_path;
        let mut references = Vec::new();
        let mut stage_args = Vec::with_capacity(node.transformers.len());
        for transformer in &node.transformers {
            let mut resolved_stage = Vec::with_capacity(transformer.arguments.len());
            for arg in &transformer.arguments {
                if let Some(resolved) = resolve_relative(path, arg) {
                    let target = self.paths.intern(resolved.as_str());
                    resolved_stage.push(target);
                    references.push(target);
                }
            }
            stage_args.push(resolved_stage);
        }
        references.sort_unstable();
        references.dedup();
        for &target in &references {
            self.reference_by_arg.insert((target, id));
        }
        if self.references.len() <= id.index() {
            self.references.resize_with(id.index() + 1, Vec::new);
        }
        self.references[id.index()] = references;
        if self.stage_args.len() <= id.index() {
            self.stage_args.resize_with(id.index() + 1, Vec::new);
        }
        self.stage_args[id.index()] = stage_args;
        let targets = node
            .imports()
            .map(|import| self.paths.intern(import.as_str()))
            .collect();
        self.index_imports(id, targets);
        for path in &node.omitted_dependencies {
            self.omitted_by
                .insert((self.paths.intern(path.as_str()), id));
        }
        if let Some(generator) = &node.generated_by {
            let generator = self.paths.intern(generator.as_str());
            self.generated_children.insert((generator, id));
        }
    }

    pub(crate) fn set_transform_omissions(
        &mut self,
        id: FileId,
        omit_file: bool,
        dependencies: BTreeSet<PathKey>,
    ) {
        let node = self.node_at_mut(id).expect("evaluated node exists");
        node.transform_omitted = omit_file;
        let previous = std::mem::take(&mut node.omitted_dependencies);
        for path in previous.difference(&dependencies) {
            if let Some(target) = self.paths.get(path.as_str()) {
                self.omitted_by.remove(&(target, id));
                self.vacated.push(target);
            }
        }
        for path in dependencies.difference(&previous) {
            self.omitted_by
                .insert((self.paths.intern(path.as_str()), id));
        }
        self.node_at_mut(id)
            .expect("evaluated node exists")
            .omitted_dependencies = dependencies;
    }

    pub(crate) fn is_omitted(&self, id: FileId) -> bool {
        self.node_at(id).is_some_and(|node| {
            node.source_omitted
                || node.transform_omitted
                || sources_of(&self.omitted_by, id).next().is_some()
        })
    }

    fn index_imports(&mut self, id: FileId, mut targets: Vec<FileId>) {
        targets.sort_unstable();
        targets.dedup();
        for &target in &targets {
            self.imported_by.insert((target, id));
        }
        if self.imports.len() <= id.index() {
            self.imports.resize_with(id.index() + 1, Vec::new);
        }
        self.imports[id.index()] = targets;
    }

    fn unindex_node(&mut self, id: FileId, node: &ModuleNode) {
        for target in std::mem::take(&mut self.references[id.index()]) {
            self.reference_by_arg.remove(&(target, id));
            self.vacated.push(target);
        }
        if let Some(stages) = self.stage_args.get_mut(id.index()) {
            stages.clear();
        }
        for target in std::mem::take(&mut self.imports[id.index()]) {
            self.imported_by.remove(&(target, id));
            self.vacated.push(target);
        }
        for path in &node.omitted_dependencies {
            if let Some(target) = self.paths.get(path.as_str()) {
                self.omitted_by.remove(&(target, id));
                self.vacated.push(target);
            }
        }
        if let Some(generator) = &node.generated_by {
            if let Some(generator) = self.paths.get(generator.as_str()) {
                self.generated_children.remove(&(generator, id));
                self.vacated.push(generator);
            }
        }
    }

    /// Whether anything in the graph still refers to `id`: its module, its
    /// own edges, or an edge or generated module pointing at it.
    fn referenced(&self, id: FileId) -> bool {
        self.node(id).is_some()
            || self
                .imports
                .get(id.index())
                .is_some_and(|ids| !ids.is_empty())
            || self
                .references
                .get(id.index())
                .is_some_and(|ids| !ids.is_empty())
            || sources_of(&self.imported_by, id).next().is_some()
            || sources_of(&self.reference_by_arg, id).next().is_some()
            || sources_of(&self.generated_children, id).next().is_some()
            || self.writers_of(id).next().is_some()
            || self.written_by(id).next().is_some()
            || sources_of(&self.omitted_by, id).next().is_some()
    }

    /// Release the paths of vacated ids that nothing refers to any more, and
    /// that `held` (other structures keyed by this graph's ids) does not
    /// claim, so later paths reuse them. Runs between rebuilds only; returns
    /// how many were released.
    pub(crate) fn reclaim(&mut self, held: impl Fn(FileId) -> bool) -> usize {
        if self.journal.is_some() {
            return 0;
        }
        let mut vacated = std::mem::take(&mut self.vacated);
        vacated.sort_unstable();
        vacated.dedup();
        vacated.retain(|&id| self.paths.is_live(id) && !self.referenced(id) && !held(id));
        self.paths.release(&vacated);
        vacated.len()
    }

    /// Paths interned now, released ones excluded.
    #[cfg(test)]
    pub(crate) fn interned_paths(&self) -> usize {
        self.paths.live()
    }

    /// Kahn topological levels over `source_path` keys.
    pub fn levels(&self) -> Result<Vec<Vec<Utf8PathBuf>>, CycleError> {
        Ok(self.paths_of_levels(self.levels_of(self.live_ids().collect())?))
    }

    /// Fail when the transformer arguments contain a cycle.
    pub(crate) fn check_acyclic(&self) -> Result<(), CycleError> {
        self.levels_of(self.live_ids().collect()).map(drop)
    }

    fn paths_of_levels(&self, levels: Vec<Vec<FileId>>) -> Vec<Vec<Utf8PathBuf>> {
        levels
            .into_iter()
            .map(|level| {
                level
                    .into_iter()
                    .map(|id| self.paths.path(id).to_owned())
                    .collect()
            })
            .collect()
    }

    /// Kahn levels of `active`, which must be sorted, deduplicated module ids.
    /// Only transformer arguments need an order. Loaders read the authored
    /// files, so two files can also read each other.
    /// Positions in it index the in-degree and edge arrays, so the work is
    /// proportional to the subgraph.
    pub(crate) fn levels_of(&self, active: Vec<FileId>) -> Result<Vec<Vec<FileId>>, CycleError> {
        let position = |id: FileId| active.binary_search(&id).ok();
        let mut in_degree = vec![0u32; active.len()];
        // (dependency, dependent) positions, grouped by dependency below.
        let mut edges = Vec::new();
        for (dependent, &id) in active.iter().enumerate() {
            for &argument in self.references_of(id) {
                let Some(dependency) = position(argument) else {
                    continue;
                };
                in_degree[dependent] += 1;
                edges.push((dependency as u32, dependent as u32));
            }
        }
        edges.sort_unstable();
        let mut first_edge = vec![0u32; active.len() + 1];
        for &(dependency, _) in &edges {
            first_edge[dependency as usize + 1] += 1;
        }
        for index in 0..active.len() {
            first_edge[index + 1] += first_edge[index];
        }

        let mut current = (0..active.len() as u32)
            .filter(|&index| in_degree[index as usize] == 0)
            .collect::<Vec<_>>();
        let mut levels = Vec::new();
        let mut processed = 0;
        while !current.is_empty() {
            processed += current.len();
            let mut next = Vec::new();
            for &index in &current {
                let range =
                    first_edge[index as usize] as usize..first_edge[index as usize + 1] as usize;
                for &(_, dependent) in &edges[range] {
                    let remaining = &mut in_degree[dependent as usize];
                    *remaining -= 1;
                    if *remaining == 0 {
                        next.push(dependent);
                    }
                }
            }
            levels.push(
                current
                    .iter()
                    .map(|&index| active[index as usize])
                    .collect(),
            );
            current = next;
        }

        if processed != active.len() {
            let cyclic = active
                .iter()
                .zip(&in_degree)
                .filter(|(_, degree)| **degree > 0)
                .map(|(&id, _)| self.paths.path(id).as_str())
                .collect::<Vec<_>>();
            return Err(CycleError(cyclic.join(", ")));
        }
        Ok(levels)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use std::sync::Arc;

    fn transform_transformer(args: &[&str]) -> AppliedTransformer {
        AppliedTransformer {
            name: "extend".into(),
            arguments: args.iter().map(|arg| (*arg).to_string()).collect(),
            argument_values: None,
            options: BTreeMap::new(),
        }
    }

    #[test]
    fn rebuild_journal_restores_repeated_edits_and_reverse_indexes() {
        let mut graph = ModuleGraph::default();
        for path in ["target.json", "unrelated.json"] {
            graph.insert(ModuleNode::new(
                path.into(),
                path.into(),
                "json".into(),
                ModuleContent::bytes(vec![1]),
                vec![],
                false,
            ));
        }
        let mut original = ModuleNode::new(
            "consumer.json".into(),
            "consumer.json".into(),
            "json".into(),
            ModuleContent::bytes(vec![2]),
            vec![transform_transformer(&["target.json"])],
            false,
        );
        original.generated_by = Some("generator.js".into());
        graph.insert(original);
        graph.collect_dependencies();
        graph.begin_rebuild();
        graph.clear_import_refs_at(graph.id(Utf8Path::new("consumer.json")).unwrap());
        graph
            .get_mut(Utf8Path::new("consumer.json"))
            .unwrap()
            .omitted = true;
        graph.remove(Utf8Path::new("consumer.json"));
        graph.insert(ModuleNode::new(
            "consumer.json".into(),
            "replacement.json".into(),
            "passthrough".into(),
            ModuleContent::bytes(vec![3]),
            vec![],
            true,
        ));
        graph.insert(ModuleNode::new(
            "new.json".into(),
            "new.json".into(),
            "json".into(),
            ModuleContent::bytes(vec![]),
            vec![],
            false,
        ));
        assert_eq!(graph.rebuild_changes().count(), 2);
        graph.finish_rebuild(true);
        let consumer = graph.get(Utf8Path::new("consumer.json")).unwrap();
        assert!(!consumer.omitted);
        assert_eq!(consumer.output_path, "consumer.json");
        assert!(graph.get(Utf8Path::new("new.json")).is_none());
        let expected = BTreeSet::from([PathKey::from("consumer.json")]);
        assert_eq!(
            graph
                .imported_by(Utf8Path::new("target.json"))
                .collect::<BTreeSet<_>>(),
            expected
        );
        assert_eq!(
            graph.reference_modules(Utf8Path::new("target.json")),
            expected.clone()
        );
        assert_eq!(
            graph
                .generated_children(Utf8Path::new("generator.js"))
                .collect::<BTreeSet<_>>(),
            expected
        );
        assert_eq!(graph.rebuild_changes().count(), 0);

        graph.begin_rebuild();
        graph
            .get_mut(Utf8Path::new("consumer.json"))
            .unwrap()
            .omitted = true;
        graph.finish_rebuild(false);
        graph.begin_rebuild();
        graph
            .get_mut(Utf8Path::new("consumer.json"))
            .unwrap()
            .omitted = false;
        graph.finish_rebuild(true);
        assert!(graph.get(Utf8Path::new("consumer.json")).unwrap().omitted);
    }

    #[test]
    fn resolve_relative_rejects_absolute_paths() {
        assert_eq!(
            resolve_relative(Utf8Path::new("BP/entities/a.json"), "/etc/passwd"),
            None
        );
        assert_eq!(
            resolve_relative(Utf8Path::new("BP/entities/a.json"), "C:/Windows/system32"),
            None
        );
    }

    #[test]
    fn resolve_relative_normalizes_parent_segments_within_project() {
        assert_eq!(
            resolve_relative(Utf8Path::new("BP/entities/a.json"), "./b.json"),
            Some(Utf8PathBuf::from("BP/entities/b.json"))
        );
        assert_eq!(
            resolve_relative(Utf8Path::new("BP/entities/a.json"), "../items/c.json"),
            Some(Utf8PathBuf::from("BP/items/c.json"))
        );
        // Excess `..` collapses to a project-relative path rather than an absolute escape.
        assert_eq!(
            resolve_relative(Utf8Path::new("BP/a.json"), "../../../../etc/passwd"),
            Some(Utf8PathBuf::from("etc/passwd"))
        );
    }

    #[test]
    fn insert_indexes_reference_owners() {
        let mut graph = ModuleGraph::default();
        graph.insert(ModuleNode::new(
            "target.json".into(),
            "target.json".into(),
            "json".into(),
            ModuleContent::json(Value::Null),
            vec![],
            false,
        ));
        let mut consumer = ModuleNode::new(
            "consumer.json".into(),
            "consumer.json".into(),
            "json".into(),
            ModuleContent::json(Value::Null),
            vec![transform_transformer(&["./target.json"])],
            false,
        );
        consumer
            .imports
            .insert("target.json".into(), Import::Loader);
        graph.insert(consumer);

        assert_eq!(
            graph.reference_modules(Utf8Path::new("target.json")),
            BTreeSet::from([PathKey::from("consumer.json")])
                .into_iter()
                .collect::<BTreeSet<_>>()
        );
        assert_eq!(
            graph
                .imported_by(Utf8Path::new("target.json"))
                .collect::<BTreeSet<_>>(),
            BTreeSet::from([PathKey::from("consumer.json")])
                .into_iter()
                .collect::<BTreeSet<_>>()
        );
    }

    #[test]
    fn remove_clears_indexes() {
        let mut graph = ModuleGraph::default();
        graph.insert(ModuleNode::new(
            "target.json".into(),
            "target.json".into(),
            "json".into(),
            ModuleContent::json(Value::Null),
            vec![],
            false,
        ));
        graph.insert(ModuleNode::new(
            "consumer.json".into(),
            "consumer.json".into(),
            "json".into(),
            ModuleContent::json(Value::Null),
            vec![transform_transformer(&["./target.json"])],
            false,
        ));

        graph.remove(Utf8Path::new("consumer.json"));
        assert!(graph
            .reference_modules(Utf8Path::new("target.json"))
            .is_empty());
    }

    #[test]
    fn replacing_a_node_tracks_transformer_changes() {
        let mut graph = ModuleGraph::default();
        graph.insert(ModuleNode::new(
            "target.json".into(),
            "target.json".into(),
            "json".into(),
            ModuleContent::json(Value::Null),
            vec![],
            false,
        ));
        graph.insert(ModuleNode::new(
            "consumer.json".into(),
            "consumer.json".into(),
            "json".into(),
            ModuleContent::json(Value::Null),
            vec![transform_transformer(&["other.json"])],
            false,
        ));
        assert!(graph
            .reference_modules(Utf8Path::new("target.json"))
            .is_empty());

        let mut consumer = graph.get(Utf8Path::new("consumer.json")).unwrap().clone();
        consumer.transformers = vec![transform_transformer(&["./target.json"])];
        graph.insert(consumer);
        assert_eq!(
            graph.reference_modules(Utf8Path::new("target.json")),
            BTreeSet::from([PathKey::from("consumer.json")])
                .into_iter()
                .collect::<BTreeSet<_>>()
        );
    }

    #[test]
    fn collect_dependencies_for_updates_import_index() {
        let mut graph = ModuleGraph::default();
        graph.insert(ModuleNode::new(
            "base.json".into(),
            "base.json".into(),
            "json".into(),
            ModuleContent::json(Value::Null),
            vec![],
            false,
        ));
        graph.insert(ModuleNode::new(
            "leaf.json".into(),
            "leaf.json".into(),
            "json".into(),
            ModuleContent::json(Value::Null),
            vec![transform_transformer(&["./base.json"])],
            false,
        ));

        let leaf = graph.id(Utf8Path::new("leaf.json")).unwrap();
        graph.collect_dependencies_at([leaf]);
        assert_eq!(
            graph
                .imported_by(Utf8Path::new("base.json"))
                .collect::<BTreeSet<_>>(),
            BTreeSet::from([PathKey::from("leaf.json")])
                .into_iter()
                .collect::<BTreeSet<_>>()
        );
        assert_eq!(graph.imported_by(Utf8Path::new("base.json")).count(), 1);
        // A generator kept the transformed node but its loader now reads
        // different files. The unchanged transformer still needs its base.
        graph.begin_rebuild();
        let same = graph.remove_at(leaf).unwrap();
        graph.insert_at(leaf, same);
        graph.set_imports_at(
            leaf,
            &salp_pipeline::PreparedLoad {
                absent: BTreeSet::from(["optional.json".into()]),
                ..Default::default()
            },
        );
        assert_eq!(graph.imported_by("optional.json".into()).count(), 1);
        assert_eq!(graph.imported_by("base.json".into()).count(), 1);
        graph.set_imports_at(leaf, &salp_pipeline::PreparedLoad::default());
        assert_eq!(graph.imported_by("optional.json".into()).count(), 0);
        graph.finish_rebuild(false);
        let cleared = graph.clear_import_refs_at(leaf);
        assert_eq!(cleared, [graph.id(Utf8Path::new("base.json")).unwrap()]);
        assert!(graph
            .imported_by(Utf8Path::new("base.json"))
            .next()
            .is_none());
    }

    #[test]
    fn generated_children_index_tracks_insert_and_remove() {
        let mut graph = ModuleGraph::default();
        graph.insert(ModuleNode::new(
            "gen.js".into(),
            "gen.js".into(),
            "generator".into(),
            ModuleContent::javascript(""),
            vec![],
            false,
        ));
        let mut child = ModuleNode::new(
            "virtual.json".into(),
            "virtual.json".into(),
            "json".into(),
            ModuleContent::json(Value::Null),
            vec![],
            false,
        );
        child.generated_by = Some("gen.js".into());
        graph.insert(child);
        assert_eq!(
            graph
                .generated_children(Utf8Path::new("gen.js"))
                .collect::<BTreeSet<_>>(),
            BTreeSet::from([PathKey::from("virtual.json")])
                .into_iter()
                .collect::<BTreeSet<_>>()
        );

        graph.remove(Utf8Path::new("virtual.json"));
        assert!(graph
            .generated_children(Utf8Path::new("gen.js"))
            .next()
            .is_none());
    }

    #[test]
    fn levels_order_dependencies_first() {
        let mut g = ModuleGraph::default();
        g.insert(ModuleNode::new(
            "a.json".into(),
            "a.json".into(),
            "json".into(),
            ModuleContent::json(Value::Null),
            vec![],
            false,
        ));
        g.insert(ModuleNode::new(
            "b.json".into(),
            "b.json".into(),
            "json".into(),
            ModuleContent::json(Value::Null),
            vec![transform_transformer(&["./a.json"])],
            false,
        ));
        let levels = g.levels().unwrap();
        assert_eq!(levels[0], vec![Utf8PathBuf::from("a.json")]);
        assert_eq!(levels[1], vec![Utf8PathBuf::from("b.json")]);
    }

    #[test]
    fn levels_of_iterates_active_modules_only() {
        let mut g = ModuleGraph::default();
        for (path, transformers) in [
            ("base.json", vec![]),
            ("leaf.json", vec![transform_transformer(&["./base.json"])]),
            ("other.json", vec![]),
        ] {
            g.insert(ModuleNode::new(
                path.into(),
                path.into(),
                "json".into(),
                ModuleContent::json(Value::Null),
                transformers,
                false,
            ));
        }
        // A huge unrelated component must not appear when scheduling a leaf.
        for i in 0..64 {
            let path = format!("unrelated/{i}.json");
            g.insert(ModuleNode::new(
                path.clone().into(),
                path.into(),
                "json".into(),
                ModuleContent::json(Value::Null),
                vec![],
                false,
            ));
        }
        let mut active = vec![
            g.id(Utf8Path::new("leaf.json")).unwrap(),
            g.id(Utf8Path::new("base.json")).unwrap(),
        ];
        active.sort_unstable();
        let levels = g.paths_of_levels(g.levels_of(active).unwrap());
        let scheduled = levels.iter().flatten().cloned().collect::<BTreeSet<_>>();
        assert_eq!(
            scheduled,
            BTreeSet::from([
                Utf8PathBuf::from("base.json"),
                Utf8PathBuf::from("leaf.json")
            ])
        );
        assert_eq!(levels.len(), 2);
    }

    #[test]
    fn levels_report_cycles_without_recursing_forever() {
        let node = |path: &str, transformers| {
            ModuleNode::new(
                path.into(),
                path.into(),
                "json".into(),
                ModuleContent::json(Value::Null),
                transformers,
                false,
            )
        };
        let mut graph = ModuleGraph::default();
        for (path, other) in [("a.json", "./b.json"), ("b.json", "./a.json")] {
            graph.insert(node(path, vec![transform_transformer(&[other])]));
        }
        assert!(matches!(graph.levels(), Err(CycleError(message)) if message.contains("a.json")));

        // Loaders read authored files, so they may read each other's.
        let mut graph = ModuleGraph::default();
        for (path, other) in [("a.json", "b.json"), ("b.json", "a.json")] {
            let mut node = node(path, vec![]);
            node.imports.insert(other.into(), Import::Loader);
            graph.insert(node);
        }
        assert_eq!(graph.levels().unwrap().len(), 1);
    }

    #[test]
    fn script_dependencies_share_text_and_still_replace_invalid_utf8() {
        let source = salp_fs::SharedSource::from("export default 1");
        let node = ModuleNode::script_dependency("lib.ts".into(), source.clone());
        assert!(node.dependency_only && node.omitted);
        assert!(std::ptr::eq(
            node.source_content.as_javascript_str().unwrap(),
            source.text().unwrap()
        ));
        assert!(node.content.shares_content_with(&node.source_content));

        let invalid = salp_fs::SharedSource::from(vec![b'a', 255]);
        let node = ModuleNode::script_dependency("bad.ts".into(), invalid);
        assert_eq!(node.content.as_javascript_str(), Some("a\u{fffd}"));
    }

    #[test]
    fn shared_text_detaches_only_when_mutated() {
        let original = ModuleContent::lang("before");
        let mut transformed = original.clone();
        let ModuleContent::Lang(original_text) = &original else {
            unreachable!();
        };
        let ModuleContent::Lang(transformed_text) = &transformed else {
            unreachable!();
        };
        assert!(Arc::ptr_eq(original_text, transformed_text));

        transformed
            .make_lang_mut()
            .expect("language content")
            .push_str(" after");
        assert_eq!(original.to_json(), None);
        assert_eq!(**original_text, *"before");
        assert_eq!(
            *transformed.make_lang_mut().expect("language content"),
            *"before after"
        );
        let ModuleContent::Lang(transformed_text) = transformed else {
            unreachable!();
        };
        assert!(!Arc::ptr_eq(original_text, &transformed_text));
    }

    #[test]
    fn module_node_clones_share_content_columns_until_mutated() {
        let mut node = ModuleNode::new(
            "a.json".into(),
            "a.json".into(),
            "json".into(),
            ModuleContent::json(Value::Null),
            vec![],
            false,
        );
        let snapshot = node.clone();
        assert!(ModuleNode::contents_ptr_eq(&node, &snapshot));

        // Edge/flag edits must not detach shared content columns.
        node.imports.insert("b.json".into(), Import::Loader);
        node.omitted = true;
        assert!(ModuleNode::contents_ptr_eq(&node, &snapshot));
        assert!(snapshot.imports.is_empty());
        assert!(!snapshot.omitted);

        // Nor does resetting content no transform replaced.
        node.reset_content_from_source();
        assert!(ModuleNode::contents_ptr_eq(&node, &snapshot));

        node.content = ModuleContent::json(serde_json::json!(1));
        assert!(!ModuleNode::contents_ptr_eq(&node, &snapshot));
        assert_eq!(snapshot.content.to_json(), Some(Value::Null));
        node.reset_content_from_source();
        assert_eq!(node.content.to_json(), Some(Value::Null));
    }

    #[test]
    fn journal_rollback_restores_prior_shared_contents() {
        let mut graph = ModuleGraph::default();
        graph.insert(ModuleNode::new(
            "a.json".into(),
            "a.json".into(),
            "json".into(),
            ModuleContent::json(serde_json::json!({"v": 1})),
            vec![],
            false,
        ));
        graph.begin_rebuild();
        {
            let node = graph.get_mut(Utf8Path::new("a.json")).unwrap();
            node.content = ModuleContent::json(serde_json::json!({"v": 2}));
            node.imports.insert("b.json".into(), Import::Loader);
        }
        assert_eq!(
            graph
                .get(Utf8Path::new("a.json"))
                .unwrap()
                .content
                .to_json(),
            Some(serde_json::json!({"v": 2}))
        );
        graph.finish_rebuild(true);
        let restored = graph.get(Utf8Path::new("a.json")).unwrap();
        assert_eq!(
            restored.content.to_json(),
            Some(serde_json::json!({"v": 1}))
        );
        assert!(restored.imports.is_empty());
    }

    #[test]
    fn reclaim_releases_paths_nothing_refers_to() {
        let module = |path: &str, imports: &[&str]| {
            let mut node = ModuleNode::new(
                path.into(),
                path.into(),
                "json".into(),
                ModuleContent::json(Value::Null),
                vec![],
                false,
            );
            node.imports = imports
                .iter()
                .map(|import| (PathKey::from(*import), Import::Loader))
                .collect();
            node
        };
        let mut graph = ModuleGraph::default();
        graph.insert(module("a.json", &["missing.json", "b.json"]));
        let b = graph.insert(module("b.json", &[]));
        graph.insert(module("c.json", &["missing.json"]));
        assert_eq!(graph.interned_paths(), 4);

        // `a` goes; `b` is still a module and `missing` still imported by `c`.
        graph.remove(Utf8Path::new("a.json"));
        assert_eq!(graph.reclaim(|_| false), 1);
        assert_eq!(graph.interned_paths(), 3);
        assert_eq!(graph.file_id(Utf8Path::new("a.json")), None);

        // Once `c` goes, nothing refers to `missing` either; a held id stays.
        graph.remove(Utf8Path::new("c.json"));
        graph.remove(Utf8Path::new("b.json"));
        assert_eq!(graph.reclaim(|id| id == b), 2);
        assert_eq!(graph.interned_paths(), 1);

        // Later paths take released ids instead of new ones.
        let d = graph.insert(module("d.json", &[]));
        assert!(d.index() < 4, "{d:?} is a released id");
        assert_ne!(d, b);
        assert_eq!(
            graph.get(Utf8Path::new("d.json")).unwrap().source_path,
            "d.json"
        );

        // Nothing is released while a rebuild may still roll back.
        graph.begin_rebuild();
        graph.remove(Utf8Path::new("d.json"));
        assert_eq!(graph.reclaim(|_| false), 0);
        graph.finish_rebuild(true);
        assert!(graph.contains(Utf8Path::new("d.json")));
    }
}
