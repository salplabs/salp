//! Input owner for consumers without an application Salsa database.
//! It updates source inputs; all indexing and invalidation belongs to Salsa.
//! The index holds cross-file facts only; file bodies are read from here.
use crate::index_queries::{
    index_snapshot, source_view, IndexDatabase, IndexWorkspace, SourceFile,
};
use crate::{
    BedrockProjectFile, BedrockProjectIndex, BedrockProjectSettings, DefinitionTargetPath,
    PackRoots,
};
use salsa::Setter;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::Arc;

pub struct ProjectIndexSession {
    db: IndexDatabase,
    workspace: IndexWorkspace,
    files: BTreeMap<String, SourceFile>,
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
        let db = IndexDatabase::new().with_editor_tokens();
        let files: BTreeMap<_, _> = files
            .into_iter()
            .map(|file| {
                let path = salp_fs::normalize_slashes(&file.path);
                let input = SourceFile::new(&db, path.clone(), file.source, false);
                (path, input)
            })
            .collect();
        let workspace = IndexWorkspace::new(
            &db,
            String::new(),
            settings.namespace,
            settings.target_version,
            settings.experimental_gameplay.into_iter().collect(),
            settings.bds_project,
            settings.declared,
            roots.behavior_pack,
            roots.resource_pack,
            roots.skin_pack,
            roots.world_template,
            files.values().copied().collect(),
        );
        Self {
            db,
            workspace,
            files,
        }
    }
    pub fn index(&self) -> &BedrockProjectIndex {
        &index_snapshot(&self.db, self.workspace).index
    }
    pub fn into_index(self) -> BedrockProjectIndex {
        self.index().clone()
    }
    /// The current source of a project file.
    pub fn file(&self, path: &str) -> Option<BedrockProjectFile> {
        let file = self.files.get(&salp_fs::normalize_slashes(path))?;
        Some(source_view(&self.db, *file).file.clone())
    }
    /// Shared arena and editor tokens for the current file version. Indexing
    /// and navigation borrow the same Salsa parse instead of rescanning JSON.
    pub fn parsed_json(
        &self,
        path: &str,
    ) -> Option<(
        Arc<salp_json::JsonDocument>,
        Arc<salp_json::JsonSourceIndex>,
    )> {
        let file = self.files.get(&salp_fs::normalize_slashes(path))?;
        let parsed = crate::index_queries::parsed_document(&self.db, *file);
        Some((Arc::clone(&parsed.document), Arc::clone(&parsed.json_index)))
    }
    /// Every project file with its current source, in path order.
    pub fn files(&self) -> Vec<BedrockProjectFile> {
        self.files
            .values()
            .map(|file| source_view(&self.db, *file).file.clone())
            .collect()
    }
    /// Build an immutable world-generation view for the behavior pack owning
    /// `source_path`. Jigsaw consumers must resolve through this boundary so
    /// project-wide files and resource packs cannot satisfy pack-local links.
    pub fn jigsaw_pack_for_path(
        &self,
        source_path: &str,
    ) -> Result<crate::JigsawPackIndex, crate::JigsawPackIndexError> {
        let pack = crate::index_queries::jigsaw_pack(&self.db, self.workspace)
            .pack
            .clone()?;
        pack.check_source_path(source_path)?;
        Ok((*pack).clone())
    }
    /// Resolve bridge file-definition targets for the JSON value at
    /// `source_pointer` in `source_path`.
    pub fn definition_paths_for(
        &self,
        source_path: &str,
        source_pointer: &str,
    ) -> Vec<DefinitionTargetPath> {
        crate::index_queries::definition_targets(
            &self.db,
            self.workspace,
            salp_fs::normalize_slashes(source_path),
            source_pointer.to_owned(),
        )
        .targets
        .clone()
    }
    pub fn feature_groups(&self) -> Vec<crate::FeatureGroup> {
        crate::index_queries::pack_feature_groups(&self.db, self.workspace)
            .groups
            .clone()
    }
    pub fn feature_group_for_path(&self, path: &str) -> crate::FeatureGroup {
        crate::index_queries::pack_feature_group(&self.db, self.workspace, path.to_owned()).groups
            [0]
        .clone()
    }
    pub fn model_assets_for_path(&self, path: &str) -> crate::ModelAssets {
        crate::index_queries::pack_model_assets(&self.db, self.workspace, path.to_owned())
            .assets
            .clone()
    }
    pub fn feature_visual_for_path(&self, path: &str) -> crate::FeatureVisual {
        crate::index_queries::pack_feature_visual(&self.db, self.workspace, path.to_owned())
            .visual
            .clone()
    }
    /// This session's packs as a layer, to layer under a project or to
    /// answer vanilla-only queries.
    pub fn pack_layer(&self) -> crate::PackLayer {
        crate::index_queries::pack_layer(&self.db, self.workspace)
            .layer
            .clone()
    }
    pub fn feature_catalog(&self, kind: &str) -> Vec<crate::FeatureCatalogEntry> {
        crate::index_queries::pack_feature_catalog(&self.db, self.workspace, kind.to_owned())
            .entries
            .clone()
    }
    pub fn rebuild_from_files(
        &mut self,
        settings: BedrockProjectSettings,
        files: Vec<BedrockProjectFile>,
    ) {
        *self = Self::from_files(settings, files, self.index().pack_roots().clone());
    }
    pub fn apply_file_change(&mut self, path: impl Into<String>, source: Option<Arc<str>>) {
        let path = salp_fs::normalize_slashes(&path.into());
        match (self.files.get(&path).copied(), source) {
            (Some(file), Some(source)) => {
                if file.content(&self.db).as_ref() != source.as_ref() {
                    file.set_revision(&mut self.db).to(source.into());
                }
            }
            (None, Some(source)) => {
                let file = SourceFile::new(&self.db, path.clone(), source, false);
                self.files.insert(path, file);
                self.workspace
                    .set_files(&mut self.db)
                    .to(self.files.values().copied().collect());
            }
            (Some(_), None) => {
                self.files.remove(&path);
                self.workspace
                    .set_files(&mut self.db)
                    .to(self.files.values().copied().collect());
            }
            (None, None) => {}
        }
    }
    pub fn set_pack_roots(&mut self, roots: PackRoots) {
        self.workspace
            .set_behavior_pack(&mut self.db)
            .to(roots.behavior_pack);
        self.workspace
            .set_resource_pack(&mut self.db)
            .to(roots.resource_pack);
        self.workspace
            .set_skin_pack(&mut self.db)
            .to(roots.skin_pack);
        self.workspace
            .set_world_template(&mut self.db)
            .to(roots.world_template);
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
            settings: self.index().settings().clone(),
            files: self.files(),
            pack_roots: self.index().pack_roots().clone(),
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
                source: Arc::from("\u{feff}{\"id\":\"minecraft:bee\"}"),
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
        session.apply_file_change(path, Some(Arc::from("{\"id\":\"demo:bee\"}")));
        let (changed, _) = session.parsed_json(path).unwrap();
        assert!(!Arc::ptr_eq(&first, &changed));
        assert_eq!(
            changed.root().unwrap().get("id").unwrap().as_str(),
            Some("demo:bee")
        );
    }
}
