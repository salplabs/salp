//! Read-only semantic plans retain exact source inputs; hosts choose their journaled effect boundary.
use crate::{documents::Document, features::Symbol, Analysis, Language, LineIndex};
use lsp_types::{
    CodeActionContext, CodeActionOrCommand, CodeActionParams, DocumentChangeOperation,
    DocumentChanges, Position, Range, ResourceOp, TextDocumentIdentifier, TextEdit, WorkspaceEdit,
};
use std::collections::{hash_map::DefaultHasher, BTreeMap};
use std::hash::{Hash, Hasher};

#[derive(Debug, Clone, Hash)]
pub struct SemanticTextChange {
    pub path: String,
    pub expected_source: Option<String>,
    pub source: String,
}
#[derive(Debug, Clone, Hash)]
pub enum SemanticResourceOperation {
    Rename { from: String, to: String },
    Create { path: String },
    Delete { path: String },
}
#[derive(Debug, Clone, Hash)]
pub struct SemanticEditPlan {
    pub revision: u64,
    pub title: String,
    pub changes: Vec<SemanticTextChange>,
    pub resources: Vec<SemanticResourceOperation>,
    pub coverage: String,
}
#[derive(Debug)]
pub struct SemanticActionPlan {
    pub id: String,
    pub title: String,
    pub preferred: bool,
    pub plan: Option<SemanticEditPlan>,
    pub unavailable: Option<String>,
}

impl Analysis {
    fn with_semantic_document<T>(&self, uri: &str, run: impl FnOnce(&Document) -> T) -> Option<T> {
        if let Some(document) = self.document(uri) {
            document.ensure_analysis_with_db(&self.bedrock, Some(&self.db), self.source_file(uri));
            return Some(run(document));
        }
        let file = self.project_source_file(uri)?;
        let document = self.new_document(
            uri,
            String::new(),
            0,
            file.revision(&self.db).clone(),
            None,
            Some(crate::documents::DocumentInput {
                file,
                workspace: self.project_input(uri),
            }),
        );
        document.ensure_analysis_with_db(&self.bedrock, Some(&self.db), Some(file));
        Some(run(&document))
    }
    pub fn semantic_rename_plan(
        &self,
        uri: &str,
        position: (u32, u32),
        new_name: &str,
    ) -> Result<SemanticEditPlan, String> {
        if new_name.is_empty()
            || new_name.len() > 256
            || new_name
                .chars()
                .any(|c| c.is_whitespace() || crate::handlers::navigation::requires_json_escape(c))
        {
            return Err("new_name must be a nonempty symbol without whitespace, quotes or escapes (at most 256 bytes).".into());
        }
        let edit = self.with_semantic_document(uri, |document| -> Result<WorkspaceEdit, String> {
            let position = Position::new(position.0, position.1);
            let offset = strict_offset(&document.text, position).ok_or("Invalid rename position.")?;
            match self.symbol_at(document, offset) {
                Some(Symbol::MolangArgument { .. } | Symbol::Typed { .. } | Symbol::Function { .. } | Symbol::Translation { .. } | Symbol::ShortName { .. }) => {},
                _ => return Err("Semantic rename is unavailable at this position; plain word replacement is not a rename plan.".into()),
            }
            self.rename_document_symbol(document, offset, new_name, false).ok_or("Rename was rejected by language semantics or an existing-name/path collision.".into())
        }).ok_or("The project source is unavailable.")??;
        self.compile_semantic_edit(format!("Rename to {new_name}"), edit)
    }
    pub fn semantic_code_action_plans(
        &self,
        uri: &str,
        range: ((u32, u32), (u32, u32)),
    ) -> Result<Vec<SemanticActionPlan>, String> {
        let range = Range::new(
            Position::new(range.0 .0, range.0 .1),
            Position::new(range.1 .0, range.1 .1),
        );
        self.with_semantic_document(uri, |document| {
            let start =
                strict_offset(&document.text, range.start).ok_or("Invalid action range.")?;
            let end = strict_offset(&document.text, range.end).ok_or("Invalid action range.")?;
            if start > end {
                return Err("Invalid action range.".into());
            }
            if !matches!(
                document.language,
                Language::Json | Language::Lang | Language::Extension
            ) {
                return Ok(Vec::new());
            }
            let job = self
                .prepare_document_diagnostics(uri)
                .or_else(|| self.prepare_project_diagnostics(uri))
                .ok_or("Diagnostics are unavailable for code actions.")?;
            let result = crate::run_diagnostics(job);
            let findings = result
                .findings
                .ok_or("Diagnostics were cancelled; retry code actions.")?;
            if result.source.as_ref() != document.text.as_ref() {
                return Err("Diagnostic source changed; retry code actions.".into());
            }
            let diagnostics = crate::findings_to_lsp(&document.text, &findings)
                .into_iter()
                .filter(|diagnostic| {
                    diagnostic.range.start <= range.end && diagnostic.range.end >= range.start
                })
                .collect::<Vec<_>>();
            let params = CodeActionParams {
                text_document: TextDocumentIdentifier {
                    uri: uri.parse().map_err(|_| "Invalid project URI.")?,
                },
                range,
                context: CodeActionContext {
                    diagnostics: diagnostics.clone(),
                    ..Default::default()
                },
                work_done_progress_params: Default::default(),
                partial_result_params: Default::default(),
            };
            let mut actions = self.semantic_quick_fixes(document, &params);
            if document.language == Language::Json {
                actions.extend(crate::diagnostics::json_code_actions(
                    uri,
                    &document.text,
                    &findings,
                    &diagnostics,
                ));
            }
            if document.language == Language::Extension {
                actions.extend(crate::features::projected::code_actions(
                    document,
                    &findings,
                    &diagnostics,
                ));
            }
            if actions.len() > 100 {
                return Err("More than 100 actions are available; narrow the range.".into());
            }
            let mut plans = Vec::new();
            let mut budget = 0;
            for action in actions {
                let (title, preferred, plan, unavailable) = match action {
                    CodeActionOrCommand::Command(command) => (
                        command.title,
                        false,
                        None,
                        Some(
                            "Command execution is not supported by this text-plan boundary.".into(),
                        ),
                    ),
                    CodeActionOrCommand::CodeAction(action) => {
                        let reason =
                            action.disabled.map(|disabled| disabled.reason).or_else(|| {
                                action.command.as_ref().map(|_| {
                                    "Actions requiring command execution are not supported.".into()
                                })
                            });
                        let planned = if reason.is_none() {
                            action
                                .edit
                                .map(|edit| self.compile_semantic_edit(action.title.clone(), edit))
                                .transpose()
                        } else {
                            Ok(None)
                        };
                        match planned {
                            Ok(plan) => (
                                action.title,
                                action.is_preferred.unwrap_or(false),
                                plan,
                                reason,
                            ),
                            Err(error) => (action.title, false, None, Some(error)),
                        }
                    }
                };
                budget += plan
                    .as_ref()
                    .map(|plan| {
                        plan.changes
                            .iter()
                            .map(|change| {
                                change.expected_source.as_ref().map_or(0, String::len)
                                    + change.source.len()
                            })
                            .sum::<usize>()
                    })
                    .unwrap_or(0);
                if budget > 2_000_000 {
                    return Err(
                        "Code action plans exceed the 2 MB source budget; narrow the range.".into(),
                    );
                }
                let mut hash = DefaultHasher::new();
                uri.hash(&mut hash);
                self.project_revision().hash(&mut hash);
                title.hash(&mut hash);
                plan.hash(&mut hash);
                unavailable.hash(&mut hash);
                let id = format!("action:{}:{:016x}", self.project_revision(), hash.finish());
                plans.push(SemanticActionPlan {
                    id,
                    title,
                    preferred,
                    plan,
                    unavailable,
                });
            }
            Ok(plans)
        })
        .ok_or("The project source is unavailable.")?
    }
    fn compile_semantic_edit(
        &self,
        title: String,
        edit: WorkspaceEdit,
    ) -> Result<SemanticEditPlan, String> {
        let mut edits = BTreeMap::<String, Vec<TextEdit>>::new();
        for (uri, changes) in edit.changes.unwrap_or_default() {
            edits.entry(uri.to_string()).or_default().extend(changes);
        }
        let mut resources = Vec::new();
        let mut creates = std::collections::BTreeSet::new();
        let project_path = |uri: &str| {
            self.relative_path(uri)
                .filter(|path| !path.is_empty() && !path.split('/').any(|part| part == ".."))
                .ok_or_else(|| {
                    "A semantic operation targets a source outside the project.".to_owned()
                })
        };
        let mut collect = |change: lsp_types::TextDocumentEdit| -> Result<(), String> {
            let uri = change.text_document.uri.to_string();
            // Version checks are backed by exact source snapshots below; annotated edits requiring confirmation are not silently admitted.
            for edit in change.edits {
                match edit {
                    lsp_types::OneOf::Left(edit) => {
                        edits.entry(uri.clone()).or_default().push(edit)
                    }
                    lsp_types::OneOf::Right(_) => {
                        return Err("Annotated edits requiring confirmation are unsupported.".into())
                    }
                }
            }
            Ok(())
        };
        match edit.document_changes {
            Some(DocumentChanges::Edits(changes)) => {
                for change in changes {
                    collect(change)?;
                }
            }
            Some(DocumentChanges::Operations(changes)) => {
                for change in changes {
                    match change {
                        DocumentChangeOperation::Edit(change) => collect(change)?,
                        DocumentChangeOperation::Op(ResourceOp::Rename(change)) => {
                            resources.push(SemanticResourceOperation::Rename {
                                from: project_path(change.old_uri.as_str())?,
                                to: project_path(change.new_uri.as_str())?,
                            })
                        }
                        DocumentChangeOperation::Op(ResourceOp::Create(change)) => {
                            let path = project_path(change.uri.as_str())?;
                            creates.insert(path.clone());
                            resources.push(SemanticResourceOperation::Create { path });
                        }
                        DocumentChangeOperation::Op(ResourceOp::Delete(change)) => {
                            resources.push(SemanticResourceOperation::Delete {
                                path: project_path(change.uri.as_str())?,
                            })
                        }
                    }
                }
            }
            None => {}
        }
        if edits.len() > 100 {
            return Err("Semantic plan exceeds 100 text files; narrow the operation.".into());
        }
        let mut changes = Vec::new();
        let mut budget = 0;
        for (uri, mut edits) in edits {
            let path = project_path(&uri)?;
            let expected_source = self
                .document(&uri)
                .map(|document| document.text.to_string())
                .or_else(|| {
                    self.project_source_file(&uri)
                        .map(|file| file.revision(&self.db).to_string())
                });
            if expected_source.is_none() && !creates.contains(&path) {
                return Err(format!("The retained source for {path} is unavailable."));
            }
            let source = expected_source.as_deref().unwrap_or("");
            edits.sort_by(|a, b| {
                b.range
                    .start
                    .cmp(&a.range.start)
                    .then_with(|| b.range.end.cmp(&a.range.end))
            });
            let mut next = source.to_owned();
            let mut previous = source.len();
            let mut previous_start = None;
            for edit in edits {
                let start = strict_offset(source, edit.range.start)
                    .ok_or("Invalid semantic text range.")?;
                let end =
                    strict_offset(source, edit.range.end).ok_or("Invalid semantic text range.")?;
                if start > end || end > previous || previous_start == Some(start) {
                    return Err("Semantic edits overlap or have invalid ranges.".into());
                }
                next.replace_range(start..end, &edit.new_text);
                previous = start;
                previous_start = Some(start);
            }
            budget += source.len() + next.len();
            if budget > 2_000_000 {
                return Err(
                    "Semantic plan exceeds the 2 MB source budget; narrow the operation.".into(),
                );
            }
            if expected_source.as_deref() != Some(next.as_str()) {
                changes.push(SemanticTextChange {
                    path,
                    expected_source,
                    source: next,
                });
            }
        }
        Ok(SemanticEditPlan { revision: self.project_revision(), title, changes, resources, coverage: "Existing language semantics only: typed JSON and scoped translation/function edits. Word-matching fallbacks are excluded; unsupported languages/relationships remain outside coverage. Resource operations are previewed; text-only batch application rejects them before effects.".into() })
    }
}
fn strict_offset(source: &str, position: Position) -> Option<usize> {
    let lines = LineIndex::new(source);
    let offset = lines.offset(source.len(), position);
    (source.is_char_boundary(offset) && lines.position(source, offset) == position)
        .then_some(offset)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{WorkspaceFileEntry, WorkspaceSnapshot};
    const CONFIG: &str = r#"{"name":"test","packs":{"behaviorPack":"BP","resourcePack":"RP"}}"#;

    fn setup(files: &[(&str, &str)]) -> Analysis {
        let mut analysis = Analysis::try_new().unwrap();
        analysis
            .install_project(WorkspaceSnapshot {
                root_uri: "file:///project".into(),
                config_source: CONFIG.into(),
                files: files
                    .iter()
                    .map(|(path, source)| WorkspaceFileEntry {
                        bytes: None,
                        path: (*path).into(),
                        source: (*source).into(),
                    })
                    .collect(),
                revision: 0,
            })
            .unwrap();
        analysis
    }
    fn entity(id: &str) -> String {
        format!(
            r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"{id}"}}}}}}"#
        )
    }
    #[test]
    /// A rename is offered only when every occurrence is authored text: an
    /// occurrence a plugin generated has nothing to edit, and renaming the
    /// rest would leave it behind.
    fn renames_are_refused_when_an_occurrence_is_only_in_a_build_output() {
        let source = entity("demo:cow");
        let client = r#"{"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:cow"}}}"#;
        let mut analysis = setup(&[
            ("BP/entities/cow.json", &source),
            ("RP/entity/cow.json", client),
        ]);
        let store = salp_source::ArtifactStore::new();
        analysis.share_artifacts(std::sync::Arc::clone(&store), None);
        let position = (0, source.find("demo:cow").unwrap() as u32 + 2);
        assert!(analysis
            .semantic_rename_plan("file:///project/BP/entities/cow.json", position, "demo:pig")
            .is_ok());
        store.publish_outputs(
            store.begin_outputs(),
            salp_source::OutputProvenance::Development {
                config: CONFIG.into(),
                editor: None,
            },
            vec![salp_source::EffectiveOutput {
                path: "RP/entity/generated.json".into(),
                text: client.into(),
                authored: None,
                inputs: Vec::new(),
                global: false,
            }],
        );
        analysis.commit_project_now();
        assert!(analysis
            .semantic_rename_plan("file:///project/BP/entities/cow.json", position, "demo:pig")
            .is_err());
    }

    #[test]
    fn rename_plans_bind_exact_closed_sources_keep_kinds_and_reject_collisions() {
        let source = entity("demo:cow");
        let client = r#"{"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:cow"}}}"#;
        let item = r#"{"format_version":"1.21.0","minecraft:item":{"description":{"identifier":"demo:cow"}}}"#;
        let mut analysis = setup(&[
            ("BP/entities/cow.json", &source),
            ("RP/entity/cow.json", client),
            ("BP/items/cow.json", item),
        ]);
        let position = (0, source.find("demo:cow").unwrap() as u32 + 2);
        let before = analysis.project_revision();
        let plan = analysis
            .semantic_rename_plan("file:///project/BP/entities/cow.json", position, "demo:pig")
            .unwrap();
        assert_eq!(plan.revision, before);
        assert_eq!(plan.changes.len(), 2);
        assert!(plan.changes.iter().all(|change| change
            .expected_source
            .as_ref()
            .unwrap()
            .contains("demo:cow")
            && change.source.contains("demo:pig")));
        assert!(!plan
            .changes
            .iter()
            .any(|change| change.path.contains("items")));
        assert_eq!(analysis.project_revision(), before);
        assert!(analysis
            .document_info("file:///project/BP/entities/cow.json")
            .is_none());
        analysis.apply_workspace_file_change(
            "BP/entities/pig.json",
            Some(&entity("demo:pig")),
            None,
        );
        analysis.commit_project_now();
        assert!(analysis
            .semantic_rename_plan("file:///project/BP/entities/cow.json", position, "demo:pig")
            .unwrap_err()
            .contains("collision"));
    }
    #[test]
    fn renaming_a_call_before_diagnostics_moves_the_callee() {
        let uri = "file:///project/BP/functions/start.mcfunction";
        let source = "function demo/go\n";
        let mut analysis = setup(&[
            ("BP/functions/start.mcfunction", source),
            ("BP/functions/demo/go.mcfunction", "say go\n"),
        ]);
        analysis.open_document(uri.into(), "mcfunction".into(), 1, source.into(), true);
        let edit = analysis
            .rename(lsp_types::RenameParams {
                text_document_position: lsp_types::TextDocumentPositionParams::new(
                    TextDocumentIdentifier::new(uri.parse().unwrap()),
                    Position::new(0, 11),
                ),
                new_name: "demo/run".into(),
                work_done_progress_params: Default::default(),
            })
            .unwrap();
        let Some(DocumentChanges::Operations(operations)) = edit.document_changes else {
            panic!("expected a file rename");
        };
        let moved: Vec<_> = operations
            .iter()
            .filter_map(|op| match op {
                DocumentChangeOperation::Op(ResourceOp::Rename(file)) => {
                    Some(file.old_uri.as_str())
                }
                _ => None,
            })
            .collect();
        assert_eq!(moved, ["file:///project/BP/functions/demo/go.mcfunction"]);
    }

    #[test]
    fn renaming_a_call_in_a_new_file_never_leaves_it_stale() {
        let uri = "file:///project/BP/functions/start.mcfunction";
        let mut analysis = setup(&[("BP/functions/demo/go.mcfunction", "say go\n")]);
        analysis.open_document(
            uri.into(),
            "mcfunction".into(),
            1,
            "function demo/go\n".into(),
            true,
        );
        let rename = |analysis: &Analysis| {
            analysis.rename(lsp_types::RenameParams {
                text_document_position: lsp_types::TextDocumentPositionParams::new(
                    TextDocumentIdentifier::new(uri.parse().unwrap()),
                    Position::new(0, 11),
                ),
                new_name: "demo/run".into(),
                work_done_progress_params: Default::default(),
            })
        };
        let check = |edit: lsp_types::WorkspaceEdit| {
            let Some(DocumentChanges::Operations(operations)) = edit.document_changes else {
                panic!("expected a file rename");
            };
            assert!(
                operations
                    .iter()
                    .any(|op| matches!(op, DocumentChangeOperation::Edit(edit)
                if edit.text_document.uri.as_str() == uri && edit.edits.len() == 1)),
                "{operations:?}"
            );
        };
        assert!(rename(&analysis).is_none());
        analysis.commit_project_now();
        check(rename(&analysis).unwrap());
    }

    #[test]
    fn identifier_renames_update_explicit_translation_references() {
        for (folder, kind, prefix) in [
            ("items", "item", "item"),
            ("entities", "entity", "entity"),
            ("blocks", "block", "tile"),
        ] {
            let path = format!("BP/{folder}/sword.json");
            let key = format!("{prefix}.demo:sword.name");
            let source = serde_json::json!({
                "format_version": "1.21.0",
                (format!("minecraft:{kind}")): {
                    "description": {"identifier": "demo:sword"},
                    "components": {"minecraft:display_name": {"value": key}},
                },
            })
            .to_string();
            let ui = format!(r#"{{"title":"{key}"}}"#);
            let lang = format!("{key}=Sword\n");
            let files = [
                (path.as_str(), source.as_str()),
                ("RP/ui/demo.json", &ui),
                ("RP/texts/en_US.lang", &lang),
            ];
            let analysis = setup(&files);
            let plan = analysis
                .semantic_rename_plan(
                    &format!("file:///project/{path}"),
                    (0, source.find(r#""demo:sword""#).unwrap() as u32 + 2),
                    "demo:blade",
                )
                .unwrap();
            for (file, before) in files {
                let change = plan
                    .changes
                    .iter()
                    .find(|change| change.path == file)
                    .unwrap();
                assert_eq!(
                    change.source,
                    before.replace("demo:sword", "demo:blade"),
                    "{file}"
                );
            }
        }
    }

    #[test]
    fn translation_renames_do_not_break_json_references() {
        let uri = "file:///project/RP/texts/en_US.lang";
        let source = "tile.demo.name=Demo\n";
        let json = r#"{"title":"tile.demo.name"}"#;
        let mut analysis = setup(&[("RP/texts/en_US.lang", source), ("RP/ui/demo.json", json)]);
        analysis.open_document(uri.into(), "lang".into(), 1, source.into(), false);
        let mut invalid = Vec::new();
        for name in ["tile.safe", r#"tile.new"name"#, r"tile.new\name"] {
            let edit = analysis.rename(lsp_types::RenameParams {
                text_document_position: lsp_types::TextDocumentPositionParams::new(
                    TextDocumentIdentifier::new(uri.parse().unwrap()),
                    Position::new(0, 3),
                ),
                new_name: name.into(),
                work_done_progress_params: Default::default(),
            });
            let Some(edit) = edit else {
                assert_ne!(name, "tile.safe");
                continue;
            };
            let json_uri: lsp_types::Uri = "file:///project/RP/ui/demo.json".parse().unwrap();
            let change = &edit.changes.as_ref().unwrap()[&json_uri][0];
            let mut edited = json.to_owned();
            let lines = LineIndex::new(json);
            let start = lines.offset(json.len(), change.range.start);
            let end = lines.offset(json.len(), change.range.end);
            edited.replace_range(start..end, &change.new_text);
            if serde_json::from_str::<serde_json::Value>(&edited).unwrap_or_default()["title"]
                != name
            {
                invalid.push(edited);
            }
        }
        assert!(invalid.is_empty(), "{invalid:?}");
    }

    #[test]
    fn word_renames_do_not_insert_raw_escapes_into_json() {
        let uri = "file:///project/plain.json";
        let source = r#"{"title":"foo"}"#;
        let mut analysis = setup(&[("plain.json", source)]);
        analysis.open_document(uri.into(), "json".into(), 1, source.into(), false);
        let rename = |name: &str| {
            analysis.rename(lsp_types::RenameParams {
                text_document_position: lsp_types::TextDocumentPositionParams::new(
                    TextDocumentIdentifier::new(uri.parse().unwrap()),
                    Position::new(0, 11),
                ),
                new_name: name.into(),
                work_done_progress_params: Default::default(),
            })
        };
        assert!(rename("bar").is_some());
        assert!(rename(r#"a"b"#).is_none());
    }

    #[test]
    fn word_renames_leave_json_escape_sequences_intact() {
        let uri: lsp_types::Uri = "file:///project/plain.json".parse().unwrap();
        let source = r#"{"title":"n","detail":"\n"}"#;
        let edits = [
            Analysis::try_new().unwrap(),
            setup(&[("plain.json", source)]),
        ]
        .map(|mut analysis| {
            analysis.open_document(uri.as_str().into(), "json".into(), 1, source.into(), false);
            let edit = analysis
                .rename(lsp_types::RenameParams {
                    text_document_position: lsp_types::TextDocumentPositionParams::new(
                        TextDocumentIdentifier::new(uri.clone()),
                        Position::new(0, 10),
                    ),
                    new_name: "x".into(),
                    work_done_progress_params: Default::default(),
                })
                .unwrap();
            edit.changes.unwrap().remove(&uri).unwrap()
        });
        let title = TextEdit::new(
            Range::new(Position::new(0, 10), Position::new(0, 11)),
            "x".into(),
        );
        assert_eq!(edits, [vec![title.clone()], vec![title]]);
    }

    #[test]
    fn typed_renames_do_not_insert_raw_escapes_into_json() {
        let uri = "file:///project/BP/entities/cow.json";
        let source = entity("demo:cow");
        let mut analysis = setup(&[("BP/entities/cow.json", &source)]);
        let offset = source.find("demo:cow").unwrap() as u32 + 2;
        analysis.open_document(uri.into(), "json".into(), 1, source, false);
        for name in ["demo:pig", r#"demo:p"ig"#, r"demo:p\ig"] {
            let edit = analysis.rename(lsp_types::RenameParams {
                text_document_position: lsp_types::TextDocumentPositionParams::new(
                    TextDocumentIdentifier::new(uri.parse().unwrap()),
                    Position::new(0, offset),
                ),
                new_name: name.into(),
                work_done_progress_params: Default::default(),
            });
            assert_eq!(edit.is_some(), name == "demo:pig", "{name}");
        }
    }

    #[test]
    fn renaming_an_inherited_model_changes_its_half_of_the_key() {
        let entity = |geometry: &str| {
            format!(
                r#"{{"format_version":"1.10.0","minecraft:client_entity":{{"description":{{"identifier":"demo:mob","geometry":{{"default":"{geometry}"}}}}}}}}"#
            )
        };
        let king = r#"{"format_version":"1.8.0","geometry.king:geometry.knight":{"bones":[]}}"#;
        let knight = r#"{"format_version":"1.8.0","geometry.knight":{"bones":[]}}"#;
        let rename = |old: &str, new: &str| {
            let source = entity(old);
            let analysis = setup(&[
                ("RP/entity/mob.json", &source),
                ("RP/models/entity/king.json", king),
                ("RP/models/entity/knight.json", knight),
            ]);
            let at = source.find(old).unwrap() as u32 + 2;
            let plan = analysis
                .semantic_rename_plan("file:///project/RP/entity/mob.json", (0, at), new)
                .unwrap();
            let changes = plan.changes.into_iter();
            changes.map(|change| change.source).collect::<Vec<_>>()
        };
        assert_eq!(
            rename("geometry.knight", "geometry.squire"),
            [
                entity("geometry.squire"),
                king.replace("knight", "squire"),
                knight.replace("knight", "squire"),
            ]
        );
        assert_eq!(
            rename("geometry.king", "geometry.queen"),
            [entity("geometry.queen"), king.replace("king", "queen")]
        );
    }

    #[test]
    fn typed_rename_plans_exclude_non_json_word_matches() {
        let source = format!(
            r#"{{/* "demo:cow" stays */"note":"demo:cow",{}"#,
            &entity("demo:cow")[1..]
        );
        let client = r#"{"note":"demo:cow","format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:cow"}}}"#;
        let analysis = setup(&[
            ("BP/entities/cow.json", &source),
            ("RP/entity/cow.json", client),
            (
                "BP/functions/chat.mcfunction",
                "# demo:cow is just a comment\nsay demo:cow\n",
            ),
            ("RP/texts/en_US.lang", "message=demo:cow\n"),
            (
                "BP/expression.molang",
                "// demo:cow is just a comment\nreturn 1.0;\n",
            ),
        ]);
        let plan = analysis
            .semantic_rename_plan(
                "file:///project/BP/entities/cow.json",
                (0, source.rfind("demo:cow").unwrap() as u32 + 2),
                "demo:pig",
            )
            .unwrap();
        assert_eq!(
            plan.changes
                .iter()
                .map(|change| change.path.as_str())
                .collect::<Vec<_>>(),
            vec!["BP/entities/cow.json", "RP/entity/cow.json"]
        );
        for change in &plan.changes {
            assert_eq!(
                change.source,
                change
                    .expected_source
                    .as_ref()
                    .unwrap()
                    .replace(r#""identifier":"demo:cow""#, r#""identifier":"demo:pig""#)
            );
        }
        assert_eq!(
            plan.changes[0].expected_source.as_deref(),
            Some(source.as_str())
        );
        assert_eq!(plan.changes[1].expected_source.as_deref(), Some(client));
    }

    #[test]
    fn function_resource_moves_are_previewed_and_existing_targets_are_rejected() {
        let source = "function demo/old\n";
        let mut analysis = setup(&[
            ("BP/functions/start.mcfunction", source),
            ("BP/functions/demo/old.mcfunction", "say old\n"),
        ]);
        let plan = analysis
            .semantic_rename_plan(
                "file:///project/BP/functions/start.mcfunction",
                (0, 12),
                "demo/new",
            )
            .unwrap();
        assert!(plan
            .changes
            .iter()
            .any(|change| change.source == "function demo/new\n"));
        assert!(
            matches!(&plan.resources[0], SemanticResourceOperation::Rename { from, to } if from == "BP/functions/demo/old.mcfunction" && to == "BP/functions/demo/new.mcfunction")
        );
        analysis.apply_workspace_file_change(
            "BP/functions/demo/new.mcfunction",
            Some("say existing\n"),
            None,
        );
        analysis.commit_project_now();
        assert!(analysis
            .semantic_rename_plan(
                "file:///project/BP/functions/start.mcfunction",
                (0, 12),
                "demo/new"
            )
            .is_err());
    }
    #[test]
    fn plain_words_invalid_positions_and_source_escape_names_are_not_rename_plans() {
        let analysis = setup(&[("BP/entities/cow.json", r#"{"untyped":"arbitrary"}"#)]);
        for (position, name) in [((0, 15), "new"), ((100, 1), "new"), ((0, 15), "bad\"name")] {
            assert!(analysis
                .semantic_rename_plan("file:///project/BP/entities/cow.json", position, name)
                .is_err());
        }
    }
    #[test]
    fn semantic_edit_compilation_rejects_overlap_and_outside_project_edits() {
        let analysis = setup(&[("BP/functions/test.mcfunction", "say hello\n")]);
        let uri = "file:///project/BP/functions/test.mcfunction"
            .parse()
            .unwrap();
        let range = Range::new(Position::new(0, 4), Position::new(0, 9));
        let edit = WorkspaceEdit {
            changes: Some(std::collections::HashMap::from([(
                uri,
                vec![
                    TextEdit::new(range, "one".into()),
                    TextEdit::new(range, "two".into()),
                ],
            )])),
            ..Default::default()
        };
        assert!(analysis
            .compile_semantic_edit("test".into(), edit)
            .unwrap_err()
            .contains("overlap"));
        let edit = WorkspaceEdit {
            changes: Some(std::collections::HashMap::from([(
                "file:///outside/secret".parse().unwrap(),
                vec![TextEdit::new(range, "x".into())],
            )])),
            ..Default::default()
        };
        assert!(analysis
            .compile_semantic_edit("test".into(), edit)
            .unwrap_err()
            .contains("outside"));
    }
    #[test]
    fn diagnostic_actions_have_stable_ids_and_exact_source_preconditions() {
        let source = r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:cow"},"components":{"minecraft:health":{"value":"wrong"}}}}"#;
        let analysis = setup(&[("BP/entities/cow.json", source)]);
        let path = "file:///project/BP/entities/cow.json";
        let actions = analysis
            .semantic_code_action_plans(path, ((0, 0), (0, source.len() as u32)))
            .unwrap();
        let again = analysis
            .semantic_code_action_plans(path, ((0, 0), (0, source.len() as u32)))
            .unwrap();
        assert!(!actions.is_empty(), "expected a supported diagnostic fix");
        assert_eq!(
            actions.iter().map(|action| &action.id).collect::<Vec<_>>(),
            again.iter().map(|action| &action.id).collect::<Vec<_>>()
        );
        assert!(actions
            .iter()
            .filter_map(|action| action.plan.as_ref())
            .flat_map(|plan| &plan.changes)
            .all(|change| change.expected_source.as_deref() == Some(source)));
        assert!(analysis.document_info(path).is_none());
    }

    #[test]
    fn projected_quick_fixes_plan_against_closed_project_sources() {
        let source =
            "format_version: 1.21.70\nminecraft:entity:\n  description: {identifier: TRUE}\n";
        let path = "BP/entities/cow.yaml";
        let mut analysis = setup(&[(path, source)]);
        analysis.set_languages(crate::Languages::yaml());
        let uri = "file:///project/BP/entities/cow.yaml";
        let actions = analysis
            .semantic_code_action_plans(uri, ((2, 28), (2, 32)))
            .unwrap();
        let plan = actions
            .iter()
            .find(|action| action.title == "Quote as string")
            .and_then(|action| action.plan.as_ref())
            .unwrap();
        assert_eq!(plan.changes[0].path, path);
        assert_eq!(plan.changes[0].expected_source.as_deref(), Some(source));
        assert_eq!(plan.changes[0].source, source.replace("TRUE", "'TRUE'"));
    }
}
