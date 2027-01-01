//! How [`Facts`] take over changes of files.
//!
//! [`Facts::apply`] goes through the tables in the order in which they read
//! each other. For each it finds what changes, drops the facts that makes
//! stale, changes the table, and carries over what is still right.

use super::{runtime_script, Facts, Pack, SchemaContexts, Words};
use crate::derived::Effect;
use crate::file_facts;
use crate::index_facts::{
    custom_components, indexing_catalog, inventory_need, is_lang_path, is_language_catalog_path,
};
use crate::index_queries::SourceFile;
use crate::lightning_cache::{
    path_has_file_extension, InventoryNeed, IMAGE_SUFFIXES, TEXTURE_SET_SUFFIX,
};
use crate::lightning_entry::import_probe;
use crate::pack_spider::{is_resolution_catalog_type, SharedLightningEntry};
use crate::project_index::ends_with_ignore_ascii_case;
use crate::reads::Effects;
use crate::translation_uses::ContentKind;
use crate::{LightningFileEntry, PackRoots, WorldBlockSources};
use salp_bedrock_catalog::{FileClassification, TRANSFORMED_KEY};
use std::borrow::Cow;
use std::cell::OnceCell;
use std::collections::BTreeSet;
use std::sync::Arc;

/// A file that was added, removed or edited.
pub(crate) struct Change {
    pub path: String,
    /// What was at the path before.
    pub before: Option<SourceFile>,
}

/// The rows that changes replace, and for whom that matters.
#[derive(Default)]
struct Found<'c> {
    rows: Vec<(Cow<'c, str>, Option<SharedLightningEntry>)>,
    stale: Effects,
    reads: RowReaders,
}

/// What `Facts` keeps of rows and must bring up to date.
#[derive(Default)]
struct RowReaders {
    textures: bool,
    components: bool,
    /// Files name something else now, not only somewhere else.
    schemas: bool,
}

impl Found<'_> {
    fn compare(&mut self, old: Option<&LightningFileEntry>, next: Option<&LightningFileEntry>) {
        let either = |reads: fn(&str) -> bool| {
            let mut entries = old.into_iter().chain(next);
            entries.any(|entry| reads(&entry.file_type))
        };
        self.stale |= Effect::Rows.bit();
        if marks_differ(old, next) || identifiers_differ(old, next) {
            self.stale |= Effect::Content.bit();
        }
        self.reads.textures |= either(is_resolution_catalog_type);
        self.reads.components |= either(|kind| kind == "script");
        self.reads.schemas |= !same_names(old, next);
    }
}

impl Facts {
    /// Take over `changes`. Whatever holds a table is dropped before the table
    /// changes, so that it is copied only if a snapshot holds it.
    pub fn apply(&mut self, pack: &Pack<'_>, changes: &[Change]) {
        let relisted = self.change_paths(pack, changes);
        self.change_languages(pack, changes);
        self.change_words(pack, changes);

        let mut found = self.read_changed(pack, changes, relisted.is_empty());
        if !relisted.is_empty() {
            self.read_dependents(pack, changes, &relisted, &mut found);
        }
        self.derived.forget(found.stale);
        if !found.rows.is_empty() {
            Arc::make_mut(&mut self.store).set_all(found.rows);
        }
        self.follow_rows(pack, &relisted, found.reads);
    }

    /// Returns the paths that were added or removed.
    fn change_paths<'c>(&mut self, pack: &Pack<'_>, changes: &'c [Change]) -> Vec<&'c str> {
        let exists = |change: &Change| pack.file(&change.path).is_some();
        let relisted: Vec<_> = changes
            .iter()
            .filter(|change| change.before.is_some() != exists(change))
            .collect();
        if !relisted.is_empty() {
            self.derived.forget(Effect::Files.bit());
            let paths = Arc::make_mut(&mut self.paths);
            for change in &relisted {
                let script = usize::from(runtime_script(&change.path, pack.roots));
                if change.before.is_some() {
                    paths.remove(&change.path);
                    *self.scripts -= script;
                } else {
                    paths.insert(change.path.clone());
                    *self.scripts += script;
                }
            }
        }
        relisted.iter().map(|change| &*change.path).collect()
    }

    fn change_languages(&mut self, pack: &Pack<'_>, changes: &[Change]) {
        let mut lang = false;
        for change in changes {
            let path = change.path.as_str();
            if is_lang_path(path) || is_language_catalog_path(path) {
                self.derived.forget(Effect::Languages.bit());
                self.set_language(pack.db, path, pack.file(path));
                lang |= is_lang_path(path);
            }
        }
        if lang {
            self.collect_translations();
            let namespace = pack.settings().namespace.as_deref();
            if self.authored_keys(namespace).next().is_none() {
                self.words.take();
            }
        }
    }

    fn change_words(&mut self, pack: &Pack<'_>, changes: &[Change]) {
        let changed = |words: Option<&mut Words>| words.is_some_and(|w| w.change(pack, changes));
        if changed(self.words.get_mut()) {
            // Text can mention a translation without emitting a lightning row.
            self.derived.forget(Effect::Words.bit());
            if let Some(index) = self.derived.index.take() {
                self.derived.reworded_index = Some(index);
            }
        }
        if changed(self.mentions.get_mut()) {
            self.derived.forget(Effect::Mentions.bit());
        }
    }

    /// Read the changed files. With the same files as before, the one edited
    /// last starts from its previous document.
    fn read_changed<'c>(
        &mut self,
        pack: &Pack<'_>,
        changes: &'c [Change],
        same_files: bool,
    ) -> Found<'c> {
        let mut found = Found::default();
        let last = self.edited.take().filter(|_| same_files);
        for change in changes {
            let path = change.path.as_str();
            let held = self.store.shared(path);
            let document = OnceCell::new();
            let from = last
                .as_ref()
                .filter(|(last, _)| last == path)
                .and_then(|(_, document)| Some((held?, &**document)));
            let mut next = pack.file(path).and_then(|file| {
                file_facts::extract_edit(pack.db, file, pack.roots, &self.paths, from, &document)
            });
            let same = held
                .zip(next.as_ref())
                .is_some_and(|(held, next)| std::ptr::eq(held.value(), next.value()));
            if let Some(entry) = next.as_mut().filter(|_| !same) {
                self.resolve(entry, pack.roots);
            }
            if let ([_], Some(document)) = (changes, document.into_inner()) {
                self.edited = Some((path.to_owned(), document));
            }
            let old = held.map(SharedLightningEntry::value);
            if feeds_jigsaw(path, pack.roots) {
                found.stale |= Effect::Jigsaw.bit();
            }
            let mut either = old.into_iter().chain(next.as_deref());
            if either.any(|entry| WorldBlockSources::reads_file_type(&entry.file_type)) {
                found.stale |= Effect::Blocks.bit();
            }
            if !same && old != next.as_deref() {
                found.compare(old, next.as_deref());
                found.rows.push((Cow::Borrowed(path), next));
            }
        }
        found
    }

    /// Read again the other files whose rows name `relisted` files. Only kinds
    /// whose rules consult the file list can gain or lose rows.
    fn read_dependents(
        &self,
        pack: &Pack<'_>,
        changes: &[Change],
        relisted: &[&str],
        found: &mut Found<'_>,
    ) {
        let changed: BTreeSet<&str> = changes.iter().map(|c| c.path.as_str()).collect();
        let probes = OnceCell::new();
        for kind in self.store.kinds() {
            let need = inventory_need(Some(kind));
            if !relisted.iter().any(|path| need.reads(path)) {
                continue;
            }
            let imports = (need == InventoryNeed::Imports).then(|| {
                probes.get_or_init(|| {
                    let mut paths: Vec<_> =
                        relisted.iter().map(|path| import_probe(path)).collect();
                    paths.sort_unstable();
                    paths
                })
            });
            for (path, old) in self.store.entries_of_type(kind) {
                let affected = imports.is_none_or(|paths| {
                    old.import_probes()
                        .iter()
                        .any(|p| paths.binary_search(p).is_ok())
                });
                if !affected || changed.contains(path) {
                    continue;
                }
                let read = |file| file_facts::extract(pack.db, file, pack.roots, &self.paths);
                let Some(mut entry) = pack.file(path).and_then(read) else {
                    continue;
                };
                self.resolve(&mut entry, pack.roots);
                if entry.value() != old {
                    found.compare(Some(old), Some(&entry));
                    found.rows.push((Cow::Owned(path.to_owned()), Some(entry)));
                }
            }
        }
    }

    /// Bring what is made of the rows up to date: the tables beside them, and
    /// the schema contexts, whose answers mostly still hold.
    fn follow_rows(&mut self, pack: &Pack<'_>, relisted: &[&str], reads: RowReaders) {
        if reads.textures {
            self.catalogs = Arc::new(self.store.texture_catalogs());
        }
        if reads.textures
            || relisted
                .iter()
                .any(|path| affects_textures(path, &self.paths))
        {
            let store = Arc::make_mut(&mut self.store);
            store.refresh_textures(&self.catalogs, pack.roots, &self.paths);
        }
        if reads.components {
            let components = custom_components(&self.store);
            if **self.components != components {
                *self.components = Arc::new(components);
            }
        }
        if reads.schemas || reads.textures {
            let store = Arc::clone(&self.store);
            let components = Arc::clone(&self.components);
            self.derived.schema_contexts.update(|last| {
                let last = &last.project.context;
                SchemaContexts::new(last.with_references(Some(store), components))
            });
        }
    }
}

/// Whether adding or removing `path` can change a texture lookup: as an
/// image, as a sidecar, or as the exact file a reference names. A reference
/// with another extension resolves to itself either way, unless an image
/// is named after it (`a.json.png`).
fn affects_textures(path: &str, known: &BTreeSet<String>) -> bool {
    !path_has_file_extension(path)
        || ends_with_ignore_ascii_case(path, TEXTURE_SET_SUFFIX)
        || IMAGE_SUFFIXES.iter().any(|suffix| {
            ends_with_ignore_ascii_case(path, suffix) || known.contains(&format!("{path}{suffix}"))
        })
}

/// Whether schemas can read nothing else from `next`. Positions are not names.
fn same_names(old: Option<&LightningFileEntry>, next: Option<&LightningFileEntry>) -> bool {
    match (old, next) {
        (Some(old), Some(next)) => old.same_references(next),
        (old, next) => old.is_none() && next.is_none(),
    }
}

/// Whether a build may change another kind of file now.
fn marks_differ(old: Option<&LightningFileEntry>, next: Option<&LightningFileEntry>) -> bool {
    let [old, next] = [old, next]
        .map(|entry| entry.map(|entry| (&entry.file_type, entry.data(TRANSFORMED_KEY).is_some())));
    old != next
}

/// Whether translation keys are looked up in something else in `next`.
fn identifiers_differ(old: Option<&LightningFileEntry>, next: Option<&LightningFileEntry>) -> bool {
    let content = |entry: &&LightningFileEntry| {
        [ContentKind::Entity, ContentKind::Item, ContentKind::Block]
            .iter()
            .any(|kind| kind.file_types().contains(&&*entry.file_type))
    };
    let [old, next] = [old, next].map(|entry| entry.filter(content));
    let names = |entry: Option<&LightningFileEntry>| {
        let entry = entry?;
        let names = entry.data("identifier");
        Some((
            entry.file_type.clone(),
            names.map(|names| names.iter().map(str::to_owned).collect::<Vec<_>>()),
        ))
    };
    names(old) != names(next)
}

/// Whether the file at `path` can be one that jigsaw structures are made of.
fn feeds_jigsaw(path: &str, roots: &PackRoots) -> bool {
    indexing_catalog().is_some_and(|catalog| match catalog.classify_pack_path(path, roots) {
        FileClassification::Definition(kind) => crate::jigsaw::reads_file_type(kind),
        // Its content decides, so either side of an edit may have been one.
        FileClassification::JsonContent { .. } => true,
        FileClassification::Unknown => false,
    })
}
