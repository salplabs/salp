//! A standalone pack owns its sources and cross-file facts, independently of
//! the build and analysis database. Edits replace one source revision. Only
//! externally held views require copy-on-write of the touched kind table.
mod facts;

use crate::index_facts::{feature_catalog_for, indexing_catalog};
use crate::{
    BedrockProjectFile, BedrockProjectIndex, BedrockProjectSettings, DefinitionTargetPath,
    PackRoots,
};
use facts::Facts;
use salp_json::{JsonDocument, JsonSourceIndex, Revision};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::{Arc, OnceLock};

#[derive(Default)]
struct Source {
    text: Revision,
    document: OnceLock<Arc<JsonDocument>>,
    tokens: OnceLock<Arc<JsonSourceIndex>>,
}

impl Source {
    fn new(text: Revision) -> Self {
        Self {
            text,
            ..Self::default()
        }
    }

    fn replace(&mut self, text: Revision) {
        let splice = self.document.get().and_then(|document| {
            document.reparse_revision(text.clone(), self.tokens.get().map(Arc::as_ref))
        });
        *self = Self::new(text);
        if let Some((document, tokens, _)) = splice {
            self.document = OnceLock::from(Arc::new(document));
            if let Some(tokens) = tokens {
                self.tokens = OnceLock::from(Arc::new(tokens));
            }
        }
    }

    fn json(&self) -> &Arc<JsonDocument> {
        self.document
            .get_or_init(|| Arc::new(JsonDocument::parse(self.text.clone())))
    }

    fn kind(&self, path: &str, roots: &PackRoots) -> Option<&'static str> {
        let catalog = indexing_catalog()?;
        catalog.classify_with_content(catalog.classify_pack_path(path, roots), || {
            Some(self.json().as_ref())
        })
    }
}

pub struct ProjectIndexSession {
    settings: BedrockProjectSettings,
    roots: PackRoots,
    files: BTreeMap<String, Source>,
    facts: OnceLock<Facts>,
}

impl std::fmt::Debug for ProjectIndexSession {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProjectIndexSession")
            .field("files", &self.files.keys())
            .finish_non_exhaustive()
    }
}
impl std::ops::Deref for ProjectIndexSession {
    type Target = BedrockProjectIndex;
    fn deref(&self) -> &Self::Target {
        self.index()
    }
}
impl ProjectIndexSession {
    pub fn new(settings: BedrockProjectSettings) -> Self {
        Self::from_files(settings, Vec::new(), Default::default())
    }
    pub fn from_files(
        settings: BedrockProjectSettings,
        files: Vec<BedrockProjectFile>,
        roots: PackRoots,
    ) -> Self {
        let files = files
            .into_iter()
            .map(|file| {
                (
                    salp_fs::normalize_slashes(&file.path),
                    Source::new(file.source),
                )
            })
            .collect();
        Self {
            settings,
            roots,
            files,
            facts: OnceLock::new(),
        }
    }

    fn facts(&self) -> &Facts {
        self.facts.get_or_init(|| Facts::build(self))
    }

    pub fn index(&self) -> &BedrockProjectIndex {
        let facts = self.facts();
        facts.index.get_or_init(|| facts.snapshot(self))
    }

    pub fn into_index(self) -> BedrockProjectIndex {
        self.index();
        self.facts.into_inner().unwrap().index.into_inner().unwrap()
    }

    pub fn file(&self, path: &str) -> Option<BedrockProjectFile> {
        let path = salp_fs::normalize_slashes(path);
        let source = self.files.get(&path)?.text.clone();
        Some(BedrockProjectFile { path, source })
    }

    /// The arena used by indexing, with editor tokens only on demand.
    pub fn parsed_json(&self, path: &str) -> Option<(Arc<JsonDocument>, Arc<JsonSourceIndex>)> {
        let file = self.files.get(&salp_fs::normalize_slashes(path))?;
        let tokens = file
            .tokens
            .get_or_init(|| Arc::new(JsonSourceIndex::lazy(file.text.clone())));
        Some((file.json().clone(), tokens.clone()))
    }

    pub fn files(&self) -> Vec<BedrockProjectFile> {
        self.files
            .iter()
            .map(|(path, file)| BedrockProjectFile {
                path: path.clone(),
                source: file.text.clone(),
            })
            .collect()
    }

    pub fn jigsaw_pack_for_path(
        &self,
        source_path: &str,
    ) -> Result<crate::JigsawPackIndex, crate::JigsawPackIndexError> {
        let typed = self
            .files
            .iter()
            .map(|(path, file)| (path.clone(), file.kind(path, &self.roots)));
        let pack = crate::JigsawPackIndex::from_typed_files(
            &self.roots,
            self.roots.behavior_pack.as_deref().unwrap_or_default(),
            typed,
            |path| {
                let doc = self.files.get(path).ok_or_else(String::new)?.json();
                if !doc.is_tolerant() {
                    return Err(salp_json::JsonParseError::from_document(doc, Some(path))
                        .map(|error| error.to_string())
                        .unwrap_or_default());
                }
                Ok(doc.clone())
            },
        )?;
        pack.check_source_path(source_path)?;
        Ok(pack)
    }

    pub fn definition_paths_for(
        &self,
        source_path: &str,
        source_pointer: &str,
    ) -> Vec<DefinitionTargetPath> {
        let path = salp_fs::normalize_slashes(source_path);
        let instance = self
            .files
            .get(&path)
            .map(Source::json)
            .filter(|doc| doc.is_tolerant())
            .and_then(|doc| doc.root())
            .map(salp_json::JsonNode::to_value);
        let facts = self.facts();
        let store = &facts.store;
        crate::project_index::definition_paths(
            store,
            instance.as_ref(),
            &path,
            source_pointer,
            &|kind, key, values, all| store.find(kind, key, values, all),
            &|kind, key| {
                store
                    .cache_data_for(kind, None, Some(key))
                    .remove(key)
                    .unwrap_or_default()
            },
            &self.roots,
            &facts.paths,
        )
    }

    fn member_kind(&self, path: &str) -> String {
        self.files.get(path).map_or_else(
            || crate::pack_spider::classify_member_kind(path),
            |file| file.kind(path, &self.roots).unwrap_or("file").to_owned(),
        )
    }
    pub fn feature_groups(&self) -> Vec<crate::FeatureGroup> {
        let store = &self.facts().store;
        crate::pack_spider::feature_groups_with_graph_and_classification(
            store,
            &crate::PackSpiderGraph::build(store),
            &indexing_catalog()
                .map(|catalog| catalog.pack_spider_seed_types())
                .unwrap_or_default(),
            &|path| self.member_kind(path),
        )
    }
    pub fn feature_group_for_path(&self, path: &str) -> crate::FeatureGroup {
        crate::pack_spider::feature_group_for_path_with_classification(
            &*self.facts().store,
            path,
            &|member| self.member_kind(member),
        )
    }
    pub fn model_assets_for_path(&self, path: &str) -> crate::ModelAssets {
        crate::model_assets::model_assets(&crate::Layers::project(self.layer(), self), path)
    }
    pub fn feature_visual_for_path(&self, path: &str) -> crate::FeatureVisual {
        crate::feature_visual(&crate::Layers::project(self.layer(), self), path)
    }

    fn layer(&self) -> &crate::PackLayer {
        let facts = self.facts();
        facts.layer.get_or_init(|| {
            let mut sources = crate::WorldBlockSources::default();
            for (path, file) in &self.files {
                sources.push(file.kind(path, &self.roots), path, || file.json().clone());
            }
            crate::PackLayer::new(
                facts.store.clone(),
                facts.paths.clone(),
                self.roots.clone(),
                Arc::new(crate::AtlasIndex::build(&facts.store)),
                Arc::new(sources),
            )
        })
    }

    pub fn pack_layer(&self) -> crate::PackLayer {
        self.layer().clone()
    }
    pub fn feature_catalog(&self, kind: &str) -> Vec<crate::FeatureCatalogEntry> {
        let facts = self.facts();
        feature_catalog_for(&self.roots, &facts.store, &facts.translations, kind)
    }
    pub fn rebuild_from_files(
        &mut self,
        settings: BedrockProjectSettings,
        files: Vec<BedrockProjectFile>,
    ) {
        *self = Self::from_files(settings, files, self.roots.clone());
    }
    pub fn apply_file_change(&mut self, path: impl Into<String>, source: Option<Revision>) {
        let path = salp_fs::normalize_slashes(&path.into());
        let previous = match (self.files.get_mut(&path), source) {
            (Some(file), Some(text)) => {
                if file.text == text {
                    return;
                }
                let previous = file.text.clone();
                file.replace(text);
                Some(previous)
            }
            (None, Some(text)) => {
                self.files.insert(path.clone(), Source::new(text));
                None
            }
            (Some(_), None) => self.files.remove(&path).map(|file| file.text),
            (None, None) => return,
        };
        if let Some(facts) = self.facts.get_mut() {
            facts.change(
                &self.files,
                &self.roots,
                self.settings.namespace.as_deref(),
                &path,
                previous.as_ref(),
            );
        }
    }
    pub fn set_pack_roots(&mut self, roots: PackRoots) {
        if roots != self.roots {
            self.roots = roots;
            self.facts.take();
        }
    }
}

impl crate::TrackedQueries for ProjectIndexSession {
    fn feature_group(&self, path: &str) -> crate::FeatureGroup {
        self.feature_group_for_path(path)
    }
    fn model_assets(&self, path: &str) -> crate::ModelAssets {
        self.model_assets_for_path(path)
    }
}

/// Sessions serialize their inputs; the index is derived again on load.
#[derive(Serialize, Deserialize)]
struct StoredSession {
    settings: BedrockProjectSettings,
    files: Vec<BedrockProjectFile>,
    #[serde(default)]
    pack_roots: PackRoots,
}
impl Serialize for ProjectIndexSession {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        StoredSession {
            settings: self.settings.clone(),
            files: self.files(),
            pack_roots: self.roots.clone(),
        }
        .serialize(serializer)
    }
}
impl<'de> Deserialize<'de> for ProjectIndexSession {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let stored = StoredSession::deserialize(deserializer)?;
        Ok(Self::from_files(
            stored.settings,
            stored.files,
            stored.pack_roots,
        ))
    }
}

#[cfg(test)]
mod arena_tests {
    use super::*;

    #[test]
    fn parsed_json_reuses_the_index_arena_until_its_source_changes() {
        let path = "RP/entity/bee.json";
        let mut session = ProjectIndexSession::from_files(
            BedrockProjectSettings::default(),
            vec![BedrockProjectFile {
                path: path.into(),
                source: "\u{feff}{\"id\":\"minecraft:bee\"}".into(),
            }],
            PackRoots::default(),
        );
        let (first, first_tokens) = session.parsed_json(path).unwrap();
        let (again, again_tokens) = session.parsed_json(path).unwrap();
        assert!(Arc::ptr_eq(&first, &again));
        assert!(Arc::ptr_eq(&first_tokens, &again_tokens));
        assert_eq!(
            first.root().unwrap().get("id").unwrap().as_str(),
            Some("minecraft:bee")
        );
        session.apply_file_change(path, Some("{\"id\":\"demo:bee\"}".into()));
        let (changed, _) = session.parsed_json(path).unwrap();
        assert!(!Arc::ptr_eq(&first, &changed));
        assert_eq!(
            changed.root().unwrap().get("id").unwrap().as_str(),
            Some("demo:bee")
        );
    }
}

#[cfg(test)]
mod tests;
