//! Standalone pack facts. Paths and declaration rows have independent
//! lifetimes: a new file can satisfy an existing reference, whereas an edit
//! only changes the rows of that file (or the atlas records it defines).
use super::*;
use crate::index_facts::{
    add_components, component_groups, event_names, indexes_json, inventory_need, is_lang_path,
    is_language_catalog_path, is_pack_script_path, EVENT_USE_KEYS,
};
use crate::lightning_cache::{path_has_file_extension, IMAGE_SUFFIXES, TEXTURE_SET_SUFFIX};
use crate::pack_spider::{
    is_resolution_catalog_type, resolves_textures, SharedLightningEntry, TextureCatalogs,
};
use crate::project_index::{
    ends_with_ignore_ascii_case, file_contribution, lightning_entry_for_file,
    BedrockLanguageInputs, BedrockProjectIndexParts, ProjectTranslations,
};
use crate::translation_uses::{AuthoredKey, ContentIdentifiers, ContentKind, KeyUses};
use crate::{BedrockSchemaContext, LightningFileEntry, LightningStore, SortedNames};
use salp_bedrock_catalog::TRANSFORMED_KEY;
use std::collections::BTreeSet;

#[derive(Default)]
pub(super) struct Facts {
    pub paths: Arc<BTreeSet<String>>,
    pub store: Arc<LightningStore>,
    catalogs: TextureCatalogs,
    languages: Arc<BedrockLanguageInputs>,
    pub translations: Arc<ProjectTranslations>,
    scripts: usize,
    // Only projects with authored translation keys need this relationship.
    pub words: OnceLock<crate::name_words::WordCounts>,
    // These are also the immutable snapshot's tables. Only keys their
    // respective folds read can make them change.
    events: Arc<SortedNames>,
    groups: Arc<SortedNames>,
    components: Arc<BTreeMap<String, BTreeSet<String>>>,
    marked: Vec<(String, String)>,
    pub index: OnceLock<BedrockProjectIndex>,
    pub layer: OnceLock<crate::PackLayer>,
}

impl Source {
    fn extract(
        &self,
        path: &str,
        roots: &PackRoots,
        paths: &BTreeSet<String>,
        languages: &BedrockLanguageInputs,
    ) -> Option<SharedLightningEntry> {
        if self.text.is_empty() {
            return None;
        }
        let kind = self.kind(path, roots)?;
        let parsed = indexes_json(path, &self.text)
            .then(|| self.json())
            .filter(|doc| doc.is_tolerant());
        lightning_entry_for_file(
            path,
            &self.text,
            indexing_catalog()?,
            kind,
            roots,
            paths,
            parsed.and_then(|doc| doc.root()),
            languages.documents.get(path).map(Arc::as_ref),
            &|node, text| {
                Arc::new(if node.is_none() {
                    salp_language_analysis::CommandDocument::parse(self.text.clone())
                } else {
                    salp_language_analysis::CommandDocument::new(
                        salp_language_analysis::embedded_command_source(text).0,
                    )
                })
            },
            None,
        )
        .map(SharedLightningEntry::new)
    }
}

fn runtime_script(path: &str, roots: &PackRoots) -> bool {
    crate::is_runtime_script(path) && is_pack_script_path(&roots.classification_path(path))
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

/// Whether the project-wide folds read something else from `next`. They keep
/// names, not positions, so typing above a call changes none of them.
fn uses_differ(old: Option<&LightningFileEntry>, next: Option<&LightningFileEntry>) -> bool {
    let moved = old.map(|entry| &entry.file_type) != next.map(|entry| &entry.file_type);
    let differs = |key: &&str| {
        let [old, next] = [old, next].map(|entry| entry.and_then(|entry| entry.data(key)));
        (moved && old.or(next).is_some())
            || !old.into_iter().flatten().eq(next.into_iter().flatten())
            || old.is_some() != next.is_some()
    };
    // Component groups also read which entity a row's pointer belongs to.
    [old, next]
        .into_iter()
        .flatten()
        .any(|entry| entry.data("transformationGroup").is_some())
        || EVENT_USE_KEYS
            .iter()
            .chain(&[
                TRANSFORMED_KEY,
                "blockCustomComponent",
                "itemCustomComponent",
            ])
            .any(differs)
}

impl Facts {
    pub fn build(session: &ProjectIndexSession) -> Self {
        let mut facts = Self {
            paths: Arc::new(session.files.keys().cloned().collect()),
            ..Default::default()
        };
        let mut store = LightningStore::default();
        for (path, file) in &session.files {
            facts.scripts += usize::from(runtime_script(path, &session.roots));
            facts.set_language(path, Some(file));
            if let Some(entry) = file.extract(path, &session.roots, &facts.paths, &facts.languages)
            {
                store.insert_shared(path.clone(), entry);
            }
        }
        facts.collect_translations();
        facts.catalogs = store.texture_catalogs();
        store.refresh_textures(&facts.catalogs, &session.roots, &facts.paths);
        facts.store = Arc::new(store);
        facts.collect_uses();
        facts
    }

    /// Give a freshly extracted entry the textures its catalogs name.
    fn resolve(&self, entry: &mut SharedLightningEntry, roots: &PackRoots) {
        if resolves_textures(&entry.file_type) {
            *entry = self.catalogs.resolve(entry, roots, &self.paths);
        }
    }

    fn authored_keys<'a>(
        &'a self,
        namespace: Option<&'a str>,
    ) -> impl Iterator<Item = (&'a str, AuthoredKey<'a>)> {
        self.translations
            .entries()
            .filter_map(move |entry| Some((entry.key, AuthoredKey::new(entry.key, namespace)?)))
    }

    fn set_language(&mut self, path: &str, source: Option<&Source>) {
        if is_lang_path(path) {
            let docs = &mut Arc::make_mut(&mut self.languages).documents;
            let old = docs.remove(path);
            if let Some(file) = source {
                let spliced = old.and_then(|doc| {
                    let change = doc.revision().change_to(&file.text)?;
                    doc.reparse(file.text.clone(), change)
                });
                let doc = spliced.unwrap_or_else(|| crate::LangDocument::parse(file.text.clone()));
                docs.insert(path.into(), Arc::new(doc));
            }
        } else if is_language_catalog_path(path) {
            let catalogs = &mut Arc::make_mut(&mut self.languages).catalogs;
            if let Some(file) = source {
                catalogs.insert(path.into(), file.text.clone());
            } else {
                catalogs.remove(path);
            }
        }
    }

    fn collect_translations(&mut self) {
        self.translations = Arc::new(ProjectTranslations::new(
            self.languages
                .documents
                .iter()
                .map(|(path, doc)| file_contribution(path, Arc::clone(doc)).translations),
        ));
    }

    fn collect_uses(&mut self) {
        let mut components = BTreeMap::new();
        self.marked.clear();
        for (path, entry) in self.store.rows_by_kind() {
            if entry.file_type == "script" {
                add_components(&mut components, entry);
            }
            if entry.data(TRANSFORMED_KEY).is_some() {
                self.marked.push((path.to_owned(), entry.file_type.clone()));
            }
        }
        self.components = Arc::new(components);
        self.events = Arc::new(event_names(
            self.store.rows_by_kind().map(|(_, entry)| entry),
        ));
        self.groups =
            Arc::new(component_groups(self.store.rows_by_kind().filter_map(
                |(_, entry)| (entry.file_type == "entity").then_some(entry),
            )));
    }

    pub fn change(
        &mut self,
        files: &BTreeMap<String, Source>,
        roots: &PackRoots,
        namespace: Option<&str>,
        path: &str,
        previous: Option<&Revision>,
    ) {
        let file = files.get(path);
        let membership = previous.is_none() || file.is_none();
        if membership {
            self.layer.take();
            self.index.take();
            let paths = Arc::make_mut(&mut self.paths);
            let script = usize::from(runtime_script(path, roots));
            if file.is_some() {
                paths.insert(path.to_owned());
                self.scripts += script;
            } else {
                paths.remove(path);
                self.scripts -= script;
            }
        }
        if is_lang_path(path) || is_language_catalog_path(path) {
            // Release our own snapshot first, so its tables are edited in place.
            self.index.take();
            self.set_language(path, file);
            if is_lang_path(path) {
                self.collect_translations();
                if self.authored_keys(namespace).next().is_none() {
                    self.words.take();
                }
            }
        }
        // A languages.json catalog is also text in which a key can appear.
        if crate::translation_uses::names_translations(path)
            && self.words.get_mut().is_some_and(|words| {
                words.change(
                    previous.map(AsRef::as_ref),
                    file.map(|file| file.text.as_ref()),
                )
            })
        {
            // Text can mention a translation without emitting a lightning row.
            self.index.take();
        }
        let old = self.store.get(path);
        let mut next =
            file.and_then(|file| file.extract(path, roots, &self.paths, &self.languages));
        if let Some(entry) = &mut next {
            self.resolve(entry, roots);
        }
        let affected = || old.into_iter().chain(next.as_deref());
        if affected().any(|e| {
            matches!(
                e.file_type.as_str(),
                "clientBlock" | "block" | "terrainTexture" | "geometry"
            )
        }) {
            self.layer.take();
        }
        if !membership && old == next.as_deref() {
            return;
        }
        let mut catalog = affected().any(|e| is_resolution_catalog_type(&e.file_type));
        let uses = uses_differ(old, next.as_deref());
        let removed = old.filter(|_| next.is_none()).map(|e| e.file_type.clone());
        self.index.take();
        self.layer.take();
        let store = Arc::make_mut(&mut self.store);
        if let Some(next) = next {
            store.insert_shared(path.to_owned(), next);
        } else if let Some(kind) = removed {
            store.remove(&kind, path);
        }
        if membership {
            // Only kinds whose rules consult this inventory can gain or
            // lose rows. Reuse the existing parses even for those files.
            let mut updates = Vec::new();
            for kind in self
                .store
                .kinds()
                .filter(|kind| inventory_need(Some(kind)).reads(path))
            {
                for (other, old) in self.store.entries_of_type(kind) {
                    if other == path {
                        continue;
                    }
                    let Some(mut entry) =
                        files[other].extract(other, roots, &self.paths, &self.languages)
                    else {
                        continue;
                    };
                    self.resolve(&mut entry, roots);
                    if entry.value() != old {
                        catalog |= is_resolution_catalog_type(&entry.file_type);
                        updates.push((other.clone(), entry));
                    }
                }
            }
            if !updates.is_empty() {
                let store = Arc::make_mut(&mut self.store);
                for (path, entry) in updates {
                    store.insert_shared(path, entry);
                }
            }
        }
        if catalog {
            self.catalogs = self.store.texture_catalogs();
        }
        if catalog || (membership && affects_textures(path, &self.paths)) {
            Arc::make_mut(&mut self.store).refresh_textures(&self.catalogs, roots, &self.paths);
        }
        if uses {
            self.collect_uses();
        }
    }

    pub fn snapshot(&self, session: &ProjectIndexSession) -> BedrockProjectIndex {
        let context = Arc::new(BedrockSchemaContext::new(
            session.settings.clone(),
            self.paths.clone(),
            session.roots.clone(),
            Some(self.store.clone()),
            self.components.clone(),
        ));
        let unbuilt = Arc::new(crate::unbuilt::UnbuiltFiles::new(
            &context,
            self.marked
                .iter()
                .map(|(path, kind)| (path.as_str(), kind.as_str())),
            std::iter::empty(),
        ));
        let unused = self.unused_keys(session, &context, &unbuilt);
        BedrockProjectIndex::from_parts(BedrockProjectIndexParts {
            settings: session.settings.clone(),
            pack_roots: session.roots.clone(),
            known_files: self.paths.clone(),
            custom_components: self.components.clone(),
            translations: self.translations.clone(),
            languages: self.languages.clone(),
            lightning: self.store.clone(),
            context,
            keep: Arc::new(salp_project_config::keep::KeepList::new(&[])),
            entity_event_uses: self.events.clone(),
            component_group_uses: self.groups.clone(),
            built_entity_properties: Arc::default(),
            unreferenced_translations: Arc::new(unused),
            unbuilt,
            has_scripts: self.scripts != 0,
        })
    }

    fn unused_keys(
        &self,
        session: &ProjectIndexSession,
        context: &BedrockSchemaContext,
        unbuilt: &crate::unbuilt::UnbuiltFiles,
    ) -> SortedNames {
        let mut keys = self
            .authored_keys(session.settings.namespace.as_deref())
            .peekable();
        if keys.peek().is_none() || unbuilt.may_use(None) {
            return SortedNames::default();
        }
        let identifiers = |kind: ContentKind| {
            let mut names = Vec::new();
            for &file_type in kind.file_types() {
                if context.may_change(file_type) {
                    return None;
                }
                for (_, entry) in self.store.entries_of_type(file_type) {
                    names.extend(entry.data("identifier")?);
                }
            }
            Some(SortedNames::new(names))
        };
        let content = if session.roots.behavior_pack.is_some() {
            ContentIdentifiers {
                entities: identifiers(ContentKind::Entity),
                items: identifiers(ContentKind::Item),
                blocks: identifiers(ContentKind::Block),
            }
        } else {
            ContentIdentifiers::default()
        };
        let words = self.words.get_or_init(|| {
            let mut words = crate::name_words::WordCounts::default();
            for (path, file) in &session.files {
                if crate::translation_uses::names_translations(path) {
                    words.change(None, Some(&file.text));
                }
            }
            words
        });
        let uses = KeyUses {
            texts: crate::translation_uses::TextUses::Counts(words),
            content: &content,
        };
        SortedNames::new(keys.filter_map(|(name, key)| (!key.used(&uses)).then_some(name)))
    }
}
