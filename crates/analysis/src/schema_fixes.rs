//! Turn structured schema fixes (`data.fixes` on a diagnostic: set or remove
//! the value at a JSON Pointer) into JSONC text edits for code actions.
//! Visual editors apply the same fixes to their form directly.

use std::ops::Range;

use salp_json::{JsonSourceToken, JsonSourceTokenKind};

use crate::diagnostics::SourcePointers;
#[cfg(test)]
use serde_json::Value;

use salp_bedrock_catalog::{BedrockSchemaFix as SchemaFix, BedrockSchemaFixTarget};

fn significant(tokens: &[JsonSourceToken], from: usize) -> Option<usize> {
    (from..tokens.len()).find(|index| tokens[*index].kind != JsonSourceTokenKind::Comment)
}

fn significant_before(tokens: &[JsonSourceToken], before: usize) -> Option<usize> {
    (0..before)
        .rev()
        .find(|index| tokens[*index].kind != JsonSourceTokenKind::Comment)
}

/// Index of the token closing the container opened at `open`.
fn matching_close(tokens: &[JsonSourceToken], open: usize) -> Option<usize> {
    let mut depth = 0usize;
    for (index, token) in tokens.iter().enumerate().skip(open) {
        match token.kind {
            JsonSourceTokenKind::OpenObject | JsonSourceTokenKind::OpenArray => depth += 1,
            JsonSourceTokenKind::CloseObject | JsonSourceTokenKind::CloseArray => {
                depth = depth.checked_sub(1)?;
                if depth == 0 {
                    return Some(index);
                }
            }
            _ => {}
        }
    }
    None
}

/// Token span of a value starting at token `start`.
fn value_tokens(tokens: &[JsonSourceToken], start: usize) -> Option<Range<usize>> {
    match tokens.get(start)?.kind {
        JsonSourceTokenKind::OpenObject | JsonSourceTokenKind::OpenArray => {
            Some(start..matching_close(tokens, start)? + 1)
        }
        JsonSourceTokenKind::String
        | JsonSourceTokenKind::Number
        | JsonSourceTokenKind::Keyword
        | JsonSourceTokenKind::Invalid => Some(start..start + 1),
        _ => None,
    }
}

/// The member at `pointer`: its first token (the key for properties) and its
/// value's tokens.
fn member(
    tokens: &[JsonSourceToken],
    pointers: &SourcePointers<'_>,
    pointer: &str,
) -> Option<(usize, Range<usize>)> {
    if pointer.is_empty() {
        let start = significant(tokens, 0)?;
        return Some((start, value_tokens(tokens, start)?));
    }
    let found = pointers.get(pointer)?;
    // Tokens are ordered by start offset.
    let first = tokens
        .binary_search_by_key(&found.start, |token| token.range.start)
        .ok()?;
    // Properties start at their key; array items at their value.
    let value_start = match significant(tokens, first + 1).map(|index| tokens[index].kind) {
        Some(JsonSourceTokenKind::Colon) if tokens[first].kind == JsonSourceTokenKind::String => {
            significant(tokens, significant(tokens, first + 1)? + 1)?
        }
        _ => first,
    };
    Some((first, value_tokens(tokens, value_start)?))
}

fn line_indent(source: &str, offset: usize) -> &str {
    let line_start = source[..offset].rfind('\n').map_or(0, |index| index + 1);
    let line = &source[line_start..];
    &line[..line.len() - line.trim_start_matches([' ', '\t']).len()]
}

/// Where the property of a rename fix ends up.
pub(crate) fn renamed_pointer(fix: &SchemaFix) -> Option<String> {
    let name = fix.rename.as_deref()?;
    let (parent, _) = fix.pointer.rsplit_once('/')?;
    Some(format!(
        "{parent}/{}",
        salp_json::escape_pointer_segment(name)
    ))
}

/// The text edit for a fix: `(byte range, replacement)`.
pub(crate) fn schema_fix_edit(
    source: &str,
    tokens: &[JsonSourceToken],
    pointers: &SourcePointers<'_>,
    fix: &SchemaFix,
) -> Option<(Range<usize>, String)> {
    if let Some(name) = &fix.rename {
        // The object may have the right name too; a second one would replace it.
        if pointers.get(&renamed_pointer(fix)?).is_some() {
            return None;
        }
        let first = match fix.target {
            Some(BedrockSchemaFixTarget::Existing { key_start, .. }) => tokens
                .binary_search_by_key(&(key_start as usize), |token| token.range.start)
                .ok()?,
            _ => member(tokens, pointers, &fix.pointer)?.0,
        };
        return Some((
            tokens[first].range.clone(),
            serde_json::to_string(name).ok()?,
        ));
    }
    // Fast path: when the validator attached exact source spans, resolve edits
    // in O(1) / O(log T) without O(N) pointer rescans or linear close scans.
    match fix.target {
        Some(BedrockSchemaFixTarget::Existing { key_start, value }) => {
            let value_range = value.start as usize..value.end as usize;
            if let Some(next) = &fix.value {
                return Some((value_range, serde_json::to_string(next).ok()?));
            }
            let first = tokens
                .binary_search_by_key(&(key_start as usize), |token| token.range.start)
                .ok()?;
            let value_end_token =
                tokens.partition_point(|token| token.range.start < value.end as usize);
            return remove_member_edit(source, tokens, first, value_end_token, value_range);
        }
        Some(BedrockSchemaFixTarget::InsertInto { parent }) => {
            let value = fix.value.as_ref()?;
            let (_, name) = fix.pointer.rsplit_once('/')?;
            let name = name.replace("~1", "/").replace("~0", "~");
            let open_idx = tokens
                .binary_search_by_key(&(parent.start as usize), |token| token.range.start)
                .ok()?;
            let close_idx = tokens
                .partition_point(|token| token.range.start < parent.end as usize)
                .checked_sub(1)?;
            return insert_property_edit(source, tokens, open_idx, close_idx, &name, value);
        }
        None => {}
    }

    if let Some((first, value)) = member(tokens, pointers, &fix.pointer) {
        let value_range = tokens[value.start].range.start..tokens[value.end - 1].range.end;
        return match &fix.value {
            Some(next) => Some((value_range, serde_json::to_string(next).ok()?)),
            None => remove_member_edit(source, tokens, first, value.end, value_range),
        };
    }
    // Adding a property: insert it at the end of its parent object.
    let value = fix.value.as_ref()?;
    let (parent, name) = fix.pointer.rsplit_once('/')?;
    let name = name.replace("~1", "/").replace("~0", "~");
    let (_, object) = member(tokens, pointers, parent)?;
    insert_property_edit(source, tokens, object.start, object.end - 1, &name, value)
}

/// Add `name` to the `list` of `salp.check.definedElsewhere` in config.json's `source`.
pub(crate) fn declare_name_edit(
    source: &str,
    list: &str,
    name: &str,
) -> Option<(Range<usize>, String)> {
    let pattern = salp_project_config::keep::glob_literal(name);
    let (document, tokens) = salp_json::JsonDocument::parse_with_tokens(source);
    let mut node = document.root()?;
    let mut pointer = String::new();
    let mut missing = None;
    for key in ["salp", "check", "definedElsewhere", list] {
        pointer.push('/');
        pointer.push_str(key);
        match node.get(key) {
            Some(next) => node = next,
            None => {
                missing = Some(key);
                break;
            }
        }
    }
    let names = missing.is_none().then_some(node);
    if let Some(last) = names
        .and_then(salp_json::JsonNode::as_array)
        .and_then(|names| names.iter().last())
    {
        let end = last.span().end as usize;
        let start = last.span().start as usize;
        // Names on lines of their own stay on lines of their own.
        let own_line = source[..start]
            .trim_end_matches([' ', '\t'])
            .ends_with('\n');
        let separator = if own_line {
            format!(",\n{}", line_indent(source, start))
        } else {
            ", ".into()
        };
        return Some((end..end, separator + &serde_json::to_string(&pattern).ok()?));
    }
    // The first missing section comes with those inside it.
    let mut value = serde_json::json!([pattern]);
    for key in [list, "definedElsewhere", "check"] {
        if missing.is_none_or(|missing| missing == key) {
            break;
        }
        value = serde_json::json!({ key: value });
    }
    let fix = SchemaFix {
        title: String::new(),
        pointer,
        value: Some(value),
        rename: None,
        target: None,
    };
    let index = salp_json::JsonSourceIndex::from_tokens(tokens);
    let pointers = SourcePointers::new(source, &index, &document);
    schema_fix_edit(source, pointers.tokens(), &pointers, &fix)
}

fn remove_member_edit(
    source: &str,
    tokens: &[JsonSourceToken],
    first: usize,
    value_end: usize,
    value_range: Range<usize>,
) -> Option<(Range<usize>, String)> {
    // Remove the member with one neighbouring comma.
    let start = tokens[first].range.start;
    if let Some(comma) = significant(tokens, value_end)
        .filter(|index| tokens[*index].kind == JsonSourceTokenKind::Comma)
    {
        let line_start = source[..start].rfind('\n').map_or(0, |index| index + 1);
        let whole_line = source[line_start..start].trim().is_empty();
        let mut end = tokens[comma].range.end;
        // Consume only whitespace, never a following member's comment.
        while matches!(source.as_bytes().get(end), Some(b' ' | b'\t' | b'\r')) {
            end += 1;
        }
        let start = if whole_line && source.as_bytes().get(end) == Some(&b'\n') {
            end += 1;
            line_start
        } else {
            start
        };
        Some((start..end, String::new()))
    } else if let Some(comma) = significant_before(tokens, first)
        .filter(|index| tokens[*index].kind == JsonSourceTokenKind::Comma)
    {
        // The preceding member's trailing comment may sit after
        // its comma. Keep that trivia, including line endings so
        // a line comment cannot swallow the closing delimiter.
        let trivia = if tokens[comma + 1..first]
            .iter()
            .any(|token| token.kind == JsonSourceTokenKind::Comment)
        {
            source[tokens[comma].range.end..start].to_owned()
        } else {
            String::new()
        };
        Some((tokens[comma].range.start..value_range.end, trivia))
    } else {
        Some((start..value_range.end, String::new()))
    }
}

fn insert_property_edit(
    source: &str,
    tokens: &[JsonSourceToken],
    open_idx: usize,
    close_idx: usize,
    name: &str,
    value: &serde_json::Value,
) -> Option<(Range<usize>, String)> {
    let open = &tokens[open_idx];
    if open.kind != JsonSourceTokenKind::OpenObject {
        return None;
    }
    let close = &tokens[close_idx];
    if close.kind != JsonSourceTokenKind::CloseObject {
        return None;
    }
    let key = serde_json::to_string(name).ok()?;
    let text = serde_json::to_string(value).ok()?;
    let last = significant_before(tokens, close_idx).filter(|index| *index > open_idx);
    match last {
        None => {
            let indent = line_indent(source, open.range.start);
            Some((
                close.range.start..close.range.start,
                format!("\n{indent}  {key}: {text}\n{indent}"),
            ))
        }
        Some(last) => {
            let last_end = tokens[last].range.end;
            // Align with the member that starts the last line.
            let member_indent = line_indent(source, tokens[last].range.start);
            let separator = if tokens[last].kind == JsonSourceTokenKind::Comma {
                ""
            } else {
                ","
            };
            if source[open.range.end..close.range.start].contains('\n') {
                Some((
                    last_end..last_end,
                    format!("{separator}\n{member_indent}{key}: {text}"),
                ))
            } else {
                Some((last_end..last_end, format!("{separator} {key}: {text}")))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn apply(source: &str, pointer: &str, value: Option<Value>) -> String {
        let (document, tokens) = salp_json::JsonDocument::parse_with_tokens(source);
        let fix = SchemaFix {
            title: String::new(),
            pointer: pointer.into(),
            value,
            rename: None,
            target: None,
        };
        let index = salp_json::JsonSourceIndex::from_tokens(tokens.clone());
        let pointers = SourcePointers::new(source, &index, &document);
        let (range, text) = schema_fix_edit(source, &tokens, &pointers, &fix).expect("edit");
        format!("{}{}{}", &source[..range.start], text, &source[range.end..])
    }

    #[test]
    fn renaming_replaces_only_the_key_and_never_doubles_one() {
        let rename = |source: &str, pointer: &str| {
            let (document, tokens) = salp_json::JsonDocument::parse_with_tokens(source);
            let fix = SchemaFix {
                title: String::new(),
                pointer: pointer.into(),
                value: None,
                rename: Some("hand".into()),
                target: None,
            };
            let index = salp_json::JsonSourceIndex::from_tokens(tokens.clone());
            let pointers = SourcePointers::new(source, &index, &document);
            schema_fix_edit(source, &tokens, &pointers, &fix).map(|(range, text)| {
                format!("{}{text}{}", &source[..range.start], &source[range.end..])
            })
        };
        assert_eq!(
            rename("{\"a\": {\"hnad\" /* why */ : 1}}", "/a/hnad").as_deref(),
            Some("{\"a\": {\"hand\" /* why */ : 1}}")
        );
        assert_eq!(rename("{\"hnad\": 1, \"hand\": 2}", "/hnad"), None);
    }

    #[test]
    fn declared_names_join_the_list_of_their_kind() {
        let declare = |source: &str, name: &str| {
            let (range, text) = declare_name_edit(source, "tags", name).expect("edit");
            let edited = format!("{}{text}{}", &source[..range.start], &source[range.end..]);
            let config = salp_json::JsonDocument::parse_strict(edited.as_str(), None)
                .unwrap()
                .root_value()
                .unwrap();
            (
                edited,
                config["salp"]["check"]["definedElsewhere"]["tags"].clone(),
            )
        };
        for source in [
            "{}",
            "{\n  \"packs\": {}\n}",
            r#"{"salp":{"check":{"rules":{}}}}"#,
            r#"{"salp":{"check":{"definedElsewhere":{"families":["a"]}}}}"#,
            r#"{"salp":{"check":{"definedElsewhere":{"tags":[]}}}}"#,
        ] {
            assert_eq!(
                declare(source, "other:*").1,
                json!(["other:\\*"]),
                "{source}"
            );
        }
        assert_eq!(
            declare(
                r#"{"salp":{"check":{"definedElsewhere":{"tags":["a"]}}}}"#,
                "b"
            )
            .0,
            r#"{"salp":{"check":{"definedElsewhere":{"tags":["a", "b"]}}}}"#
        );
        let lines =
            "{\"salp\":{\"check\":{\"definedElsewhere\":{\"tags\":[\n  \"a\" // Theirs\n]}}}}";
        let (edited, names) = declare(lines, "b");
        assert_eq!(names, json!(["a", "b"]));
        assert!(edited.contains("// Theirs"), "{edited}");
    }

    #[test]
    fn fixes_preserve_comments_and_inline_siblings() {
        assert_eq!(
            apply("{\n  \"a\": 1, \"b\": 2\n}", "/a", None),
            "{\n  \"b\": 2\n}"
        );
        let source = "{\n  \"a\": 1,\n  // Keep b's documentation\n  \"b\": 2\n}";
        assert_eq!(
            apply(source, "/a", None),
            "{\n  // Keep b's documentation\n  \"b\": 2\n}"
        );
        let source = "{ /* Keep this note */ }";
        let result = apply(source, "/x", Some(json!(1)));
        assert!(result.contains("/* Keep this note */"));
        assert_eq!(
            salp_json::JsonDocument::parse_strict(result.as_str(), None)
                .unwrap()
                .root_value()
                .unwrap(),
            json!({ "x": 1 })
        );
    }

    #[test]
    fn removing_last_member_preserves_preceding_comments() {
        for (source, pointer, expected) in [
            (
                "{\n  \"a\": 1, // Keep a's documentation\n  \"bad\": 2\n}",
                "/bad",
                json!({ "a": 1 }),
            ),
            (
                "{\"a\": 1, /* Keep this note */ \"bad\": 2}",
                "/bad",
                json!({ "a": 1 }),
            ),
            ("[1, // Keep the first item's note\n 2]", "/1", json!([1])),
        ] {
            let result = apply(source, pointer, None);
            assert!(result.contains("Keep"), "{result}");
            assert_eq!(
                salp_json::JsonDocument::parse_strict(result.as_str(), None)
                    .unwrap()
                    .root_value()
                    .unwrap(),
                expected
            );
        }
    }

    #[test]
    fn sets_adds_and_removes_values() {
        let source = "{\n  \"a\": \"yes\",\n  \"b\": { \"c\": [1, 2] }\n}";
        assert_eq!(
            apply(source, "/a", Some(json!(true))),
            "{\n  \"a\": true,\n  \"b\": { \"c\": [1, 2] }\n}"
        );
        assert_eq!(
            apply(source, "/b/c/1", Some(json!(3))),
            "{\n  \"a\": \"yes\",\n  \"b\": { \"c\": [1, 3] }\n}"
        );
        assert_eq!(
            apply(source, "/a", None),
            "{\n  \"b\": { \"c\": [1, 2] }\n}"
        );
        assert_eq!(apply(source, "/b", None), "{\n  \"a\": \"yes\"\n}");
        assert_eq!(
            apply(source, "/format_version", Some(json!("1.21.0"))),
            "{\n  \"a\": \"yes\",\n  \"b\": { \"c\": [1, 2] },\n  \"format_version\": \"1.21.0\"\n}"
        );
        assert_eq!(
            apply(source, "/b/d", Some(json!(false))),
            "{\n  \"a\": \"yes\",\n  \"b\": { \"c\": [1, 2], \"d\": false }\n}"
        );
        assert_eq!(apply("{}", "/x", Some(json!(1))), "{\n  \"x\": 1\n}");
    }

    #[test]
    fn precomputed_targets_match_pointer_fallback() {
        let source = "{\n  \"a\": \"yes\",\n  \"b\": { \"c\": [1, 2] }\n}";
        let (document, tokens) = salp_json::JsonDocument::parse_with_tokens(source);
        let index = salp_json::JsonSourceIndex::from_tokens(tokens.clone());
        let pointers = SourcePointers::new(source, &index, &document);
        let root = document.root().unwrap();
        let root_obj = root.as_object().unwrap();
        let member_a = root_obj.members().find(|m| m.key.as_str() == "a").unwrap();
        let member_b = root_obj.members().find(|m| m.key.as_str() == "b").unwrap();
        let item_1 = member_b
            .value
            .as_object()
            .unwrap()
            .members()
            .find(|m| m.key.as_str() == "c")
            .unwrap()
            .value
            .as_array()
            .unwrap()
            .get(1)
            .unwrap();

        let cases = [
            (
                "/a",
                Some(json!(true)),
                BedrockSchemaFixTarget::Existing {
                    key_start: member_a.key.span().start,
                    value: member_a.value.span(),
                },
            ),
            (
                "/a",
                None,
                BedrockSchemaFixTarget::Existing {
                    key_start: member_a.key.span().start,
                    value: member_a.value.span(),
                },
            ),
            (
                "/b",
                None,
                BedrockSchemaFixTarget::Existing {
                    key_start: member_b.key.span().start,
                    value: member_b.value.span(),
                },
            ),
            (
                "/b/c/1",
                Some(json!(3)),
                BedrockSchemaFixTarget::Existing {
                    key_start: item_1.span().start,
                    value: item_1.span(),
                },
            ),
            (
                "/b/c/1",
                None,
                BedrockSchemaFixTarget::Existing {
                    key_start: item_1.span().start,
                    value: item_1.span(),
                },
            ),
            (
                "/format_version",
                Some(json!("1.21.0")),
                BedrockSchemaFixTarget::InsertInto {
                    parent: root.span(),
                },
            ),
            (
                "/b/d",
                Some(json!(false)),
                BedrockSchemaFixTarget::InsertInto {
                    parent: member_b.value.span(),
                },
            ),
        ];

        for (pointer, value, target) in cases {
            let fallback = SchemaFix {
                title: String::new(),
                pointer: pointer.into(),
                value: value.clone(),
                rename: None,
                target: None,
            };
            let fast = SchemaFix {
                title: String::new(),
                pointer: pointer.into(),
                value,
                rename: None,
                target: Some(target),
            };
            assert_eq!(
                schema_fix_edit(source, &tokens, &pointers, &fast),
                schema_fix_edit(source, &tokens, &pointers, &fallback),
                "mismatch for {pointer}"
            );
        }
    }
}
