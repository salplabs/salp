//! Script API files: TypeScript owns their features, except inside the
//! command strings a script passes to `runCommand` / `runCommandAsync`, which
//! mcfunction owns.

use lsp_types::{CompletionItem, Hover, Position, SignatureHelp};
use salp_mcfunction::McfunctionSource;

use super::{CompletionRequest, LanguageFeatures, Symbol};
use crate::analysis::Analysis;
use crate::documents::Document;
use crate::mcfunction::LspSchemaValueProvider;

pub(super) struct Script;

/// A function named in a command string, mapped back to the script.
fn command_function_at(document: &Document, offset: usize) -> Option<Symbol> {
    let snapshot = document.effective_snapshot();
    for entry in snapshot.embedded_mcfunction() {
        if !entry.embedded.contains_host_offset(offset) || !entry.embedded.is_active() {
            continue;
        }
        for command_offset in entry.embedded.command_offsets_near(offset) {
            let Some(reference) = entry.index.function_reference_at(command_offset) else {
                continue;
            };
            let host_range = entry.embedded.host_byte_range(reference.range);
            if offset >= host_range.start && offset < host_range.end {
                return Some(Symbol::Function {
                    name: reference.name.to_string(),
                    range: Some(host_range),
                });
            }
        }
    }
    None
}

impl LanguageFeatures for Script {
    fn completion(
        &self,
        analysis: &Analysis,
        request: &CompletionRequest<'_>,
    ) -> (Vec<CompletionItem>, bool) {
        let snapshot = request.document.effective_snapshot();
        let text = request.document.text.as_ref();
        let offset = snapshot.position_to_offset(text, request.position);
        if !snapshot
            .embedded_mcfunction()
            .iter()
            .any(|entry| entry.embedded.contains_host_offset(offset))
        {
            return (Vec::new(), false);
        }
        let provider = LspSchemaValueProvider::new(
            analysis.bedrock.as_ref(),
            analysis.project_index_handle(request.uri),
        )
        .with_only_name(request.only_label);
        let commands = McfunctionSource::JsoncParsed {
            source: text,
            lines: &snapshot.line_index,
            entries: snapshot.embedded_mcfunction(),
        };
        let service = &analysis.services(request.uri).mcfunction;
        let list = if request.include_documentation {
            service.document_completions_with_documentation(commands, request.position, &provider)
        } else {
            service.document_completions(commands, request.position, &provider)
        };
        (list.items, list.is_incomplete)
    }

    fn hover(&self, analysis: &Analysis, document: &Document, position: Position) -> Option<Hover> {
        let snapshot = document.effective_snapshot();
        if snapshot.embedded_mcfunction().is_empty() {
            return None;
        }
        let provider = LspSchemaValueProvider::new(
            analysis.bedrock.as_ref(),
            analysis.project_index_handle(&document.uri),
        )
        .with_file_uris(|path| analysis.project_file_uri(path));
        analysis.services(&document.uri).mcfunction.document_hover(
            McfunctionSource::JsoncParsed {
                source: &document.text,
                lines: &snapshot.line_index,
                entries: snapshot.embedded_mcfunction(),
            },
            position,
            &provider,
        )
    }

    fn signature_help(
        &self,
        analysis: &Analysis,
        document: &Document,
        position: Position,
    ) -> Option<SignatureHelp> {
        let snapshot = document.effective_snapshot();
        if snapshot.embedded_mcfunction().is_empty() {
            return None;
        }
        let provider = LspSchemaValueProvider::new(
            analysis.bedrock.as_ref(),
            analysis.project_index_handle(&document.uri),
        );
        analysis
            .services(&document.uri)
            .mcfunction
            .document_signature_help(
                McfunctionSource::JsoncParsed {
                    source: &document.text,
                    lines: &snapshot.line_index,
                    entries: snapshot.embedded_mcfunction(),
                },
                position,
                &provider,
            )
    }

    fn symbol_at(
        &self,
        _analysis: &Analysis,
        document: &Document,
        offset: usize,
    ) -> Option<Symbol> {
        command_function_at(document, offset)
    }

    fn renames_word_at(&self, _document: &Document, _offset: usize) -> bool {
        // TypeScript renames script words; Salp renames only the functions
        // a command string names.
        false
    }
}
