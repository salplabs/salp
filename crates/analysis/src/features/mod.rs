//! Per-language editor features.
//!
//! Each supported [`Language`] implements [`LanguageFeatures`]; request
//! handlers look the implementation up once instead of branching on the
//! language at every step. Navigation shares one [`Symbol`] resolution so
//! definition, references and rename agree on what is under the cursor.

pub(crate) mod json;
mod lang;
mod mcfunction;
mod molang;
pub(crate) mod projected;
mod script;

use std::ops::Range;

use lsp_types::{
    CodeActionOrCommand, CompletionContext, Diagnostic, DocumentLink, Hover, Location, Position,
    SignatureHelp,
};
use salp_mcfunction::{McfunctionLanguageService, ParsedEmbeddedMcfunction};
use salp_text::LineIndex;

use crate::analysis::Analysis;
use crate::completion::{json_completions, CompletionResult};
use crate::documents::{scan_embedded_json_near, Document, EmbeddedJsonDocument, Language};
use crate::json_document::json_hover;

/// A completion request as the language features see it.
pub(crate) struct CompletionRequest<'a> {
    pub(crate) uri: &'a str,
    pub(crate) document: &'a Document,
    pub(crate) position: Position,
    pub(crate) context: Option<&'a CompletionContext>,
    /// Fill in documentation (completion resolve) instead of leaving it lazy.
    pub(crate) include_documentation: bool,
    /// The one entry that is asked for, by its label. A list may have others.
    pub(crate) only_label: Option<&'a str>,
}

impl CompletionRequest<'_> {
    /// Long lists are paged; the follow-up request for an incomplete list
    /// reads the full catalog so clients can append values beyond the first
    /// page.
    pub(crate) fn pages_results(&self) -> bool {
        !self.context.is_some_and(|context| {
            context.trigger_kind
                == lsp_types::CompletionTriggerKind::TRIGGER_FOR_INCOMPLETE_COMPLETIONS
        })
    }
}

/// What navigation requests act on at a cursor position.
#[derive(Debug, Clone)]
pub(crate) enum Symbol {
    /// An mcfunction function, either referenced at the cursor or the function
    /// the document itself defines. `range` is the text a rename replaces.
    Function {
        name: String,
        range: Option<Range<usize>>,
    },
    /// A translation key used in a pack file or defined in a `.lang` file.
    Translation { key: String, range: Range<usize> },
    /// A JSON string value whose kind schema references know, such as an
    /// entity identifier. `range` is the string's content.
    Typed {
        symbol: salp_bedrock::TypedSymbol,
        range: Range<usize>,
    },
    MolangArgument {
        symbol: crate::molang_arguments::ArgumentSymbol,
        range: Range<usize>,
    },
    /// A `variable.<name>` in a Molang expression: the name, the JSON
    /// pointer of its string (whose owner scopes it), and the name's range.
    /// `owning` marks the owning entity's variable read through
    /// `c.owning_entity->`.
    MolangVariable {
        name: String,
        pointer: String,
        context: std::sync::Arc<salp_molang::MolangContext>,
        owning: bool,
        range: Range<usize>,
    },
    /// A client entity's short name (`walk`, `Texture.saddle`'s `saddle`),
    /// declared or used; it belongs to the entities sharing its controllers.
    ShortName {
        kind: crate::short_names::ShortNameKind,
        controller: Option<String>,
        name: String,
        range: Range<usize>,
    },
    /// Any other identifier-like word.
    Word { word: String, range: Range<usize> },
}

pub(crate) trait LanguageFeatures: Sync {
    fn completion(
        &self,
        _analysis: &Analysis,
        _request: &CompletionRequest<'_>,
    ) -> CompletionResult {
        CompletionResult::default()
    }

    fn hover(
        &self,
        _analysis: &Analysis,
        _document: &Document,
        _position: Position,
    ) -> Option<Hover> {
        None
    }

    fn signature_help(
        &self,
        _analysis: &Analysis,
        _document: &Document,
        _position: Position,
    ) -> Option<SignatureHelp> {
        None
    }

    /// The symbol directly under the cursor.
    fn symbol_at(
        &self,
        _analysis: &Analysis,
        _document: &Document,
        _offset: usize,
    ) -> Option<Symbol> {
        None
    }

    /// The symbol a document stands for when nothing more specific is under
    /// the cursor (an mcfunction file defines its own function).
    fn fallback_symbol(
        &self,
        _analysis: &Analysis,
        _document: &Document,
        _offset: usize,
    ) -> Option<Symbol> {
        None
    }

    /// Definitions that come before plain word matches.
    fn definition(
        &self,
        _analysis: &Analysis,
        _document: &Document,
        _offset: usize,
    ) -> Option<Vec<Location>> {
        None
    }

    /// Whether a plain word at `offset` can be renamed.
    fn renames_word_at(&self, _document: &Document, _offset: usize) -> bool {
        true
    }

    fn document_links(&self, _analysis: &Analysis, _document: &Document) -> Vec<DocumentLink> {
        Vec::new()
    }

    fn code_actions(
        &self,
        _analysis: &Analysis,
        _document: &Document,
        _diagnostics: &[Diagnostic],
    ) -> Vec<CodeActionOrCommand> {
        Vec::new()
    }
}

struct Unsupported;

impl LanguageFeatures for Unsupported {}

pub(crate) fn features(language: Language) -> &'static dyn LanguageFeatures {
    match language {
        Language::Json => &json::Json,
        Language::Extension => &projected::Projected,
        Language::Molang => &molang::Molang,
        Language::Mcfunction => &mcfunction::Mcfunction,
        Language::Lang => &lang::Lang,
        Language::Script => &script::Script,
        Language::Other => &Unsupported,
    }
}

/// JSON embedded in an mcfunction command argument (`tellraw`, …) under the
/// cursor, with the position mapped into the embedded document. `offset` is
/// a byte offset into `text`, whose line index is `lines`; only arguments near
/// it are parsed.
fn embedded_json_at(
    service: &McfunctionLanguageService,
    text: &str,
    lines: &LineIndex,
    commands: &[ParsedEmbeddedMcfunction],
    offset: usize,
) -> Option<(EmbeddedJsonDocument, Position)> {
    scan_embedded_json_near(commands, service, offset)
        .into_iter()
        .find_map(|embedded| {
            let inner = embedded.inner_position(text, lines, offset)?;
            Some((embedded, inner))
        })
}

/// The menu and a single-label lookup share the command index and provider.
pub(crate) fn command_completion(
    analysis: &Analysis,
    request: &CompletionRequest<'_>,
) -> CompletionResult {
    let service = &analysis.services(request.uri).mcfunction;
    let snapshot = request.document.effective_snapshot();
    let text = &request.document.text;
    let provider = crate::mcfunction::LspSchemaValueProvider::new(
        analysis.bedrock.as_ref(),
        analysis.project_index_handle(request.uri),
    )
    .with_only_name(request.only_label);
    let list = if request.document.language == Language::Mcfunction {
        let index = snapshot.standalone_command().index.as_ref();
        let provider = provider.with_document_index(index);
        if request.include_documentation {
            service.completions_with_index_with_documentation(
                text,
                index,
                request.position,
                &provider,
            )
        } else {
            service.completions_with_index(text, index, request.position, &provider)
        }
    } else {
        let commands = salp_mcfunction::McfunctionSource::JsoncParsed {
            source: &request.document.text,
            lines: &snapshot.line_index,
            entries: snapshot.embedded_mcfunction(),
        };
        if request.include_documentation {
            service.document_completions_with_documentation(commands, request.position, &provider)
        } else {
            service.document_completions(commands, request.position, &provider)
        }
    };
    CompletionResult {
        resolve: crate::completion::Resolve::Command,
        ..CompletionResult::new(list.items, list.is_incomplete)
    }
}

/// Completion inside embedded JSON, mapped back to host positions.
fn embedded_json_completion(
    analysis: &Analysis,
    request: &CompletionRequest<'_>,
    embedded: EmbeddedJsonDocument,
    inner_position: Position,
) -> CompletionResult {
    let text = &request.document.text;
    let offset = embedded
        .line_index
        .offset(embedded.source.len(), inner_position);
    let mut items = json_completions(analysis, request, &embedded.snapshot(), offset, None);
    items.items = crate::completion::CompletionItems::Items(embedded.map_completion_items(
        text,
        &request.document.effective_snapshot().line_index,
        items.items.into_vec(),
    ));
    if let crate::completion::Resolve::Schema { argument, .. } = &mut items.resolve {
        *argument = Some(crate::completion::CommandArgument {
            host_start: embedded.host.embedded.source_span().start,
            range: embedded.command_range,
            schema: embedded.schema_reference,
        });
    }
    items
}

/// Hover inside embedded JSON, mapped back to host positions.
fn embedded_json_hover(
    analysis: &Analysis,
    text: &str,
    lines: &LineIndex,
    embedded: &EmbeddedJsonDocument,
    inner_position: Position,
) -> Option<Hover> {
    let mut hover = json_hover(
        &embedded.snapshot(),
        inner_position,
        analysis.bedrock.as_ref(),
    )?;
    hover.range = hover.range.map(embedded.range_mapper(text, lines));
    Some(hover)
}
