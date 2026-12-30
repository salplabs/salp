//! JSON / Molang / mcfunction completion helpers.

use lsp_types::{
    CompletionContext, CompletionItem, CompletionItemKind, InsertTextFormat, MarkupContent,
    MarkupKind, Position, Range, TextEdit,
};
use salp_bedrock_catalog::{
    BedrockCatalog, BedrockSchemaProperty, BedrockSchemaValue, BedrockValidationContext,
};
use salp_json::{
    fuzzy_completion_score, JsonPathSegment, JsonRead, JsonSourceIndex, JsonSourceTokenKind,
};
use serde_json::{json, Value};

use crate::documents::{byte_range_with_index, json_string_values, DocumentSnapshot, JsonInstance};

use salp_text::LineIndex;
use std::borrow::Cow;
use std::sync::Arc;

#[derive(Debug, Clone)]
pub(crate) struct JsonCompletionResult {
    pub(crate) items: CompletionItems,
    pub(crate) is_incomplete: bool,
}

impl JsonCompletionResult {
    pub(crate) fn complete(items: Vec<CompletionItem>) -> Self {
        Self {
            items: CompletionItems::Items(items),
            is_incomplete: false,
        }
    }
}

/// Completion lists are capped for clients that page with `isIncomplete`.
pub(crate) const MAX_JSON_COMPLETION_ITEMS: usize = 512;

pub(crate) struct JsonCompletionOptions<'a> {
    pub(crate) analysis: &'a crate::Analysis,
    /// Cap long value lists at [`MAX_JSON_COMPLETION_ITEMS`] and mark them
    /// incomplete; a follow-up request for an incomplete list gets them all.
    pub(crate) page_results: bool,
    pub(crate) include_documentation: bool,
    pub(crate) catalog: Option<&'a BedrockCatalog>,
    pub(crate) validation_context: Option<&'a BedrockValidationContext>,
}

pub(crate) fn json_completions(
    snapshot: &DocumentSnapshot,
    position: Position,
    options: JsonCompletionOptions<'_>,
) -> JsonCompletionResult {
    let JsonCompletionOptions {
        analysis,
        page_results,
        include_documentation,
        catalog,
        validation_context,
    } = options;
    let source = snapshot.source.as_ref();
    let line_index = &snapshot.line_index;
    let Some(index) = snapshot.json_index() else {
        return JsonCompletionResult::complete(Vec::new());
    };
    let offset = line_index.offset(source.len(), position);
    if let Some(items) = crate::transformer::completions(
        source,
        offset,
        analysis,
        line_index,
        include_documentation,
        catalog.map(|catalog| (catalog, validation_context)),
    ) {
        return JsonCompletionResult::complete(items);
    }
    if index.in_comment_at_offset(source, offset) {
        return JsonCompletionResult::complete(Vec::new());
    }
    let json_value = snapshot.json_instance_for_completion();
    let definition = snapshot.schema_context();
    let schema = schema_completions(
        source,
        offset,
        catalog,
        definition,
        json_value,
        line_index,
        validation_context,
        include_documentation,
        index,
        page_results.then_some(MAX_JSON_COMPLETION_ITEMS),
    );
    if !schema.items.is_empty() {
        return schema;
    }
    let schema_less =
        schema_less_property_completions(source, offset, json_value, line_index, index);
    if !schema_less.is_empty() {
        return JsonCompletionResult::complete(schema_less);
    }
    let schema_values = schema_value_completions(
        source,
        offset,
        catalog,
        definition,
        json_value,
        line_index,
        validation_context,
        index,
        page_results.then_some(MAX_JSON_COMPLETION_ITEMS),
    );
    if let Some(values) = schema_values {
        return values;
    }
    JsonCompletionResult::complete(generic_value_completions(source, offset, line_index, index))
}

pub(crate) fn schema_less_property_completions(
    source: &str,
    offset: usize,
    json_value: Option<JsonInstance<'_>>,
    line_index: &LineIndex,
    index: &JsonSourceIndex,
) -> Vec<CompletionItem> {
    let Some(replace) = schema_property_replace_range(source, offset, index) else {
        return Vec::new();
    };
    let path = object_path(source, offset, json_value);
    let Some(mut value) = json_value else {
        return Vec::new();
    };
    // When the cursor is inside an object that is an array element, the
    // useful schema-less source is the containing array: sibling objects may
    // contribute properties even though the path itself ends in an index.
    // Keep the full path for ordinary nested objects and only remove that
    // final index when it resolves to an object element.
    let mut container_path = path.clone();
    if matches!(container_path.last(), Some(JsonPathSegment::ArrayIndex(_))) {
        container_path.pop();
    }
    let is_root = container_path.is_empty();
    for segment in container_path {
        let Some(next) = json_value_at_segment(value, &segment) else {
            return Vec::new();
        };
        value = next;
    }
    let mut keys = std::collections::BTreeSet::new();
    if value.is_array() {
        for item in value.elements() {
            keys.extend(item.keys().map(str::to_owned));
        }
    } else if is_root {
        keys.insert("$schema".into());
    }
    let mut existing = existing_object_keys(source, offset, json_value, index, &path);
    let current_range = property_completion_range(
        source,
        replace.clone(),
        &completion_prefix(source, &replace),
    );
    if let Some(current) =
        salp_json::decode_string_literal(&source[current_range]).map(std::borrow::Cow::into_owned)
    {
        existing.remove(current.as_str());
    }
    let prefix = completion_prefix(source, &replace);
    let mut keys = keys
        .into_iter()
        .filter_map(|key| fuzzy_completion_score(&key, &prefix).map(|score| (score, key)))
        .collect::<Vec<_>>();
    keys.sort_by(|left, right| right.0.cmp(&left.0).then_with(|| left.1.cmp(&right.1)));
    keys.into_iter()
        .map(|(_, key)| key)
        .filter(|key| !existing.contains(key.as_str()))
        .map(|key| {
            let edit_range = property_completion_range(source, replace.clone(), &key);
            let has_colon = source
                .as_bytes()
                .get(skip_json_trivia(source, edit_range.end))
                == Some(&b':');
            CompletionItem {
                label: key.clone(),
                kind: Some(CompletionItemKind::PROPERTY),
                text_edit: Some(lsp_types::CompletionTextEdit::Edit(TextEdit::new(
                    byte_range_with_index(source, edit_range.clone(), line_index),
                    if has_colon {
                        serde_json::to_string(&key).unwrap()
                    } else {
                        format!(
                            "{}: ${{1}}{}",
                            crate::features::json::escape_snippet(
                                &serde_json::to_string(&key).unwrap()
                            ),
                            completion_separator(source, edit_range.end)
                        )
                    },
                ))),
                insert_text_format: Some(if has_colon {
                    lsp_types::InsertTextFormat::PLAIN_TEXT
                } else {
                    lsp_types::InsertTextFormat::SNIPPET
                }),
                ..Default::default()
            }
        })
        .collect()
}

pub(crate) fn generic_value_completions(
    source: &str,
    offset: usize,
    line_index: &LineIndex,
    index: &JsonSourceIndex,
) -> Vec<CompletionItem> {
    let Some(replace) = generic_value_replace_range(source, offset, index) else {
        return Vec::new();
    };
    let prefix = completion_prefix(source, &(replace.start..offset.min(replace.end)));
    [
        ("true", CompletionItemKind::VALUE),
        ("false", CompletionItemKind::VALUE),
        ("null", CompletionItemKind::VALUE),
        ("{}", CompletionItemKind::STRUCT),
        ("[]", CompletionItemKind::VALUE),
    ]
    .into_iter()
    .filter(|(value, _)| fuzzy_completion_score(value, &prefix).is_some())
    .map(|(value, kind)| {
        let label = value.to_owned();
        let (text, snippet) = match value {
            "{}" => ("{${1}}", true),
            "[]" => ("[${1}]", true),
            _ => (value, false),
        };
        CompletionItem {
            label,
            kind: Some(kind),
            text_edit: Some(lsp_types::CompletionTextEdit::Edit(TextEdit::new(
                byte_range_with_index(source, replace.clone(), line_index),
                format!("{text}{}", completion_separator(source, replace.end)),
            ))),
            insert_text_format: snippet.then_some(lsp_types::InsertTextFormat::SNIPPET),
            ..Default::default()
        }
    })
    .collect()
}

pub(crate) fn generic_value_replace_range(
    source: &str,
    offset: usize,
    index: &JsonSourceIndex,
) -> Option<std::ops::Range<usize>> {
    if json_string_value_range(source, offset, index).is_some()
        || index.in_comment_at_offset(source, offset)
    {
        return None;
    }
    let tokens = index.tokens();
    let offset = offset.min(source.len());
    // Find the structural value delimiter, rather than treating every colon
    // as part of a word. This handles both `"type":res` and namespace:value,
    // including incomplete string values containing spaces.
    let end = tokens.partition_point(|token| token.range.start < offset);
    for token_index in (0..end).rev() {
        let token = tokens.at(token_index);
        let is_boundary = match token.kind {
            JsonSourceTokenKind::Colon => is_structural_value_colon(source, index, token_index),
            JsonSourceTokenKind::OpenArray | JsonSourceTokenKind::Comma => {
                if index.container_stack_at_offset(source, offset).last() != Some(&b'[') {
                    return None;
                }
                true
            }
            JsonSourceTokenKind::String
            | JsonSourceTokenKind::OpenObject
            | JsonSourceTokenKind::CloseObject
            | JsonSourceTokenKind::CloseArray => return None,
            _ => false,
        };
        if !is_boundary {
            continue;
        }
        let start = skip_json_trivia(source, token.range.end).min(offset);
        if !source[start..offset].chars().all(unquoted_value_character) {
            return None;
        }
        let mut end = offset;
        for character in source[offset..].chars() {
            if !unquoted_value_character(character)
                || (character == '/' && matches!(source.as_bytes().get(end + 1), Some(b'/' | b'*')))
            {
                break;
            }
            end += character.len_utf8();
        }
        let end = offset.max(start + source[start..end].trim_end().len());
        return Some(start..end);
    }
    None
}

fn unquoted_value_character(character: char) -> bool {
    character.is_alphanumeric()
        || matches!(
            character,
            '_' | '-' | '.' | '+' | ':' | '/' | '~' | ' ' | '\t'
        )
}

fn is_structural_value_colon(source: &str, index: &JsonSourceIndex, colon_index: usize) -> bool {
    let tokens = index.tokens();
    let Some(colon) = tokens
        .get(colon_index)
        .filter(|token| token.kind == JsonSourceTokenKind::Colon)
    else {
        return false;
    };
    let previous = tokens
        .iter()
        .take(colon_index)
        .rev()
        .find(|token| token.kind != JsonSourceTokenKind::Comment);
    previous.is_some_and(|token| token.kind == JsonSourceTokenKind::String)
        || tolerant_unquoted_property_before_colon(source, index, colon_index).is_some_and(
            |property| {
                !property.contains(':')
                    || property.starts_with("minecraft:")
                    || source[colon.range.end..]
                        .chars()
                        .next()
                        .is_some_and(char::is_whitespace)
            },
        )
}

fn tolerant_unquoted_property_before_colon<'a>(
    source: &'a str,
    index: &JsonSourceIndex,
    colon_index: usize,
) -> Option<&'a str> {
    let tokens = index.tokens();
    let colon = tokens.get(colon_index)?;
    (colon.kind == JsonSourceTokenKind::Colon).then_some(())?;
    let key_end = source[..colon.range.start].trim_end().len();
    let mut key_start = key_end;
    while key_start > 0 {
        let character = source[..key_start].chars().next_back()?;
        if character.is_alphanumeric() || matches!(character, '_' | '-' | ':' | '.') {
            key_start -= character.len_utf8();
        } else {
            break;
        }
    }
    let property = source.get(key_start..key_end)?;
    (!property.is_empty() && json_member_context(source, key_start, index)).then_some(property)
}

fn tolerant_unquoted_property_before_value(
    source: &str,
    before_value: usize,
    index: &JsonSourceIndex,
) -> Option<String> {
    let tokens = index.tokens();
    let end = tokens.partition_point(|token| token.range.end <= before_value.min(source.len()));
    let colon_index = (0..end)
        .rev()
        .find(|index| tokens.at(*index).kind != JsonSourceTokenKind::Comment)?;
    tolerant_unquoted_property_before_colon(source, index, colon_index).map(str::to_owned)
}

fn tolerant_json_string_value_range(
    source: &str,
    offset: usize,
    index: &JsonSourceIndex,
) -> Option<std::ops::Range<usize>> {
    let tokens = index.tokens();
    let offset = offset.min(source.len());
    let token_index = tokens
        .partition_point(|token| token.range.start <= offset)
        .checked_sub(1)?;
    let token = tokens.get(token_index)?;
    if token.kind != JsonSourceTokenKind::String || offset > token.range.end {
        return None;
    }
    let colon_index = (0..token_index)
        .rev()
        .find(|index| tokens.at(*index).kind != JsonSourceTokenKind::Comment)?;
    is_structural_value_colon(source, index, colon_index).then_some(())?;
    Some(token.string_contents(source).0)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn schema_value_completions(
    source: &str,
    offset: usize,
    catalog: Option<&BedrockCatalog>,
    definition: Option<&str>,
    json_value: Option<JsonInstance<'_>>,
    line_index: &LineIndex,
    validation_context: Option<&BedrockValidationContext>,
    index: &JsonSourceIndex,
    item_limit: Option<usize>,
) -> Option<JsonCompletionResult> {
    let string_range = json_string_value_range(source, offset, index)
        .and_then(|range| string_completion_range(source, range, offset));
    let in_string = string_range.is_some();
    let replace = string_range
        .clone()
        .or_else(|| generic_value_replace_range(source, offset, index))?;
    let catalog = catalog?;
    let definition = definition?;
    let member_of = |property_name: String| {
        let mut path = object_path(source, replace.start, json_value);
        path.push(JsonPathSegment::Property(property_name));
        path
    };
    let value_path = tolerant_unquoted_property_before_value(source, replace.start, index)
        .map(member_of)
        .or_else(|| {
            json_value
                .and_then(|value| value.document_of(source))
                .and_then(|document| {
                    if in_string && document.issues().is_empty() && index.has_path_index() {
                        index.value_path_at_offset(source, replace.start)
                    } else {
                        document.value_path_at(replace.start)
                    }
                })
        })
        // A value not typed yet (`"name": |`) belongs to the member before it.
        .or_else(|| enclosing_property_name(source, replace.start, index).map(member_of))?;
    let prefix = completion_prefix(source, &(replace.start..offset.min(replace.end)));
    let limit = item_limit.unwrap_or(usize::MAX);
    let schema = catalog
        .resolve_schema(definition, validation_context)
        .ok()?;
    let completion = schema
        .value_completions(&value_path, json_value, &prefix, limit)
        .ok()?;
    let known_schema = completion.known_schema;
    let mut deduped = completion.options;
    if deduped.is_empty() {
        let types = completion.types.iter();
        for kind in types {
            let values: Vec<Value> = match kind.as_str() {
                "boolean" => vec![Value::Bool(true), Value::Bool(false)],
                "string" => vec![Value::String(String::new())],
                "object" => vec![json!({})],
                "array" => vec![json!([])],
                _ => Vec::new(),
            };
            for value in values {
                if !deduped.iter().any(|option| option.value == value) && deduped.len() < limit {
                    deduped.push(BedrockSchemaValue {
                        value,
                        description: None,
                    });
                }
            }
        }
        deduped.retain(|option| {
            fuzzy_completion_score(&display_json_value(&option.value), &prefix).is_some()
        });
        if !known_schema {
            return None;
        }
    }
    let edit = ValueEdit::new(source, replace, in_string, line_index);
    Some(JsonCompletionResult {
        is_incomplete: completion.has_more,
        items: CompletionItems::Items(
            deduped
                .into_iter()
                .map(|option| {
                    let (text_edit, snippet) = edit.text_edit(&option.value);
                    let label = match option.value {
                        Value::String(label) => label,
                        other => display_json_value(&other),
                    };
                    CompletionItem {
                        label,
                        kind: Some(CompletionItemKind::VALUE),
                        detail: option
                            .description
                            .or_else(|| completion.property_description.clone()),
                        text_edit: Some(lsp_types::CompletionTextEdit::Edit(text_edit)),
                        insert_text_format: snippet.then_some(lsp_types::InsertTextFormat::SNIPPET),
                        ..Default::default()
                    }
                })
                .collect(),
        ),
    })
}

pub(crate) fn display_json_value(value: &Value) -> String {
    value.as_str().map_or_else(
        || serde_json::to_string(value).unwrap_or_default(),
        str::to_owned,
    )
}

/// Text for a JSON value literal, and whether it is a snippet. Empty objects
/// and arrays place the cursor between their brackets, as in VS Code.
fn json_value_insert_text(value: &Value) -> (String, bool) {
    match value {
        Value::Object(object) if object.is_empty() => ("{${1}}".into(), true),
        Value::Array(array) if array.is_empty() => ("[${1}]".into(), true),
        _ => (serde_json::to_string(value).unwrap_or_default(), false),
    }
}

/// How a value menu edits the document. Only the kind of a value decides
/// what it replaces, so its options share these ranges.
struct ValueEdit {
    /// Replaces the contents and closing quote of the string being typed.
    in_string: Option<Range>,
    /// Replaces the whole value, with its quotes.
    whole: Range,
    separator: &'static str,
}

impl ValueEdit {
    fn new(
        source: &str,
        replace: std::ops::Range<usize>,
        in_string: bool,
        lines: &LineIndex,
    ) -> Self {
        let mut whole = replace.clone();
        if in_string {
            let quote = |at: usize| source.as_bytes().get(at) == Some(&b'"');
            whole.start -= usize::from(replace.start.checked_sub(1).is_some_and(quote));
            whole.end += usize::from(quote(replace.end));
        }
        Self {
            in_string: in_string
                .then(|| byte_range_with_index(source, replace.start..whole.end, lines)),
            separator: completion_separator(source, whole.end),
            whole: byte_range_with_index(source, whole, lines),
        }
    }

    /// The edit that inserts `value`, and whether its text is a snippet.
    fn text_edit(&self, value: &Value) -> (TextEdit, bool) {
        if let (Some(range), Value::String(value)) = (self.in_string, value) {
            // The opening quote is already in the file. Keep the closing
            // quote of the literal, including for escaped characters.
            let mut quoted = serde_json::to_string(value).expect("a string is valid JSON");
            quoted.remove(0);
            return (TextEdit::new(range, quoted), false);
        }
        let (mut text, snippet) = json_value_insert_text(value);
        text.push_str(self.separator);
        (TextEdit::new(self.whole, text), snippet)
    }
}

/// Limit a string token to the current line. The tolerant JSON scanner may
/// carry an open quote through later members, but accepting a completion must
/// not replace those members and their delimiters.
fn string_completion_range(
    source: &str,
    range: std::ops::Range<usize>,
    offset: usize,
) -> Option<std::ops::Range<usize>> {
    if let Some(relative) = source[range.clone()].find(['\r', '\n']) {
        let end = range.start + relative;
        return (offset <= end).then_some(range.start..end);
    }
    let cursor_end = range.end + usize::from(source.as_bytes().get(range.end) == Some(&b'"'));
    (offset <= cursor_end).then_some(range)
}

/// The contents of the string value at `offset`, also while its closing
/// quote is still missing.
pub(crate) fn json_string_value_range(
    source: &str,
    offset: usize,
    index: &JsonSourceIndex,
) -> Option<std::ops::Range<usize>> {
    index
        .string_value_range_at_offset(source, offset)
        .or_else(|| tolerant_json_string_value_range(source, offset, index))
}

pub(crate) fn json_string_value_ranges(
    source: &str,
    document: Option<&salp_json::JsonDocument>,
    index: Option<&salp_json::JsonSourceIndex>,
    value: &str,
) -> Vec<std::ops::Range<usize>> {
    json_string_values(source, document, index)
        .into_iter()
        .filter_map(|(decoded, range)| (decoded == value).then_some(range))
        .collect()
}

/// The name of the member whose value starts at `before_value`.
fn enclosing_property_name(
    source: &str,
    before_value: usize,
    index: &JsonSourceIndex,
) -> Option<String> {
    let limit = before_value.min(source.len());
    if let Some(JsonPathSegment::Property(name)) = index
        .value_path_at_offset(source, limit)
        .and_then(|path| path.into_iter().next_back())
    {
        return Some(name);
    }
    // The last name written before `limit`: a string followed by a colon.
    let tokens = index.tokens();
    let code = |position: usize| {
        tokens
            .iter()
            .skip(position)
            .find(|token| token.kind != JsonSourceTokenKind::Comment)
    };
    let end = tokens.partition_point(|token| token.range.start < limit);
    (0..end).rev().find_map(|position| {
        let token = tokens.at(position);
        let colon = code(position + 1)?;
        (token.kind == JsonSourceTokenKind::String
            && colon.kind == JsonSourceTokenKind::Colon
            && colon.range.end <= limit)
            .then(|| {
                salp_json::decode_string_literal(source.get(token.range.clone())?)
                    .map(std::borrow::Cow::into_owned)
            })
            .flatten()
    })
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn schema_completions(
    source: &str,
    offset: usize,
    catalog: Option<&BedrockCatalog>,
    definition: Option<&str>,
    json_value: Option<JsonInstance<'_>>,
    line_index: &LineIndex,
    validation_context: Option<&BedrockValidationContext>,
    include_documentation: bool,
    index: &JsonSourceIndex,
    item_limit: Option<usize>,
) -> JsonCompletionResult {
    let Some(catalog) = catalog else {
        return JsonCompletionResult::complete(Vec::new());
    };
    let Some(replace) = schema_property_replace_range(source, offset, index) else {
        return JsonCompletionResult::complete(Vec::new());
    };
    let Some(definition) = definition else {
        return JsonCompletionResult::complete(Vec::new());
    };
    let location = object_path(source, offset, json_value);
    let prefix = completion_prefix(source, &replace);
    let query = salp_json::FuzzyQuery::new(&prefix);
    let properties = catalog
        .resolve_schema(definition, validation_context)
        .and_then(|schema| {
            schema.completion_properties(&location, json_value, |name| query.score(name).is_some())
        })
        .unwrap_or_default();
    let mut matched = Vec::with_capacity(properties.len());
    for property in properties {
        if !property.do_not_suggest {
            if let Some(score) = query.score(&property.name) {
                matched.push((score, property));
            }
        }
    }
    if matched.is_empty() {
        return JsonCompletionResult::complete(Vec::new());
    }
    let constant_range = constant_property_completion_range(source, &replace);
    let current_range = constant_range
        .clone()
        .unwrap_or_else(|| property_completion_range(source, replace.clone(), &prefix));
    let current = salp_json::decode_string_literal(&source[current_range]);
    let current = current.as_deref();
    filter_existing_candidates(
        &mut matched,
        source,
        offset,
        json_value,
        index,
        &location,
        current,
    );
    if matched.is_empty() {
        return JsonCompletionResult::complete(Vec::new());
    }
    // Stable sort preserves alphabetical order within each score.
    if !prefix.is_empty() {
        matched.sort_by_key(|(score, _)| std::cmp::Reverse(*score));
    }
    let limit = item_limit.unwrap_or(usize::MAX);
    let is_incomplete = matched.len() > limit;
    matched.truncate(limit);
    // A namespace colon can make the replacement depend on the name.
    // Embedded consumers and resolves need owned protocol items; normal
    // menus keep just the catalog references and one edit description.
    let make_edit = |range| PropertyEdit::new(source, range, line_index);
    let common = constant_range.map(make_edit);
    let items = if let Some(edit) = common.filter(|_| !include_documentation) {
        CompletionItems::Properties(PropertyMenu {
            properties: matched.into_iter().map(|(_, property)| property).collect(),
            edit,
        })
    } else {
        CompletionItems::Items(
            matched
                .into_iter()
                .map(|(_, property)| {
                    let edit = common.unwrap_or_else(|| {
                        make_edit(property_completion_range(
                            source,
                            replace.clone(),
                            &property.name,
                        ))
                    });
                    edit.item(&property, include_documentation)
                })
                .collect(),
        )
    };
    JsonCompletionResult {
        items,
        is_incomplete,
    }
}

/// A uniform schema menu is shared by the wire encoder and resolve. Providers
/// with arbitrary fields or candidate-specific edits keep their full items.
#[derive(Debug, Clone)]
pub enum CompletionItems {
    Properties(PropertyMenu),
    Items(Vec<CompletionItem>),
}

impl Default for CompletionItems {
    fn default() -> Self {
        Self::Items(Vec::new())
    }
}

impl CompletionItems {
    pub fn len(&self) -> usize {
        match self {
            Self::Properties(menu) => menu.properties.len(),
            Self::Items(items) => items.len(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub(crate) fn to_vec(&self) -> Vec<CompletionItem> {
        match self {
            Self::Properties(menu) => menu
                .properties
                .iter()
                .map(|p| menu.edit.item(p, false))
                .collect(),
            Self::Items(items) => items.clone(),
        }
    }

    pub(crate) fn into_vec(self) -> Vec<CompletionItem> {
        match self {
            Self::Items(items) => items,
            _ => self.to_vec(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct PropertyMenu {
    properties: Box<[Arc<BedrockSchemaProperty>]>,
    edit: PropertyEdit,
}

impl PropertyMenu {
    pub fn range(&self) -> Range {
        self.edit.range
    }

    pub fn format(&self) -> InsertTextFormat {
        self.edit.format
    }

    pub fn iter(&self) -> impl Iterator<Item = &BedrockSchemaProperty> {
        self.properties.iter().map(Arc::as_ref)
    }

    /// What the menu shows beside a name.
    pub fn detail(property: &BedrockSchemaProperty) -> Option<&str> {
        property
            .title
            .as_deref()
            .or(property.description.as_deref())
    }

    /// The name as inserted, without its quotes. Borrowed names need no
    /// escaping, neither here nor inside another JSON string.
    pub fn key<'a>(&self, property: &'a BedrockSchemaProperty) -> Cow<'a, str> {
        self.edit.key(&property.name)
    }

    /// The value inserted with a name; empty if only the name is replaced.
    /// Hundreds of properties share a few of these.
    pub fn value(&self, property: &BedrockSchemaProperty) -> Cow<'static, str> {
        self.edit.value(property)
    }

    /// Everything inserted after the quoted name for a [`Self::value`].
    pub fn tail(&self, value: &str) -> String {
        self.edit.tail(value)
    }

    pub(crate) fn selected(&self, index: usize, item: &CompletionItem) -> Option<CompletionItem> {
        if item.kind != Some(CompletionItemKind::PROPERTY) {
            return None;
        }
        let same = |property: &&Arc<BedrockSchemaProperty>| property.name == item.label;
        let property = self
            .properties
            .get(index)
            .filter(same)
            .or_else(|| self.properties.iter().find(same))?;
        Some(self.edit.item(property, false))
    }
}

#[derive(Debug, Clone, Copy)]
struct PropertyEdit {
    range: Range,
    format: InsertTextFormat,
    separator: &'static str,
}

impl PropertyEdit {
    fn new(source: &str, range: std::ops::Range<usize>, lines: &LineIndex) -> Self {
        let has_colon = source.as_bytes().get(skip_json_trivia(source, range.end)) == Some(&b':');
        Self {
            separator: if has_colon {
                ""
            } else {
                completion_separator(source, range.end)
            },
            range: byte_range_with_index(source, range, lines),
            format: if has_colon {
                InsertTextFormat::PLAIN_TEXT
            } else {
                InsertTextFormat::SNIPPET
            },
        }
    }

    fn item(self, property: &BedrockSchemaProperty, include_documentation: bool) -> CompletionItem {
        let text = format!(
            "\"{}\"{}",
            self.key(&property.name),
            self.tail(&self.value(property))
        );
        CompletionItem {
            label: property.name.clone(),
            kind: Some(CompletionItemKind::PROPERTY),
            detail: PropertyMenu::detail(property).map(str::to_owned),
            documentation: include_documentation
                .then_some(property)
                .and_then(|p| p.markdown_description.as_ref().or(p.description.as_ref()))
                .map(|value| {
                    lsp_types::Documentation::MarkupContent(MarkupContent {
                        kind: MarkupKind::Markdown,
                        value: value.clone(),
                    })
                }),
            text_edit: Some(lsp_types::CompletionTextEdit::Edit(TextEdit::new(
                self.range, text,
            ))),
            insert_text_format: Some(self.format),
            deprecated: Some(property.deprecated),
            sort_text: property.sort_text.clone(),
            ..Default::default()
        }
    }

    fn is_snippet(self) -> bool {
        self.format == InsertTextFormat::SNIPPET
    }

    fn key(self, name: &str) -> Cow<'_, str> {
        // Without an early exit, this compiles to vector instructions.
        let escapes = name.bytes().fold(false, |found, byte| {
            found | (byte < 0x20) | matches!(byte, b'"' | b'\\' | b'$' | b'}')
        });
        if !escapes {
            return Cow::Borrowed(name);
        }
        let quoted = serde_json::to_string(name).expect("a string is valid JSON");
        let key = &quoted[1..quoted.len() - 1];
        Cow::Owned(if self.is_snippet() {
            crate::features::json::escape_snippet(key)
        } else {
            key.to_owned()
        })
    }

    fn value(self, property: &BedrockSchemaProperty) -> Cow<'static, str> {
        if self.is_snippet() {
            schema_value_snippet(property)
        } else {
            Cow::Borrowed("")
        }
    }

    fn tail(self, value: &str) -> String {
        if self.is_snippet() {
            format!(": {value}{}${{0}}", self.separator)
        } else {
            String::new()
        }
    }
}

pub(crate) fn schema_value_snippet(
    property: &BedrockSchemaProperty,
) -> std::borrow::Cow<'static, str> {
    if let Some(value) = property
        .default_snippets
        .first()
        .or(property.default.as_ref())
    {
        return json_value_snippet(value, &property.types);
    }
    if let Some(value) = property.value_options.first() {
        return json_value_snippet(&value.value, &property.types);
    }
    let types = &property.types;
    if types.len() > 1 {
        // The value's type is open; leave a stop where completion reopens.
        return std::borrow::Cow::Borrowed("${1}");
    }
    if types.len() == 1 {
        match types[0].as_str() {
            "object" => return std::borrow::Cow::Borrowed("{${1}}"),
            "array" => return std::borrow::Cow::Borrowed("[${1}]"),
            "string" => return std::borrow::Cow::Borrowed("\"${1}\""),
            _ => {}
        }
    }
    let first = types.iter().find_map(|kind| match kind.as_str() {
        "string" => Some("\"\""),
        "number" | "integer" => Some("0"),
        "boolean" => Some("false"),
        "object" => Some("{${1}}"),
        "array" => Some("[${1}]"),
        "null" => Some("null"),
        _ => None,
    });
    match first {
        None => std::borrow::Cow::Borrowed("${1}"),
        Some(value) if value.starts_with('{') || value.starts_with('[') => {
            std::borrow::Cow::Borrowed(value)
        }
        Some(value) => std::borrow::Cow::Owned(format!("${{1:{value}}}")),
    }
}

/// Produce a JSON starter snippet. Complex literals are kept out of
/// placeholder defaults, and literals containing snippet metacharacters fall
/// back to an empty container. Non-empty containers are written over several
/// lines with tab indentation, which clients re-indent from the insertion
/// line. Empty containers get an inner tab stop; safe scalar literals retain
/// the selected default.
pub(crate) fn json_value_snippet(
    value: &Value,
    types: &[String],
) -> std::borrow::Cow<'static, str> {
    match value {
        Value::String(value)
            if value.chars().all(|character| {
                !character.is_control() && !matches!(character, '"' | '\\' | '$' | '}')
            }) =>
        {
            std::borrow::Cow::Owned(format!("\"${{1:{value}}}\""))
        }
        Value::String(_) => std::borrow::Cow::Borrowed("\"${1}\""),
        Value::Object(object) if object.is_empty() => std::borrow::Cow::Borrowed("{${1}}"),
        Value::Array(array) if array.is_empty() => std::borrow::Cow::Borrowed("[${1}]"),
        Value::Object(_) | Value::Array(_) => {
            let encoded = pretty_json_with_tabs(value);
            if !encoded
                .chars()
                .any(|character| matches!(character, '\\' | '$'))
            {
                std::borrow::Cow::Owned(encoded)
            } else if value.is_object() {
                std::borrow::Cow::Borrowed("{${1}}")
            } else {
                std::borrow::Cow::Borrowed("[${1}]")
            }
        }
        _ => {
            let encoded = serde_json::to_string(value).unwrap_or_default();
            if encoded
                .chars()
                .any(|character| matches!(character, '\\' | '$'))
            {
                std::borrow::Cow::Borrowed(types.first().map_or(
                    "${1}",
                    |kind| match kind.as_str() {
                        "string" => "\"${1}\"",
                        "object" => "{${1}}",
                        "array" => "[${1}]",
                        _ => "${1}",
                    },
                ))
            } else {
                std::borrow::Cow::Owned(format!("${{1:{encoded}}}"))
            }
        }
    }
}

/// The catalog includes listed names in sorted order. The last byte and length
/// rule out most unrelated keys without hashing or comparing their prefixes.
fn filter_existing_candidates(
    matched: &mut Vec<(i32, std::sync::Arc<BedrockSchemaProperty>)>,
    source: &str,
    offset: usize,
    json_value: Option<JsonInstance<'_>>,
    index: &JsonSourceIndex,
    location: &[JsonPathSegment],
    current: Option<&str>,
) {
    debug_assert!(matched.is_sorted_by(|a, b| a.1.name <= b.1.name));
    let mut lengths = [0u64; 256];
    let last = |name: &str| name.as_bytes().last().copied().unwrap_or_default() as usize;
    for (_, property) in matched.iter() {
        lengths[last(&property.name)] |= 1 << (property.name.len() % 64);
    }
    // Scores are nonnegative. Mark a hit in place, keeping name order
    // available for the next search even when the object repeats a key.
    let mut remaining = matched.len();
    let mut visit = |key: &str| {
        if current != Some(key) && lengths[last(key)] & (1 << (key.len() % 64)) != 0 {
            if let Ok(i) = matched.binary_search_by(|(_, property)| property.name.as_str().cmp(key))
            {
                if matched[i].0 >= 0 {
                    matched[i].0 = -1;
                    remaining -= 1;
                }
            }
        }
        remaining == 0
    };
    if let Some((document, partial)) = json_value.and_then(|value| {
        Some((
            value.document_of(source)?,
            matches!(value, JsonInstance::Partial(_)),
        ))
    }) {
        document
            .completion_object_keys(location, offset, partial)
            .any(&mut visit);
    } else {
        index.sibling_keys(source, offset).any(&mut visit);
    }
    if remaining != matched.len() {
        matched.retain(|(score, _)| *score >= 0);
    }
}

/// Compute the property completion range once when it does not depend on the
/// candidate property name (quoted strings with a same-line closing quote, or
/// unquoted runs without a namespace colon).
fn constant_property_completion_range(
    source: &str,
    replace: &std::ops::Range<usize>,
) -> Option<std::ops::Range<usize>> {
    if source.as_bytes().get(replace.start) == Some(&b'"') {
        let mut escaped = false;
        for (relative, character) in source[replace.start + 1..].char_indices() {
            if character == '"' && !escaped {
                return Some(replace.start..replace.start + relative + 2);
            }
            if character == '\n' || character == '\r' {
                break;
            }
            escaped = character == '\\' && !escaped;
        }
    }
    let typed_prefix = source.get(replace.clone()).unwrap_or_default();
    let has_colon_in_prefix = typed_prefix.contains(':');
    let mut end = replace.end;
    for character in source[end..].chars() {
        if character == ':' {
            if !has_colon_in_prefix {
                return None;
            }
            break;
        }
        if !character.is_alphanumeric() && !matches!(character, '_' | '-' | '.') {
            break;
        }
        end += character.len_utf8();
    }
    Some(replace.start..end)
}

fn pretty_json_with_tabs(value: &Value) -> String {
    let mut buffer = Vec::new();
    let formatter = serde_json::ser::PrettyFormatter::with_indent(b"\t");
    let mut serializer = serde_json::Serializer::with_formatter(&mut buffer, formatter);
    serde::Serialize::serialize(value, &mut serializer)
        .ok()
        .and_then(|_| String::from_utf8(buffer).ok())
        .unwrap_or_default()
}

#[cfg(test)]
pub(crate) fn schema_properties(
    catalog: &BedrockCatalog,
    definition: &str,
    path: &[JsonPathSegment],
    json_value: Option<JsonInstance<'_>>,
    validation_context: Option<&BedrockValidationContext>,
) -> Vec<std::sync::Arc<BedrockSchemaProperty>> {
    catalog
        .resolve_schema(definition, validation_context)
        .and_then(|schema| schema.properties_shared(path, json_value, false))
        .unwrap_or_default()
}

pub(crate) fn property_completion_range(
    source: &str,
    replace: std::ops::Range<usize>,
    candidate: &str,
) -> std::ops::Range<usize> {
    if source.as_bytes().get(replace.start) == Some(&b'"') {
        let mut escaped = false;
        for (relative, character) in source[replace.start + 1..].char_indices() {
            if character == '"' && !escaped {
                return replace.start..replace.start + relative + 2;
            }
            if character == '\n' || character == '\r' {
                break;
            }
            escaped = character == '\\' && !escaped;
        }
    }
    let mut end = replace.end;
    let typed_prefix = source.get(replace.clone()).unwrap_or_default();
    let mut namespace_colons = usize::from(candidate.contains(':') && !typed_prefix.contains(':'));
    for character in source[end..].chars() {
        if character == ':' {
            let candidate_suffix = candidate.rsplit_once(':').map(|(_, suffix)| suffix);
            let source_suffix = source[end + 1..]
                .split(|character: char| {
                    !character.is_alphanumeric() && !matches!(character, '_' | '-' | '.')
                })
                .next()
                .unwrap_or_default();
            let is_namespace_colon = namespace_colons > 0
                && !source_suffix.is_empty()
                && candidate_suffix.is_some_and(|suffix| {
                    suffix.starts_with(source_suffix)
                        || fuzzy_completion_score(source_suffix, suffix).is_some()
                });
            if !is_namespace_colon {
                break;
            }
            namespace_colons -= 1;
            end += character.len_utf8();
            continue;
        }
        if !character.is_alphanumeric() && !matches!(character, '_' | '-' | '.') {
            break;
        }
        end += character.len_utf8();
    }
    replace.start..end
}

pub(crate) fn skip_json_trivia(source: &str, mut offset: usize) -> usize {
    loop {
        let remaining = &source[offset..];
        offset += remaining.len() - remaining.trim_start().len();
        let remaining = &source[offset..];
        if remaining.starts_with("/*") {
            if let Some(end) = remaining.find("*/") {
                offset += end + 2;
                continue;
            }
        } else if remaining.starts_with("//") {
            if let Some(end) = remaining.find('\n') {
                offset += end + 1;
                continue;
            }
        }
        return offset;
    }
}

/// Add a JSON separator only when the completion is inserted before another
/// value/member. This keeps explicit completion after a comma and completion
/// immediately before a closing delimiter from producing `,,` or `,}`.
pub(crate) fn completion_separator(source: &str, end: usize) -> &'static str {
    let end = end.min(source.len());
    let index = skip_json_trivia(source, end);
    if index >= source.len() || matches!(source.as_bytes()[index], b',' | b'}' | b']') {
        return "";
    }
    // A partially typed quoted property has its closing quote immediately
    // after the replacement range; it is not the next JSON member.
    if source.as_bytes().get(end) == Some(&b'"') {
        return "";
    }
    ","
}

/// Sibling keys already present on the object being completed, borrowed
/// from the document or the token index's key metadata.
pub(crate) type ExistingObjectKeys<'a> = std::collections::HashSet<&'a str>;

/// The keys already in the object at `offset`, from the instance's own
/// document: names written before the caret in every object at that path,
/// and the instance object's members, which include the ones after it.
fn document_object_keys<'a>(
    source: &str,
    offset: usize,
    json_value: Option<JsonInstance<'a>>,
    path: &[JsonPathSegment],
) -> Option<ExistingObjectKeys<'a>> {
    let value = json_value?;
    let document = value.document_of(source)?;
    let partial = matches!(value, JsonInstance::Partial(_));
    Some(
        document
            .completion_object_keys(path, offset, partial)
            .collect(),
    )
}

/// The keys already in the object at `offset`: from the document when there
/// is one, which also knows the members after the caret.
pub(crate) fn existing_object_keys<'a>(
    source: &'a str,
    offset: usize,
    json_value: Option<JsonInstance<'a>>,
    index: &'a JsonSourceIndex,
    path: &[JsonPathSegment],
) -> ExistingObjectKeys<'a> {
    document_object_keys(source, offset, json_value, path)
        .unwrap_or_else(|| index.object_keys_at_offset_str(source, offset))
}

pub(crate) fn json_value_at_segment<'a, I: JsonRead<'a>>(
    value: I,
    segment: &JsonPathSegment,
) -> Option<I> {
    match segment {
        JsonPathSegment::Property(property) => value.get(property),
        JsonPathSegment::ArrayIndex(index) => value.at(*index),
    }
}

/// The path to the object enclosing `offset`, read from the instance's
/// document; empty without one.
pub(crate) fn object_path(
    source: &str,
    offset: usize,
    json_value: Option<JsonInstance<'_>>,
) -> Vec<JsonPathSegment> {
    json_value
        .and_then(|value| value.object_path_at(source, offset))
        .unwrap_or_default()
}

/// Whether the cursor is at an object-member position, and the range a
/// property completion replaces there: a partial quoted key with its opening
/// quote, or a bare word still being typed.
pub(crate) fn schema_property_replace_range(
    source: &str,
    offset: usize,
    index: &JsonSourceIndex,
) -> Option<std::ops::Range<usize>> {
    let offset = offset.min(source.len());
    if index.in_comment_at_offset(source, offset) {
        return None;
    }
    if let Some(range) = index.property_range_at_offset(source, offset) {
        return Some(range);
    }
    // A quoted key the index does not place, such as one with no colon yet.
    let tokens = index.tokens();
    let containing = tokens
        .partition_point(|token| token.range.start < offset)
        .checked_sub(1)
        .map(|position| tokens.at(position))
        .filter(|token| token.kind == JsonSourceTokenKind::String && offset <= token.range.end);
    if let Some(token) = containing {
        if json_member_context(source, token.range.start, index) {
            return Some(token.range.start..offset);
        }
    }
    // JSON keys are normally quoted, but keeping this range tolerant lets
    // completion stay useful while the user is typing `for` before adding a
    // quote. The inserted completion still supplies valid JSON quoting.
    let mut start = offset;
    while start > 0 {
        let character = source[..start].chars().next_back()?;
        if character.is_alphanumeric() || matches!(character, '_' | '-' | ':' | '.') {
            start -= character.len_utf8();
        } else {
            break;
        }
    }
    json_member_context(source, start, index).then_some(start..offset)
}

pub(crate) fn completion_prefix(source: &str, replace: &std::ops::Range<usize>) -> String {
    let value = source.get(replace.clone()).unwrap_or_default();
    let value = value.strip_prefix('"').unwrap_or(value);
    let value = value.strip_suffix('"').unwrap_or(value);
    decode_json_string_prefix(value)
}

/// Decode the portion of a JSON string that has been typed so far. Complete
/// strings use serde_json for Unicode and surrogate-pair correctness; the
/// fallback keeps incomplete escapes usable while the user is still typing.
pub(crate) fn decode_json_string_prefix(value: &str) -> String {
    if !value.as_bytes().contains(&b'\\') {
        return value.to_owned();
    }
    let quoted = format!("\"{value}\"");
    if let Some(decoded) =
        salp_json::decode_string_literal(&quoted).map(std::borrow::Cow::into_owned)
    {
        return decoded;
    }
    let mut decoded = String::with_capacity(value.len());
    let mut characters = value.chars();
    while let Some(character) = characters.next() {
        if character != '\\' {
            decoded.push(character);
            continue;
        }
        let Some(escaped) = characters.next() else {
            decoded.push('\\');
            break;
        };
        decoded.push(match escaped {
            '"' => '"',
            '\\' => '\\',
            '/' => '/',
            'b' => '\u{0008}',
            'f' => '\u{000C}',
            'n' => '\n',
            'r' => '\r',
            't' => '\t',
            other => other,
        });
    }
    decoded
}

/// Whether the cursor is in an object member position, rather than an array,
/// string, or comment. This prevents `{`/`,` trigger characters from opening
/// irrelevant schema completion lists.
pub(crate) fn json_member_context(source: &str, offset: usize, index: &JsonSourceIndex) -> bool {
    let offset = offset.min(source.len());
    let tokens = index.tokens();
    let before = tokens.partition_point(|token| token.range.end <= offset);
    let previous = tokens
        .iter()
        .take(before)
        .rev()
        .find(|token| token.kind != JsonSourceTokenKind::Comment)
        .map(|token| token.kind);
    matches!(
        previous,
        Some(JsonSourceTokenKind::OpenObject | JsonSourceTokenKind::Comma)
    ) && index.container_at_offset(source, offset) == Some(b'{')
}

/// The request shared by every resolve handle in one menu.
#[derive(Debug)]
pub struct CompletionOrigin {
    pub uri: String,
    pub version: i32,
    pub position: Position,
    pub context: Option<CompletionContext>,
}

#[cfg(test)]
mod existing_object_keys_tests {
    use super::existing_object_keys;
    use salp_json::JsonSourceIndex;

    fn large_object_source(key_count: usize) -> String {
        let mut source = String::from("{\n");
        for index in 0..key_count {
            if index > 0 {
                source.push_str(",\n");
            }
            source.push_str(&format!("  \"key_{index:04}\": {index}"));
        }
        source.push_str(",\n  \"");
        source
    }

    #[test]
    fn index_keys_stay_borrowed_for_large_objects() {
        let source = large_object_source(64);
        let offset = source.len();
        let index = JsonSourceIndex::scan(&source);
        let keys = existing_object_keys(&source, offset, None, &index, &[]);
        assert_eq!(keys.len(), 64);
        for index in 0..64 {
            assert!(keys.contains(format!("key_{index:04}").as_str()));
        }
    }

    #[test]
    fn completion_merges_written_keys_across_duplicate_paths() {
        let source = r#"{"p":{"old":1,"old":2},"p":{"here":3,"later":4},"elsewhere":{"other":5}}"#;
        let offset = source.find("here").unwrap();
        let parsed = salp_json::JsonDocument::parse(source);
        let index = JsonSourceIndex::scan(source);
        let path = parsed.object_path_at(offset);
        let keys = existing_object_keys(
            source,
            offset,
            parsed.root().map(crate::documents::JsonInstance::Node),
            &index,
            &path,
        );
        assert_eq!(keys, ["old", "here", "later"].into_iter().collect());
        assert_eq!(parsed.object_keys_at(offset), ["here", "old"]);
    }

    #[test]
    fn document_keys_include_members_after_the_caret() {
        let source = "{ \"alpha\": 1, \"beta\": 2, \"\", \"gamma\": 3}";
        let offset = source.find("\"\"").unwrap() + 1;
        let document = salp_json::JsonDocument::parse(source);
        let index = JsonSourceIndex::scan(source);
        let mut keys = existing_object_keys(
            source,
            offset,
            document.root().map(crate::documents::JsonInstance::Partial),
            &index,
            &document.object_path_at(offset),
        );
        for key in ["alpha", "beta", "gamma"] {
            assert!(keys.contains(key), "missing {key}");
        }
        assert!(!keys.contains("delta"));
        keys.remove("alpha");
        assert!(!keys.contains("alpha"));
    }
}

#[cfg(test)]
mod property_completion_tests {
    use super::*;

    #[test]
    fn escapes_keys_and_resolve_checks_the_label() {
        let property = Arc::new(BedrockSchemaProperty {
            name: "雪\"\\\n$1}".into(),
            types: vec!["string".into()],
            sort_text: Some("rank".into()),
            deprecated: true,
            ..Default::default()
        });
        let mut menu = PropertyMenu {
            properties: Box::new([property.clone()]),
            edit: PropertyEdit {
                range: Range::default(),
                format: InsertTextFormat::SNIPPET,
                separator: ",",
            },
        };
        let quoted = serde_json::to_string(&property.name).unwrap();
        let escaped = crate::features::json::escape_snippet(&quoted);
        assert_eq!(format!("\"{}\"", menu.key(&property)), escaped);
        assert_eq!(menu.tail(&menu.value(&property)), ": \"${1}\",${0}");
        let mut item = CompletionItem {
            kind: Some(CompletionItemKind::PROPERTY),
            label: property.name.clone(),
            ..Default::default()
        };
        let selected = menu.selected(usize::MAX, &item).unwrap();
        assert_eq!(selected.deprecated, Some(true));
        assert_eq!(selected.sort_text.as_deref(), Some("rank"));
        let Some(lsp_types::CompletionTextEdit::Edit(edit)) = selected.text_edit else {
            unreachable!()
        };
        assert_eq!(edit.new_text, format!("{escaped}: \"${{1}}\",${{0}}"));
        item.label.clear();
        assert!(menu.selected(0, &item).is_none());
        menu.edit.format = InsertTextFormat::PLAIN_TEXT;
        assert_eq!(format!("\"{}\"", menu.key(&property)), quoted);
        assert_eq!(menu.tail(&menu.value(&property)), "");
    }
}
