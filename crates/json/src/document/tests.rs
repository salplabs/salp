use serde_json::json;

use super::*;
use crate::source::{scan_tokens, JsonSourceTokenKind};
use crate::JsonWriteOptions;

/// JSON equality with floats compared to within rounding: `serde_json`'s
/// fast float parser may differ in the last bit; the document rounds
/// correctly.
fn same_value(a: &serde_json::Value, b: &serde_json::Value) -> bool {
    use serde_json::Value::*;
    match (a, b) {
        (Number(x), Number(y)) if x.is_f64() && y.is_f64() => {
            let (x, y) = (x.as_f64().unwrap(), y.as_f64().unwrap());
            x == y || (x - y).abs() <= f64::EPSILON * 4.0 * x.abs().max(y.abs())
        }
        (Array(x), Array(y)) => {
            x.len() == y.len() && x.iter().zip(y).all(|(x, y)| same_value(x, y))
        }
        (Object(x), Object(y)) => {
            x.len() == y.len()
                && x.iter()
                    .zip(y)
                    .all(|((kx, vx), (ky, vy))| kx == ky && same_value(vx, vy))
        }
        _ => a == b,
    }
}

fn doc(source: &str) -> JsonDocument {
    JsonDocument::parse(source)
}

/// Comment-free JSON that `serde_json` accepts with a container root must
/// parse strictly to the same value, with a token stream that keeps the
/// token contract; input
/// `serde_json` rejects must not parse strictly. Returns the first issue's
/// code, if any.
fn assert_consistent(source: &str) -> Option<&'static str> {
    let (document, tokens) = JsonDocument::parse_with_tokens(source);
    let commented = source.contains("//") || source.contains("/*");
    match serde_json::from_str::<serde_json::Value>(source.trim_start_matches('\u{feff}')) {
        Ok(expected) if !commented && (expected.is_object() || expected.is_array()) => {
            assert!(document.is_strict(), "{source:?}: {:?}", document.issues());
            assert!(
                same_value(&document.root_value().unwrap(), &expected),
                "{source:?}"
            );
            drop(tokens);
            assert_token_contract(source);
        }
        // Both stop at the same nesting depth.
        Err(_) if !commented => {
            assert!(!document.is_strict(), "{source:?} parsed strictly")
        }
        _ => {}
    }
    document.first_error().map(|issue| issue.code())
}

#[test]
fn a_root_comma_cannot_hide_a_second_value_or_garbage() {
    for suffix in [r#"{"b":2}"#, "garbage", "/* note */ [1]", ","] {
        let source = format!(r#"{{"a":1}},{suffix}"#);
        assert!(
            JsonDocument::parse_tolerant(source.as_str(), None).is_err(),
            "{source}"
        );
        let (doc, _) = JsonDocument::parse_with_tokens(source.as_str());
        assert!(!doc.is_tolerant(), "{source}");
        assert!(doc
            .issues()
            .iter()
            .any(|issue| issue.kind == JsonIssueKind::Unexpected));
    }
    assert!(JsonDocument::parse_tolerant("{}, /* trailing comment */", None).is_ok());
}

#[test]
fn nesting_stops_where_serde_json_does_and_keeps_the_rest() {
    let nested = |depth: usize| format!("{}{}", "[".repeat(depth), "]".repeat(depth));
    assert_eq!(assert_consistent(&nested(MAX_NESTING)), None);
    assert_eq!(
        assert_consistent(&nested(MAX_NESTING + 1)),
        Some("salp.json.syntax.too_deep")
    );
    // Far deeper input is skipped in one bounded pass: every consumer that
    // recurses over the document stays within the limit, and members after
    // the deep one are still read.
    let deep = 100_000;
    let source = format!(r#"{{"a": {}, "b": [1, {{"c": 2}}]}}"#, nested(deep));
    assert_token_contract(&source);
    let document = JsonDocument::parse(source.as_str());
    assert_eq!(document.issues().len(), 1);
    let root = document.root().unwrap();
    let mut skipped = root.get("a").unwrap();
    for _ in 1..MAX_NESTING {
        skipped = skipped.at(0).unwrap();
    }
    assert!(skipped.is_incomplete() && skipped.as_array().unwrap().is_empty());
    // It spans through its own closing bracket.
    let levels = deep - (MAX_NESTING - 1);
    assert_eq!(skipped.span().len() as usize, 2 * levels);
    assert_eq!(root.get("b").unwrap().to_value(), json!([1, {"c": 2}]));
    let value = root.to_value();
    assert_eq!(serde_json::to_value(root).unwrap(), value);
    assert!(root.json_eq(root));
    root.to_json_string(JsonWriteOptions::default());
    // An unterminated deep container ends the document.
    let open = JsonDocument::parse(format!(r#"{{"a": {}"#, "[".repeat(deep)));
    assert_eq!(open.first_error().unwrap().kind, JsonIssueKind::TooDeep);
    assert!(open
        .issues()
        .iter()
        .any(|issue| issue.kind == JsonIssueKind::Eof));
}

#[test]
fn json_equality_ignores_layout_and_spelling() {
    let equal = |a: &str, b: &str| doc(a).root().unwrap().json_eq(doc(b).root().unwrap());
    for (a, b) in [
        (
            r#"{"a":1,"b":[true,null]}"#,
            "{ \"b\": [true, null], // c\n \"a\": 1.0 }",
        ),
        (r#"[-0.0]"#, r#"[0]"#),
        (r#"{"k\u0065y":"v"}"#, r#"{"key":"v"}"#),
    ] {
        assert!(equal(a, b), "{a} == {b}");
    }
    assert!(!equal(r#"{"a":1}"#, r#"{"a":2}"#));
    assert!(!equal(r#"[1,2]"#, r#"[2,1]"#));
    assert!(!equal(r#"{"a":1}"#, r#"{"a":1,"b":1}"#));
    // A duplicate compares by the value lookups see.
    assert!(equal(r#"{"a":1,"b":2,"a":3}"#, r#"{"b":2,"a":3}"#));
    assert!(!equal(r#"{"a":1,"b":2,"a":3}"#, r#"{"a":1,"b":2}"#));
    // Large objects, in order and reordered.
    let object = |order: &mut dyn Iterator<Item = usize>, changed: Option<usize>| {
        let members: Vec<String> = order
            .map(|i| format!(r#""k{i}": {}"#, if Some(i) == changed { 0 } else { i }))
            .collect();
        format!("{{{}}}", members.join(","))
    };
    let forward = object(&mut (0..200), None);
    assert!(equal(&forward, &object(&mut (0..200), None)));
    assert!(equal(&forward, &object(&mut (0..200).rev(), None)));
    assert!(!equal(&forward, &object(&mut (0..200), Some(150))));
    assert!(!equal(&forward, &object(&mut (0..200).rev(), Some(150))));
    assert!(!equal(&forward, &object(&mut (1..201), None)));
}

#[test]
fn scalar_literals_are_recognized_without_parsing_a_document() {
    use JsonKind::*;
    for (text, kind) in [
        ("\"a\\nb\"", Some(String)),
        ("-1.5e3", Some(Number)),
        ("true", Some(True)),
        ("null", Some(Null)),
        ("01", None),
        ("\"open", None),
        ("\"\\x\"", None),
        ("1 2", None),
        (" 1", None),
        ("1 ", None),
        ("\"a\\nb\" ", None),
        ("true\n", None),
        ("null// c", None),
        ("2f", None),
        ("{}", None),
        ("// c", None),
        ("", None),
    ] {
        assert_eq!(JsonDocument::scalar_literal(text), kind, "{text:?}");
    }
}

#[test]
fn valid_and_invalid_input_parse_consistently() {
    for (source, first) in [
        ("{\"duplicate\":1,\"duplicate\":2,\"last\":3}", None),
        ("{\"a\":1,\"b\":2,\"a\":3,\"c\":{\"a\":4,\"a\":5}}", None),
        (
            "[0,-0,-0.0,1e2,1E-2,18446744073709551616,-9223372036854775809]",
            None,
        ),
        (
            "{\"\\u006b\":\"\\\"\\\\\\b\\f\\n\\r\\t\\uD83D\\uDE00\",\"雪\":\"é\"}",
            None,
        ),
        ("{\"url\":\"https://example.test\",\"slash\":\"\\/\"}", None),
        ("/* before */ {\"a\":1/* inline */} // after", None),
        ("[true,false,null,{},[]]", None),
        ("{} {}", Some("salp.json.syntax.unexpected")),
        ("{} []", Some("salp.json.syntax.unexpected")),
        ("[1,]", Some("salp.json.syntax.trailing_comma")),
        ("{\"a\":01}", Some("salp.json.syntax.unexpected")),
        ("[1e9999]", Some("salp.json.syntax.unexpected")),
        ("[\"\\uD800\"]", Some("salp.json.syntax.unexpected")),
        ("{\"a\":", Some("salp.json.syntax.incomplete")),
        ("null", Some("salp.json.syntax.root")),
        ("true", Some("salp.json.syntax.root")),
        ("123", Some("salp.json.syntax.root")),
        ("\"text\"", Some("salp.json.syntax.root")),
        ("", Some("salp.json.syntax.incomplete")),
        ("   // only a comment", Some("salp.json.syntax.incomplete")),
        ("{ \"foo\" true }", Some("salp.json.syntax.missing_colon")),
        ("{ \"foo\": true 3", Some("salp.json.syntax.missing_comma")),
        ("{ 2", Some("salp.json.syntax.property_name")),
        (
            "{ \"foo\": true, false }",
            Some("salp.json.syntax.property_name"),
        ),
        ("{ \"foo\": }", Some("salp.json.syntax.value")),
        ("{ \"foo\": [,] }", Some("salp.json.syntax.array_item")),
        ("{ \"foo\": 123, }", Some("salp.json.syntax.trailing_comma")),
        ("{ \"foo\": 123 },", Some("salp.json.syntax.trailing_comma")),
        ("$", Some("salp.json.syntax.unexpected")),
        ("{ $", Some("salp.json.syntax.unexpected")),
        ("[ $", Some("salp.json.syntax.unexpected")),
        ("{ \"foo\": $", Some("salp.json.syntax.unexpected")),
        ("{ \"foo\": [$", Some("salp.json.syntax.unexpected")),
        ("{ \"foo\": 2, $", Some("salp.json.syntax.unexpected")),
        (
            "{ \"value\": \"\\x\" }",
            Some("salp.json.syntax.unexpected"),
        ),
        (
            "{ \"value\": \"\\uD83D\" }",
            Some("salp.json.syntax.unexpected"),
        ),
        (
            "{ \"value\": \"line\nvalue\" }",
            Some("salp.json.syntax.line_break_in_string"),
        ),
        (
            "{ \"object\": { \"value\": 1, }, \"items\": [1, 2,], }",
            Some("salp.json.syntax.trailing_comma"),
        ),
        (
            "{ \"a\": [1, 2,] }",
            Some("salp.json.syntax.trailing_comma"),
        ),
        ("{ \"a\": tru }", Some("salp.json.syntax.unexpected")),
        ("{ \"a\": -}", Some("salp.json.syntax.unexpected")),
        ("{ \"a\": 1. }", Some("salp.json.syntax.unexpected")),
        ("{ \"a\": /* open", Some("salp.json.syntax.unexpected")),
        ("[[[[", Some("salp.json.syntax.incomplete")),
        ("{\"a\":{\"b\":{\"c\":", Some("salp.json.syntax.incomplete")),
        ("\u{feff}{\"a\": 1}", None),
        (
            "{\"a\": 0.5f, \"b\": [1d, 2L]}",
            Some("salp.json.syntax.number_suffix"),
        ),
        ("{\"a\": 0.5fx}", Some("salp.json.syntax.unexpected")),
    ] {
        assert_eq!(assert_consistent(source), first, "{source:?}");
    }
    for index in 0..256 {
        let source = serde_json::to_string(&json!({
            format!("key{index}"): [index, -index, index * index],
            "nested": {"value": format!("text{index}\n雪\""), "enabled": index % 2 == 0},
        }))
        .unwrap();
        assert_consistent(&source);
    }
    assert_consistent(&format!("{}0{}", "[".repeat(140), "]".repeat(140)));
    for size in [0, 1, 2, 3, 8, 9, 32, 512] {
        let entries = (0..size)
            .map(|i| format!("\"key{}\":{{\"value\":{i}}}", i % 7))
            .collect::<Vec<_>>()
            .join(",");
        assert_consistent(&format!("{{{entries}}}"));
    }
    assert_consistent(&format!("[\"{}\"]", "雪".repeat(1024)));
}

#[test]
fn first_error_codes_and_spans() {
    for (source, code, range) in [
        (r#"{ "foo" true }"#, "salp.json.syntax.missing_colon", 8..12),
        (r#"{ "foo": "#, "salp.json.syntax.incomplete", 9..9),
        (
            r#"{ "foo": 1, }"#,
            "salp.json.syntax.trailing_comma",
            10..11,
        ),
        (r#"[1,]"#, "salp.json.syntax.trailing_comma", 2..3),
        (
            r#"{ "foo": 123 },"#,
            "salp.json.syntax.trailing_comma",
            14..15,
        ),
        (r#"{ 2"#, "salp.json.syntax.property_name", 2..3),
        (r#"{ "foo": }"#, "salp.json.syntax.value", 9..10),
        (r#"{ "foo": [,] }"#, "salp.json.syntax.array_item", 10..11),
        (r#""foo""#, "salp.json.syntax.root", 0..5),
        (r#"{} []"#, "salp.json.syntax.unexpected", 3..4),
    ] {
        let document = doc(source);
        let first = document.first_error().expect(source);
        assert_eq!(
            (first.code(), first.span.range()),
            (code, range.clone()),
            "{source}"
        );
    }
}

#[test]
fn recovers_and_reports_every_issue() {
    let document = doc(r#"{ "a": 1 "b": 2, "c": , "d": [1 2], "e": 3, }"#);
    let kinds: Vec<_> = document.issues().iter().map(|issue| issue.kind).collect();
    assert_eq!(
        kinds,
        [
            JsonIssueKind::ExpectedComma,
            JsonIssueKind::ExpectedPropItem,
            JsonIssueKind::ExpectedComma,
            JsonIssueKind::TrailingComma,
        ]
    );
    let root = document.root().unwrap();
    assert_eq!(root.get("b").and_then(JsonNode::as_u64), Some(2));
    assert!(root.get("c").is_none(), "a member without value is skipped");
    assert_eq!(root.get("d").unwrap().as_array().unwrap().len(), 2);
    assert_eq!(root.get("e").and_then(JsonNode::as_u64), Some(3));
}

#[test]
fn incomplete_documents_keep_completed_members() {
    // Editor completion while typing a member name or value.
    let document = doc(
        r#"{ "format_version": "1.20.0", "minecraft:entity": { "description": { "identifier": "a:b", "is_"#,
    );
    let root = document.root().unwrap();
    assert!(root.is_incomplete());
    assert_eq!(
        root.get("format_version").and_then(JsonNode::as_str),
        Some("1.20.0")
    );
    let description = root.pointer("/minecraft:entity/description").unwrap();
    assert_eq!(
        description.get("identifier").and_then(JsonNode::as_str),
        Some("a:b")
    );
    assert_eq!(description.as_object().unwrap().len(), 1);
    assert_eq!(
        root.to_value(),
        json!({"format_version": "1.20.0", "minecraft:entity": {"description": {"identifier": "a:b"}}})
    );

    // A forgotten closing brace inside an array resynchronizes on `]`.
    let document = doc(r#"{ "list": [ { "a": 1 ], "after": true }"#);
    let root = document.root().unwrap();
    assert_eq!(root.get("after").and_then(JsonNode::as_bool), Some(true));
    assert!(root.get("list").unwrap().at(0).unwrap().is_incomplete());
}

#[test]
fn views_follow_serde_json_semantics() {
    let source = r#"{
        // comment
        "s": "plain", "e": "esc\"aped\u00e9", "n": [1, -2, 3.5, 1e2, 18446744073709551615],
        "t": true, "f": false, "z": null, "dup": 1, "dup": {"x": [10, 20]},
        "a/b": 1, "m~n": 2
    }"#;
    let document = doc(source);
    assert!(document.is_strict(), "{:?}", document.issues());
    let root = document.root().unwrap();
    let object = root.as_object().unwrap();
    assert_eq!(object.len(), 9);
    assert_eq!(
        object.keys().collect::<Vec<_>>(),
        ["s", "e", "n", "t", "f", "z", "dup", "a/b", "m~n"]
    );
    assert_eq!(root.get("s").and_then(JsonNode::as_str), Some("plain"));
    assert_eq!(root.get("e").and_then(JsonNode::as_str), Some("esc\"apedé"));
    let numbers = root.get("n").unwrap().as_array().unwrap();
    assert_eq!(numbers.get(0).and_then(JsonNode::as_u64), Some(1));
    assert_eq!(numbers.get(1).and_then(JsonNode::as_u64), None);
    assert_eq!(numbers.get(1).and_then(JsonNode::as_i64), Some(-2));
    assert_eq!(numbers.get(2).and_then(JsonNode::as_f64), Some(3.5));
    assert_eq!(numbers.get(2).and_then(JsonNode::as_i64), None);
    assert_eq!(numbers.get(3).and_then(JsonNode::as_u64), None);
    assert_eq!(numbers.get(4).and_then(JsonNode::as_u64), Some(u64::MAX));
    assert_eq!(
        root.pointer("/dup/x/1").and_then(JsonNode::as_u64),
        Some(20)
    );
    assert_eq!(root.pointer("/a~1b").and_then(JsonNode::as_u64), Some(1));
    assert_eq!(root.pointer("/m~0n").and_then(JsonNode::as_u64), Some(2));
    assert!(root.pointer("/n/01").is_none());
    assert_eq!(root.pointer("").unwrap(), root);
    assert_eq!(document.trivia().comments().len(), 1);
    assert_eq!(document.issues().len(), 1, "duplicate key warning");
    // The materialized value agrees with serde_json reading the written text.
    let written = root.to_json_string(JsonWriteOptions::default());
    assert_eq!(
        root.to_value(),
        serde_json::from_str::<serde_json::Value>(&written).unwrap()
    );
}

#[test]
fn escaped_strings_decode_once_into_shared_storage() {
    let document = doc(r#"["a\nb", "plain", "\ud83d\ude00", {"k\u0065y": 1}]"#);
    let root = document.root().unwrap();
    assert_eq!(root.at(0).and_then(JsonNode::as_str), Some("a\nb"));
    assert_eq!(root.at(2).and_then(JsonNode::as_str), Some("😀"));
    assert_eq!(root.pointer("/3/key").and_then(JsonNode::as_u64), Some(1));
    let (strings, spans) = document.escaped_strings();
    assert_eq!(spans.len(), 3);
    assert_eq!(strings, "a\nb😀key");
}

#[test]
fn node_bytes_expose_little_endian_records() {
    let document = doc(r#"{"a":[1]}"#);
    let bytes = document.node_bytes();
    assert_eq!(bytes.len(), document.node_count() * 16);
    let word = |node: usize, field: usize| {
        let at = node * 16 + field * 4;
        u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap())
    };
    // Root object: span 0..9, subtree ends after 4 nodes, kind 5, one member.
    assert_eq!((word(0, 0), word(0, 1), word(0, 2)), (0, 9, 4));
    assert_eq!(word(0, 3) & 0xF, JsonKind::Object as u32);
    assert_eq!(word(0, 3) >> 8, 1);
}

/// Writing, serializing and deserializing a document agree with its value.
fn assert_serde_parity(source: &str) {
    let document = doc(source);
    let (Some(root), true) = (document.root(), document.is_tolerant()) else {
        return;
    };
    let value = root.to_value();
    for options in [
        JsonWriteOptions::default(),
        JsonWriteOptions {
            pretty: true,
            omit_root_schema: false,
        },
    ] {
        let written = root.to_json_string(options);
        let reparsed: serde_json::Value =
            serde_json::from_str(&written).unwrap_or_else(|error| panic!("{error}: {written}"));
        // `serde_json` re-parses floats with its fast, not correctly rounded, parser.
        assert!(same_value(&reparsed, &value), "{source:?}");
    }
    assert_eq!(
        serde_json::to_string(&root).unwrap(),
        serde_json::to_string(&value).unwrap(),
        "{source:?}"
    );
    let deserialized: serde_json::Value = crate::from_node(root).unwrap();
    assert_eq!(deserialized, value, "{source:?}");
}

#[test]
fn write_serialize_and_deserialize_follow_the_value() {
    for source in [
        r#"{"$schema":"s","b":[1,-0,2.50,1e2,{"x":null}],"a":"\u00e9\n","dup":1,"dup":[true,false]}"#,
        "// c\n{ \"a\": [1, 2,], /* b */ \"c\": {}, \"d\": [] }",
        "[]",
        "{}",
    ] {
        assert_serde_parity(source);
    }
    let document = doc(r#"{"$schema":"s","dup":1,"a":{"b":[1,{}]},"dup":2}"#);
    let root = document.root().unwrap();
    let pretty = JsonWriteOptions {
        pretty: true,
        omit_root_schema: true,
    };
    assert_eq!(
        root.to_json_string(pretty),
        "{\n\t\"dup\": 2,\n\t\"a\": {\n\t\t\"b\": [\n\t\t\t1,\n\t\t\t{}\n\t\t]\n\t}\n}"
    );
    #[derive(serde::Deserialize, Debug, PartialEq)]
    #[serde(rename_all = "snake_case")]
    enum Kind {
        Plain,
        Tagged { level: u8 },
    }
    #[derive(serde::Deserialize, Debug, PartialEq)]
    struct Config<'a> {
        name: &'a str,
        #[serde(default)]
        tags: Vec<String>,
        optional: Option<f64>,
        kinds: Vec<Kind>,
    }
    let document = doc(
        r#"{"name":"demo","optional":null,"kinds":["plain",{"tagged":{"level":2}}],"extra":1}"#,
    );
    let config: Config<'_> = crate::from_node(document.root().unwrap()).unwrap();
    assert_eq!(
        config,
        Config {
            name: "demo",
            tags: vec![],
            optional: None,
            kinds: vec![Kind::Plain, Kind::Tagged { level: 2 }],
        }
    );
    let error = crate::from_node::<Config<'_>>(doc(r#"{"name":5,"kinds":[]}"#).root().unwrap())
        .unwrap_err();
    assert_eq!(error.span, Some(salp_syntax::Span::new(8, 9)), "{error}");
}

/// Every bundled schema and data file parses to the same value and tokens.
#[test]
fn bundled_corpus_parses_consistently() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../bedrock/bedrock_data");
    let mut stack = vec![root];
    let mut files = 0;
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
            } else if path
                .extension()
                .is_some_and(|ext| ext == "json" || ext == "jsonc")
            {
                let Ok(source) = std::fs::read_to_string(&path) else {
                    continue;
                };
                assert_consistent(&source);
                assert_serde_parity(&source);
                assert_token_contract(&source);
                files += 1;
            }
        }
    }
    assert!(files > 500, "corpus not found ({files} files)");
}

#[test]
fn string_literals_decode_like_serde_json() {
    for literal in [
        r#""""#,
        r#""plain""#,
        r#""a\nb""#,
        r#""\"quoted\"""#,
        r#""\\""#,
        r#""\\\"""#,
        r#""\u00e9\uD83D\uDE00""#,
        r#""\uD800""#,
        r#""\x""#,
        r#""a"b""#,
        r#""open"#,
        r#"open""#,
        "\"tab\there\"",
        r#""é雪""#,
        r#""\/""#,
        r#"""#,
        "",
        r#""ends\""#,
    ] {
        let expected = serde_json::from_str::<String>(literal).ok();
        let decoded = decode_string_literal(literal).map(|text| text.into_owned());
        assert_eq!(decoded, expected, "{literal:?}");
    }
    assert!(matches!(
        decode_string_literal(r#""plain""#),
        Some(std::borrow::Cow::Borrowed("plain"))
    ));
}

/// Recovery contract: for any input, the token stream is sorted, does not
/// overlap, covers every non-whitespace byte, and is the same whether lexed
/// alone or recorded by a parse; recording it does not change the document.
fn assert_token_contract(source: &str) {
    let (document, tokens) = JsonDocument::parse_with_tokens(source);
    assert_eq!(tokens, scan_tokens(source), "lexing alone: {source:?}");
    assert!(
        document == JsonDocument::parse(source),
        "document: {source:?}"
    );
    let start = if source.starts_with('\u{feff}') { 3 } else { 0 };
    let mut covered = start;
    for token in &tokens {
        assert!(
            token.range.start >= covered && token.range.start < token.range.end,
            "{token:?} in {source:?}"
        );
        assert!(
            source.as_bytes()[covered..token.range.start]
                .iter()
                .all(|byte| matches!(byte, b' ' | b'\t' | b'\r' | b'\n')),
            "uncovered {:?} before {token:?} in {source:?}",
            &source[covered..token.range.start]
        );
        covered = token.range.end;
    }
    assert!(
        source[covered..]
            .trim_matches([' ', '\t', '\r', '\n'])
            .is_empty(),
        "uncovered tail in {source:?}"
    );
}

#[test]
fn malformed_input_follows_the_token_contract() {
    for source in [
        "",
        "{",
        "}",
        "@",
        "{\"a\": tru",
        "{\"a\": 0.5f}",
        "[1x, @@@, -]",
        "{\"a\" 1 \"b\"}",
        "{\"open\n\"next\": 1}",
        "/* open",
        "{} trailing ] garbage \"s",
        "\u{feff}[1] é",
        "[1.e, 1e+, 01]",
        "{\"k\": 'single'}",
    ] {
        assert_token_contract(source);
    }
    // An unterminated string ends at its line break, so the next line keeps
    // its tokens.
    let tokens = scan_tokens("{\"open\n\"next\": 1}");
    assert_eq!(tokens[1].range, 1..6);
    assert_eq!(tokens[2].kind, JsonSourceTokenKind::String);
    // Garbage is one invalid token, values stay scalar tokens.
    let kinds: Vec<_> = scan_tokens("[tru, @@x, 0.5f]")
        .iter()
        .map(|token| token.kind)
        .collect();
    use JsonSourceTokenKind::*;
    assert_eq!(
        kinds,
        [OpenArray, Invalid, Comma, Invalid, Comma, Number, CloseArray]
    );

    // Mutations of real documents: truncations, deletions and insertions.
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../bedrock/bedrock_data");
    let mut sources = Vec::new();
    let mut stack = vec![root];
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
            } else if path.extension().is_some_and(|ext| ext == "json") && sources.len() < 120 {
                if let Ok(source) = std::fs::read_to_string(&path) {
                    if source.len() < 64 * 1024 {
                        sources.push(source);
                    }
                }
            }
        }
    }
    assert!(sources.len() >= 100, "corpus not found");
    let mut seed = 0x9e37_79b9_7f4a_7c15_u64;
    let mut next = |bound: usize| {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        (seed % bound.max(1) as u64) as usize
    };
    let inserts = [
        "{", "}", "[", "]", "\"", ":", ",", "/", "*", "@", "x", "-", "\n", "\\",
    ];
    for source in &sources {
        for _ in 0..12 {
            let mut at = next(source.len() + 1);
            while !source.is_char_boundary(at) {
                at -= 1;
            }
            let mutated = match next(3) {
                0 => source[..at].to_owned(),
                1 => {
                    let mut end = (at + 1).min(source.len());
                    while !source.is_char_boundary(end) {
                        end += 1;
                    }
                    format!("{}{}", &source[..at], &source[end..])
                }
                _ => format!(
                    "{}{}{}",
                    &source[..at],
                    inserts[next(inserts.len())],
                    &source[at..]
                ),
            };
            assert_token_contract(&mutated);
        }
    }
}

#[test]
fn document_paths_match_the_token_index_on_valid_input() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../bedrock/bedrock_data");
    let mut stack = vec![root];
    let mut files = 0;
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
                continue;
            }
            let Ok(source) = std::fs::read_to_string(&path) else {
                continue;
            };
            if files == 80
                || path.extension().is_none_or(|ext| ext != "json")
                || source.len() > 16 * 1024
            {
                continue;
            }
            let (document, tokens) = JsonDocument::parse_with_tokens(source.as_str());
            if !document.is_strict() {
                continue;
            }
            files += 1;
            let index = crate::JsonSourceIndex::from_tokens_with_source(&source, tokens.clone());
            for offset in (0..=source.len()).filter(|offset| source.is_char_boundary(*offset)) {
                let at = || format!("{} at {offset}", path.display());
                assert_eq!(
                    document.object_path_at(offset),
                    index.path_at_offset(&source, offset),
                    "object path {}",
                    at()
                );
                assert_eq!(
                    document.value_path_at(offset),
                    index.value_path_at_offset(&source, offset),
                    "value path {}",
                    at()
                );
                let mut keys: Vec<&str> = index
                    .object_keys_at_offset_str(&source, offset)
                    .into_iter()
                    .collect();
                keys.sort_unstable();
                assert_eq!(
                    document.object_keys_at(offset),
                    keys,
                    "object keys {}",
                    at()
                );
                assert_eq!(
                    document.string_value_pointer_at(offset),
                    crate::json_pointer_at_with_tokens(&source, &tokens, offset),
                    "string pointer {}",
                    at()
                );
            }
        }
    }
    assert_eq!(files, 80, "corpus not found");
}

#[test]
fn recovery_keeps_the_structure_around_common_slips() {
    use crate::JsonPathSegment::{ArrayIndex, Property};
    let path = |source: &str, at: &str| {
        let document = doc(source);
        document.object_path_at(source.find(at).unwrap())
    };
    // A string followed by `:` names the next member: a value still being
    // typed, or a stray quote, does not swallow the member after it.
    let source = "{\"a\": {\"x\": \n \"b\": {\"c\": 1}}}";
    assert_eq!(
        path(source, "\"c\""),
        [Property("a".into()), Property("b".into())]
    );
    let document = doc(source);
    let root = document.root().unwrap();
    assert!(root.pointer("/a/x").is_none(), "the member has no value");
    assert_eq!(root.pointer("/a/b/c").and_then(JsonNode::as_u64), Some(1));
    assert_eq!(document.issues()[0].kind, JsonIssueKind::ExpectedComma);
    // A stray closer that the following tokens contradict is skipped...
    let source = "{\"list\": [1, }, 2], \"next\": {\"k\": 1}}";
    assert_eq!(path(source, "\"k\""), [Property("next".into())]);
    assert_eq!(
        doc(source)
            .root()
            .unwrap()
            .get("list")
            .unwrap()
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let source = "{\"list\": [{\"a\": 1, ], {\"b\": 2}]}";
    assert_eq!(
        path(source, "\"b\""),
        [Property("list".into()), ArrayIndex(1)]
    );
    // A position inside a member a later duplicate shadows still has its path
    // and keys.
    let source = "{\"c\": {\"a\": 1, \"b\": 2}, \"c\": {}}";
    let document = doc(source);
    let at = source.find("\"b\"").unwrap();
    assert_eq!(document.object_path_at(at), [Property("c".into())]);
    assert_eq!(document.object_keys_at(at), ["a"]);
    assert_eq!(
        document.value_path_at(source.find('2').unwrap()),
        Some(vec![Property("c".into()), Property("b".into())])
    );
    // RFC 6901 indexes are digits only.
    let list = doc("[1, 2]");
    assert_eq!(
        list.root()
            .unwrap()
            .pointer("/1")
            .and_then(JsonNode::as_u64),
        Some(2)
    );
    assert!(list.root().unwrap().pointer("/+1").is_none());
    // ...while a forgotten one still resynchronizes on the enclosing closer.
    let source = "{\"o\": {\"list\": [1, 2 }, \"after\": {\"k\": 1}}";
    assert_eq!(path(source, "\"k\""), [Property("after".into())]);
}

/// Integers the parser stores in their node read as their text parses.
#[test]
fn inline_integers_read_as_their_text() {
    let source = "[0, 7, -7, 999999999, -999999999, 1000000000, -1000000000, -0, 4294967295, 18446744073709551616, 1.0, 1e2, 007, 2L]";
    let document = doc(source);
    let root = document.root().unwrap().as_array().unwrap();
    let mut inline = 0;
    for node in root.iter() {
        let text = node.source_text();
        inline += usize::from(node.inline_integer().is_some());
        let integer = node.is_integer_literal();
        assert_eq!(
            node.as_u64(),
            integer.then(|| text.parse().ok()).flatten(),
            "{text}"
        );
        assert_eq!(
            node.as_i64(),
            integer.then(|| text.parse().ok()).flatten(),
            "{text}"
        );
        assert_eq!(node.as_f64(), text.parse().ok(), "{text}");
    }
    assert_eq!(inline, 6, "short integers but `-0` and leading zeros");
    let expected: serde_json::Value = serde_json::from_str(
        "[0, 7, -7, 999999999, -999999999, 1000000000, -1000000000, -0, 4294967295, 18446744073709551616, 1.0, 1e2, 7, 2]",
    )
    .unwrap();
    assert!(same_value(&document.root_value().unwrap(), &expected));
}

#[path = "../../tests/support/corpus.rs"]
mod corpus;

mod well_formed_path {
    use super::super::parse::TOLERANT_ONLY;
    use crate::JsonDocument;

    use super::corpus::corpus;

    /// The document and tokens, parsed as usual and by the tolerant parser
    /// alone, are the same.
    fn agrees(source: &str) {
        let usual = JsonDocument::parse_with_tokens(source);
        TOLERANT_ONLY.set(true);
        let tolerant = JsonDocument::parse_with_tokens(source);
        TOLERANT_ONLY.set(false);
        assert!(usual == tolerant, "{source:?}");
    }

    #[test]
    fn indentation_and_string_tails_preserve_recovery_and_tokens() {
        for width in 0..=18 {
            for pad in [" ", "\t", " \t", "\t "] {
                let indent = pad.repeat(width);
                for tail in [
                    r#""a\nb""#,
                    r#""a\u0041""#,
                    "\"a\tb\"",
                    "\"a\nb\"",
                    "\"a\\é\"",
                    "\"a\\",
                    "\"a",
                ] {
                    let source = format!("[\n{indent}\"文字\",\n{indent}{tail},\n{indent}]");
                    agrees(&source);
                    let (doc, tokens) = JsonDocument::parse_with_tokens(source.as_str());
                    assert!(doc == JsonDocument::parse(source.as_str()), "{source}");
                    assert_eq!(tokens, crate::source::scan_tokens(&source), "{source}");
                }
            }
        }
    }

    #[test]
    fn scalar_runs_preserve_token_boundaries_and_recovery() {
        for tail in [
            "0,999999999,1000000000,1]",
            "01,2]",
            "-0,-1]",
            "1.25,2e3]",
            "1e+,2]",
            "2L,3f]",
            "3 ,4]",
            "/* skip */5,6]",
            "7,]",
            "8,",
            "9,,10]",
            "11}",
            "12 13]",
            "true,false,null]",
            "false0]",
            "truex]",
            "null_]",
            "nul",
            "true/*x*/]",
            "falseé]",
            "null",
            "[1,2,3],4]",
        ] {
            let source = format!("[true,0,42,123456789,{tail}");
            agrees(&source);
            let (doc, tokens) = JsonDocument::parse_with_tokens(source.as_str());
            assert!(doc == JsonDocument::parse(source.as_str()), "{source}");
            assert_eq!(tokens, crate::source::scan_tokens(&source), "{source}");
        }
    }

    #[test]
    fn duplicates_after_a_mask_collision_survive_recovery() {
        for source in [
            r#"{"a":1,"a":2,"b":3,"\u0062":4}"#,
            r#"{"a":1,"a":2,"b":[0,1,2,],"\u0062":4}"#,
            r#"{"a":1,"a":2,"b":3,"\u0062":4,"b":4,}"#,
        ] {
            agrees(source);
            let value = JsonDocument::parse(source).root_value().unwrap();
            assert_eq!(value["a"], 2);
            assert_eq!(value["b"], 4);
        }
    }

    #[test]
    fn bundled_files_parse_the_same_either_way() {
        let corpus = corpus();
        assert!(corpus.len() > 1000, "the bundled corpus is missing");
        for source in corpus {
            agrees(&source);
        }
    }

    #[test]
    fn edits_parse_the_same_either_way() {
        let inserts = [
            ",",
            ",]",
            ",}",
            "}",
            "]",
            "{",
            "[",
            ":",
            "\"",
            "\\",
            "\"a\":",
            "//x\n",
            "/*",
            "\n",
            "\t",
            "\u{1}",
            "x",
            "1",
            "-",
            "01",
            "1.",
            "truex",
            "\"\\u12\"",
            " ",
        ];
        for source in corpus()
            .iter()
            .step_by(61)
            .filter(|source| source.len() < 16 * 1024)
        {
            for at in (0..source.len()).step_by(source.len() / 9 + 1) {
                if !source.is_char_boundary(at) {
                    continue;
                }
                agrees(&source[..at]);
                for insert in inserts {
                    let mut edited = source.clone();
                    edited.insert_str(at, insert);
                    agrees(&edited);
                }
            }
        }
    }

    #[test]
    fn small_documents_parse_the_same_either_way() {
        let deep = format!("{}{}", "[".repeat(130), "]".repeat(130));
        let duplicate = r#"{"a":1,"b":2,"a":3,"c":{"x":1,"x":2}}"#;
        for source in [
            "",
            "{}",
            "[]",
            "1",
            "\"s\"",
            "{\"a\":1}",
            "{\n                \"a\":\n        \"x\",\r\n\t\"b\" /* note */ : true}",
            r#"{"p":"a\nb","q":"\u0041","r" /* no colon */ 1}"#,
            r#"{"\u0061":1, "a":2, "bad":"\q"}"#,
            "[1,2,3]",
            "{\"a\":1,}",
            "[1,]",
            "{\"a\" 1}",
            "\u{feff}{}",
            "{} 1",
            "{},",
            "// c\n{}",
            "{/* c */}",
            "{\"a\":-0}",
            "{\"a\":1e5}",
            duplicate,
            &deep,
        ] {
            agrees(source);
        }
    }
}

/// Every member but the last of each name is shadowed, and reported in the
/// order of what repeats it, for small objects and ones large enough to hash.
#[test]
fn duplicate_members_shadow_all_but_the_last_in_the_order_they_repeat() {
    use super::{JsonIssueKind, SHADOWED};
    for size in [3usize, 8, 9, 20, 64, 65, 300] {
        // Names repeat at different distances; `n7` and `n70` share a head.
        let names: Vec<String> = (0..size)
            .map(|i| match i % 7 {
                0 => format!("n{}", i % 5),
                3 => format!("n{}", (i * 31) % 11),
                _ => format!("m{i}"),
            })
            .collect();
        let source = format!(
            "{{{}}}",
            names
                .iter()
                .enumerate()
                .map(|(i, name)| format!("\"{name}\": {i}"))
                .collect::<Vec<_>>()
                .join(", ")
        );
        let document = JsonDocument::parse(source.as_str());
        // The nearest earlier member of the same name, by its repetition.
        let expected: Vec<(String, usize)> = names
            .iter()
            .enumerate()
            .filter_map(|(i, name)| {
                let earlier = names[..i].iter().rposition(|other| other == name)?;
                Some((name.clone(), earlier))
            })
            .collect();
        let reported: Vec<String> = document
            .issues()
            .iter()
            .filter(|issue| issue.kind == JsonIssueKind::DuplicateKey)
            .map(|issue| {
                source[issue.span.start as usize + 1..issue.span.end as usize - 1].to_owned()
            })
            .collect();
        assert_eq!(
            reported,
            expected
                .iter()
                .map(|(name, _)| name.clone())
                .collect::<Vec<_>>(),
            "size {size}"
        );
        let shadowed = (0..size)
            .filter(|i| document.arena.nodes[1 + 2 * i].has(SHADOWED))
            .collect::<Vec<_>>();
        let mut expected_keys: Vec<usize> = expected.iter().map(|(_, i)| *i).collect();
        expected_keys.sort();
        assert_eq!(shadowed, expected_keys, "size {size}");
    }
}

#[test]
fn shared_key_edges_preserve_decoded_duplicates_and_diagnostic_order() {
    let mut entries = vec![
        r#""minecraft:variant_0099_component_enabled":-1"#.to_owned(),
        r#""minecraft:variant_0099_component_enabled":-2"#.to_owned(),
    ];
    for index in 0..128 {
        entries.push(format!(
            r#""minecraft:variant_{index:04}_component_enabled":{index}"#
        ));
    }
    entries.push(r#""minecraft:variant_000\u0032_component_enabled":200"#.to_owned());
    let source = format!("{{{}}}", entries.join(","));
    let (document, tokens) = JsonDocument::parse_with_tokens(source.as_str());
    assert_eq!(tokens, scan_tokens(&source));
    assert!(document == JsonDocument::parse(source.as_str()));
    let value = document.root_value().unwrap();
    assert_eq!(value.as_object().unwrap().len(), 128);
    assert_eq!(value["minecraft:variant_0099_component_enabled"], 99);
    assert_eq!(value["minecraft:variant_0002_component_enabled"], 200);
    let spans: Vec<_> = document
        .issues()
        .iter()
        .map(|issue| {
            assert_eq!(issue.kind, JsonIssueKind::DuplicateKey);
            issue.span.range().start
        })
        .collect();
    let first = source
        .find(r#""minecraft:variant_0099_component_enabled""#)
        .unwrap();
    let second = first + entries[0].len() + 1;
    let third = source
        .find(r#""minecraft:variant_0002_component_enabled""#)
        .unwrap();
    assert_eq!(spans, [first, second, third]);
}

#[test]
fn text_compares_alike_at_every_length_and_place() {
    use super::same_bytes;
    let text: Vec<u8> = (0..80).map(|at| b'a' + at % 23).collect();
    for len in 0..40 {
        for start in [0, 5, 80 - len] {
            assert!(same_bytes(&text, start, &text, start, len));
            for changed in 0..80 {
                let mut other = text.clone();
                other[changed] = b'!';
                assert_eq!(
                    same_bytes(&text, start, &other, start, len),
                    !(start..start + len).contains(&changed),
                    "{len} bytes at {start}, changed {changed}"
                );
            }
        }
    }
}

#[test]
fn short_and_long_text_is_written_verbatim() {
    // Text around the copied block's size, near and far from the source's end.
    for len in 0..70 {
        for text in ["x".repeat(len), "雪".repeat(len / 3)] {
            let source = format!("{{\"{text}\":[\"{text}\",1,true,\"{text}\"]}}");
            let document = JsonDocument::parse(source.as_str());
            let written = document
                .root()
                .unwrap()
                .to_json_string(JsonWriteOptions::default());
            assert_eq!(written, source);
        }
    }
}

#[test]
fn errors_about_enums_point_at_the_value() {
    #[derive(Debug, PartialEq, serde::Deserialize)]
    enum Mode {
        On,
    }
    #[derive(Debug, serde::Deserialize)]
    struct Config {
        mode: Mode,
    }
    let sound = crate::from_str::<Config>(r#"{"mode": "On"}"#).unwrap();
    assert_eq!(sound.mode, Mode::On);
    let source = r#"{"other": 1, "mode": 5}"#;
    let error = crate::from_str::<Config>(source).unwrap_err();
    let crate::JsonReadError::Data(error) = error else {
        panic!("{error}");
    };
    assert_eq!(&source[error.span.unwrap().range()], "5");
}

#[test]
fn revisions_preserve_lazy_indexes_and_release_old_sources() {
    use crate::JsonSourceIndex;
    for warm in [false, true] {
        let old: Arc<str> = r#"{"a":[{"x":"😀"}],/*next*/"z\u0065d":"ok"}"#.into();
        let weak = Arc::downgrade(&old);
        let doc = JsonDocument::parse(old.clone());
        let index = JsonSourceIndex::lazy(old);
        if warm {
            let at = doc.source().find("ok").unwrap();
            assert!(index
                .object_keys_at_offset_str(doc.source(), at)
                .contains("zed"));
        }
        let next: Arc<str> = doc.source().replace("😀", "abcd").into();
        let (updated, Some(updated_index), _) = doc
            .reparse_revision(next.clone().into(), Some(&index))
            .unwrap()
        else {
            panic!()
        };
        assert!(Arc::ptr_eq(&doc.arena, &updated.arena));
        assert_eq!(index.ready_tokens().is_some(), warm);
        assert_eq!(updated_index.ready_tokens().is_some(), warm);
        if warm {
            assert!(std::ptr::eq(index.tokens(), updated_index.tokens()));
        }
        drop((doc, index));
        assert!(weak.upgrade().is_none());
        assert_eq!(
            updated.to_buffer(true),
            JsonDocument::parse(next.clone()).to_buffer(true)
        );

        let mut current = updated;
        let mut indexed = updated_index;
        for (from, to) in [
            ("abcd", "雪😀abc"),
            ("雪😀abc", "a"),
            ("a\"}]", r#"\u0062"}]"#),
            ("\"x\"", "\"y\""),
        ] {
            let new: Arc<str> = current.source().replace(from, to).into();
            let (document, Some(tokens), _) = current
                .reparse_revision(new.clone().into(), Some(&indexed))
                .unwrap()
            else {
                panic!()
            };
            assert_eq!(document, JsonDocument::parse(new.clone()));
            assert_eq!(tokens.tokens(), scan_tokens(&new));
            let at = new.find("ok").unwrap();
            assert!(tokens.object_keys_at_offset_str(&new, at).contains("zed"));
            current = document;
            indexed = tokens;
        }
    }
}

#[test]
fn string_edit_cannot_reuse_syntax_across_delimiters_or_errors() {
    use crate::JsonSourceIndex;
    for (old, new) in [
        (r#"["abc"]"#, r#"["a"c"]"#),
        (r#"["abc"]"#, r#"["a\c"]"#),
        (r#"["abc"]"#, "[\"a\nc\"]"),
        (r#"{"a":1,"b":2}"#, r#"{"a":1,"a":2}"#),
        (r#"{"a":"\u0061"}"#, r#"{"a":"\u0062"}"#),
    ] {
        let doc = doc(old);
        let index = JsonSourceIndex::scan(old);
        if let Some((updated, tokens, _)) = doc.reparse_revision(new.into(), Some(&index)) {
            assert!(!Arc::ptr_eq(&doc.arena, &updated.arena));
            assert_eq!(updated, JsonDocument::parse(new));
            assert_eq!(tokens.unwrap().tokens(), scan_tokens(new));
        }
    }
}

#[test]
fn fixed_stride_lookup_handles_empty_children_and_nested_fallback() {
    for s in ["[]", "[{},[],null,7]", "[[1,2],{},3]", "[true,1,", "[1,,2]"] {
        let d = doc(s);
        let a = d.root().unwrap().as_array().unwrap();
        for index in (0..=a.len()).chain([usize::MAX]) {
            assert_eq!(a.get(index), a.iter().nth(index));
        }
        assert_eq!(a.last(), a.iter().last());
    }
    let source = r#"{"a~1/b":1,"a~1/b":2,"c":{},"\u2603":[]}"#;
    let d = doc(source);
    assert_eq!(&source[d.pointer_range("/a~01~1b").unwrap()], r#""a~1/b""#);
    assert!(d.pointer_range("/a~21~1b").is_none());
    assert_eq!(crate::decode_pointer_segment("~2~01~1~"), "~2~1/~");
    assert_eq!(d.to_js_json(), r#"{"a~1/b":2,"c":{},"☃":[]}"#);
}

#[test]
fn wide_merge_and_comparison_use_visible_ids_in_any_order() {
    let names = |r: Vec<usize>| {
        r.into_iter()
            .map(|i| format!(r#""samehead_key{i}_sametail":{i}"#))
            .collect::<Vec<_>>()
            .join(",")
    };
    let base = Arc::new(JsonDocument::parse(format!(
        r#"{{"samehead_key0_sametail":-1,{}}}"#,
        names((0..256).collect())
    )));
    let reversed = Arc::new(JsonDocument::parse(format!(
        "{{{}}}",
        names((0..256).rev().collect())
    )));
    assert!(base.root().unwrap().json_eq(reversed.root().unwrap()));
    let mut edited = EditedValue::document(base.clone());
    edited.merge(EditSource::document(&reversed), false);
    assert_eq!(edited.to_value(), base.root_value().unwrap());
    assert_eq!(
        edited.members().unwrap().next().unwrap().0,
        "samehead_key0_sametail"
    );
}

#[test]
fn scalar_splices_use_full_lexer_rules_without_a_wrapper() {
    for (from, to) in [
        ("1234", "1.34"),
        ("1234", "1e34"),
        ("1234", "1e+34"),
        ("1234", "14"),
        (r#""a\tb""#, r#""a\u00e9b""#),
        (r#""key""#, r#""k\u0065y""#),
    ] {
        let old = r#"{"key":"a\tb","n":1234,"next":"\n"}"#;
        let new = old.replace(from, to);
        let index = crate::JsonSourceIndex::scan(old);
        let (updated, tokens, bytes) = doc(old)
            .reparse_revision(new.as_str().into(), Some(&index))
            .unwrap();
        let (parsed, expected) = JsonDocument::parse_with_tokens(new.as_str());
        assert_eq!(updated, parsed);
        assert_eq!(tokens.unwrap().tokens(), expected);
        assert!(bytes <= to.len());
    }
}

#[test]
fn one_shift_covers_typing_and_deletion_then_rebases_for_a_new_leaf() {
    let source = r#"/*lead*/{"nested":[{"text":"start"}],"later":{"abc":1.0,"other":"tail","escaped":"\t"}}"#;
    let mut doc = doc(source);
    let mut index = crate::JsonSourceIndex::scan(source);
    let initial = doc.arena.clone();
    for (from, to, shared) in [
        ("start", "雪😀abc", true),
        ("雪😀abc", "a", true),
        ("a\"", "aé\"", true),
        ("tail", "tail++", false),
        ("abc", "new", false),
    ] {
        let new: Arc<str> = doc.source().replacen(from, to, 1).into();
        let (updated, Some(tokens), _) = doc
            .reparse_revision(new.clone().into(), Some(&index))
            .unwrap()
        else {
            panic!()
        };
        assert_eq!(Arc::ptr_eq(&updated.arena, &initial), shared);
        let fresh = JsonDocument::parse(new.clone());
        assert_eq!(tokens.tokens(), scan_tokens(&new));
        assert_eq!(updated, fresh);
        assert!(updated.root().unwrap().json_eq(fresh.root().unwrap()));
        assert_eq!(updated.root_value(), fresh.root_value());
        assert_eq!(updated.node_bytes(), fresh.node_bytes());
        assert_eq!(updated.to_buffer(true), fresh.to_buffer(true));
        assert_eq!(updated.to_js_json(), fresh.to_js_json());
        assert_eq!(
            updated.keys().collect::<Vec<_>>(),
            fresh.keys().collect::<Vec<_>>()
        );
        assert_eq!(
            updated.pointer_range("/later/other"),
            fresh.pointer_range("/later/other")
        );
        doc = updated;
        index = tokens;
    }
}

#[test]
fn an_array_does_not_read_as_a_struct() {
    #[derive(Debug, PartialEq, serde::Deserialize)]
    struct Pack {
        name: String,
    }
    #[derive(Debug, PartialEq, serde::Deserialize)]
    struct Config {
        pack: Pack,
    }
    let error = crate::from_str::<Config>(r#"{"pack": ["Example"]}"#).unwrap_err();
    assert!(
        error.to_string().contains(crate::ARRAY_FOR_OBJECT),
        "{error}"
    );
}
