//! One pack with its own [`IndexDatabase`], for callers that have files and
//! want answers: vanilla releases, previews in CI and tests. It adds no rules
//! of its own, so an answer is always the one an editor would give.
//!
//! Names are read from the text as it is, also while it is broken: keeping the
//! last valid ones is for files an editor has open.
use crate::index_queries::{self as queries, IndexDatabase, IndexWorkspace, IndexWorkspaceInputs};
use crate::{
    BedrockProjectFile, BedrockProjectIndex, BedrockProjectSettings, DefinitionTargetPath,
    PackRoots,
};
use salp_json::{JsonDocument, JsonSourceIndex};
use salp_revision::Revision;
use salp_source::SourceInputs;
use serde::{Deserialize, Serialize};
use std::sync::Arc;

pub struct ProjectIndexSession {
    db: IndexDatabase,
    sources: SourceInputs,
    workspace: IndexWorkspace,
}

impl std::fmt::Debug for ProjectIndexSession {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let paths: Vec<_> = self.sources().map(|(path, _)| path).collect();
        f.debug_struct("ProjectIndexSession")
            .field("files", &paths)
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
        let mut db = IndexDatabase::new();
        let mut sources = SourceInputs::new();
        let inputs = db.write();
        let files = files.into_iter();
        sources.sync_effective(
            inputs,
            files.map(|file| (salp_fs::normalize_slashes(&file.path), file.source, false)),
        );
        let workspace = IndexWorkspace::new(
            inputs,
            IndexWorkspaceInputs {
                namespace: settings.namespace,
                target_version: settings.target_version,
                experimental_gameplay: settings.experimental_gameplay.into_iter().collect(),
                bds_project: settings.bds_project,
                declared: settings.declared,
                behavior_pack: roots.behavior_pack,
                resource_pack: roots.resource_pack,
                skin_pack: roots.skin_pack,
                world_template: roots.world_template,
                files: sources.members().map(|(_, file)| file).collect(),
                ..Default::default()
            },
        );
        Self {
            db,
            sources,
            workspace,
        }
    }

    pub fn settings(&self) -> &BedrockProjectSettings {
        self.workspace.settings(&self.db)
    }

    fn roots(&self) -> &PackRoots {
        self.workspace.pack_roots(&self.db)
    }

    /// Texts by path.
    pub(crate) fn sources(&self) -> impl Iterator<Item = (&str, &Revision)> {
        let files = self.sources.members();
        files.map(|(path, file)| (path, file.revision(&self.db)))
    }

    pub(crate) fn facts(&self) -> &crate::facts::Facts {
        &self.workspace.state(&self.db).facts
    }

    pub fn index(&self) -> &BedrockProjectIndex {
        &queries::index_snapshot(&self.db, self.workspace).index
    }

    pub fn into_index(self) -> BedrockProjectIndex {
        let index = Arc::clone(&queries::index_snapshot(&self.db, self.workspace).index);
        drop(self);
        Arc::unwrap_or_clone(index)
    }

    pub fn file(&self, path: &str) -> Option<BedrockProjectFile> {
        let path = salp_fs::normalize_slashes(path);
        let source = self.sources.effective(&path)?.clone();
        Some(BedrockProjectFile { path, source })
    }

    /// The parse and its editor tokens, kept until the text changes.
    pub fn parsed_json(&self, path: &str) -> Option<(Arc<JsonDocument>, Arc<JsonSourceIndex>)> {
        let file = self.sources.file(&salp_fs::normalize_slashes(path))?;
        let parsed = queries::parsed_document(&self.db, file);
        Some((parsed.document.clone(), parsed.json_index.clone()))
    }

    pub fn files(&self) -> Vec<BedrockProjectFile> {
        self.sources()
            .map(|(path, text)| BedrockProjectFile {
                path: path.to_owned(),
                source: text.clone(),
            })
            .collect()
    }

    pub fn jigsaw_pack_for_path(
        &self,
        source_path: &str,
    ) -> Result<Arc<crate::JigsawPackIndex>, crate::JigsawPackIndexError> {
        let pack = queries::jigsaw_pack(&self.db, self.workspace)
            .pack
            .clone()?;
        pack.check_source_path(source_path)?;
        Ok(pack)
    }

    pub fn definition_paths_for(
        &self,
        source_path: &str,
        source_pointer: &str,
    ) -> Vec<DefinitionTargetPath> {
        let path = salp_fs::normalize_slashes(source_path);
        queries::definition_targets(&self.db, self.workspace, &path, source_pointer).targets
    }

    pub fn feature_groups(&self) -> Vec<crate::FeatureGroup> {
        let groups = &queries::pack_feature_groups(&self.db, self.workspace).groups;
        groups.clone()
    }

    pub fn feature_group_for_path(&self, path: &str) -> crate::FeatureGroup {
        let mut answer = queries::pack_feature_group(&self.db, self.workspace, path);
        answer.groups.swap_remove(0)
    }

    pub fn model_assets_for_path(&self, path: &str) -> crate::ModelAssets {
        queries::pack_model_assets(&self.db, self.workspace, path).assets
    }

    pub fn feature_visual_for_path(&self, path: &str) -> crate::FeatureVisual {
        queries::pack_feature_visual(&self.db, self.workspace, path).visual
    }

    pub fn pack_layer(&self) -> crate::PackLayer {
        queries::pack_layer(&self.db, self.workspace).layer
    }

    pub fn feature_catalog(&self, kind: &str) -> Vec<crate::FeatureCatalogEntry> {
        queries::pack_feature_catalog(&self.db, self.workspace, kind).entries
    }

    pub fn rebuild_from_files(
        &mut self,
        settings: BedrockProjectSettings,
        files: Vec<BedrockProjectFile>,
    ) {
        *self = Self::from_files(settings, files, self.roots().clone());
    }

    /// Set the text of `path`, or remove the file.
    pub fn apply_file_change(&mut self, path: impl Into<String>, source: Option<Revision>) {
        let path = salp_fs::normalize_slashes(&path.into());
        let is_removal = source.is_none();
        let inputs = self.db.write();
        let update = self.sources.set_disk(inputs, &path, source);
        if !update.membership {
            return;
        }
        if let (true, Some(file)) = (is_removal, self.sources.retained(&path)) {
            // Its handle stays for a later file at this path, its text goes.
            file.set_revision(inputs, Revision::default());
        }
        let files = self.sources.members().map(|(_, file)| file).collect();
        self.workspace.set_files(inputs, files);
    }

    pub fn set_pack_roots(&mut self, roots: PackRoots) {
        if roots != *self.roots() {
            let settings = self.settings().clone();
            *self = Self::from_files(settings, self.files(), roots);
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
            settings: self.settings().clone(),
            files: self.files(),
            pack_roots: self.roots().clone(),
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
pub(crate) mod tests;
