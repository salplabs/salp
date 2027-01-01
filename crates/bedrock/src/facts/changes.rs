//! How [`Facts`] take over changes of files.
//!
//! [`Facts::apply`] goes through the tables in the order in which they read
//! each other. For each it finds what changes, lets [`Derived::forget`] drop
//! the results made from that, and changes the table.
//!
//! [`Derived::forget`]: crate::derived::Derived::forget

use super::inputs::{file_effects, row_effects};
use super::{runtime_script, Effect, Effects, Facts, Pack, Words};
use crate::file_facts;
use crate::index_facts::{
    custom_components, inventory_need, is_lang_path, is_language_catalog_path,
};
use crate::index_queries::SourceFile;
use crate::lightning_cache::{
    path_has_file_extension, InventoryNeed, IMAGE_SUFFIXES, TEXTURE_SET_SUFFIX,
};
use crate::lightning_entry::import_probe;
use crate::pack_spider::{is_resolution_catalog_type, SharedLightningEntry};
use crate::project_index::ends_with_ignore_ascii_case;
use crate::LightningFileEntry;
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

/// The rows that changes replace, and what that changes.
#[derive(Default)]
struct Found<'c> {
    rows: Vec<(Cow<'c, str>, Option<SharedLightningEntry>)>,
    effects: Effects,
    /// Whether the texture catalogs and the custom components, which `Facts`
    /// keeps of the rows, must be read again.
    textures: bool,
    components: bool,
}

impl<'c> Found<'c> {
    fn replace(
        &mut self,
        path: Cow<'c, str>,
        old: Option<&LightningFileEntry>,
        next: Option<SharedLightningEntry>,
    ) {
        let entries = || old.into_iter().chain(next.as_deref());
        self.effects |= row_effects(old, next.as_deref());
        self.textures |= entries().any(|entry| is_resolution_catalog_type(&entry.file_type));
        self.components |= entries().any(|entry| &*entry.file_type == "script");
        self.rows.push((path, next));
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
        self.derived.forget(found.effects);
        if !found.rows.is_empty() {
            Arc::make_mut(&mut self.store).set_all(found.rows);
        }
        self.follow_rows(pack, &relisted, found.textures, found.components);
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
                    self.scripts -= script;
                } else {
                    paths.insert(change.path.clone());
                    self.scripts += script;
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
            let namespace = pack.settings.namespace.as_deref();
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
            found.effects |= file_effects(path, pack.roots, old, next.as_deref());
            if !same && old != next.as_deref() {
                found.replace(Cow::Borrowed(path), old, next);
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
                    found.replace(Cow::Owned(path.to_owned()), Some(old), Some(entry));
                }
            }
        }
    }

    /// Bring the tables that are made of the rows up to date.
    fn follow_rows(
        &mut self,
        pack: &Pack<'_>,
        relisted: &[&str],
        textures: bool,
        components: bool,
    ) {
        if textures {
            self.catalogs = Arc::new(self.store.texture_catalogs());
        }
        if textures
            || relisted
                .iter()
                .any(|path| affects_textures(path, &self.paths))
        {
            let store = Arc::make_mut(&mut self.store);
            store.refresh_textures(&self.catalogs, pack.roots, &self.paths);
        }
        if components {
            let components = custom_components(&self.store);
            if *self.components != components {
                self.components = Arc::new(components);
            }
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
