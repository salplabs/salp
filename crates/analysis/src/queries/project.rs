//! Project-level salsa inputs that replace session-owned config snapshots.

use std::collections::BTreeMap;
use std::sync::Arc;

#[cfg(test)]
use salp_bedrock::BedrockProjectIndex;
use salp_mcfunction::FunctionWorkspaceIndex;
use salp_project_config::{RequiresCacheKey, RequiresContext};

use salp_source::SourceFile;

/// Bedrock catalog generation / requires fingerprint used by language queries.
#[salsa::input(debug)]
pub struct BedrockCatalogInput {
    pub target_version: Option<String>,
    pub preview: bool,
    /// Opaque fingerprint so catalog swaps invalidate dependents.
    pub fingerprint: String,
}

pub(crate) fn file_definition(
    db: &dyn crate::queries::Db,
    workspace: Option<ProjectWorkspaceInput>,
    file: SourceFile,
) -> Option<&'static str> {
    use salp_bedrock::index_queries::{self, PackRootsId};
    let roots = workspace.map_or_else(
        || PackRootsId::new(db, salp_bedrock_catalog::PackRoots::default()),
        |workspace| *index_queries::pack_roots_id(db, workspace),
    );
    index_queries::file_definition(db, file, roots)
}

/// Project `requires` context for catalog-gated language services.
#[salsa::input(debug)]
pub struct RequiresInput {
    pub target_version: Option<String>,
    #[returns(ref)]
    pub experimental_gameplay: Vec<(String, bool)>,
    #[returns(ref)]
    pub pack_types: Vec<String>,
    #[returns(ref)]
    pub manifest_dependencies: Vec<String>,
    pub bds_project: Option<bool>,
}

impl RequiresInput {
    pub fn from_context(db: &mut crate::queries::SalpDatabase, context: &RequiresContext) -> Self {
        Self::builder(
            context.target_version.clone(),
            context
                .experimental_gameplay
                .iter()
                .map(|(name, enabled)| (name.clone(), *enabled))
                .collect(),
            context.pack_types.clone(),
            context.manifest_dependencies.clone(),
            context.bds_project,
        )
        .durability(salp_source::PROJECT_DURABILITY)
        .new(db)
    }

    pub fn to_context(self, db: &dyn crate::queries::Db) -> RequiresContext {
        RequiresContext {
            target_version: self.target_version(db).clone(),
            experimental_gameplay: self
                .experimental_gameplay(db)
                .iter()
                .cloned()
                .collect::<BTreeMap<_, _>>(),
            pack_types: self.pack_types(db).clone(),
            manifest_dependencies: self.manifest_dependencies(db).clone(),
            bds_project: *self.bds_project(db),
        }
    }

    pub fn cache_key(self, db: &dyn crate::queries::Db) -> RequiresCacheKey {
        RequiresCacheKey::from(&self.to_context(db))
    }
}

pub use salp_bedrock::index_queries::IndexWorkspace as ProjectWorkspaceInput;

pub use salp_bedrock::index_queries::{
    index_snapshot as project_index, IndexSnapshot as ProjectIndexView,
};

/// Compact function navigation index derived from the project index.
#[derive(Debug, Clone, salsa::SalsaValue)]
pub struct FunctionWorkspaceIndexView {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    pub index: Arc<FunctionWorkspaceIndex>,
}

impl PartialEq for FunctionWorkspaceIndexView {
    fn eq(&self, other: &Self) -> bool {
        self.index == other.index
    }
}

impl Eq for FunctionWorkspaceIndexView {}

impl std::hash::Hash for FunctionWorkspaceIndexView {
    fn hash<H: std::hash::Hasher>(&self, state: &mut H) {
        self.index.hash(state);
    }
}

/// Function workspace index derived from the current project index.
#[salsa::tracked]
pub fn function_workspace_index(
    db: &dyn crate::queries::Db,
    workspace: ProjectWorkspaceInput,
) -> FunctionWorkspaceIndexView {
    let index = Arc::new(FunctionWorkspaceIndex::from_indices(
        workspace
            .files(db)
            .iter()
            .map(|file| function_file_index(db, *file).index.as_ref()),
    ));
    FunctionWorkspaceIndexView { index }
}

#[salsa::tracked]
pub fn function_file_index(
    db: &dyn crate::queries::Db,
    file: SourceFile,
) -> FunctionWorkspaceIndexView {
    let index = if file.path(db).to_ascii_lowercase().ends_with(".mcfunction") {
        Arc::new(FunctionWorkspaceIndex::from_document(
            file.path(db),
            file.content(db),
            &salp_bedrock::index_queries::mcfunction_analysis(db, file).document,
        ))
    } else {
        Arc::new(FunctionWorkspaceIndex::default())
    };
    FunctionWorkspaceIndexView { index }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::queries::SalpDatabase;
    use salsa::Setter;

    #[test]
    fn requires_input_round_trips_context() {
        let mut db = SalpDatabase::default();
        let context = RequiresContext {
            target_version: Some("1.21.0".into()),
            experimental_gameplay: BTreeMap::from([("beta".into(), true)]),
            pack_types: vec!["behavior".into()],
            manifest_dependencies: Vec::new(),
            bds_project: Some(false),
        };
        let input = RequiresInput::from_context(&mut db, &context);
        assert_eq!(input.to_context(&db), context);
    }

    #[test]
    fn project_index_tracks_file_edits() {
        let mut db = SalpDatabase::default();
        let file = SourceFile::new(
            &db,
            "BP/functions/demo.mcfunction".into(),
            "say hi\n".into(),
            false,
        );
        let workspace = ProjectWorkspaceInput::new(
            &db,
            "file:///project".into(),
            None,
            Some("1.21.0".into()),
            Vec::new(),
            None,
            Default::default(),
            Some("BP".into()),
            None,
            None,
            None,
            vec![file],
        );
        let first = Arc::clone(&project_index(&db, workspace).index);
        assert_eq!(project_index(&db, workspace).index.paths().count(), 1);
        // Command text that declares nothing other files read keeps the index.
        file.set_content(&mut db).to("say bye\n".into());
        assert!(Arc::ptr_eq(&first, &project_index(&db, workspace).index));
        file.set_content(&mut db).to("tag @s add visible\n".into());
        let second = Arc::clone(&project_index(&db, workspace).index);
        assert_ne!(first, second);
    }

    #[test]
    fn salsa_function_index_matches_a_rebuild() {
        fn summary(index: &FunctionWorkspaceIndex, names: &[&str]) -> Vec<String> {
            names
                .iter()
                .map(|name| {
                    let mut references = index
                        .references(name)
                        .iter()
                        .map(|reference| format!("{}@{:?}", reference.path, reference.range))
                        .collect::<Vec<_>>();
                    references.sort();
                    format!(
                        "{name}: {:?} {references:?}",
                        index.definition(name).map(|definition| &definition.path)
                    )
                })
                .collect()
        }
        let mut db = SalpDatabase::default();
        let mut files = (0..40)
            .map(|index| {
                SourceFile::new(
                    &db,
                    format!("BP/functions/f{index}.mcfunction"),
                    format!("function f{}\n", (index + 1) % 40).into(),
                    false,
                )
            })
            .collect::<Vec<_>>();
        let workspace = entity_workspace(&db, files.clone());
        let names = ["f0", "f1", "f2", "f39", "new"];
        let first = Arc::clone(&function_workspace_index(&db, workspace).index);

        // An edit, a new file and a deleted file update the Salsa-derived index.
        files[1]
            .set_content(&mut db)
            .to("function new\nfunction f2\n".into());
        files.push(SourceFile::new(
            &db,
            "BP/functions/new.mcfunction".into(),
            "function f0\n".into(),
            false,
        ));
        files.remove(39);
        workspace.set_files(&mut db).to(files.clone());
        let updated = Arc::clone(&function_workspace_index(&db, workspace).index);
        assert!(!Arc::ptr_eq(&first, &updated));

        let rebuilt = FunctionWorkspaceIndex::from_files(
            files
                .iter()
                .map(|file| (file.path(&db).as_str(), file.content(&db).as_ref())),
        );
        assert_eq!(summary(&updated, &names), summary(&rebuilt, &names));
        assert!(updated.definition("f39").is_none());
        assert_eq!(updated.references("new").len(), 1);
    }

    #[test]
    fn per_file_function_queries_reuse_unchanged_results() {
        let mut db = SalpDatabase::default();
        let first = SourceFile::new(
            &db,
            "BP/functions/first.mcfunction".into(),
            "function old".into(),
            false,
        );
        let second = SourceFile::new(
            &db,
            "BP/functions/second.mcfunction".into(),
            "say two".into(),
            false,
        );
        let workspace = entity_workspace(&db, vec![first, second]);
        let before = Arc::clone(&function_file_index(&db, second).index);
        first.set_content(&mut db).to("function new".into());
        assert!(Arc::ptr_eq(
            &before,
            &function_file_index(&db, second).index
        ));
        let index = &function_workspace_index(&db, workspace).index;
        assert!(index.references("old").is_empty());
        assert_eq!(index.references("new").len(), 1);
    }

    fn entity_workspace(db: &SalpDatabase, files: Vec<SourceFile>) -> ProjectWorkspaceInput {
        ProjectWorkspaceInput::new(
            db,
            "file:///project".into(),
            Some("demo".into()),
            Some("1.21.0".into()),
            Vec::new(),
            None,
            Default::default(),
            Some("BP".into()),
            Some("RP".into()),
            None,
            None,
            files,
        )
    }

    fn entity(identifier: &str) -> String {
        format!(r#"{{"minecraft:entity":{{"description":{{"identifier":"{identifier}"}}}}}}"#)
    }

    #[test]
    fn project_index_edits_update_the_previous_index() {
        let mut db = SalpDatabase::default();
        let edited = SourceFile::new(
            &db,
            "BP/entities/a.json".into(),
            entity("demo:a").into(),
            false,
        );
        let untouched = SourceFile::new(
            &db,
            "BP/entities/b.json".into(),
            entity("demo:b").into(),
            false,
        );
        let workspace = entity_workspace(&db, vec![edited, untouched]);
        let source = |db: &SalpDatabase, file: SourceFile| {
            Arc::clone(
                &salp_bedrock::index_queries::source_view(db, file)
                    .file
                    .source,
            )
        };
        let untouched_before = source(&db, untouched);
        let before = Arc::clone(&project_index(&db, workspace).index);

        edited.set_content(&mut db).to(entity("demo:c").into());
        let after = Arc::clone(&project_index(&db, workspace).index);

        // The untouched file reuses its memoized source view.
        assert!(Arc::ptr_eq(&untouched_before, &source(&db, untouched)));
        assert_eq!(&*source(&db, edited), entity("demo:c"));
        assert_ne!(before, after);

        let fresh_db = SalpDatabase::default();
        let fresh_files = vec![
            SourceFile::new(
                &fresh_db,
                "BP/entities/a.json".into(),
                entity("demo:c").into(),
                false,
            ),
            SourceFile::new(
                &fresh_db,
                "BP/entities/b.json".into(),
                entity("demo:b").into(),
                false,
            ),
        ];
        let fresh = project_index(&fresh_db, entity_workspace(&fresh_db, fresh_files));
        let identifiers = |index: &BedrockProjectIndex| {
            index
                .schema_context()
                .reference_values(&salp_bedrock_catalog::IndexQuery {
                    kind: "entity".into(),
                    key: "identifier".into(),
                    ..Default::default()
                })
        };
        assert_eq!(identifiers(&after), identifiers(&fresh.index));
        assert!(identifiers(&before).iter().any(|value| value == "demo:a"));
    }
}
