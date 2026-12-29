//! Document presentation and Salp editor requests.

use crate::analysis::Analysis;
use crate::features::features;
use crate::json_document::{
    first_unclosed_token, format_document_text, full_range_with_index, range_format_edit_with_index,
};
use crate::Language;

use lsp_types::TextEdit;

impl Analysis {
    pub fn document_symbols(
        &self,
        params: lsp_types::DocumentSymbolParams,
    ) -> lsp_types::DocumentSymbolResponse {
        let uri = params.text_document.uri.to_string();
        let symbols = self
            .document(&uri)
            .filter(|document| {
                document.language == Language::Mcfunction
                    || document.language == Language::Lang
                    || document.language == Language::Json
                    || document.language == Language::Extension
            })
            .map(|document| document.effective_snapshot().cached_symbols())
            .unwrap_or_default();
        lsp_types::DocumentSymbolResponse::Nested(symbols)
    }

    pub fn folding_ranges(
        &self,
        params: lsp_types::FoldingRangeParams,
    ) -> Vec<lsp_types::FoldingRange> {
        let uri = params.text_document.uri.to_string();
        self.document(&uri)
            .filter(|document| {
                document.language == Language::Mcfunction
                    || document.language == Language::Lang
                    || document.language == Language::Json
                    || document.language == Language::Extension
            })
            .map(|document| document.effective_snapshot().cached_folding_ranges())
            .unwrap_or_default()
    }

    /// The project's own indentation, so every editor formats a file as
    /// `salp fmt` does; the editor's for files outside a project.
    fn indentation(&self, uri: &str, options: &lsp_types::FormattingOptions) -> (usize, bool) {
        match &self.project {
            Some(project) if project.relative_path(uri).is_some() => {
                (project.indent.tab_size(), project.indent.insert_spaces())
            }
            _ => (options.tab_size as usize, options.insert_spaces),
        }
    }

    pub fn format_document(&self, params: lsp_types::DocumentFormattingParams) -> Vec<TextEdit> {
        let uri = params.text_document.uri.to_string();
        let Some(document) = self.document(&uri).filter(|document| {
            matches!(
                document.language,
                Language::Mcfunction | Language::Json | Language::Script
            )
        }) else {
            return Vec::new();
        };
        let snapshot = document.effective_snapshot();
        if snapshot
            .json_tokens()
            .is_some_and(|tokens| first_unclosed_token(&document.text, tokens).is_some())
        {
            return Vec::new();
        }
        let (tab_size, insert_spaces) = self.indentation(&uri, &params.options);
        let formatted = snapshot.cached_formatting(tab_size, insert_spaces);
        if formatted.as_str() == document.text.as_ref() {
            return Vec::new();
        }
        vec![TextEdit {
            range: full_range_with_index(&document.text, &snapshot.line_index),
            new_text: formatted,
        }]
    }

    fn script_format_edits(&self, uri: &str, selection: lsp_types::Range) -> Vec<TextEdit> {
        let mut edits = Vec::new();
        if let Some(d) = self
            .document(uri)
            .filter(|d| d.language == Language::Script)
        {
            let snapshot = d.effective_snapshot();
            let position = |offset| snapshot.line_index.position(&d.text, offset);
            crate::formatting::embedded::script_edits(
                snapshot.script_path().unwrap_or(uri),
                &d.text,
                |span, text| {
                    let range = lsp_types::Range::new(position(span.start), position(span.end));
                    if selection.start <= range.start && range.end <= selection.end {
                        edits.push(TextEdit::new(range, text.to_owned()));
                    }
                },
            );
        }
        edits
    }

    pub fn format_range(&self, params: lsp_types::DocumentRangeFormattingParams) -> Vec<TextEdit> {
        let uri = params.text_document.uri.to_string();
        if self
            .document(&uri)
            .is_some_and(|d| d.language == Language::Script)
        {
            return self.script_format_edits(&uri, params.range);
        }
        if let Some(document) = self
            .document(&uri)
            .filter(|document| document.language == Language::Mcfunction)
        {
            let snapshot = document.effective_snapshot();
            let formatted = snapshot.cached_formatting(4, true);
            return range_format_edit_with_index(
                &document.text,
                &formatted,
                params.range,
                &snapshot.line_index,
                None,
                None,
            )
            .unwrap_or_default();
        }
        self.document(&uri)
            .filter(|d| d.language == Language::Json)
            .and_then(|d| {
                let snapshot = d.effective_snapshot();
                let (tab_size, insert_spaces) = self.indentation(&uri, &params.options);
                let tokens = snapshot.json_tokens()?;
                let index = &snapshot.line_index;
                let Some(bad) = first_unclosed_token(&d.text, tokens) else {
                    let doc = snapshot.json_document_of(&d.text)?;
                    let strings = doc
                        .is_tolerant()
                        .then(|| {
                            salp_bedrock_catalog::BedrockCatalog::formatting_languages(
                                "",
                                doc.root(),
                                snapshot.schema_context(),
                            )
                        })
                        .flatten()
                        .map(|rules| {
                            crate::formatting::embedded::Strings::collect(
                                doc,
                                &rules,
                                index.offset(d.text.len(), params.range.start)
                                    ..index.offset(d.text.len(), params.range.end),
                            )
                        });
                    let replacement = |offset| strings.as_ref().and_then(|s| s.get(offset));
                    return range_format_edit_with_index(
                        &d.text,
                        // Range edits map tokens by position. Moving a member
                        // across a selection boundary would duplicate or lose it.
                        &salp_json::format_jsonc_with_strings(
                            doc,
                            tokens,
                            tab_size,
                            insert_spaces,
                            replacement,
                        ),
                        params.range,
                        index,
                        Some(tokens),
                        strings.as_ref(),
                    );
                };

                // Recovery can join the next line into the string. Format
                // only the prefix and keep any expansion off the damaged line.
                let limit = index.position(&d.text, tokens[bad].range.start);
                let limit = lsp_types::Position::new(limit.line, 0);
                if params.range.end > limit {
                    return None;
                }
                let prefix = &tokens[..bad];
                let formatted =
                    format_document_text(&d.text, Some(prefix), tab_size, insert_spaces);
                range_format_edit_with_index(
                    &d.text,
                    &formatted,
                    params.range,
                    index,
                    Some(prefix),
                    None,
                )
                .filter(|edits| edits.iter().all(|edit| edit.range.end <= limit))
            })
            .unwrap_or_default()
    }

    pub fn document_links(
        &self,
        params: lsp_types::DocumentLinkParams,
    ) -> Vec<lsp_types::DocumentLink> {
        self.document(params.text_document.uri.as_str())
            .map(|document| features(document.language).document_links(self, document))
            .unwrap_or_default()
    }

    pub fn code_actions(
        &self,
        params: lsp_types::CodeActionParams,
    ) -> Vec<lsp_types::CodeActionOrCommand> {
        self.document(params.text_document.uri.as_str())
            .map(|document| {
                let mut actions = self.semantic_quick_fixes(document, &params);
                let quick_fixes = params.context.only.as_ref().is_none_or(|kinds| {
                    kinds.iter().any(|kind| {
                        kind.as_str().is_empty() || kind == &lsp_types::CodeActionKind::QUICKFIX
                    })
                });
                let mut diagnostics = params.context.diagnostics;
                if document.language == crate::Language::Extension {
                    if !quick_fixes {
                        return actions;
                    }
                    diagnostics.retain(|diagnostic| {
                        diagnostic.range.start <= params.range.end
                            && diagnostic.range.end >= params.range.start
                    });
                }
                actions.extend(features(document.language).code_actions(
                    self,
                    document,
                    &diagnostics,
                ));
                if quick_fixes {
                    actions.extend(self.declare_fixes(&diagnostics));
                    actions.extend(self.ignore_fixes(document, &diagnostics));
                }
                actions
            })
            .unwrap_or_default()
    }
}
