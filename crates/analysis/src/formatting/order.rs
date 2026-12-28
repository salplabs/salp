//! Reorder whole token runs. The parser owns decoded keys and value spans,
//! so neither keys nor values need to be serialized again.
use salp_json::{JsonDocument, JsonNode, JsonSourceToken as Token, JsonSourceTokenKind as Kind};
use std::borrow::Cow;
use std::ops::Range;

struct Entry {
    number: f64,
    body: Range<usize>,
    trailing: Range<usize>,
}

pub(super) fn ordered<'a>(doc: &JsonDocument, mut tokens: Cow<'a, [Token]>) -> Cow<'a, [Token]> {
    let Ok(paths) = salp_bedrock_catalog::compiled::numeric_key_order() else {
        return tokens;
    };
    let mut entries = Vec::new();
    let mut scratch = Vec::new();
    let Some(root) = doc.root() else {
        return tokens;
    };
    walk_objects(&paths, paths.root(), root, &mut |node| {
        if let Some(range) = permutation(doc.source(), node, &tokens, &mut entries, &mut scratch) {
            tokens.to_mut()[range].clone_from_slice(&scratch);
        }
    });
    tokens
}

// These paths descend through objects only. Unlike the embedded-string
// walk, no path or array index is needed. The compiled pointers are finite.
fn walk_objects<'a>(
    paths: &salp_json::PointerAutomaton<'_>,
    state: salp_json::PointerState,
    node: JsonNode<'a>,
    found: &mut impl FnMut(JsonNode<'a>),
) {
    let Some(object) = node.as_object() else {
        return;
    };
    if state.is_hit() {
        found(node);
    }
    if state.is_leaf() {
        return;
    }
    for member in object.written_members() {
        let next = paths.key(state, member.key.as_str());
        if !next.is_dead() {
            walk_objects(paths, next, member.value, found);
        }
    }
}

fn permutation(
    source: &str,
    node: JsonNode<'_>,
    tokens: &[Token],
    entries: &mut Vec<Entry>,
    scratch: &mut Vec<Token>,
) -> Option<Range<usize>> {
    let object = node.as_object()?;
    if object.len() < 2 {
        return None;
    }
    // Already ordered maps need neither a token walk nor scratch storage.
    let mut previous = f64::NEG_INFINITY;
    let mut inversion = false;
    for member in object.written_members() {
        let n = member.key.as_str().parse::<f64>().ok()?;
        if n < previous {
            inversion = true;
            break;
        }
        previous = n;
    }
    if !inversion {
        return None;
    }
    entries.clear();
    let start = tokens.partition_point(|t| t.range.start <= node.span().start as usize);
    let mut cursor = start;
    let mut separator = None;
    let mut trailing_comma = false;
    for member in object.written_members() {
        let number = member
            .key
            .as_str()
            .parse::<f64>()
            .ok()
            .filter(|n| n.is_finite())?;
        let first = cursor;
        let end = member.value.span().end as usize;
        while tokens.get(cursor)?.range.start < end {
            cursor += 1;
        }
        while tokens.get(cursor)?.kind == Kind::Comment {
            cursor += 1;
        }
        let body = first..cursor;
        trailing_comma = tokens.get(cursor)?.kind == Kind::Comma;
        if trailing_comma {
            separator = Some(&tokens[cursor]);
            cursor += 1;
        }
        // An end-of-line comment after a separator belongs to the preceding
        // value. Emit it with that entry's leading comments, so it
        // cannot become the next key's comment after another format.
        let after = cursor;
        if trailing_comma && tokens.get(cursor)?.kind == Kind::Comment {
            let comment = &tokens[cursor].range;
            if !source[tokens[cursor - 1].range.end..comment.start].contains(['\n', '\r'])
                && source[comment.end..tokens.get(cursor + 1)?.range.start].contains(['\n', '\r'])
            {
                cursor += 1;
            }
        }
        entries.push(Entry {
            number,
            body,
            trailing: after..cursor,
        });
    }
    entries.sort_unstable_by(|a, b| a.number.total_cmp(&b.number));
    if entries.windows(2).any(|w| w[0].number == w[1].number) {
        return None;
    }
    scratch.clear();
    for (i, entry) in entries.iter().enumerate() {
        scratch.extend_from_slice(&tokens[entry.trailing.clone()]);
        scratch.extend_from_slice(&tokens[entry.body.clone()]);
        if i + 1 < entries.len() || trailing_comma {
            scratch.push(separator?.clone());
        }
    }
    Some(start..cursor)
}

#[cfg(test)]
mod tests {
    use crate::format_source;
    use salp_json::Indent;

    fn format(source: &str) -> String {
        let run = |s: &str| {
            format_source("file.jsonc", s, Indent::Tab)
                .unwrap()
                .unwrap()
        };
        let result = run(source);
        assert_eq!(run(&result), result);
        result
    }

    #[test]
    fn only_declared_objects_move() {
        let source = r#"{
            "animations":{"a":{"timeline":MAP,"sound_effects":MAP,"particle_effects":MAP,
                "bones":{"b":{"rotation":MAP,"position":MAP,"scale":MAP,"other":MAP}}}},
            "particle_effect":{"components":{
                "minecraft:emitter_lifetime_events":{"timeline":MAP,"travel_distance_events":MAP},
                "minecraft:particle_lifetime_events":{"timeline":MAP},
                "minecraft:particle_appearance_tinting":{"color":{"gradient":MAP}}
            }},"timeline":MAP
        }"#
        .replace("MAP", r#"{"10.0":0,"2":1,"0.5":2}"#);
        let result = format(&source);
        assert_eq!(
            result.matches(r#""0.5": 2, "2": 1, "10.0": 0"#).count(),
            10,
            "{result}"
        );
        assert_eq!(result.matches(r#""10.0": 0, "2": 1, "0.5": 2"#).count(), 2);
    }

    #[test]
    fn ambiguous_maps_stay_in_source_order() {
        for key in ["1", "1.0", "bad", "NaN", "inf", "1e999"] {
            let source =
                r#"{"animations":{"a":{"timeline":{"2":0,"1":1,"KEY":2}}}}"#.replace("KEY", key);
            assert_eq!(format(&source), salp_json::format_jsonc(&source, 4, false));
        }
    }

    #[test]
    fn block_comments_at_line_end_follow_the_preceding_entry() {
        let result = format(
            r#"{"animations":{"a":{"timeline":{"2":2, /* late */
            "1":1, /* early */ "0":0}}}}"#,
        );
        assert!(result.find("early").unwrap() < result.find("\"0\"").unwrap());
        assert!(result.find("\"1\"").unwrap() < result.find("late").unwrap());
        assert!(result.find("late").unwrap() < result.find("\"2\"").unwrap());
    }

    #[test]
    fn editor_and_source_move_nested_values_and_comments_together() {
        let source = r#"{"animations":{"a":{"timeline":{
            "2": ["two",{"nested":true}], // late
            /* early */ "0.50": "half",
            "1": "one",
        }}}}"#;
        let result = format(source);
        let mut rest = result.as_str();
        for part in [
            "/* early */",
            "0.50",
            "half",
            "one",
            "// late",
            "two",
            "nested",
        ] {
            rest = rest
                .split_once(part)
                .unwrap_or_else(|| panic!("{part}: {result}"))
                .1;
        }
        let mut analysis = crate::Analysis::try_new().unwrap();
        let uri = "file:///test.jsonc";
        analysis.open_document(uri.into(), "json".into(), 1, source.into(), false);
        let request = serde_json::json!({"textDocument":{"uri": uri},"options":{"tabSize":4,"insertSpaces":false}});
        assert_eq!(
            analysis.format_document(serde_json::from_value(request).unwrap())[0].new_text,
            result
        );
    }
}
