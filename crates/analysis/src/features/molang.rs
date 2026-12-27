//! Standalone Molang documents.

use lsp_types::{CompletionItem, Hover, Position, SignatureHelp};

use super::{CompletionRequest, LanguageFeatures};
use crate::analysis::Analysis;
use crate::documents::Document;

pub(super) struct Molang;

impl LanguageFeatures for Molang {
    fn completion(
        &self,
        analysis: &Analysis,
        request: &CompletionRequest<'_>,
    ) -> (Vec<CompletionItem>, bool) {
        let document = request.document;
        let Some(parsed) = document.effective_snapshot().molang() else {
            return (Vec::new(), false);
        };
        let items = if request.include_documentation {
            analysis
                .services(request.uri)
                .molang
                .completions_parsed_with_documentation(&document.text, request.position, parsed)
        } else {
            analysis.services(request.uri).molang.completions_parsed(
                &document.text,
                request.position,
                parsed,
            )
        };
        (items, false)
    }

    fn hover(&self, analysis: &Analysis, document: &Document, position: Position) -> Option<Hover> {
        analysis
            .services(&document.uri)
            .molang
            .hover(&document.text, position)
    }

    fn signature_help(
        &self,
        analysis: &Analysis,
        document: &Document,
        position: Position,
    ) -> Option<SignatureHelp> {
        let parsed = document.effective_snapshot().molang()?;
        analysis
            .services(&document.uri)
            .molang
            .signature_help_parsed(&document.text, position, parsed)
    }
}
