//! Bedrock `.lang` translation files.

use crate::completion::CompletionResult;
use lsp_types::{
    CompletionItem, CompletionItemKind, CompletionTextEdit, Documentation, Hover, MarkupContent,
    MarkupKind, Position, TextEdit,
};

use super::{CompletionRequest, LanguageFeatures, Symbol};
use crate::analysis::Analysis;
use crate::documents::Document;
use crate::lang;

pub(super) struct Lang;

impl LanguageFeatures for Lang {
    fn completion(&self, analysis: &Analysis, request: &CompletionRequest<'_>) -> CompletionResult {
        let document = request.document;
        let snapshot = document.effective_snapshot();
        let source = document.text.as_ref();
        let offset = snapshot.position_to_offset(source, request.position);
        if let Some(header) = lang::transformer_source(source).filter(|header| {
            offset < header.len() || (offset == header.len() && !header.ends_with('\n'))
        }) {
            if let Some(items) = lang::import_completions(analysis, request, &header, offset) {
                return CompletionResult::complete(items);
            }
            if let Some(items) = crate::transformer::completions_in(
                &header,
                offset,
                analysis,
                &snapshot.line_index,
                request.include_documentation,
                lang::transformer_region(&header),
                None,
            ) {
                return CompletionResult::complete(items);
            }
        }
        let line_start = source[..offset].rfind('\n').map_or(0, |i| i + 1);
        let line_end = source[offset..]
            .find(['\r', '\n'])
            .map_or(source.len(), |i| offset + i);
        let line = &source[line_start..line_end];
        if line.trim_start().starts_with('#') || line.trim_start().starts_with("//") {
            return CompletionResult::default();
        }
        let key_end = line.find('=').map_or(line_end, |i| line_start + i);
        if offset > key_end {
            return CompletionResult::default();
        }
        let start = line_start + source[line_start..key_end].len()
            - source[line_start..key_end].trim_start().len();
        if offset < start {
            return CompletionResult::default();
        }
        let prefix = &source[start..offset];
        let Some(path) = analysis.relative_path(request.uri) else {
            return CompletionResult::default();
        };
        let Some(index) = analysis.project_index_handle(request.uri) else {
            return CompletionResult::default();
        };
        let Some(base) = lang::base_locale(&index, &path) else {
            return CompletionResult::default();
        };
        let local = salp_bedrock::parse_lang(source);
        let existing = local
            .entries()
            .filter(|entry| !entry.line_range().contains(&offset))
            .map(|entry| entry.key())
            .collect::<std::collections::BTreeSet<_>>();
        let base = base
            .entries()
            .map(|entry| (entry.key(), entry))
            .collect::<std::collections::BTreeMap<_, _>>();
        let end = start + source[start..key_end].trim_end().len();
        let query = salp_json::FuzzyQuery::new(prefix);
        let mut found = base
            .into_values()
            .filter(|entry| !existing.contains(entry.key()))
            .filter_map(|entry| Some((query.score(entry.key())?, entry)))
            .collect::<Vec<_>>();
        found.sort_by_key(|(score, _)| std::cmp::Reverse(*score));
        let incomplete = request.pages_results() && found.len() > salp_bedrock_catalog::MENU_PAGE;
        if incomplete {
            found.truncate(salp_bedrock_catalog::MENU_PAGE);
        }
        let mut items = Vec::with_capacity(found.len());
        for (_, entry) in found {
            items.push(CompletionItem {
                label: entry.key().to_owned(),
                kind: Some(CompletionItemKind::PROPERTY),
                detail: Some(entry.value().to_owned()),
                documentation: request.include_documentation.then(|| {
                    Documentation::MarkupContent(MarkupContent {
                        kind: MarkupKind::Markdown,
                        value: salp_bedrock_catalog::format_text_card(
                            "Translation",
                            entry.key(),
                            entry.value(),
                        ),
                    })
                }),
                text_edit: Some(CompletionTextEdit::Edit(TextEdit::new(
                    lang::lsp_range_with_index(source, start..end, &snapshot.line_index),
                    format!(
                        "{}{}",
                        entry.key(),
                        if key_end == line_end { "=" } else { "" }
                    ),
                ))),
                ..Default::default()
            });
        }
        CompletionResult::new(items, incomplete)
    }

    fn hover(&self, analysis: &Analysis, document: &Document, position: Position) -> Option<Hover> {
        let snapshot = document.effective_snapshot();
        let parsed = snapshot.lang().map(AsRef::as_ref)?;
        let offset = snapshot.position_to_offset(&document.text, position);
        if let Some(header) =
            lang::transformer_source(&document.text).filter(|header| offset < header.len())
        {
            if let Some(hover) = crate::transformer::transformer_hover_in(
                &header,
                position,
                &analysis.transformers,
                &snapshot.line_index,
                lang::transformer_region(&header),
            ) {
                return Some(hover);
            }
        }
        // A key defined here shows its values in every locale first.
        lang::entry_at_parsed(parsed, offset)
            .and_then(|entry| {
                analysis.translation_hover(&document.uri, entry.key(), entry.key_range())
            })
            .or_else(|| lang::hover_parsed(&document.text, parsed, offset, &snapshot.line_index))
    }

    fn symbol_at(
        &self,
        _analysis: &Analysis,
        document: &Document,
        offset: usize,
    ) -> Option<Symbol> {
        let entry = lang::entry_at_parsed(
            document.effective_snapshot().lang().map(AsRef::as_ref)?,
            offset,
        )?;
        Some(Symbol::Translation {
            key: entry.key().to_owned(),
            range: entry.key_range(),
        })
    }

    /// Only translation keys are renamed from a `.lang` file.
    fn renames_word_at(&self, _document: &Document, _offset: usize) -> bool {
        false
    }
}
