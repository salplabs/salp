//! What language features read of the project: Bedrock's index and the views
//! this engine derives from it.
//!
//! These functions keep nothing. State that outlives a request has one owner:
//! the index database, [`crate::Analysis`] or an open document.

mod file_kind;
mod functions;
mod json;
mod json_editor;
mod molang;
mod semantic_tokens;
mod validation;

pub use file_kind::{analysis_file_kind, AnalysisFileKind};
pub use functions::{FunctionIndex, FunctionPages, FunctionReferences};
pub use json::{
    json_analysis, json_diagnostics, json_index, json_parse, JsonAnalysisView, JsonDiagnosticEntry,
    JsonIndexView, JsonParseView,
};
#[cfg(test)]
pub(crate) use json_editor::pointer_path;
pub(crate) use json_editor::{
    json_editor_model, schema_reference_places, JsonEditorModelOptions, NoModel,
};
pub use json_editor::{validation_context_for_parsed, JsonEditorDiagnostic, JsonEditorModel};
pub(crate) use molang::EmbeddedParses;
pub use salp_bedrock::index_queries::{
    embedded_commands, index_snapshot as project_index, lang_analysis, mcfunction_analysis,
    parsed_document, IndexDatabase as SalpDatabase, IndexInputs, IndexSnapshot as ProjectIndexView,
    IndexWorkspace as ProjectWorkspaceInput, IndexWorkspaceInputs as ProjectWorkspaceInputs,
    ParsedDocument,
};
pub use salp_source::SourceFile;
pub(crate) use semantic_tokens::lang_tokens;
pub(crate) use validation::{active_schema, validation_context_of};
pub use validation::{built_document, validation_context};

/// The file type of `file` by its place in the project's packs.
pub(crate) fn file_definition(
    db: &SalpDatabase,
    workspace: Option<ProjectWorkspaceInput>,
    file: SourceFile,
) -> Option<&'static str> {
    with_pack_roots(db, workspace, |roots| {
        salp_bedrock::index_queries::file_definition(db, file, roots)
    })
}

/// [`file_definition`] if the path decides it, whatever the file contains.
pub(crate) fn path_definition(
    db: &SalpDatabase,
    workspace: Option<ProjectWorkspaceInput>,
    file: SourceFile,
) -> Option<&'static str> {
    with_pack_roots(db, workspace, |roots| {
        salp_bedrock::index_queries::classify_pack_file(db, file, roots).kind()
    })
}

fn with_pack_roots<T>(
    db: &SalpDatabase,
    workspace: Option<ProjectWorkspaceInput>,
    read: impl FnOnce(&salp_bedrock_catalog::PackRoots) -> T,
) -> T {
    match workspace {
        Some(workspace) => read(workspace.pack_roots(db)),
        None => read(&salp_bedrock_catalog::PackRoots::default()),
    }
}

#[cfg(test)]
pub(crate) use tests::test_workspace;

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    /// A project with packs in `BP` and `RP` for tests of single queries.
    pub(crate) fn test_workspace(
        db: &mut IndexInputs,
        files: Vec<SourceFile>,
    ) -> ProjectWorkspaceInput {
        ProjectWorkspaceInput::new(
            db,
            ProjectWorkspaceInputs {
                root_uri: "file:///workspace".into(),
                namespace: Some("demo".into()),
                target_version: Some("1.21.0".into()),
                behavior_pack: Some("BP".into()),
                resource_pack: Some("RP".into()),
                files,
                ..Default::default()
            },
        )
    }

    fn file(
        db: &mut IndexInputs,
        path: &str,
        text: impl Into<salp_revision::Revision>,
    ) -> SourceFile {
        SourceFile::new(db, path.into(), text.into(), false)
    }

    fn entity(identifier: &str) -> String {
        format!(r#"{{"minecraft:entity":{{"description":{{"identifier":"{identifier}"}}}}}}"#)
    }

    #[test]
    fn project_index_tracks_file_edits() {
        let mut db = SalpDatabase::default();
        let file = file(db.write(), "BP/functions/demo.mcfunction", "say hi\n");
        let workspace = test_workspace(db.write(), vec![file]);
        let first = Arc::clone(&project_index(&db, workspace).index);
        assert_eq!(first.paths().count(), 1);
        // Command text that declares nothing other files read keeps the index.
        file.set_revision(db.write(), "say bye\n".into());
        assert!(Arc::ptr_eq(&first, &project_index(&db, workspace).index));
        file.set_revision(db.write(), "tag @s add visible\n".into());
        assert_ne!(first, project_index(&db, workspace).index);
    }

    #[test]
    fn an_edited_index_equals_a_fresh_one_and_old_snapshots_keep_theirs() {
        let identifiers = |db: &SalpDatabase, workspace| {
            project_index(db, workspace)
                .index
                .schema_context()
                .reference_values(&salp_bedrock_catalog::IndexQuery {
                    kind: "entity".into(),
                    key: "identifier".into(),
                    ..Default::default()
                })
        };
        let project = |first: &str| {
            let mut db = SalpDatabase::default();
            let edited = file(db.write(), "BP/entities/a.json", entity(first));
            let untouched = file(db.write(), "BP/entities/b.json", entity("demo:b"));
            let workspace = test_workspace(db.write(), vec![edited, untouched]);
            (db, workspace, edited, untouched)
        };
        let (mut db, workspace, edited, untouched) = project("demo:a");
        let untouched_before = untouched.revision(&db).clone();
        // One snapshot has read the index before the edit; the other has not.
        let (read, unread) = (db.clone(), db.clone());
        identifiers(&read, workspace);
        edited.set_revision(db.write(), entity("demo:c").into());
        assert!(untouched_before.same(untouched.revision(&db)));
        let (fresh, fresh_workspace, ..) = project("demo:c");
        assert_eq!(
            identifiers(&db, workspace),
            identifiers(&fresh, fresh_workspace)
        );
        for snapshot in [read, unread] {
            let before = identifiers(&snapshot, workspace);
            assert!(before.iter().any(|value| value == "demo:a"));
            assert!(!before.iter().any(|value| value == "demo:c"));
        }
    }
}
