//! JSON document helpers: property lookup, hover,
//! symbols, folding, links and formatting.

use camino::Utf8Path;
use lsp_types::{
    DocumentLink, DocumentSymbol, FoldingRange, FoldingRangeKind, MarkupContent, MarkupKind,
    Position, Range, TextEdit,
};
use salp_bedrock_catalog::{BedrockCatalog, BedrockCompletionTarget};
use salp_json::{
    format_jsonc, format_jsonc_with_tokens, JsonPathSegment, JsonSource, JsonSourceIndex,
    JsonSourceToken, JsonSourceTokenKind,
};

use crate::completion::enclosing_property_name;
use crate::documents::{byte_range_with_index, uri_path_string, DocumentSnapshot};
use crate::LineIndex;

pub(crate) fn json_hover(
    snapshot: &DocumentSnapshot,
    position: Position,
    catalog: Option<&BedrockCatalog>,
) -> Option<lsp_types::Hover> {
    let catalog = catalog?;
    let source = snapshot.source.as_ref();
    let offset = snapshot.position_to_offset(source, position);
    // The recovering parse while the file is malformed.
    let document = snapshot.json_document_of(source);
    let json_value = document.and_then(salp_json::JsonDocument::root);
    let definition = snapshot.schema_context()?;
    let (location, property_name, range) =
        json_property_at(source, offset, snapshot.json_index()?, document)?;
    let target = BedrockCompletionTarget::Property {
        name: property_name,
        include_values: true,
    };
    let documentation = catalog
        .resolve_schema(definition, None)
        .ok()?
        .completion_documentation(&location, json_value, &target)
        .ok()
        .flatten()?;
    let BedrockCompletionTarget::Property { name, .. } = &target else {
        return None;
    };
    // The card already leads with the property name; show the schema title
    // only when there is no description to show instead (as completion does).
    let body = documentation
        .documentation
        .as_deref()
        .filter(|text| !text.is_empty());
    let summary = body
        .is_none()
        .then_some(documentation.detail.as_deref())
        .flatten();
    let value = salp_bedrock_catalog::format_property_card(
        name,
        summary,
        body,
        &documentation.allowed_values,
    );
    Some(lsp_types::Hover {
        contents: lsp_types::HoverContents::Markup(MarkupContent {
            kind: MarkupKind::Markdown,
            value,
        }),
        range: Some(byte_range_with_index(source, range, &snapshot.line_index)),
    })
}

/// The property at `offset` (its name, or a position in its value): the
/// path of the object holding it, its decoded name and the name's range.
/// Paths come from the document, which also places malformed input.
pub(crate) fn json_property_at(
    source: &str,
    offset: usize,
    index: &JsonSourceIndex,
    document: Option<&salp_json::JsonDocument>,
) -> Option<(Vec<JsonPathSegment>, String, std::ops::Range<usize>)> {
    let offset = offset.min(source.len());
    let path_at = |at: usize| {
        document.map_or_else(
            || index.path_at_offset(source, at),
            |document| document.object_path_at(at),
        )
    };
    if let Some((name, range)) = index.property_at_offset(source, offset) {
        return Some((path_at(range.start), name, range));
    }
    // A quoted name whose colon follows after comments.
    let tokens = index.tokens();
    let position = tokens
        .partition_point(|token| token.range.start <= offset)
        .checked_sub(1)?;
    let token = &tokens[position];
    let colon = tokens[position + 1..]
        .iter()
        .find(|token| token.kind != JsonSourceTokenKind::Comment);
    if token.kind == JsonSourceTokenKind::String
        && offset <= token.range.end
        && colon.is_some_and(|colon| colon.kind == JsonSourceTokenKind::Colon)
    {
        let name = salp_json::decode_string_literal(source.get(token.range.clone())?)
            .map(std::borrow::Cow::into_owned)?;
        return Some((path_at(token.range.start), name, token.range.clone()));
    }
    // An unterminated name the lexer ends at its line break.
    let quote_start = source[..offset].rfind('"');
    let quote_end = source[offset..].find('"').map(|value| offset + value);
    if let (Some(mut start), Some(end)) = (quote_start, quote_end) {
        if source[..start].matches('"').count().is_multiple_of(2) {
            while start > 0 && source.as_bytes()[start - 1] == b'\\' {
                start -= 1;
            }
            let raw = &source[start..=end];
            if let Some(name) =
                salp_json::decode_string_literal(raw).map(std::borrow::Cow::into_owned)
            {
                let after = source[end + 1..].find(':').map(|value| end + 1 + value)?;
                if source[end + 1..after].trim().is_empty() {
                    return Some((path_at(start), name, start..end + 1));
                }
            }
        }
    }
    // A position in a member's value names that member.
    let name = enclosing_property_name(source, offset, index)?;
    let colon = source[..offset].rfind(':')?;
    let key_end = source[..colon].rfind('"')?;
    let key_start = source[..key_end].rfind('"')?;
    Some((path_at(key_start), name, key_start..key_end + 1))
}

pub(crate) fn format_document_text(
    source: &str,
    tokens: Option<&[JsonSourceToken]>,
    tab_size: usize,
    insert_spaces: bool,
) -> String {
    match tokens {
        Some(tokens) => format_jsonc_with_tokens(source, tokens, tab_size, insert_spaces),
        None => format_jsonc(source, tab_size, insert_spaces),
    }
}

pub(crate) fn full_range_with_index(source: &str, line_index: &LineIndex) -> Range {
    Range::new(
        Position::new(0, 0),
        line_index.position(source, source.len()),
    )
}

pub(crate) fn first_unclosed_token(source: &str, tokens: &[JsonSourceToken]) -> Option<usize> {
    tokens.iter().position(|token| match token.kind {
        JsonSourceTokenKind::String => !token.string_contents(source).1,
        JsonSourceTokenKind::Comment => source[token.range.clone()]
            .strip_prefix("/*")
            .is_some_and(|body| !body.ends_with("*/")),
        _ => false,
    })
}

pub(crate) fn range_format_edit_with_index(
    source: &str,
    formatted: &str,
    requested: Range,
    line_index: &LineIndex,
    source_tokens: Option<&[JsonSourceToken]>,
    strings: Option<&crate::formatting::embedded::Strings>,
) -> Option<Vec<TextEdit>> {
    if source == formatted || requested.start > requested.end {
        return None;
    }
    let start = line_index.offset(source.len(), requested.start);
    let end = line_index.offset(source.len(), requested.end);
    let mut source_start = line_start_offset(source, start);
    // Leave the line terminator outside both slices, including a CRLF
    // immediately before an exclusive end at column zero.
    let mut source_end = if end == line_start_offset(source, end) {
        let lf = end.checked_sub(1)?;
        lf - usize::from(source[..lf].ends_with('\r'))
    } else {
        line_end_offset(source, end)
    };
    if source_start >= source_end {
        return None;
    }

    let replacement = if let Some(tokens) = source_tokens {
        let output = JsonSource::scan(formatted);
        let mapped = &output.tokens;
        if tokens.len() != mapped.len() {
            return None;
        }
        let mut first = tokens.partition_point(|t| t.range.end <= source_start);
        let mut past = tokens.partition_point(|t| t.range.start < source_end);
        if first >= past {
            return None;
        }
        // A cut is safe only between tokens separated by a line break in
        // both layouts. Walk disjoint gaps so even a long joined line is linear.
        let boundary = |i: usize| {
            source[tokens[i - 1].range.end..tokens[i].range.start].contains('\n')
                && formatted[mapped[i - 1].range.end..mapped[i].range.start].contains('\n')
        };
        while first > 0 && !boundary(first) {
            first -= 1;
        }
        while past < tokens.len() && !boundary(past) {
            past += 1;
        }
        if !tokens[first..past]
            .iter()
            .zip(&mapped[first..past])
            .all(|(a, b)| {
                a.kind == b.kind
                    && strings
                        .and_then(|s| s.get(a.range.start))
                        .unwrap_or(&source[a.range.clone()])
                        == &formatted[b.range.clone()]
            })
        {
            return None;
        }
        source_start = line_start_offset(source, tokens[first].range.start);
        source_end = line_end_offset(source, tokens[past - 1].range.end);
        let formatted_start = line_start_offset(formatted, mapped[first].range.start);
        let formatted_end = if source_end == source.len() {
            formatted.len()
        } else {
            line_end_offset(formatted, mapped[past - 1].range.end)
        };
        &formatted[formatted_start..formatted_end]
    } else {
        // mcfunction only trims line ends and normalizes CRLF.
        let index = LineIndex::new(formatted);
        let first = line_index.position(source, source_start).line as usize;
        let last = line_index.position(source, source_end).line as usize;
        &formatted[index.line_start(first)..index.line_end(last)]
    };
    if &source[source_start..source_end] == replacement {
        return None;
    }
    Some(vec![TextEdit {
        range: byte_range_with_index(source, source_start..source_end, line_index),
        new_text: replacement.to_owned(),
    }])
}

pub(crate) fn line_start_offset(source: &str, offset: usize) -> usize {
    let offset = offset.min(source.len());
    source[..offset].rfind('\n').map_or(0, |index| index + 1)
}

pub(crate) fn line_end_offset(source: &str, offset: usize) -> usize {
    let offset = offset.min(source.len());
    let end = source[offset..]
        .find('\n')
        .map_or(source.len(), |index| offset + index);
    end.saturating_sub(usize::from(
        end > offset && source.as_bytes()[end - 1] == b'\r',
    ))
}

#[allow(deprecated)]
pub(crate) fn json_symbols_with_index(
    source: &str,
    tokens: Option<&[JsonSourceToken]>,
    line_index: &LineIndex,
) -> Vec<DocumentSymbol> {
    let scanned = tokens.is_none().then(|| JsonSource::scan(source));
    let tokens = match tokens {
        Some(tokens) => tokens,
        None => &scanned.as_ref().expect("scanned tokens").tokens,
    };
    let mut symbols = Vec::new();
    for (index, token) in tokens.iter().enumerate() {
        if token.kind != JsonSourceTokenKind::String {
            continue;
        }
        let Some(colon) = tokens.get(index + 1) else {
            continue;
        };
        if colon.kind != JsonSourceTokenKind::Colon {
            continue;
        }
        let raw = &source[token.range.clone()];
        let Some(name) = salp_json::decode_string_literal(raw).map(std::borrow::Cow::into_owned)
        else {
            continue;
        };
        let start = token.range.start;
        let end = tokens[index + 2..]
            .iter()
            .find(|item| {
                matches!(
                    item.kind,
                    JsonSourceTokenKind::Comma | JsonSourceTokenKind::CloseObject
                )
            })
            .map(|item| item.range.end)
            .unwrap_or(source.len());
        let range = byte_range_with_index(source, start..end, line_index);
        symbols.push(DocumentSymbol {
            name,
            detail: None,
            kind: lsp_types::SymbolKind::PROPERTY,
            tags: None,
            deprecated: None,
            range,
            selection_range: byte_range_with_index(source, token.range.clone(), line_index),
            children: None,
        });
    }

    symbols
}

pub(crate) fn json_folding_ranges_with_index(
    source: &str,
    tokens: Option<&[JsonSourceToken]>,
    line_index: &LineIndex,
) -> Vec<FoldingRange> {
    let scanned = tokens.is_none().then(|| JsonSource::scan(source));
    let tokens = tokens.unwrap_or_else(|| &scanned.as_ref().expect("scanned tokens").tokens);
    let mut stack: Vec<(JsonSourceTokenKind, usize)> = Vec::new();
    let mut ranges = Vec::new();
    for token in tokens {
        match token.kind {
            JsonSourceTokenKind::OpenObject | JsonSourceTokenKind::OpenArray => {
                stack.push((token.kind, token.range.start))
            }
            JsonSourceTokenKind::CloseObject | JsonSourceTokenKind::CloseArray => {
                if let Some((_kind, start)) = stack.pop() {
                    let start_pos = line_index.position(source, start);
                    let end_pos = line_index.position(source, token.range.end);
                    if end_pos.line > start_pos.line {
                        ranges.push(FoldingRange {
                            start_line: start_pos.line,
                            start_character: None,
                            end_line: end_pos.line,
                            end_character: None,
                            kind: Some(FoldingRangeKind::Region),
                            collapsed_text: None,
                        });
                    }
                }
            }
            JsonSourceTokenKind::Comment => {
                let start_pos = line_index.position(source, token.range.start);
                let end_pos = line_index.position(source, token.range.end);
                if end_pos.line > start_pos.line {
                    ranges.push(FoldingRange {
                        start_line: start_pos.line,
                        start_character: None,
                        end_line: end_pos.line,
                        end_character: None,
                        kind: Some(FoldingRangeKind::Comment),
                        collapsed_text: None,
                    });
                }
            }
            _ => {}
        }
    }
    ranges
}

pub(crate) fn json_document_links_with_index(
    uri: &str,
    source: &str,
    source_index: Option<&JsonSourceIndex>,
    line_index: &LineIndex,
) -> Vec<DocumentLink> {
    let uri_path = uri_path_string(uri);
    let base = Utf8Path::new(&uri_path)
        .parent()
        .unwrap_or_else(|| Utf8Path::new(""));
    let scanned = source_index.is_none().then(|| JsonSource::scan(source));
    let tokens = source_index.map_or_else(
        || {
            scanned
                .as_ref()
                .expect("scanned tokens")
                .tokens
                .iter()
                .enumerate()
                .filter_map(|(index, token)| {
                    (token.kind == JsonSourceTokenKind::String).then_some(index)
                })
                .collect::<Vec<_>>()
        },
        |index| index.string_value_tokens().to_vec(),
    );
    let source_tokens = source_index.map_or_else(
        || &scanned.as_ref().expect("scanned tokens").tokens,
        JsonSourceIndex::tokens,
    );
    tokens
        .into_iter()
        .filter_map(|token_index| {
            let token = source_tokens.get(token_index)?;
            let raw = salp_json::decode_string_literal(&source[token.range.clone()])
                .map(std::borrow::Cow::into_owned)?;
            let is_path = raw.starts_with("./")
                || raw.starts_with("../")
                || raw.ends_with(".json")
                || raw.ends_with(".jsonc");
            if !is_path {
                return None;
            }
            let (file, fragment) = match raw.split_once('#') {
                Some((file, fragment)) => (file, Some(fragment)),
                None => (raw.as_str(), None),
            };
            let file = salp_fs::normalize_lexical_path(&base.join(file));
            let mut target = crate::documents::file_uri(file.as_std_path());
            if let Some(fragment) = fragment {
                target = format!("{target}#{fragment}");
            }
            Some(DocumentLink {
                range: byte_range_with_index(source, token.range.clone(), line_index),
                target: target.parse().ok(),
                tooltip: Some("Open referenced JSON file".to_owned()),
                data: None,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn document_links_encode_the_file_they_point_at() {
        for (reference, expected) in [
            ("./big cow.json", "file:///project/BP/big%20cow.json"),
            ("../RP/cow.json", "file:///project/RP/cow.json"),
            ("./types.json#/a/b", "file:///project/BP/types.json#/a/b"),
        ] {
            let source = format!(r#"{{"parent":"{reference}"}}"#);
            let index = LineIndex::new(&source);
            let uri = "file:///project/BP/cow.json";
            let links = json_document_links_with_index(uri, &source, None, &index);
            let target = links[0].target.as_ref().expect("a link target");
            assert_eq!(target.as_str(), expected);
        }
    }
}
