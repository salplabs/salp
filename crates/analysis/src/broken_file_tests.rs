//! What the rest of the project sees of a JSON file while typing has it broken.

use lsp_types::{
    PartialResultParams, Position, ReferenceContext, ReferenceParams, RenameParams,
    TextDocumentIdentifier, TextDocumentPositionParams, Uri, WorkDoneProgressParams,
};

use crate::jobs::run_diagnostics;
use crate::{Analysis, DocumentContentChange, LineIndex};

const ROOT: &str = "file:///broken";
const COW: &str = "BP/entities/cow.json";
const RULE: &str = "BP/spawn_rules/cow.json";

const COW_TEXT: &str = r#"{
  "format_version": "1.21.0",
  "minecraft:entity": {
    "description": { "identifier": "demo:cow" },
    "components": {}
  }
}"#;
const RULE_TEXT: &str = r#"{
  "format_version": "1.8.0",
  "minecraft:spawn_rules": {
    "description": { "identifier": "demo:cow", "population_control": "monster" },
    "conditions": []
  }
}"#;

fn uri(path: &str) -> String {
    format!("{ROOT}/{path}")
}

/// The project with the cow open, and its text.
struct Editor {
    analysis: Analysis,
    text: String,
    version: i32,
}

impl Editor {
    fn open(text: &str) -> Self {
        let mut analysis = Analysis::try_new().unwrap();
        let files = [(COW, text), (RULE, RULE_TEXT)];
        let project = crate::tests::test_snapshot(ROOT, &files);
        analysis.install_project(project).unwrap();
        analysis.open_document(uri(COW), "json".into(), 1, text.into(), false);
        Self {
            analysis,
            text: text.into(),
            version: 1,
        }
    }

    /// Replace the first `old` by `new`, as typing does.
    fn replace(&mut self, old: &str, new: &str) {
        let start = self.text.find(old).unwrap();
        let lines = LineIndex::new(&self.text);
        let position = |at| {
            let position = lines.position(&self.text, at);
            (position.line, position.character)
        };
        let range = (position(start), position(start + old.len()));
        self.version += 1;
        let change = DocumentContentChange {
            range: Some(range),
            text: new.into(),
        };
        let change = self
            .analysis
            .prepare_document_change(&uri(COW), self.version, vec![change])
            .unwrap();
        assert!(self.analysis.apply_document_change(change, false));
        self.text.replace_range(start..start + old.len(), new);
    }

    /// Whether the spawn rule's entity is reported as unknown.
    fn rule_misses_the_cow(&self) -> bool {
        let job = self.analysis.prepare_project_diagnostics(&uri(RULE));
        let findings = run_diagnostics(job.unwrap()).findings.unwrap();
        findings
            .iter()
            .any(|finding| finding.rule == "std/schema/unknown-reference")
    }

    fn at_the_rules_cow() -> TextDocumentPositionParams {
        let at = RULE_TEXT.find("demo:cow").unwrap() + 2;
        TextDocumentPositionParams {
            text_document: TextDocumentIdentifier {
                uri: uri(RULE).parse().unwrap(),
            },
            position: LineIndex::new(RULE_TEXT).position(RULE_TEXT, at),
        }
    }

    fn range(&self, start: usize, len: usize) -> lsp_types::Range {
        let lines = LineIndex::new(&self.text);
        let position = |at| -> Position { lines.position(&self.text, at) };
        lsp_types::Range::new(position(start), position(start + len))
    }

    /// Where the cow's own file is found to name it.
    fn places(&self) -> Vec<lsp_types::Range> {
        let cow: Uri = uri(COW).parse().unwrap();
        let references = self.analysis.references(ReferenceParams {
            text_document_position: Self::at_the_rules_cow(),
            work_done_progress_params: WorkDoneProgressParams::default(),
            partial_result_params: PartialResultParams::default(),
            context: ReferenceContext {
                include_declaration: true,
            },
        });
        let of_cow = references.into_iter().filter(|found| found.uri == cow);
        of_cow.map(|found| found.range).collect()
    }

    /// Where a rename from the spawn rule writes into the cow's file; `None`
    /// when it is refused.
    // lsp_types::WorkspaceEdit::changes keys are Uri (interior mutability).
    #[allow(clippy::mutable_key_type)]
    fn renamed(&self) -> Option<Vec<lsp_types::Range>> {
        let edit = self.analysis.rename(RenameParams {
            text_document_position: Self::at_the_rules_cow(),
            new_name: "demo:ox".into(),
            work_done_progress_params: WorkDoneProgressParams::default(),
        })?;
        let changes = edit.changes?;
        let edits = changes.get(&uri(COW).parse::<Uri>().unwrap())?;
        Some(edits.iter().map(|edit| edit.range).collect())
    }
}

#[test]
fn other_files_do_not_miss_the_names_of_a_file_being_typed_in() {
    let mut editor = Editor::open(COW_TEXT);
    editor
        .analysis
        .open_document(uri(RULE), "json".into(), 1, RULE_TEXT.into(), false);
    assert!(!editor.rule_misses_the_cow());
    // A name before the cow's, its quotes one after another.
    for (old, new) in [
        ("{\n", "{\n\"\n"),
        ("\"\n", "\"a\n"),
        ("\"a\n", "\"a\"\n"),
        ("\"a\"\n", "\"a\": 1\n"),
    ] {
        editor.replace(old, new);
        assert!(!editor.rule_misses_the_cow(), "{}", editor.text);
        let place = editor.range(editor.text.find("demo:cow").unwrap(), "demo:cow".len());
        assert_eq!(editor.places(), [place], "{}", editor.text);
        assert_eq!(editor.renamed(), Some(vec![place]), "{}", editor.text);
    }
    editor.replace("1\n", "1,\n");
    // Valid again, so a new name counts at once.
    editor.replace("demo:cow", "demo:pig");
    assert!(editor.rule_misses_the_cow());
}

#[test]
fn a_name_that_is_being_typed_has_no_place_until_the_file_is_valid() {
    let mut editor = Editor::open(COW_TEXT);
    editor
        .analysis
        .open_document(uri(RULE), "json".into(), 1, RULE_TEXT.into(), false);
    editor.replace("demo:cow\"", "demo:cow");
    editor.replace("demo:cow", "demo:cowx");
    assert!(!editor.rule_misses_the_cow());
    assert!(editor.places().is_empty());
    assert_eq!(editor.renamed(), None);
    editor.replace("demo:cowx", "demo:cow\"");
    assert_eq!(editor.places().len(), 1);
}

#[test]
fn closing_a_broken_file_and_a_change_on_disk_end_what_was_kept() {
    let broken = COW_TEXT.replace("\"components\"", "\"components");
    // Closed with the text it has on disk, and with another.
    for saved in [true, false] {
        let mut editor = Editor::open(COW_TEXT);
        editor.replace("\"components\"", "\"components");
        if saved {
            editor
                .analysis
                .apply_workspace_file_change(COW, Some(&broken), None);
            editor.analysis.commit_project_now();
        }
        assert!(!editor.rule_misses_the_cow());
        editor.analysis.close_document(&uri(COW));
        editor.analysis.commit_project_now();
        assert_eq!(editor.rule_misses_the_cow(), saved);
        editor
            .analysis
            .apply_workspace_file_change(COW, Some(&broken), None);
        editor.analysis.commit_project_now();
        assert!(editor.rule_misses_the_cow());
    }
    // One that was never valid since it was opened has the names it can have.
    let mut editor = Editor::open(&broken);
    editor.replace("{}", "{ }");
    assert!(editor.rule_misses_the_cow());
}

/// The rules that apply to a file, such as those for its `format_version`,
/// are the last valid ones too.
#[test]
fn a_broken_file_keeps_its_schema_context() {
    let mut editor = Editor::open(COW_TEXT);
    let context = |editor: &Editor| {
        let project = editor.analysis.project_input(&uri(COW)).unwrap();
        let file = editor.analysis.project_source_file(&uri(COW)).unwrap();
        salp_bedrock::index_queries::active_schema_context(&editor.analysis.db, project, file)
            .context
    };
    let valid = context(&editor);
    editor.replace("\"components\": {}", "\"components\": {");
    assert!(std::sync::Arc::ptr_eq(&valid, &context(&editor)));
    // A version typed meanwhile counts once the file is valid again.
    editor.replace("1.21.0", "1.21.10");
    assert!(std::sync::Arc::ptr_eq(&valid, &context(&editor)));
    editor.replace("\"components\": {", "\"components\": {}");
    assert!(!std::sync::Arc::ptr_eq(&valid, &context(&editor)));
}

/// Previews keep the blocks too.
#[test]
fn the_block_library_keeps_the_last_valid_blocks() {
    let mut analysis = Analysis::try_new().unwrap();
    let path = "RP/blocks.json";
    let text = r#"{"demo:lamp":{"textures":"lamp"}}"#;
    let project = crate::tests::test_snapshot(ROOT, &[(path, text)]);
    analysis.install_project(project).unwrap();
    analysis.open_document(uri(path), "json".into(), 1, text.into(), false);
    let end = Some(((0, 32), (0, 33)));
    let change = DocumentContentChange {
        range: end,
        text: String::new(),
    };
    let change = analysis
        .prepare_document_change(&uri(path), 2, vec![change])
        .unwrap();
    assert!(analysis.apply_document_change(change, false));
    let layer = analysis.pack_layer().unwrap();
    let (library, _) = salp_bedrock::Layers::new(Some(&layer), None).world_blocks();
    let lamp = library.block("demo:lamp").expect("the last valid block");
    assert_eq!(lamp.texture.as_deref(), Some("lamp"));
    assert!(library.diagnostics.iter().all(|found| found.source != path));
}
