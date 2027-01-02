//! JSON / Molang / mcfunction completion helpers.

use lsp_types::{
    CompletionContext, CompletionItem, CompletionItemKind, InsertTextFormat, MarkupContent,
    MarkupKind, Position, Range, TextEdit,
};
use salp_bedrock_catalog::{
    BedrockCatalog, BedrockSchemaValue, BedrockValidationContext, PropertyMatch, PropertyMatches,
    MENU_PAGE,
};
use salp_json::{
    fuzzy_completion_score, JsonPathSegment, JsonRead, JsonSourceIndex, JsonSourceTokenKind,
};
use serde_json::{json, Value};

use crate::documents::{json_string_values, DocumentSnapshot, JsonInstance};

use salp_revision::Revision;
use salp_text::LineIndex;
use std::borrow::Cow;

/// The standard command that asks the client to reopen completion.
pub const TRIGGER_SUGGEST: &str = "editor.action.triggerSuggest";

#[derive(Debug)]
pub(crate) enum SchemaTarget {
    Property { offset: usize },
    Value { start: usize, in_string: bool },
}

impl SchemaTarget {
    /// Large paths are reconstructed at resolve using the same token position.
    pub(crate) fn path(
        &self,
        source: &Revision,
        json_value: Option<JsonInstance<'_>>,
        index: Option<&JsonSourceIndex>,
    ) -> Option<Vec<JsonPathSegment>> {
        let (start, in_string) = match *self {
            Self::Property { offset } => {
                return Some(
                    json_value
                        .map(|value| value.node().document().object_path_at(offset))
                        .unwrap_or_default(),
                )
            }
            Self::Value { start, in_string } => (start, in_string),
        };
        let scanned;
        let index = if let Some(index) = index {
            index
        } else {
            scanned = JsonSourceIndex::lazy(source.clone());
            &scanned
        };
        let document = json_value
            .map(|value| value.node().document())
            .filter(|doc| doc.revision() == source);
        let member_of = |property_name: String| {
            let mut path = document
                .map(|doc| doc.object_path_at(start))
                .unwrap_or_default();
            path.push(JsonPathSegment::Property(property_name));
            path
        };
        tolerant_unquoted_property_before_value(source, start, index)
            .map(member_of)
            .or_else(|| {
                let document = document?;
                if in_string && document.issues().is_empty() && index.has_path_index() {
                    if let Some(text) = source.contiguous() {
                        return index.value_path_at_offset(text, start);
                    }
                }
                document.value_path_at(start)
            })
            // A value not typed yet (`"name": |`) belongs to the member before it.
            .or_else(|| enclosing_property_name(source, start, index).map(member_of))
    }
}

/// At most 1 MiB of paths across the server's 128 most recent menus.
/// Count reserved space too, including the strings of dynamic keys.
fn retained_path(path: Vec<JsonPathSegment>) -> Option<Vec<JsonPathSegment>> {
    const LIMIT: usize = 8 * 1024;
    let mut remaining = LIMIT.checked_sub(path.capacity() * size_of::<JsonPathSegment>())?;
    for segment in &path {
        if let JsonPathSegment::Property(key) = segment {
            remaining = remaining.checked_sub(key.capacity())?;
        }
    }
    Some(path)
}

#[derive(Debug)]
pub(crate) struct CommandArgument {
    pub host_start: usize,
    pub range: std::ops::Range<usize>,
    pub schema: String,
}

#[derive(Debug, Default)]
pub(crate) enum Resolve {
    #[default]
    Ready,
    Schema {
        path: Option<Vec<JsonPathSegment>>,
        target: SchemaTarget,
        argument: Option<CommandArgument>,
    },
    Molang,
    Transformer,
    Command,
    Language,
}

#[derive(Debug, Default)]
pub(crate) struct CompletionResult {
    pub(crate) resolve: Resolve,
    pub(crate) items: CompletionItems,
    pub(crate) is_incomplete: bool,
}

impl CompletionResult {
    pub(crate) fn complete(items: Vec<CompletionItem>) -> Self {
        Self::new(items, false)
    }

    pub(crate) fn new(items: Vec<CompletionItem>, is_incomplete: bool) -> Self {
        Self {
            resolve: Resolve::Ready,
            items: CompletionItems::Items(items),
            is_incomplete,
        }
    }
}

struct JsonSite<'a> {
    snapshot: &'a DocumentSnapshot,
    index: &'a JsonSourceIndex,
    instance: Option<JsonInstance<'a>>,
    catalog: Option<&'a BedrockCatalog>,
    context: Option<&'a BedrockValidationContext>,
    limit: usize,
}

impl JsonSite<'_> {
    fn schema(&self) -> Option<salp_bedrock_catalog::BedrockResolvedSchema<'_>> {
        self.catalog?
            .resolve_schema(self.snapshot.schema_context()?, self.context)
            .ok()
    }
}

pub(crate) fn json_completions(
    analysis: &crate::Analysis,
    request: &crate::features::CompletionRequest<'_>,
    snapshot: &DocumentSnapshot,
    offset: usize,
    context: Option<&BedrockValidationContext>,
) -> CompletionResult {
    let catalog = analysis.bedrock.as_ref();
    let source = &snapshot.source;
    let line_index = &snapshot.line_index;
    let Some(index) = snapshot.json_index() else {
        return CompletionResult::default();
    };
    if let Some(items) = crate::transformer::completions(
        source,
        offset,
        analysis,
        line_index,
        request.include_documentation,
        catalog.map(|catalog| (catalog, context)),
    ) {
        return CompletionResult {
            resolve: Resolve::Transformer,
            ..CompletionResult::complete(items)
        };
    }
    if index.in_comment_at_offset(source.len(), offset) {
        return CompletionResult::default();
    }
    let json_value = snapshot.json_instance_for_completion();
    let site = JsonSite {
        snapshot,
        index,
        instance: json_value,
        catalog,
        context,
        limit: if request.pages_results() {
            MENU_PAGE
        } else {
            usize::MAX
        },
    };
    // Where a name belongs, no value does, even if there is no name to suggest.
    if let Some(prefix) = schema_property_replace_range(source, offset, index) {
        let key = PropertyKey::new(source, prefix, index);
        return source
            .read(key.start..key.end, |text| {
                let schema = schema_completions(&site, text, key, request.include_documentation);
                if !schema.items.is_empty() {
                    return schema;
                }
                CompletionResult::complete(schema_less_property_completions(
                    snapshot, text, key, json_value, index,
                ))
            })
            .expect("key in the current revision");
    }
    let string = json_string_value_range(source, offset, index);
    let in_string = string.is_some();
    let replace = match string {
        Some(range) => string_completion_range(source, range, offset),
        None => generic_value_replace_range(source, offset, index),
    };
    let Some(replace) = replace else {
        return CompletionResult::default();
    };
    let prefix = source
        .read(replace.start..offset.min(replace.end), |text| {
            completion_prefix(text, &(0..text.len()))
        })
        .unwrap_or_default();
    let edit = ValueEdit::new(source, replace.clone(), in_string, line_index);
    if let Some(values) = schema_value_completions(&site, replace.start, &prefix, &edit) {
        return values;
    }
    if in_string {
        return CompletionResult::default();
    }
    CompletionResult::complete(generic_value_completions(&prefix, &edit))
}

fn schema_less_property_completions(
    snapshot: &DocumentSnapshot,
    typed: &str,
    property: PropertyKey,
    json_value: Option<JsonInstance<'_>>,
    index: &JsonSourceIndex,
) -> Vec<CompletionItem> {
    let offset = property.offset;
    let Some(mut value) = json_value else {
        return Vec::new();
    };
    let path = value.node().document().object_path_at(offset);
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
    if keys.is_empty() {
        return Vec::new();
    }
    let mut existing = existing_object_keys(&snapshot.source, offset, json_value, index, &path);
    let prefix = property.prefix(typed);
    if let Some(current) = salp_json::decode_string_literal(typed) {
        existing.remove(current.as_ref());
    }
    let mut keys = keys
        .into_iter()
        .filter_map(|key| fuzzy_completion_score(&key, &prefix).map(|score| (score, key)))
        .collect::<Vec<_>>();
    keys.sort_by(|left, right| right.0.cmp(&left.0).then_with(|| left.1.cmp(&right.1)));
    keys.into_iter()
        .map(|(_, key)| key)
        .filter(|key| !existing.contains(key.as_str()))
        .map(|key| {
            let edit = PropertyEdit::new(
                &snapshot.source,
                property.range(typed, &key),
                &snapshot.line_index,
            );
            let mut text = serde_json::to_string(&key).unwrap();
            if edit.is_snippet() {
                text = format!(
                    "{}: ${{1}}{}",
                    crate::features::json::escape_snippet(&text),
                    edit.separator
                );
            }
            CompletionItem {
                label: key,
                kind: Some(PropertyMenu::KIND),
                text_edit: Some(TextEdit::new(edit.range, text).into()),
                insert_text_format: Some(edit.format),
                ..Default::default()
            }
        })
        .collect()
}

fn generic_value_completions(prefix: &str, edit: &ValueEdit) -> Vec<CompletionItem> {
    [
        ("true", CompletionItemKind::VALUE),
        ("false", CompletionItemKind::VALUE),
        ("null", CompletionItemKind::VALUE),
        ("{}", CompletionItemKind::STRUCT),
        ("[]", CompletionItemKind::VALUE),
    ]
    .into_iter()
    .filter(|(value, _)| fuzzy_completion_score(value, prefix).is_some())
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
                edit.whole,
                format!("{text}{}", edit.separator),
            ))),
            insert_text_format: snippet.then_some(lsp_types::InsertTextFormat::SNIPPET),
            ..Default::default()
        }
    })
    .collect()
}

fn generic_value_replace_range(
    source: &Revision,
    offset: usize,
    index: &JsonSourceIndex,
) -> Option<std::ops::Range<usize>> {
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
                if index.container_at_offset(source.len(), offset) != Some(b'[') {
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
        let start = token.range.end + following_trivia(source, token.range.end).0;
        let start = start.min(offset);
        if !source.with_chunks_in(start..offset, |chunks| {
            chunks.flat_map(str::chars).all(unquoted_value_character)
        })? {
            return None;
        }
        let end = source.with_chunks_in(offset..source.len(), |chunks| {
            let mut chars = chunks.flat_map(str::chars).peekable();
            let mut end = offset;
            let mut at = offset;
            while let Some(c) = chars.next() {
                if !unquoted_value_character(c)
                    || (c == '/' && matches!(chars.peek(), Some('/' | '*')))
                {
                    break;
                }
                at += c.len_utf8();
                if !c.is_whitespace() {
                    end = at;
                }
            }
            end
        })?;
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

fn is_structural_value_colon(
    source: &Revision,
    index: &JsonSourceIndex,
    colon_index: usize,
) -> bool {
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
                    || source.with_chunks_in(colon.range.end..source.len(), |chunks| {
                        chunks
                            .flat_map(str::chars)
                            .next()
                            .is_some_and(char::is_whitespace)
                    }) == Some(true)
            },
        )
}

fn tolerant_unquoted_property_before_colon(
    source: &Revision,
    index: &JsonSourceIndex,
    colon_index: usize,
) -> Option<String> {
    let colon = index.tokens().get(colon_index)?;
    (colon.kind == JsonSourceTokenKind::Colon).then_some(())?;
    let (start, end) = source.with_chunks_in(0..colon.range.start, |chunks| {
        let mut chars = chunks.rev().flat_map(|s| s.chars().rev()).peekable();
        let mut end = colon.range.start;
        while let Some(c) = chars.next_if(|c| c.is_whitespace()) {
            end -= c.len_utf8();
        }
        let len = chars
            .take_while(|c| c.is_alphanumeric() || matches!(c, '_' | '-' | ':' | '.'))
            .map(char::len_utf8)
            .sum::<usize>();
        (end - len, end)
    })?;
    if start == end || !json_member_context(source.len(), start, index) {
        return None;
    }
    source.read(start..end, str::to_owned)
}

fn tolerant_unquoted_property_before_value(
    source: &Revision,
    before_value: usize,
    index: &JsonSourceIndex,
) -> Option<String> {
    let tokens = index.tokens();
    let end = tokens.partition_point(|token| token.range.end <= before_value.min(source.len()));
    let colon_index = (0..end)
        .rev()
        .find(|index| tokens.at(*index).kind != JsonSourceTokenKind::Comment)?;
    tolerant_unquoted_property_before_colon(source, index, colon_index)
}

fn schema_value_completions(
    site: &JsonSite<'_>,
    start: usize,
    prefix: &str,
    edit: &ValueEdit,
) -> Option<CompletionResult> {
    let json_value = site.instance;
    let limit = site.limit;
    let schema = site.schema()?;
    let target = SchemaTarget::Value {
        start,
        in_string: edit.in_string.is_some(),
    };
    let value_path = target.path(&site.snapshot.source, json_value, Some(site.index))?;
    let completion = schema
        .value_completions(&value_path, json_value, prefix, limit)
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
            fuzzy_completion_score(&display_json_value(&option.value), prefix).is_some()
        });
        if !known_schema {
            return None;
        }
    }
    Some(CompletionResult {
        resolve: Resolve::Schema {
            path: retained_path(value_path),
            target,
            argument: None,
        },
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

fn display_json_value(value: &Value) -> String {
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
        source: &Revision,
        replace: std::ops::Range<usize>,
        in_string: bool,
        lines: &LineIndex,
    ) -> Self {
        let mut whole = replace.clone();
        if in_string {
            let quote = |at: usize| source.matches_at(at, "\"");
            whole.start -= usize::from(replace.start.checked_sub(1).is_some_and(quote));
            whole.end += usize::from(quote(replace.end));
        }
        Self {
            in_string: in_string.then(|| edit_range(lines, replace.start..whole.end)),
            separator: following_trivia(source, whole.end).2,
            whole: edit_range(lines, whole),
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
    source: &Revision,
    range: std::ops::Range<usize>,
    offset: usize,
) -> Option<std::ops::Range<usize>> {
    if let Some(relative) = source.with_chunks_in(range.clone(), |chunks| {
        chunks
            .flat_map(str::bytes)
            .position(|c| matches!(c, b'\r' | b'\n'))
    })? {
        let end = range.start + relative;
        return (offset <= end).then_some(range.start..end);
    }
    let cursor_end = range.end + usize::from(source.matches_at(range.end, "\""));
    (offset <= cursor_end).then_some(range)
}

/// The contents of the string value at `offset`, also while its closing
/// quote is still missing.
pub(crate) fn json_string_value_range(
    source: &Revision,
    offset: usize,
    index: &JsonSourceIndex,
) -> Option<std::ops::Range<usize>> {
    let tokens = index.tokens();
    let offset = offset.min(source.len());
    let at = tokens
        .partition_point(|token| token.range.start <= offset)
        .checked_sub(1)?;
    let token = tokens.get(at)?;
    if token.kind != JsonSourceTokenKind::String || offset > token.range.end {
        return None;
    }
    // A missing comma can make the scanner classify a value as the next key.
    if index
        .property_range_at_offset(source.len(), offset)
        .is_some()
    {
        let colon = (0..at)
            .rev()
            .find(|i| tokens.at(*i).kind != JsonSourceTokenKind::Comment)?;
        is_structural_value_colon(source, index, colon).then_some(())?;
    }
    let end = token.range.end - usize::from(token.is_closed_string(source));
    Some((token.range.start + 1).min(end)..end)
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
    source: &Revision,
    before_value: usize,
    index: &JsonSourceIndex,
) -> Option<String> {
    let limit = before_value.min(source.len());
    if let Some(JsonPathSegment::Property(name)) = source
        .contiguous()
        .and_then(|text| index.value_path_at_offset(text, limit))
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
                source.read(token.range.clone(), |text| {
                    salp_json::decode_string_literal(text).map(Cow::into_owned)
                })?
            })
            .flatten()
    })
}

fn schema_completions(
    site: &JsonSite<'_>,
    key: &str,
    property: PropertyKey,
    include_documentation: bool,
) -> CompletionResult {
    let Some(schema) = site.schema() else {
        return CompletionResult::default();
    };
    let source = &site.snapshot.source;
    let line_index = &site.snapshot.line_index;
    let json_value = site.instance;
    let index = site.index;
    let offset = property.offset;
    let target = SchemaTarget::Property { offset };
    let location = target
        .path(source, json_value, Some(index))
        .unwrap_or_default();
    let prefix = property.prefix(key);
    let mut matched = schema
        .property_matches(&location, json_value, &prefix)
        .unwrap_or_default();
    if matched.is_empty() {
        return CompletionResult::default();
    }
    let current = salp_json::decode_string_literal(key);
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
        return CompletionResult::default();
    }
    // Stable sort preserves alphabetical order within each score.
    if !prefix.is_empty() {
        matched.sort_by_score();
    }
    let limit = site.limit;
    let is_incomplete = matched.len() > limit;
    matched.truncate(limit);
    // A namespace colon can make the replacement depend on the name.
    // Embedded consumers and resolves need owned protocol items; normal
    // menus keep just the catalog references and one edit description.
    let common = property
        .colon
        .is_none()
        .then(|| PropertyEdit::new(source, property.start..property.end, line_index));
    let items = if let Some(edit) = common.filter(|_| !include_documentation) {
        CompletionItems::Properties(PropertyMenu {
            matches: matched,
            edit,
        })
    } else {
        CompletionItems::Items(
            matched
                .iter()
                .map(|candidate| {
                    let edit = common.unwrap_or_else(|| {
                        PropertyEdit::new(source, property.range(key, candidate.name()), line_index)
                    });
                    edit.item(candidate, include_documentation)
                })
                .collect(),
        )
    };
    CompletionResult {
        resolve: Resolve::Schema {
            path: retained_path(location),
            target,
            argument: None,
        },
        items,
        is_incomplete,
    }
}

/// One reply's list. The wire encoder writes a uniform schema menu straight
/// from the catalog's records. Providers with arbitrary fields or
/// candidate-specific edits build full items.
#[derive(Debug)]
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
            Self::Properties(menu) => menu.matches.len(),
            Self::Items(items) => items.len(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub(crate) fn into_vec(self) -> Vec<CompletionItem> {
        match self {
            Self::Properties(menu) => menu
                .matches
                .iter()
                .map(|p| menu.edit.item(p, false))
                .collect(),
            Self::Items(items) => items,
        }
    }
}

#[derive(Debug)]
pub struct PropertyMenu {
    /// The catalog's matches, already in menu order.
    matches: PropertyMatches,
    edit: PropertyEdit,
}

/// The label and text of one property completion. All properties of a menu
/// share [`PropertyMenu::range`] and [`PropertyMenu::format`].
pub struct PropertySuggestion<'a> {
    pub label: &'a str,
    pub detail: Option<&'a str>,
    pub deprecated: Option<bool>,
    pub sort_text: Option<&'a str>,
    /// The escaped name without quotes. `Cow::Borrowed` means that nothing
    /// needed escaping and that the key is also safe inside another JSON
    /// string.
    pub key: Cow<'a, str>,
    /// The value to insert. Pass it to [`PropertyMenu::tail`]. Many properties
    /// have the same value, so callers can reuse the result.
    pub value: &'a str,
}

impl PropertyMenu {
    pub const KIND: CompletionItemKind = CompletionItemKind::PROPERTY;

    pub fn range(&self) -> Range {
        self.edit.range
    }

    pub fn format(&self) -> InsertTextFormat {
        self.edit.format
    }

    pub fn iter(&self) -> impl Iterator<Item = PropertySuggestion<'_>> {
        self.matches
            .iter()
            .map(|property| self.edit.suggestion(property))
    }

    /// The texts that determine the order of the menu. Unlike [`Self::iter`],
    /// this doesn't escape the keys.
    pub fn sort_keys(&self) -> impl Iterator<Item = &str> {
        self.matches
            .iter()
            .map(|property| property.sort_text().unwrap_or(property.name()))
    }

    /// The text inserted after the quoted name.
    pub fn tail(&self, value: &str) -> String {
        self.edit.tail(value)
    }
}

#[derive(Debug, Clone, Copy)]
struct PropertyEdit {
    range: Range,
    format: InsertTextFormat,
    separator: &'static str,
}

fn edit_range(lines: &LineIndex, range: std::ops::Range<usize>) -> Range {
    let mut cursor = lines.cursor();
    let mut position = |offset| {
        let line = cursor.line(offset);
        Position::new(line as u32, cursor.column(line, offset))
    };
    Range::new(position(range.start), position(range.end))
}

/// Length of the whitespace and comments, whether a colon follows, and
/// the separator needed after a value ending here.
fn following_trivia(source: &Revision, end: usize) -> (usize, bool, &'static str) {
    source
        .read_from(end, |tail, eof| {
            let len = skip_json_trivia(tail, 0);
            let next = &tail[len..];
            if !eof
                && (next.is_empty()
                    || next == "/"
                    || next.starts_with("//")
                    || next.starts_with("/*"))
            {
                return None;
            }
            let separator =
                if next.is_empty() || next.starts_with([',', '}', ']']) || tail.starts_with('"') {
                    ""
                } else {
                    ","
                };
            Some((len, next.starts_with(':'), separator))
        })
        .expect("complete trivia at EOF")
}

impl PropertyEdit {
    fn new(source: &Revision, range: std::ops::Range<usize>, lines: &LineIndex) -> Self {
        let (_, has_colon, separator) = following_trivia(source, range.end);
        Self {
            separator: if has_colon { "" } else { separator },
            range: edit_range(lines, range),
            format: if has_colon {
                InsertTextFormat::PLAIN_TEXT
            } else {
                InsertTextFormat::SNIPPET
            },
        }
    }

    fn suggestion(self, property: PropertyMatch<'_>) -> PropertySuggestion<'_> {
        PropertySuggestion {
            label: property.name(),
            detail: property.title().or_else(|| property.description()),
            deprecated: property.deprecated().then_some(true),
            sort_text: property.sort_text(),
            key: self.key(property),
            value: self.value(property),
        }
    }

    fn item(self, property: PropertyMatch<'_>, include_documentation: bool) -> CompletionItem {
        let suggestion = self.suggestion(property);
        let text = format!("\"{}\"{}", suggestion.key, self.tail(suggestion.value));
        CompletionItem {
            label: suggestion.label.to_owned(),
            kind: Some(PropertyMenu::KIND),
            detail: suggestion.detail.map(str::to_owned),
            documentation: include_documentation
                .then_some(property)
                .and_then(|property| property.markdown().or_else(|| property.description()))
                .map(|value| {
                    lsp_types::Documentation::MarkupContent(MarkupContent {
                        kind: MarkupKind::Markdown,
                        value: value.to_owned(),
                    })
                }),
            text_edit: Some(lsp_types::CompletionTextEdit::Edit(TextEdit::new(
                self.range, text,
            ))),
            insert_text_format: Some(self.format),
            deprecated: suggestion.deprecated,
            sort_text: suggestion.sort_text.map(str::to_owned),
            ..Default::default()
        }
    }

    fn is_snippet(self) -> bool {
        self.format == InsertTextFormat::SNIPPET
    }

    fn key(self, property: PropertyMatch<'_>) -> Cow<'_, str> {
        if property.is_plain() {
            return Cow::Borrowed(property.name());
        }
        let quoted = serde_json::to_string(property.name()).expect("a string is valid JSON");
        let key = &quoted[1..quoted.len() - 1];
        Cow::Owned(if self.is_snippet() {
            crate::features::json::escape_snippet(key)
        } else {
            key.to_owned()
        })
    }

    fn value(self, property: PropertyMatch<'_>) -> &str {
        if self.is_snippet() {
            property.snippet()
        } else {
            ""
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

/// The catalog includes listed names in sorted order. The last byte and length
/// rule out most unrelated keys without hashing or comparing their prefixes.
fn filter_existing_candidates(
    matched: &mut PropertyMatches,
    source: &Revision,
    offset: usize,
    json_value: Option<JsonInstance<'_>>,
    index: &JsonSourceIndex,
    location: &[JsonPathSegment],
    current: Option<&str>,
) {
    let mut lengths = [0u64; 256];
    let last = |name: &str| name.as_bytes().last().copied().unwrap_or_default() as usize;
    for name in matched.iter().map(|property| property.name()) {
        lengths[last(name)] |= 1 << (name.len() % 64);
    }
    // A hit is only marked, which keeps the order for the next search.
    let mut remaining = matched.len();
    let mut visit = |key: &str| {
        if current != Some(key)
            && lengths[last(key)] & (1 << (key.len() % 64)) != 0
            && matched.hide(key)
        {
            remaining -= 1;
        }
        remaining == 0
    };
    if let Some(value) = json_value {
        let partial = matches!(value, JsonInstance::Partial(_));
        value
            .node()
            .document()
            .completion_object_keys(location, offset, partial)
            .any(|key| key.read(&mut visit));
    } else {
        index.sibling_keys(source, offset).any(&mut visit);
    }
    if remaining != matched.len() {
        matched.drop_hidden();
    }
}

fn property_character(c: char) -> bool {
    c.is_alphanumeric() || matches!(c, '_' | '-' | '.')
}

/// The part of the text that a completion can replace. If there is a `colon`
/// after the cursor, it either belongs to a namespaced name or separates the
/// name from its value, so [`Self::range`] decides that for each candidate.
#[derive(Clone, Copy)]
struct PropertyKey {
    start: usize,
    offset: usize,
    end: usize,
    colon: Option<usize>,
}

impl PropertyKey {
    fn new(source: &Revision, prefix: std::ops::Range<usize>, index: &JsonSourceIndex) -> Self {
        let start = prefix.start;
        let offset = prefix.end;
        let mut key = Self {
            start,
            offset,
            end: offset,
            colon: None,
        };
        let tokens = index.tokens();
        if let Some(position) = tokens.index_start(start) {
            let token = tokens.at(position);
            if token.is_closed_string(source) {
                // Error recovery can produce string tokens that contain a line
                // break.
                let single_line = source.with_chunks_in(token.range.clone(), |chunks| {
                    chunks
                        .rev()
                        .all(|chunk| memchr::memchr2(b'\r', b'\n', chunk.as_bytes()).is_none())
                });
                if single_line == Some(true) {
                    key.end = token.range.end;
                    return key;
                }
            }
        }
        // The name has no quotes or no closing quote. It ends at the first
        // character that can't be part of a name. One colon may follow if it
        // can be the end of a namespace.
        source
            .with_chunks_in(offset..source.len(), |chunks| {
                let mut chars = chunks.flat_map(str::chars).peekable();
                while let Some(c) = chars.next() {
                    if c == ':'
                        && key.colon.is_none()
                        && chars.peek().is_some_and(|&c| property_character(c))
                        && !source.contains_str_in(prefix.clone(), ":")
                    {
                        key.colon = Some(key.end);
                    } else if !property_character(c) {
                        break;
                    }
                    key.end += c.len_utf8();
                }
            })
            .expect("cursor in the current revision");
        key
    }

    fn prefix(self, text: &str) -> String {
        completion_prefix(text, &(0..self.offset - self.start))
    }

    fn range(self, text: &str, candidate: &str) -> std::ops::Range<usize> {
        if let Some(colon) = self.colon {
            let typed = &text[colon + 1 - self.start..];
            let matches = candidate.rsplit_once(':').is_some_and(|(_, suffix)| {
                suffix.starts_with(typed) || fuzzy_completion_score(typed, suffix).is_some()
            });
            if !matches {
                return self.start..colon;
            }
        }
        self.start..self.end
    }
}

/// Whether the name at `position` is an unfinished prefix of `label`. The
/// position is from an earlier completion request and can be directly before
/// the opening quote.
pub(crate) fn is_typing_property(
    document: &crate::documents::Document,
    position: Position,
    label: &str,
) -> bool {
    let snapshot = document.effective_snapshot();
    let source = &snapshot.source;
    let offset = snapshot.line_index.offset(source.len(), position);
    let Some(index) = snapshot.json_index() else {
        return false;
    };
    let Some(mut range) = schema_property_replace_range(source, offset, index) else {
        return false;
    };
    if range.is_empty() && source.matches_at(offset, "\"") {
        range.end += 1;
    }
    let key = PropertyKey::new(source, range, index);
    source
        .read(key.start..key.end, |text| {
            let name = key.range(text, label);
            let raw = &text[..name.len()];
            let prefix = completion_prefix(raw, &(0..raw.len()));
            let end = name.end - usize::from(raw.ends_with('"'));
            end > offset
                && !prefix.is_empty()
                && prefix.len() < label.len()
                && label.starts_with(&prefix)
        })
        .unwrap_or(false)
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

/// Sibling keys already present on the object being completed, borrowed
/// from the document or the token index's key metadata.
type ExistingObjectKeys<'a> = std::collections::HashSet<&'a str>;

/// The keys already in the object at `offset`, from the instance's own
/// document: names written before the caret in every object at that path,
/// and the instance object's members, which include the ones after it.
fn document_object_keys<'a>(
    source: &Revision,
    offset: usize,
    json_value: Option<JsonInstance<'a>>,
    path: &[JsonPathSegment],
) -> Option<ExistingObjectKeys<'a>> {
    let value = json_value?;
    let document = value.node().document();
    if document.revision() != source {
        return None;
    }
    let partial = matches!(value, JsonInstance::Partial(_));
    Some(
        document
            .completion_object_keys(path, offset, partial)
            .map(salp_json::JsonKey::as_str)
            .collect(),
    )
}

/// The keys already in the object at `offset`: from the document when there
/// is one, which also knows the members after the caret.
fn existing_object_keys<'a>(
    source: &'a Revision,
    offset: usize,
    json_value: Option<JsonInstance<'a>>,
    index: &'a JsonSourceIndex,
    path: &[JsonPathSegment],
) -> ExistingObjectKeys<'a> {
    document_object_keys(source, offset, json_value, path)
        .unwrap_or_else(|| index.object_keys_at_offset_str(source, offset))
}

fn json_value_at_segment<'a, I: JsonRead<'a>>(value: I, segment: &JsonPathSegment) -> Option<I> {
    match segment {
        JsonPathSegment::Property(property) => value.get(property),
        JsonPathSegment::ArrayIndex(index) => value.at(*index),
    }
}

/// Whether the cursor is at an object-member position, and the range a
/// property completion replaces there: a partial quoted key with its opening
/// quote, or a bare word still being typed.
pub(crate) fn schema_property_replace_range(
    source: &Revision,
    offset: usize,
    index: &JsonSourceIndex,
) -> Option<std::ops::Range<usize>> {
    let offset = offset.min(source.len());
    if index.in_comment_at_offset(source.len(), offset) {
        return None;
    }
    if let Some(range) = index.property_range_at_offset(source.len(), offset) {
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
        // In an object, only a value follows a colon. The comma before a name
        // may still be missing.
        let start = token.range.start;
        let is_name = index.container_at_offset(source.len(), start) == Some(b'{')
            && previous_token(index, start) != Some(JsonSourceTokenKind::Colon);
        return is_name.then_some(start..offset);
    }
    // JSON keys are normally quoted, but keeping this range tolerant lets
    // completion stay useful while the user is typing `for` before adding a
    // quote. The inserted completion still supplies valid JSON quoting.
    let start = source.with_chunks_in(0..offset, |chunks| {
        let word = chunks
            .rev()
            .flat_map(|chunk| chunk.chars().rev())
            .take_while(|&c| property_character(c) || c == ':');
        offset - word.map(char::len_utf8).sum::<usize>()
    })?;
    json_member_context(source.len(), start, index).then_some(start..offset)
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
fn decode_json_string_prefix(value: &str) -> String {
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
fn json_member_context(source_len: usize, offset: usize, index: &JsonSourceIndex) -> bool {
    let offset = offset.min(source_len);
    matches!(
        previous_token(index, offset),
        Some(JsonSourceTokenKind::OpenObject | JsonSourceTokenKind::Comma)
    ) && index.container_at_offset(source_len, offset) == Some(b'{')
}

/// The kind of the last token that ends by `offset`, other than comments.
fn previous_token(index: &JsonSourceIndex, offset: usize) -> Option<JsonSourceTokenKind> {
    let tokens = index.tokens();
    let before = tokens.partition_point(|token| token.range.end <= offset);
    let mut kinds = tokens.iter().take(before).rev().map(|token| token.kind);
    kinds.find(|kind| *kind != JsonSourceTokenKind::Comment)
}

/// A menu and the key the server keeps for its lazy documentation.
pub struct CompletionMenu {
    pub items: CompletionItems,
    pub is_incomplete: bool,
    pub origin: CompletionOrigin,
    pub language: crate::Language,
}

/// The request shared by every resolve handle in one menu.
#[derive(Debug)]
pub struct CompletionOrigin {
    pub uri: String,
    pub version: i32,
    pub position: Position,
    pub(crate) context: Option<CompletionContext>,
    pub(crate) resolve: Resolve,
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
        let revision = salp_revision::Revision::from(source);
        let keys = existing_object_keys(&revision, offset, None, &index, &[]);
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
            parsed.revision(),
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
            document.revision(),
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
    use salp_bedrock_catalog::BedrockSchemaContext;

    #[test]
    fn a_key_in_a_long_edited_line_stops_at_its_own_separator() {
        let padding = " ".repeat(1024 * 1024);
        for (marked, expected, plain) in [
            (r#""雪a|\" b":1"#, r#""雪a\" b""#, r#""雪a\" b""#),
            ("雪a|bc:he:1", "雪abc:he", "雪abc"),
            ("雪:a|bc:1", "雪:abc", "雪:abc"),
            ("\"雪a|bc\rnext\"", r#""雪abc"#, r#""雪abc"#),
            (r#""雪a|bc   "#, r#""雪abc"#, r#""雪abc"#),
        ] {
            let start = 1 + padding.len();
            let offset = start + marked.find('|').unwrap();
            let text = format!("{{{padding}{}{padding}}}", marked.replace('|', ""));
            let index = JsonSourceIndex::scan(&text);
            let mut before = text;
            before.remove(offset - 1);
            let source = Revision::from(before)
                .replace(offset - 1..offset - 1, "a")
                .unwrap();
            let prefix = schema_property_replace_range(&source, offset, &index).unwrap();
            assert_eq!(prefix, start..offset);
            let key = PropertyKey::new(&source, prefix, &index);
            assert_eq!(
                key.start..key.end,
                start..start + expected.len(),
                "{marked}"
            );
            assert_eq!(key.range(expected, "雪abc:health"), start..key.end);
            assert_eq!(key.range(expected, "plain"), start..start + plain.len());
            assert!(source.contiguous().is_none());
        }
    }

    #[test]
    fn equal_value_labels_insert_distinct_json_types() {
        let source = r#"{"key":""}"#;
        let edit = ValueEdit::new(&source.into(), 8..8, true, &LineIndex::new(source));
        for value in [json!("1"), json!(1)] {
            assert_eq!(display_json_value(&value), "1");
            let (edit, _) = edit.text_edit(&value);
            let mut result = source.to_owned();
            result.replace_range(
                edit.range.start.character as usize..edit.range.end.character as usize,
                &edit.new_text,
            );
            assert_eq!(
                serde_json::from_str::<Value>(&result).unwrap()["key"],
                value
            );
        }
    }

    #[test]
    fn property_completion_reads_an_edited_line_and_its_following_trivia() {
        let uri = "file:///workspace/BP/manifest.json";
        let mut analysis = crate::Analysis::try_new().unwrap();
        let padding = "    \r\n".repeat(12_000);
        let source = format!("{{\r\n{padding}  \"he\" /* 😀\r\n */ : {{}}\r\n}}");
        analysis.open_document(uri.into(), "jsonc".into(), 1, source, false);
        let at = (12_001, 5);
        let change = crate::DocumentContentChange {
            range: Some((at, at)),
            text: "a".into(),
        };
        let change = analysis
            .prepare_document_change(uri, 2, vec![change])
            .unwrap();
        assert!(analysis.apply_document_change(change, true));
        let position = Position::new(at.0, at.1 + 1);
        let document = analysis.document(uri).unwrap();
        document.share_json_parse(&analysis.db);
        let (items, _) = analysis
            .completion_items_at(uri, position, None, false)
            .unwrap();
        let item = items.iter().find(|item| item.label == "header").unwrap();
        let Some(lsp_types::CompletionTextEdit::Edit(edit)) = &item.text_edit else {
            panic!("expected a property edit");
        };
        assert_eq!(edit.new_text, "\"header\"");
        assert_eq!(edit.range.start, Position::new(at.0, 2));
        assert_eq!(edit.range.end, Position::new(at.0, 7));
        assert!(analysis.document(uri).unwrap().text.contiguous().is_none());
    }

    #[test]
    fn value_completion_reads_only_the_edited_token_and_following_trivia() {
        for (uri, before, token, replacement, after, label) in [
            (
                "file:///workspace/BP/manifest.json",
                r#"{"modules":[{"type":""#,
                "r",
                "re",
                r#"" /* 😀 */}]}"#,
                "resources",
            ),
            (
                "file:///workspace/test.json",
                r#"{"nested":{"ok": "#,
                "false",
                "true",
                " /* 😀 */}}",
                "true",
            ),
        ] {
            let mut analysis = crate::Analysis::try_new().unwrap();
            let padding = "    \r\n".repeat(12_000);
            let source = format!("{padding}{before}{token}{after}");
            analysis.open_document(uri.into(), "jsonc".into(), 1, source, false);
            let at = (12_000, before.len() as u32);
            let change = crate::DocumentContentChange {
                range: Some((at, (at.0, at.1 + token.len() as u32))),
                text: replacement.to_owned(),
            };
            let change = analysis
                .prepare_document_change(uri, 2, vec![change])
                .unwrap();
            assert!(analysis.apply_document_change(change, true));
            let (items, _) = analysis
                .completion_items_at(uri, Position::new(at.0, at.1 + 2), None, false)
                .unwrap();
            let item = items.iter().find(|item| item.label == label).unwrap();
            let Some(lsp_types::CompletionTextEdit::Edit(edit)) = &item.text_edit else {
                panic!("expected a value edit");
            };
            assert_eq!(edit.range.start, Position::new(at.0, at.1));
            assert_eq!(
                edit.new_text,
                if label == "resources" {
                    "resources\""
                } else {
                    "true"
                }
            );
            assert!(
                analysis.document(uri).unwrap().text.contiguous().is_none(),
                "{uri}"
            );
        }
    }

    #[test]
    fn property_keys_are_escaped_for_their_insert_format() {
        let name = "雪\"\\\n$1}";
        let components = [("entity".to_owned(), [name.to_owned()].into())];
        let context = BedrockSchemaContext::new(
            Default::default(),
            Default::default(),
            Default::default(),
            None,
            std::sync::Arc::new(components.into()),
        );
        let catalog = BedrockCatalog::bundled().unwrap();
        let context = catalog.validation_context(std::sync::Arc::new(context));
        let schema = catalog.resolve_schema("entity", Some(&context)).unwrap();
        let path = ["minecraft:entity", "components"]
            .map(|name| JsonPathSegment::Property(name.to_owned()));
        let matches = schema.property_matches(&path, None::<&Value>, "雪");
        let mut menu = PropertyMenu {
            matches: matches.unwrap(),
            edit: PropertyEdit {
                range: Range::default(),
                format: InsertTextFormat::SNIPPET,
                separator: ",",
            },
        };
        let property = menu.matches.get(0);
        assert_eq!(property.name(), name);
        let quoted = serde_json::to_string(name).unwrap();
        let escaped = crate::features::json::escape_snippet(&quoted);
        let suggestion = menu.iter().next().unwrap();
        assert_eq!(format!("\"{}\"", suggestion.key), escaped);
        assert_eq!(menu.tail(suggestion.value), ": ${1},${0}");
        let item = menu.edit.item(property, false);
        let Some(lsp_types::CompletionTextEdit::Edit(edit)) = item.text_edit else {
            unreachable!()
        };
        assert_eq!(edit.new_text, format!("{escaped}: ${{1}},${{0}}"));
        menu.edit.format = InsertTextFormat::PLAIN_TEXT;
        let suggestion = menu.iter().next().unwrap();
        assert_eq!(format!("\"{}\"", suggestion.key), quoted);
        assert_eq!(menu.tail(suggestion.value), "");
    }
}
