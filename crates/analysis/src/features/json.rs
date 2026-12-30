//! Bedrock JSON/JSONC documents and the Molang/mcfunction embedded in them.

use std::collections::BTreeSet;
use std::sync::Arc;

use lsp_types::{
    CodeActionOrCommand, CompletionItem, CompletionTriggerKind, Diagnostic, DocumentLink, Hover,
    Location, Position, SignatureHelp, Uri,
};
use salp_mcfunction::McfunctionSource;

use super::{
    embedded_json_at, embedded_json_completion, embedded_json_hover, CompletionRequest,
    LanguageFeatures, Symbol,
};
use crate::analysis::Analysis;
use crate::completion::{
    json_completions, json_string_value_range, json_string_value_ranges, CompletionItems,
    JsonCompletionOptions, JsonCompletionResult, MAX_JSON_COMPLETION_ITEMS,
};
use crate::diagnostics::json_code_actions;
use crate::documents::{
    byte_range_with_index, translation_key_at, Document, DocumentSnapshot, JsonCompletionCacheKey,
};
use crate::json_document::json_hover;
use crate::mcfunction::LspSchemaValueProvider;
use crate::transformer::transformer_hover;
use crate::LineIndex;

pub(super) struct Json;

/// A function name inside an embedded command, mapped back to the JSON host.
fn embedded_function_at(document: &Document, offset: usize) -> Option<Symbol> {
    let snapshot = document.effective_snapshot();
    for entry in snapshot.embedded_mcfunction_at(offset) {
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

/// The typed symbol for the JSON string value at `offset`, from the project
/// index's view of this file (committed shortly after each edit).
fn typed_symbol_at(analysis: &Analysis, document: &Document, offset: usize) -> Option<Symbol> {
    let snapshot = document.effective_snapshot();
    let source = snapshot.source.as_ref();
    let value_range = json_string_value_range(source, offset, snapshot.json_index()?)?;
    let pointer = snapshot.string_value_pointer_at(offset)?;
    let relative = analysis.relative_path(&document.uri)?;
    let symbol = analysis
        .project_index_handle(&document.uri)?
        .typed_symbol_at(&relative, &pointer)?;
    // The index may lag the buffer by one debounce; only trust it when the
    // value under the cursor still reads the same.
    let quoted = value_range.start.checked_sub(1)?..value_range.end.checked_add(1)?;
    let current =
        salp_json::decode_string_literal(source.get(quoted)?).map(std::borrow::Cow::into_owned)?;
    (current == symbol.value).then_some(Symbol::Typed {
        symbol,
        range: value_range,
    })
}

/// Resolution needs just the selected item. Keep the shared list borrowed
/// until a caller actually needs an owned response.
pub(crate) fn shared_json_completions(
    analysis: &Analysis,
    request: &CompletionRequest<'_>,
) -> (Arc<CompletionItems>, bool) {
    let snapshot = request.document.effective_snapshot();
    let context = request.context;
    let key = JsonCompletionCacheKey {
        project_generation: analysis.project_revision(),
        line: request.position.line,
        character: request.position.character,
        trigger_kind: match context.map(|context| context.trigger_kind) {
            Some(CompletionTriggerKind::TRIGGER_CHARACTER) => 2,
            Some(CompletionTriggerKind::TRIGGER_FOR_INCOMPLETE_COMPLETIONS) => 3,
            _ => 1,
        },
        trigger_character: context.and_then(|context| context.trigger_character.clone()),
        include_documentation: request.include_documentation,
    };
    let limit = request.pages_results().then_some(MAX_JSON_COMPLETION_ITEMS);
    snapshot.cached_json_completions(key, limit, || json_completion(analysis, request))
}

impl LanguageFeatures for Json {
    fn completion(
        &self,
        analysis: &Analysis,
        request: &CompletionRequest<'_>,
    ) -> (Vec<CompletionItem>, bool) {
        let (items, is_incomplete) = shared_json_completions(analysis, request);
        (items.to_vec(), is_incomplete)
    }

    fn hover(&self, analysis: &Analysis, document: &Document, position: Position) -> Option<Hover> {
        let snapshot = document.effective_snapshot();
        let text = &document.text;
        let offset = snapshot.position_to_offset(text, position);
        if let Some(hover) = crate::material_hover::material_key_hover(analysis, document, offset) {
            return Some(hover);
        }
        // Indexed object keys cannot contain value-only translations or
        // embedded languages. Resolve their schema hover before scanning
        // all JSON strings or transformer comments in a large document.
        if snapshot
            .json_index()
            .is_some_and(|index| index.property_range_at_offset(text, offset).is_some())
        {
            if let Some(hover) = json_hover(snapshot, position, analysis.bedrock.as_ref()) {
                return Some(hover);
            }
        }
        let services = analysis.services(&document.uri);
        let commands = snapshot.embedded_mcfunction_at(offset);
        if let Some((embedded, inner)) = embedded_json_at(
            &services.mcfunction,
            text,
            &snapshot.line_index,
            commands,
            offset,
        ) {
            return embedded_json_hover(analysis, text, &snapshot.line_index, &embedded, inner);
        }
        if let Some((key, range)) = translation_key_at(snapshot, offset) {
            if let Some(hover) = analysis.translation_hover(&document.uri, &key, range) {
                return Some(hover);
            }
        }
        if let Some(hover) = analysis.molang_argument_hover(document, offset) {
            return Some(hover);
        }
        let reference = reference_value_hover(analysis, document, offset);
        if let Some(hover) =
            crate::material_hover::material_value_hover(analysis, document, offset, &reference)
        {
            return Some(hover);
        }
        if reference.is_some() {
            return reference;
        }
        transformer_hover(text, position, &analysis.transformers, &snapshot.line_index)
            .or_else(|| {
                if commands.is_empty() {
                    return None;
                }
                let provider = LspSchemaValueProvider::new(
                    analysis.bedrock.as_ref(),
                    analysis.project_index_handle(&document.uri),
                )
                .with_file_uris(|path| analysis.project_file_uri(path));
                analysis.services(&document.uri).mcfunction.document_hover(
                    McfunctionSource::JsoncParsed {
                        source: text,
                        lines: &snapshot.line_index,
                        entries: commands,
                    },
                    position,
                    &provider,
                )
            })
            .or_else(|| {
                let entry = snapshot
                    .embedded_molang()
                    .iter()
                    .find(|entry| entry.embedded.contains_host_offset(offset))?;
                analysis
                    .services(&document.uri)
                    .molang
                    .embedded_hover_parsed_at_offset(entry, offset)
            })
            .or_else(|| json_hover(snapshot, position, analysis.bedrock.as_ref()))
    }

    fn signature_help(
        &self,
        analysis: &Analysis,
        document: &Document,
        position: Position,
    ) -> Option<SignatureHelp> {
        let snapshot = document.effective_snapshot();
        let text = &document.text;
        let offset = snapshot.position_to_offset(text, position);
        // Signature help asks after every space; outside string values no
        // command or Molang can be under the cursor.
        if !snapshot.may_embed_at(offset) {
            return None;
        }
        if !snapshot.embedded_mcfunction().is_empty() {
            let provider = LspSchemaValueProvider::new(
                analysis.bedrock.as_ref(),
                analysis.project_index_handle(&document.uri),
            );
            let help = analysis
                .services(&document.uri)
                .mcfunction
                .document_signature_help(
                    McfunctionSource::JsoncParsed {
                        source: text,
                        lines: &snapshot.line_index,
                        entries: snapshot.embedded_mcfunction(),
                    },
                    position,
                    &provider,
                );
            if help.is_some() {
                return help;
            }
        }
        if snapshot.embedded_molang().is_empty() {
            return None;
        }
        let entry = snapshot
            .embedded_molang()
            .iter()
            .find(|entry| entry.embedded.contains_host_offset(offset))?;
        analysis
            .services(&document.uri)
            .molang
            .embedded_signature_help_parsed_at_offset(entry, offset)
    }

    fn symbol_at(&self, analysis: &Analysis, document: &Document, offset: usize) -> Option<Symbol> {
        if let Some(symbol) = analysis
            .short_name_symbol(document, offset)
            .or_else(|| analysis.molang_variable_symbol(document, offset))
            .or_else(|| analysis.molang_argument_symbol(document, offset))
            .or_else(|| analysis.molang_json_symbol(document, offset))
        {
            return Some(symbol);
        }
        if let Some(symbol) = embedded_function_at(document, offset) {
            return Some(symbol);
        }
        if let Some(symbol) = typed_symbol_at(analysis, document, offset) {
            return Some(symbol);
        }
        if in_molang_literal(document, offset) {
            return None;
        }
        let (key, range) = translation_key_at(document.effective_snapshot(), offset)?;
        Some(Symbol::Translation { key, range })
    }

    /// Bedrock cross-file targets from `x-salp-reference` and PackSpider
    /// `connect` on the lightning value under the cursor.
    fn definition(
        &self,
        analysis: &Analysis,
        document: &Document,
        offset: usize,
    ) -> Option<Vec<Location>> {
        document.effective_snapshot().schema_context()?;
        let relative = analysis.relative_path(&document.uri)?;
        let Some((pointer, value)) = referenced_text(document.effective_snapshot(), offset) else {
            return Some(Vec::new());
        };
        let mut locations = Vec::new();
        let mut seen = BTreeSet::new();
        // One scan per target file: character spans and pointer highlights share
        // the same token stream instead of re-tokenizing for every match.
        let mut by_path: Vec<(String, Vec<salp_bedrock::DefinitionTargetPath>)> = Vec::new();
        for target in analysis.definition_targets(&document.uri, &relative, &pointer) {
            match by_path.iter_mut().find(|(path, _)| path == &target.path) {
                Some((_, targets)) => targets.push(target),
                None => by_path.push((target.path.clone(), vec![target])),
            }
        }
        for (path, targets) in by_path {
            let Some(target) = TargetFile::load(analysis, &path) else {
                continue;
            };
            let target_source = target.source.as_ref();
            let Some(target_uri) = analysis
                .project_file_uri(&path)
                .and_then(|uri| uri.parse::<Uri>().ok())
            else {
                continue;
            };
            let lines = LineIndex::new(target_source);
            for found in targets {
                let ranges = target_ranges(&found, &target, &value);
                for range in ranges {
                    if seen.insert((path.clone(), range.start, range.end)) {
                        locations.push(Location::new(
                            target_uri.clone(),
                            byte_range_with_index(target_source, range, &lines),
                        ));
                    }
                }
            }
        }
        Some(locations)
    }

    fn renames_word_at(&self, document: &Document, offset: usize) -> bool {
        !in_molang_literal(document, offset)
            && document
                .effective_snapshot()
                .json_index()
                .is_none_or(|index| !index.in_comment_at_offset(&document.text, offset))
    }

    fn document_links(&self, analysis: &Analysis, document: &Document) -> Vec<DocumentLink> {
        let snapshot = document.effective_snapshot();
        let mut links = snapshot.cached_document_links(&document.uri);
        if let (Some(catalog), Some(comment)) = (
            analysis.bedrock.as_ref(),
            salp_json::TransformerComment::discover(&document.text),
        ) {
            let context = analysis.completion_validation_context(
                &document.uri,
                &document.text,
                document.version,
                snapshot,
            );
            links.extend(crate::transformer::directive_links(
                &document.text,
                comment,
                &analysis.transformers,
                &snapshot.line_index,
                catalog,
                context.as_ref(),
                |path| analysis.project_file_uri(path),
            ));
        }
        links
    }

    fn code_actions(
        &self,
        analysis: &Analysis,
        document: &Document,
        diagnostics: &[Diagnostic],
    ) -> Vec<CodeActionOrCommand> {
        let Some((_, file)) = analysis.findings_at(&document.uri, Some(document.version)) else {
            return Vec::new();
        };
        json_code_actions(&document.uri, &file.source, &file.findings, diagnostics)
    }
}

fn in_molang_literal(document: &Document, offset: usize) -> bool {
    document
        .effective_snapshot()
        .embedded_molang()
        .iter()
        .any(|entry| {
            entry.embedded.contains_host_offset(offset)
                && entry
                    .parsed
                    .string_literals()
                    .any(|(span, _)| entry.embedded.source_span_for(span).contains(&offset))
        })
}

/// Uncached JSON completion. Embedded languages own completion inside their
/// strings; schema-driven JSON completion applies everywhere else.
fn json_completion(analysis: &Analysis, request: &CompletionRequest<'_>) -> JsonCompletionResult {
    let document = request.document;
    let snapshot = document.effective_snapshot();
    let text = &document.text;
    let position = request.position;
    let offset = snapshot.position_to_offset(text, position);
    // Embedded commands and Molang live in string values. Elsewhere (keys,
    // between tokens) completion never needs the document's commands found.
    if !snapshot.may_embed_at(offset) {
        return json_schema_completion(analysis, request, snapshot);
    }
    if let Some(result) = embedded_completion(analysis, request, snapshot, offset) {
        return close_unclosed_string(snapshot, text, offset, result);
    }
    json_schema_completion(analysis, request, snapshot)
}

/// Completion inside an embedded command, its JSON, or embedded Molang;
/// `None` when the cursor is in none of them.
fn embedded_completion(
    analysis: &Analysis,
    request: &CompletionRequest<'_>,
    snapshot: &DocumentSnapshot,
    offset: usize,
) -> Option<JsonCompletionResult> {
    let document = request.document;
    let text = &document.text;
    let position = request.position;
    let services = analysis.services(request.uri);
    if let Some((embedded, inner)) = embedded_json_at(
        &services.mcfunction,
        text,
        &snapshot.line_index,
        snapshot.embedded_mcfunction(),
        offset,
    ) {
        return Some(embedded_json_completion(
            analysis, request, &embedded, inner,
        ));
    }
    // Being inside a configured command string owns completion, even when
    // mcfunction intentionally returns no candidates (for example because a
    // required slash is missing). Falling through would leak unrelated
    // JSON/schema suggestions.
    if snapshot
        .embedded_mcfunction()
        .iter()
        .any(|entry| entry.embedded.contains_host_offset(offset))
    {
        let provider = LspSchemaValueProvider::new(
            analysis.bedrock.as_ref(),
            analysis.project_index_handle(request.uri),
        );
        let commands = McfunctionSource::JsoncParsed {
            source: text,
            lines: &snapshot.line_index,
            entries: snapshot.embedded_mcfunction(),
        };
        let service = &services.mcfunction;
        return Some(JsonCompletionResult::complete(
            if request.include_documentation {
                service.document_completions_with_documentation(commands, position, &provider)
            } else {
                service.document_completions(commands, position, &provider)
            },
        ));
    }
    if !snapshot.embedded_molang().is_empty() {
        if let Some(entry) = snapshot
            .embedded_molang()
            .iter()
            .find(|entry| entry.embedded.contains_host_offset(offset))
        {
            if let Some(argument) = services.molang.embedded_argument_at_offset(entry, offset) {
                let resolved = analysis.molang_argument_values(document, entry, &argument);
                let quote = resolved.as_ref().is_none_or(|resolved| resolved.quote);
                let values = resolved.map(|resolved| resolved.values).unwrap_or_else(|| {
                    entry
                        .context
                        .arguments
                        .get(&argument.source)
                        .and_then(|reference| {
                            let validation = analysis.completion_validation_context(
                                request.uri,
                                text,
                                document.version,
                                snapshot,
                            );
                            analysis
                                .bedrock
                                .as_ref()?
                                .resolve_schema(reference, validation.as_ref())
                                .ok()?
                                .string_values()
                                .ok()
                        })
                        .unwrap_or_default()
                });
                return Some(JsonCompletionResult::complete(
                    argument.embedded_items_with_kind(
                        values,
                        quote,
                        entry,
                        text,
                        &snapshot.line_index,
                    ),
                ));
            }
            let mut items = services.molang.embedded_completions_parsed_at_offset(
                entry,
                offset,
                request.include_documentation,
            );
            let render_controller = entry
                .context
                .capabilities
                .as_ref()
                .is_some_and(|capabilities| capabilities.contains("render-controller"));
            if let Some(json) = snapshot.json_document().filter(|_| render_controller) {
                if let (Some(pointer), Some(root)) =
                    (entry.embedded.pointer(json), json.root_value())
                {
                    let decoded = &entry.embedded.decoded;
                    let at = entry
                        .embedded
                        .decoded_byte_spans
                        .partition_point(|span| span.end <= offset)
                        .min(decoded.len());
                    let before = decoded.get(..at).unwrap_or_default();
                    let typed = before
                        .rsplit(|c: char| !(c.is_ascii_alphanumeric() || c == '.' || c == '_'))
                        .next()
                        .unwrap_or_default();
                    let project_index = analysis.project_index_handle(request.uri);
                    crate::render_controller_names::complete_render_controller_names(
                        &mut items,
                        &root,
                        &pointer,
                        project_index.as_deref(),
                        typed,
                    );
                }
            }
            return Some(JsonCompletionResult::complete(items));
        }
    }
    None
}

/// Close the string the cursor is in when no quote ends it yet, so that
/// accepting an item leaves valid JSON. The quote follows the inserted text
/// in the item's own edit, as a snippet whose final stop is before it: the
/// cursor stays in the string, where the command or script continues. Only
/// done with the cursor at the string's end, where the item's edit ends.
fn close_unclosed_string(
    snapshot: &DocumentSnapshot,
    text: &str,
    offset: usize,
    mut result: JsonCompletionResult,
) -> JsonCompletionResult {
    let unclosed_at_cursor = snapshot
        .json_index()
        .and_then(|index| index.unclosed_string_end_at(text, offset))
        == Some(offset);
    if !unclosed_at_cursor {
        return result;
    }
    let mut items = result.items.into_vec();
    for item in &mut items {
        close_item_string(item);
    }
    result.items = CompletionItems::Items(items);
    result
}

fn close_item_string(item: &mut CompletionItem) {
    let snippet = item.insert_text_format == Some(lsp_types::InsertTextFormat::SNIPPET);
    let close = |text: &str| {
        let mut text = if snippet {
            text.to_owned()
        } else {
            escape_snippet(text)
        };
        text.push_str(if snippet && text.contains("$0") {
            "\""
        } else {
            "$0\""
        });
        text
    };
    match &mut item.text_edit {
        Some(lsp_types::CompletionTextEdit::Edit(edit)) => edit.new_text = close(&edit.new_text),
        Some(lsp_types::CompletionTextEdit::InsertAndReplace(edit)) => {
            edit.new_text = close(&edit.new_text)
        }
        None => {
            let inserted = item.insert_text.as_deref().unwrap_or(&item.label);
            item.insert_text = Some(close(inserted));
        }
    }
    item.insert_text_format = Some(lsp_types::InsertTextFormat::SNIPPET);
}

/// `text` as literal snippet text.
pub(crate) fn escape_snippet(text: &str) -> String {
    let mut escaped = String::with_capacity(text.len());
    for character in text.chars() {
        if matches!(character, '\\' | '$' | '}') {
            escaped.push('\\');
        }
        escaped.push(character);
    }
    escaped
}

/// Schema-driven JSON completion, outside embedded languages.
fn json_schema_completion(
    analysis: &Analysis,
    request: &CompletionRequest<'_>,
    snapshot: &DocumentSnapshot,
) -> JsonCompletionResult {
    let document = request.document;
    let position = request.position;
    let validation_context = analysis.completion_validation_context(
        request.uri,
        &document.text,
        document.version,
        snapshot,
    );
    document.share_json_parse(&analysis.db);
    json_completions(
        snapshot,
        position,
        JsonCompletionOptions {
            analysis,
            page_results: request.pages_results(),
            include_documentation: request.include_documentation,
            catalog: analysis.bedrock.as_ref(),
            validation_context: validation_context.as_ref(),
        },
    )
}

/// Byte ranges a definition target highlights in its file. Direct file
/// references have no position inside the file and yield an empty range.
/// A definition target's file: its committed text and, for project JSON,
/// the parse the project index keeps, so navigating never rescans it.
struct TargetFile {
    source: salp_source::Revision,
    parsed: Option<salp_bedrock::index_queries::ParsedDocument>,
}

impl TargetFile {
    fn load(analysis: &Analysis, path: &str) -> Option<Self> {
        Some(Self {
            source: analysis.project_source(path)?,
            parsed: analysis.project_json(path),
        })
    }

    /// The range `json_pointer_range` reports, from the retained parse,
    /// which also produced the index's pointers. A fact from a build output
    /// (a member `$loop` or another plugin generated) has no node of its own
    /// in the authored file: it resolves to its nearest authored ancestor,
    /// the object the plugin expanded into.
    fn pointer_range(&self, pointer: &str) -> Option<std::ops::Range<usize>> {
        let document = &self.parsed.as_ref()?.document;
        let mut pointer = pointer;
        loop {
            if let Some(range) = document.pointer_range(pointer) {
                return Some(range);
            }
            pointer = &pointer[..pointer.rfind('/')?];
        }
    }
}

impl TargetFile {
    /// A release file's text, parsed on demand: vanilla tabs are read-only,
    /// so the text the layer indexed is the text the editor shows.
    fn vanilla(vanilla: &salp_bedrock::VanillaLayer, path: &str) -> Option<Self> {
        let source = salp_source::Revision::from(vanilla.source(path)?);
        let document = Arc::new(salp_json::JsonDocument::parse(source.clone()));
        Some(Self {
            parsed: Some(salp_bedrock::index_queries::ParsedDocument {
                path: path.to_owned(),
                json_index: Arc::new(salp_json::JsonSourceIndex::lazy(source.clone())),
                document,
                diagnostics: Box::default(),
            }),
            source,
        })
    }
}

impl Analysis {
    /// Go-to-definition for the JSON reference at `position` in the file at
    /// answer path `path`, over the project layered on `vanilla`
    /// (`salp_bedrock::Layers::definitions`): the project's declarations,
    /// its unsaved buffers included, win, and an identifier or file only the
    /// release has resolves to its `__vanilla__/` file. A `__vanilla__/`
    /// path is the release's own file, its references resolved the same
    /// way. Ranges come from each target file's text; a whole-file target
    /// has an empty range at its start.
    pub fn layered_definitions(
        &self,
        path: &str,
        (line, character): (u32, u32),
        vanilla: &salp_bedrock::VanillaLayer,
    ) -> Vec<(String, lsp_types::Range)> {
        let project = self.pack_layer();
        let layers = salp_bedrock::Layers::new(project.as_ref(), Some(vanilla));
        let load = |path: &str| {
            if path.starts_with("__vanilla__/") {
                TargetFile::vanilla(vanilla, path)
            } else {
                TargetFile::load(self, path)
            }
        };
        let Some(file) = load(path) else {
            return Vec::new();
        };
        let Some(parsed) = file.parsed.as_ref() else {
            return Vec::new();
        };
        let source = file.source.as_ref();
        let offset = LineIndex::new(source).offset(source.len(), Position::new(line, character));
        let Some(pointer) = salp_json::json_pointer_at_with_tokens(
            source,
            &parsed.json_index.tokens().absolute(),
            offset,
        ) else {
            return Vec::new();
        };
        let root = parsed.document.root();
        // A string value, else the property name the pointer ends at.
        let value = root
            .and_then(|root| root.pointer(&pointer))
            .and_then(|node| node.as_str().map(str::to_owned))
            .or_else(|| {
                pointer
                    .rsplit('/')
                    .next()
                    .map(salp_json::decode_pointer_segment)
            })
            .unwrap_or_default();
        let instance = root.map(salp_json::JsonNode::to_value);
        let mut by_path: Vec<(String, Vec<salp_bedrock::DefinitionTargetPath>)> = Vec::new();
        for target in layers.definitions(path, &pointer, instance.as_ref()) {
            match by_path.iter_mut().find(|(path, _)| path == &target.path) {
                Some((_, targets)) => targets.push(target),
                None => by_path.push((target.path.clone(), vec![target])),
            }
        }
        let mut locations = Vec::new();
        let mut seen = BTreeSet::new();
        for (path, targets) in by_path {
            let target = load(&path);
            for found in targets {
                let Some(target) = target.as_ref() else {
                    // An image or other file without indexed text opens at
                    // its start.
                    if found.direct && seen.insert((path.clone(), 0, 0)) {
                        locations.push((path.clone(), lsp_types::Range::default()));
                    }
                    continue;
                };
                let target_source = target.source.as_ref();
                let lines = LineIndex::new(target_source);
                for range in target_ranges(&found, target, &value) {
                    if seen.insert((path.clone(), range.start, range.end)) {
                        locations.push((
                            path.clone(),
                            byte_range_with_index(target_source, range, &lines),
                        ));
                    }
                }
            }
        }
        locations
    }
}

fn target_ranges(
    target: &salp_bedrock::DefinitionTargetPath,
    file: &TargetFile,
    value: &str,
) -> Vec<std::ops::Range<usize>> {
    if target.direct {
        #[allow(clippy::single_range_in_vec_init)]
        return vec![0..0];
    }
    let source = file.source.as_ref();
    match (&target.pointer, target.span) {
        (Some(pointer), Some((start, end))) => file
            .pointer_range(pointer)
            .and_then(|token| decoded_span_in(source, token, start, end))
            .or_else(|| file.pointer_range(pointer))
            .into_iter()
            .collect(),
        (Some(pointer), None) => file.pointer_range(pointer).into_iter().collect(),
        _ => json_string_value_ranges(
            source,
            file.parsed.as_ref().map(|parsed| parsed.document.as_ref()),
            file.parsed
                .as_ref()
                .map(|parsed| parsed.json_index.as_ref()),
            value,
        ),
    }
}

/// `file_uri#L<line>:<column>` for the first range of a non-direct target.
fn definition_link(
    analysis: &Analysis,
    target: &salp_bedrock::DefinitionTargetPath,
    value: &str,
    file_uri: &str,
) -> Option<String> {
    if target.direct || file_uri.is_empty() {
        return None;
    }
    let file = TargetFile::load(analysis, &target.path)?;
    let target_source = file.source.as_ref();
    let range = target_ranges(target, &file, value).into_iter().next()?;
    let lines = LineIndex::new(target_source);
    let start = byte_range_with_index(target_source, range, &lines).start;
    Some(format!(
        "{file_uri}#L{}:{}",
        start.line + 1,
        start.character + 1
    ))
}

/// Hover for a JSON string value that resolves through `x-salp-reference` or
/// file-definition rules. Unique targets get an identity card; shared values
/// (families, tags) get a membership list with clickable file links.
fn reference_value_hover(analysis: &Analysis, document: &Document, offset: usize) -> Option<Hover> {
    let catalog = analysis.bedrock.as_ref()?;
    let snapshot = document.effective_snapshot();
    // Property names already get schema documentation; only value strings here.
    if property_name_at(snapshot, offset).is_some() {
        return None;
    }
    let (pointer, value) = referenced_text(snapshot, offset)?;
    let relative = analysis.relative_path(&document.uri)?;
    // Count every distinct defining file, but only resolve display data for
    // the rows the hover lists: a widely shared family or tag can name
    // thousands of files.
    const HOVER_LIST_LIMIT: usize = 8;
    let mut seen = BTreeSet::new();
    let mut found = Vec::new();
    for target in analysis.definition_targets(&document.uri, &relative, &pointer) {
        if seen.insert(target.path.clone()) {
            found.push(target);
        }
    }
    if found.is_empty() {
        return None;
    }
    let total = found.len();
    let mut primary_kind = None;
    let mut targets = Vec::with_capacity(total.min(HOVER_LIST_LIMIT));
    for definition in found.into_iter().take(HOVER_LIST_LIMIT) {
        let path = definition.path.clone();
        let kind = analysis
            .project
            .as_ref()
            .and_then(|project| {
                crate::queries::file_definition(
                    &analysis.db,
                    Some(project.input),
                    project.file(&path)?,
                )
            })
            .unwrap_or("file");
        primary_kind.get_or_insert_with(|| kind.to_owned());
        let display = analysis
            .lightning_data(
                kind.to_owned(),
                Some(path.clone()),
                Some("identifier".into()),
            )
            .remove("identifier")
            .and_then(|ids| ids.into_iter().next())
            .unwrap_or_else(|| {
                path.rsplit('/')
                    .next()
                    .unwrap_or(path.as_str())
                    .trim_end_matches(".json")
                    .to_owned()
            });
        let file_uri = analysis.project_file_uri(&path).unwrap_or_default();
        // Each entry jumps to its own definition, not the top of the file.
        let link = definition_link(analysis, &definition, &value, &file_uri);
        // A target inside a file jumps to its position; a direct file
        // reference (texture, function, …) can only go to the file.
        let open = if link.is_some() {
            salp_bedrock_catalog::ReferenceOpenKind::Definition
        } else {
            salp_bedrock_catalog::ReferenceOpenKind::File
        };
        targets.push(salp_bedrock_catalog::ReferenceHoverTarget {
            display,
            path,
            file_uri: link.unwrap_or(file_uri),
            open,
        });
    }
    let kind = primary_kind.as_deref().unwrap_or("file");
    let query_key = snapshot
        .json_root()
        .and_then(|instance| {
            let file_type = snapshot.schema_context()?;
            let mut location = Vec::new();
            let mut current = instance;
            for part in pointer.trim_start_matches('/').split('/') {
                let name = part.replace("~1", "/").replace("~0", "~");
                let segment = if current.is_array() {
                    let index = name.parse::<usize>().ok()?;
                    salp_json::JsonPathSegment::ArrayIndex(index)
                } else {
                    salp_json::JsonPathSegment::Property(name)
                };
                current = match &segment {
                    salp_json::JsonPathSegment::ArrayIndex(index) => current.at(*index)?,
                    salp_json::JsonPathSegment::Property(name) => current.get(name)?,
                };
                location.push(segment);
            }
            catalog
                .reference_queries_at_location(file_type, &location, instance)
                .into_iter()
                .next()
                .map(|query| query.key)
        })
        .unwrap_or_default();
    // Identifiers read as their feature ("Item"); other keys name what the
    // value is ("Event"), not the kind of file that happens to define it.
    let identity_label = if query_key.is_empty() || query_key == "identifier" {
        catalog.feature_label(kind).to_owned()
    } else {
        salp_bedrock_catalog::humanize_cache_key(&query_key)
    };
    let membership_key = if query_key.is_empty() {
        "Reference".to_owned()
    } else {
        salp_bedrock_catalog::humanize_cache_key(&query_key)
    };
    let markdown = salp_bedrock_catalog::format_reference_hover(
        &value,
        &identity_label,
        &membership_key,
        &catalog.feature_unit(kind).to_ascii_lowercase(),
        &targets,
        total,
        catalog.feature_docs_url(kind),
    )?;
    let source = snapshot.source.as_ref();
    let value_range = json_string_value_range(source, offset, snapshot.json_index()?)?;
    let quoted = value_range.start.saturating_sub(1)..(value_range.end + 1).min(source.len());
    Some(Hover {
        contents: lsp_types::HoverContents::Markup(lsp_types::MarkupContent {
            kind: lsp_types::MarkupKind::Markdown,
            value: markdown,
        }),
        range: Some(byte_range_with_index(source, quoted, &snapshot.line_index)),
    })
}

pub(crate) fn referenced_text(
    snapshot: &crate::documents::DocumentSnapshot,
    offset: usize,
) -> Option<(String, String)> {
    if let Some(reference) = property_name_at(snapshot, offset) {
        return Some(reference);
    }
    let source = snapshot.source.as_ref();
    let value_range = json_string_value_range(source, offset, snapshot.json_index()?)?;
    let quoted = value_range.start.saturating_sub(1)..(value_range.end + 1).min(source.len());
    let value = source
        .get(quoted)
        .and_then(|raw| salp_json::decode_string_literal(raw).map(std::borrow::Cow::into_owned))?;
    let pointer = snapshot.string_value_pointer_at(offset)?;
    Some((pointer, value))
}

/// Pointer and decoded text of an object key. Value strings return `None`.
pub(crate) fn property_name_at(
    snapshot: &crate::documents::DocumentSnapshot,
    offset: usize,
) -> Option<(String, String)> {
    let source = snapshot.source.as_ref();
    let tokens = snapshot.json_index()?.tokens();
    let index = tokens
        .partition_point(|token| token.range.start <= offset)
        .checked_sub(1)?;
    let token = tokens.get(index)?;
    if offset > token.range.end || token.kind != salp_json::JsonSourceTokenKind::String {
        return None;
    }
    let next = tokens
        .iter()
        .skip(index + 1)
        .find(|token| token.kind != salp_json::JsonSourceTokenKind::Comment)?;
    if next.kind != salp_json::JsonSourceTokenKind::Colon {
        return None;
    }
    let name = salp_json::decode_string_literal(source.get(token.range.clone())?)
        .map(std::borrow::Cow::into_owned)?;
    let mut pointer = String::new();
    for segment in snapshot.json_document_of(source)?.object_path_at(offset) {
        pointer.push('/');
        match segment {
            salp_json::JsonPathSegment::Property(key) => {
                pointer.push_str(&salp_json::escape_pointer_segment(&key));
            }
            salp_json::JsonPathSegment::ArrayIndex(index) => {
                use std::fmt::Write as _;
                let _ = write!(pointer, "{index}");
            }
        }
    }
    pointer.push('/');
    pointer.push_str(&salp_json::escape_pointer_segment(&name));
    Some((pointer, name))
}

/// Map a decoded-string span back through the JSON string token at `pointer`.
#[cfg(test)]
fn decoded_span_range(
    source: &str,
    pointer: &str,
    start: usize,
    end: usize,
) -> Option<std::ops::Range<usize>> {
    let token = salp_json::JsonDocument::parse(source).pointer_range(pointer)?;
    decoded_span_in(source, token, start, end)
}

/// Map the decoded span `start..end` of the string literal at `token` back
/// to source bytes.
fn decoded_span_in(
    source: &str,
    token: std::ops::Range<usize>,
    start: usize,
    end: usize,
) -> Option<std::ops::Range<usize>> {
    if start > end {
        return None;
    }
    let raw = source.get(token.clone())?;
    if !raw.starts_with('"') {
        return None;
    }
    let bytes = raw.as_bytes();
    let limit = if raw.ends_with('"') {
        raw.len() - 1
    } else {
        raw.len()
    };
    let mut raw_index = 1usize;
    let mut decoded = 0usize;
    let mut out_start = None;
    while raw_index < limit {
        if decoded == start {
            out_start = Some(token.start + raw_index);
        }
        if decoded == end {
            return Some(out_start?..token.start + raw_index);
        }
        if bytes[raw_index] == b'\\' {
            let (raw_advance, decoded_advance) = json_escape(&raw[raw_index..])?;
            raw_index += raw_advance;
            decoded += decoded_advance;
        } else {
            let ch = raw[raw_index..].chars().next()?;
            let len = ch.len_utf8();
            raw_index += len;
            decoded += len;
        }
    }
    let out_start = out_start?;
    (decoded == end).then_some(out_start..token.start + raw_index)
}

/// The length of the escape that `rest` starts with, and of what it means.
fn json_escape(rest: &str) -> Option<(usize, usize)> {
    let unit = |at: usize| {
        let digits = rest.get(at..at + 6)?.strip_prefix("\\u")?;
        (!digits.starts_with('+'))
            .then(|| u32::from_str_radix(digits, 16).ok())
            .flatten()
    };
    match rest.as_bytes().get(..2)? {
        [b'\\', b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't'] => Some((2, 1)),
        [b'\\', b'u'] => match unit(0)? {
            // A pair of surrogates is one character of four bytes.
            0xd800..0xdc00 => (0xdc00..0xe000).contains(&unit(6)?).then_some((12, 4)),
            code => Some((6, char::from_u32(code)?.len_utf8())),
        },
        _ => None,
    }
}

#[cfg(test)]
mod span_tests {
    use super::decoded_span_range;

    #[test]
    fn character_span_maps_through_the_json_string_token() {
        let source = r#"{"pattern":["AB","C "]}"#;
        assert_eq!(decoded_span_range(source, "/pattern/0", 0, 1), Some(13..14));
        assert_eq!(decoded_span_range(source, "/pattern/0", 1, 2), Some(14..15));
        assert_eq!(decoded_span_range(source, "/pattern/1", 0, 1), Some(18..19));
        assert_eq!(&source[13..14], "A");
        assert_eq!(&source[18..19], "C");
    }

    #[test]
    fn spans_go_past_surrogate_pairs_and_refuse_signs() {
        let source = r#"["\ud83d\ude00AB","\u+041B","\ud83dB"]"#;
        assert_eq!(decoded_span_range(source, "/0", 0, 4), Some(2..14));
        assert_eq!(decoded_span_range(source, "/0", 4, 5), Some(14..15));
        assert_eq!(decoded_span_range(source, "/1", 1, 2), None);
        assert_eq!(decoded_span_range(source, "/2", 1, 2), None);
    }
}

#[cfg(test)]
mod typed_symbol_tests {
    use super::*;

    #[test]
    fn escaped_json_identifiers_select_the_decoded_typed_symbol() {
        let source = r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:\u0063ow"}}}"#;
        let uri = "file:///project/BP/entities/cow.json";
        let mut analysis = Analysis::try_new().unwrap();
        analysis
            .install_project(crate::WorkspaceSnapshot {
                root_uri: "file:///project".into(),
                config_source: r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#.into(),
                revision: 1,
                files: vec![crate::WorkspaceFileEntry {
                    bytes: None,
                    path: "BP/entities/cow.json".into(),
                    source: source.into(),
                }],
            })
            .unwrap();
        analysis.open_document(uri.into(), "json".into(), 1, source.into(), false);
        let document = analysis.document(uri).unwrap();
        let result = typed_symbol_at(&analysis, document, source.rfind("demo:").unwrap() + 2);
        assert!(matches!(result, Some(Symbol::Typed { symbol, .. }) if symbol.value == "demo:cow"));
    }
}
