//! mcfunction documents, including JSON embedded in command arguments.

use std::collections::HashMap;

use lsp_types::{
    CodeAction, CodeActionKind, CodeActionOrCommand, CompletionItem, Diagnostic, DocumentLink,
    Hover, Position, SignatureHelp, TextEdit, Uri, WorkspaceEdit,
};

use super::{
    embedded_json_at, embedded_json_completion, embedded_json_hover, CompletionRequest,
    LanguageFeatures, Symbol,
};
use crate::analysis::Analysis;
use crate::documents::{byte_range_with_index, word_at, Document};
use crate::json_document::full_range_with_index;
use crate::mcfunction::LspSchemaValueProvider;

pub(super) struct Mcfunction;

impl LanguageFeatures for Mcfunction {
    fn completion(
        &self,
        analysis: &Analysis,
        request: &CompletionRequest<'_>,
    ) -> (Vec<CompletionItem>, bool) {
        let document = request.document;
        let text = &document.text;
        let snapshot = document.effective_snapshot();
        let standalone = snapshot.standalone_command();
        let service = &analysis.services(request.uri).mcfunction;
        if let Some((embedded, inner)) = embedded_json_at(
            service,
            text,
            &snapshot.line_index,
            std::slice::from_ref(standalone),
            snapshot.position_to_offset(text, request.position),
        ) {
            // Inside an embedded JSON argument only JSON completion applies.
            let result = embedded_json_completion(analysis, request, &embedded, inner);
            return (result.items.into_vec(), result.is_incomplete);
        }
        // standalone_command also supplies a current index while background
        // analysis is pending; the lightweight snapshot has no retained index.
        let index = standalone.index.as_ref();
        let provider = LspSchemaValueProvider::new(
            analysis.bedrock.as_ref(),
            analysis.project_index_handle(request.uri),
        )
        .with_document_index(index)
        .with_only_name(request.only_label);
        let list = if request.include_documentation {
            service.completions_with_index_with_documentation(
                text,
                index,
                request.position,
                &provider,
            )
        } else {
            service.completions_with_index(text, index, request.position, &provider)
        };
        (list.items, list.is_incomplete)
    }

    fn hover(&self, analysis: &Analysis, document: &Document, position: Position) -> Option<Hover> {
        let text = &document.text;
        let snapshot = document.effective_snapshot();
        let standalone = snapshot.standalone_command();
        let offset = snapshot.position_to_offset(text, position);
        if let Some((embedded, inner)) = embedded_json_at(
            &analysis.services(&document.uri).mcfunction,
            text,
            &snapshot.line_index,
            std::slice::from_ref(standalone),
            offset,
        ) {
            return embedded_json_hover(analysis, text, &snapshot.line_index, &embedded, inner);
        }
        let index = standalone.index.as_ref();
        // Function refs share the schema reference-hover cards used for JSON
        // (`Function · path`, Go to file). Navigation still comes from
        // `function_reference_at` / the workspace index.
        let provider = LspSchemaValueProvider::new(
            analysis.bedrock.as_ref(),
            analysis.project_index_handle(&document.uri),
        )
        .with_file_uris(|path| analysis.project_file_uri(path));
        analysis
            .services(&document.uri)
            .mcfunction
            .hover_with_index(text, index, position, &provider)
    }

    fn signature_help(
        &self,
        analysis: &Analysis,
        document: &Document,
        position: Position,
    ) -> Option<SignatureHelp> {
        let command = document.effective_snapshot().standalone_command();
        let index = command.index.as_ref();
        let provider = LspSchemaValueProvider::new(
            analysis.bedrock.as_ref(),
            analysis.project_index_handle(&document.uri),
        );
        analysis
            .services(&document.uri)
            .mcfunction
            .signature_help_with_index(&document.text, index, position, &provider)
    }

    fn symbol_at(
        &self,
        _analysis: &Analysis,
        document: &Document,
        offset: usize,
    ) -> Option<Symbol> {
        let reference = document
            .effective_snapshot()
            .standalone_command()
            .index
            .function_reference_at(offset)?;
        Some(Symbol::Function {
            name: reference.name.to_string(),
            range: Some(reference.range),
        })
    }

    /// Outside a reference, a function file stands for the function it defines.
    fn fallback_symbol(
        &self,
        analysis: &Analysis,
        document: &Document,
        offset: usize,
    ) -> Option<Symbol> {
        Some(Symbol::Function {
            name: analysis.mcfunction_name_for_uri(&document.uri)?,
            range: word_at(&document.text, offset).map(|(_, range)| range),
        })
    }

    fn document_links(&self, analysis: &Analysis, document: &Document) -> Vec<DocumentLink> {
        let snapshot = document.effective_snapshot();
        let Some(index) = snapshot.mcfunction_index().map(AsRef::as_ref) else {
            return Vec::new();
        };
        index
            .function_references()
            .iter()
            .filter_map(|reference| {
                let target =
                    analysis.mcfunction_definition_location(&document.uri, &reference.name)?;
                Some(DocumentLink {
                    range: byte_range_with_index(
                        &document.text,
                        reference.range.clone(),
                        &snapshot.line_index,
                    ),
                    target: Some(target.uri),
                    tooltip: Some(format!("Open function {}", reference.name)),
                    data: None,
                })
            })
            .collect()
    }

    fn code_actions(
        &self,
        _analysis: &Analysis,
        document: &Document,
        _diagnostics: &[Diagnostic],
    ) -> Vec<CodeActionOrCommand> {
        let snapshot = document.effective_snapshot();
        let formatted = snapshot.cached_formatting(4, true);
        if formatted.as_str() == document.text.as_ref() {
            return Vec::new();
        }
        let Ok(uri) = document.uri.parse::<Uri>() else {
            return Vec::new();
        };
        // lsp_types::WorkspaceEdit::changes keys are Uri (interior mutability).
        #[allow(clippy::mutable_key_type)]
        let changes = HashMap::from([(
            uri,
            vec![TextEdit {
                range: full_range_with_index(&document.text, &snapshot.line_index),
                new_text: formatted,
            }],
        )]);
        vec![CodeActionOrCommand::CodeAction(CodeAction {
            title: "Format mcfunction".into(),
            kind: Some(CodeActionKind::new("source.format")),
            is_preferred: Some(true),
            edit: Some(WorkspaceEdit {
                changes: Some(changes),
                ..Default::default()
            }),
            ..Default::default()
        })]
    }
}
