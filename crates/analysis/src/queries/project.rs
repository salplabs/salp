//! Project-level salsa inputs that replace session-owned config snapshots.

use std::collections::BTreeMap;
use std::sync::Arc;

#[cfg(test)]
use salp_bedrock::BedrockProjectIndex;
use salp_mcfunction::{FunctionDefinition, FunctionWorkspaceIndex, IndexedFunctionReference};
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

/// Runs are in workspace order. A lookup visits only a binary search per
/// nonempty page. No reference rows or path strings are copied across pages.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct FunctionPages(Box<[Arc<FunctionWorkspaceIndex>]>);

impl FunctionPages {
    pub fn definition(&self, name: &str) -> Option<&FunctionDefinition> {
        self.0.iter().find_map(|page| page.definition(name))
    }

    pub fn definitions(&self) -> impl Iterator<Item = &FunctionDefinition> {
        // Only a workspace symbol search needs all definitions in name order.
        let mut rows: Vec<_> = self.0.iter().flat_map(|page| page.definitions()).collect();
        rows.sort_by(|a, b| a.name.cmp(&b.name));
        rows.dedup_by(|a, b| a.name == b.name);
        rows.into_iter()
    }

    pub fn references<'a>(&'a self, name: &'a str) -> FunctionReferences<'a> {
        FunctionReferences { pages: self, name }
    }

    pub fn file_count(&self) -> usize {
        self.0.iter().map(|page| page.file_count()).sum()
    }
}

pub struct FunctionReferences<'a> {
    pages: &'a FunctionPages,
    name: &'a str,
}

impl<'a> FunctionReferences<'a> {
    pub fn iter(&self) -> impl Iterator<Item = &'a IndexedFunctionReference> + 'a {
        let name = self.name;
        self.pages
            .0
            .iter()
            .flat_map(move |page| page.references(name))
    }
    pub fn len(&self) -> usize {
        self.pages
            .0
            .iter()
            .map(|page| page.references(self.name).len())
            .sum()
    }
    pub fn is_empty(&self) -> bool {
        self.iter().next().is_none()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, salsa::SalsaValue)]
pub struct FunctionWorkspaceIndexView {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    pub index: Arc<FunctionPages>,
}

#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
struct FunctionPage {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    index: Arc<FunctionWorkspaceIndex>,
}

const PAGE_FILES: usize = 64;

#[salsa::tracked]
pub fn function_workspace_index(
    db: &dyn crate::queries::Db,
    workspace: ProjectWorkspaceInput,
) -> FunctionWorkspaceIndexView {
    let count = workspace.files(db).len().div_ceil(PAGE_FILES);
    let pages = (0..count)
        .map(|page| &function_page(db, workspace, page).index)
        .filter(|page| page.file_count() != 0)
        .cloned()
        .collect();
    FunctionWorkspaceIndexView {
        index: Arc::new(FunctionPages(pages)),
    }
}

// Replace one memo per function with one per range. Check membership again
// on revalidation: the workspace can shrink past an old page boundary.
#[salsa::tracked]
fn function_page(
    db: &dyn crate::queries::Db,
    workspace: ProjectWorkspaceInput,
    page: usize,
) -> FunctionPage {
    let files = workspace
        .files(db)
        .get(page * PAGE_FILES..)
        .unwrap_or_default();
    let documents = files.iter().take(PAGE_FILES).filter_map(|&file| {
        let path = file.path(db).as_str();
        salp_language_analysis::is_function_path(path).then(|| {
            (
                path,
                file.revision(db).as_ref(),
                salp_bedrock::index_queries::mcfunction_analysis(db, file)
                    .document
                    .as_ref(),
            )
        })
    });
    FunctionPage {
        index: Arc::new(FunctionWorkspaceIndex::from_documents(documents)),
    }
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
        fn summary(index: &FunctionPages, names: &[&str]) -> Vec<String> {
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
        assert_eq!(
            summary(&updated, &names),
            summary(&FunctionPages(Box::new([Arc::new(rebuilt)])), &names)
        );
        assert!(updated.definition("f39").is_none());
        assert_eq!(updated.references("new").len(), 1);
    }

    #[test]
    fn function_pages_preserve_precedence_order_and_old_snapshots() {
        let mut db = SalpDatabase::default();
        let mut files: Vec<_> = (0..=PAGE_FILES)
            .map(|i| {
                let path = if i == 0 {
                    "BP/functions/same.mcfunction".to_owned()
                } else if i == PAGE_FILES {
                    "RP/functions/same.mcfunction".to_owned()
                } else {
                    format!("BP/other/{i}.json")
                };
                SourceFile::new(&db, path, "function same".into(), false)
            })
            .collect();
        let workspace = entity_workspace(&db, files.clone());
        let index = Arc::clone(&function_workspace_index(&db, workspace).index);
        let winner = |index: &FunctionPages| Arc::clone(&index.definition("same").unwrap().path);
        assert_eq!(index.definitions().count(), 1);
        assert_eq!(winner(&index).as_ref(), "BP/functions/same.mcfunction");
        assert_eq!(
            index
                .references("same")
                .iter()
                .map(|row| row.path.as_ref())
                .collect::<Vec<_>>(),
            [
                "BP/functions/same.mcfunction",
                "RP/functions/same.mcfunction"
            ]
        );
        files.remove(0);
        workspace.set_files(&mut db).to(files);
        let updated = &function_workspace_index(&db, workspace).index;
        assert_eq!(winner(updated).as_ref(), "RP/functions/same.mcfunction");
        assert_eq!(updated.references("same").len(), 1);
        assert_eq!(index.references("same").len(), 2);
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
        let mut files = vec![first];
        files.extend(
            (1..PAGE_FILES)
                .map(|i| SourceFile::new(&db, format!("BP/{i}.json"), "{}".into(), false)),
        );
        files.push(second);
        let workspace = entity_workspace(&db, files);
        let before = Arc::clone(&function_page(&db, workspace, 1).index);
        first.set_content(&mut db).to("function new".into());
        assert!(Arc::ptr_eq(
            &before,
            &function_page(&db, workspace, 1).index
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
