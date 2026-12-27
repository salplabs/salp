use salp_molang::{execute, parse, parse_strict, Lexer, MapHost, MolangValue, TokenKind};
use serde_json::Value;

fn kind_from_str(kind: &str) -> TokenKind {
    match kind {
        "Whitespace" => TokenKind::Whitespace,
        "Invalid" => TokenKind::Invalid,
        "And" => TokenKind::And,
        "Or" => TokenKind::Or,
        "Star" => TokenKind::Star,
        "Plus" => TokenKind::Plus,
        "Minus" => TokenKind::Minus,
        "Slash" => TokenKind::Slash,
        "Dot" => TokenKind::Dot,
        "Comma" => TokenKind::Comma,
        "Colon" => TokenKind::Colon,
        "Semi" => TokenKind::Semi,
        "Lt" => TokenKind::Lt,
        "Gt" => TokenKind::Gt,
        "Eq" => TokenKind::Eq,
        "Question" => TokenKind::Question,
        "Bang" => TokenKind::Bang,
        "LParen" => TokenKind::LParen,
        "RParen" => TokenKind::RParen,
        "LBracket" => TokenKind::LBracket,
        "RBracket" => TokenKind::RBracket,
        "LBrace" => TokenKind::LBrace,
        "RBrace" => TokenKind::RBrace,
        "Number" => TokenKind::Number,
        "Ident" => TokenKind::Ident,
        "String" => TokenKind::String,
        "Arrow" => TokenKind::Arrow,
        "EqEq" => TokenKind::EqEq,
        "NotEq" => TokenKind::NotEq,
        "Lte" => TokenKind::Lte,
        "Gte" => TokenKind::Gte,
        "Coalesce" => TokenKind::Coalesce,
        "PlusPlus" => TokenKind::PlusPlus,
        "MinusMinus" => TokenKind::MinusMinus,
        "Eof" => TokenKind::Eof,
        other => panic!("unknown token kind: {other}"),
    }
}

fn assert_token_start_end(lexer: &Lexer, expected_start: i64, expected_end: i64) {
    assert_eq!(lexer.token_start(), expected_start as isize);
    assert_eq!(lexer.token_end(), expected_end as isize);
}

fn run_lexer_action(lexer: &mut Lexer, action: &Value) {
    let op = action
        .get("op")
        .and_then(Value::as_str)
        .expect("action.op string");

    match op {
        "next_token" => {
            let skip_whitespace = action
                .get("skip_whitespace")
                .and_then(Value::as_bool)
                .expect("action.skip_whitespace bool");
            let expected_kind = action
                .get("expect_kind")
                .and_then(Value::as_str)
                .expect("action.expect_kind string");
            let got = lexer.next_token(skip_whitespace);
            assert_eq!(got, kind_from_str(expected_kind));

            if let Some(expect_text) = action.get("expect_text").and_then(Value::as_str) {
                assert_eq!(lexer.token_text(), Some(expect_text));
            }
            if let Some(expect_number) = action.get("expect_number").and_then(Value::as_f64) {
                assert_eq!(lexer.token_number(), Some(expect_number));
            }
            if let (Some(start), Some(end)) = (action.get("expect_start"), action.get("expect_end"))
            {
                let start = start.as_i64().expect("expect_start i64");
                let end = end.as_i64().expect("expect_end i64");
                assert_token_start_end(lexer, start, end);
            }
            if let Some(len) = action.get("expect_diagnostics_len").and_then(Value::as_u64) {
                assert_eq!(lexer.diagnostics.len(), len as usize);
            }
        }
        "consume" => {
            let got = lexer.consume();
            if let Some(expected_kind) = action.get("expect_kind").and_then(Value::as_str) {
                assert_eq!(got, kind_from_str(expected_kind));
            }
        }
        "init" => {
            let source = action
                .get("source")
                .and_then(Value::as_str)
                .expect("action.source string");
            lexer.init(source);
        }
        "consume_first_token_expect_kind" => {
            let skip_whitespace = action
                .get("skip_whitespace")
                .and_then(Value::as_bool)
                .expect("action.skip_whitespace bool");
            let expected_kind = action
                .get("expect_kind")
                .and_then(Value::as_str)
                .expect("action.expect_kind string");
            assert!(
                skip_whitespace,
                "consume_first_token_expect_kind requires skip_whitespace=true"
            );
            let got = lexer.consume();
            assert_eq!(got, kind_from_str(expected_kind));
        }
        "peek_ahead" => {
            let expected_kind = action
                .get("expect_kind")
                .and_then(Value::as_str)
                .expect("action.expect_kind string");
            assert_eq!(lexer.peek_ahead(), kind_from_str(expected_kind));
        }
        "assert_diagnostics_len" => {
            let len = action
                .get("len")
                .and_then(Value::as_u64)
                .expect("action.len u64");
            assert_eq!(lexer.diagnostics.len(), len as usize);
        }
        "assert_token_start_end_text_cleared" => {
            assert_eq!(lexer.token_start(), -1);
            assert_eq!(lexer.token_end(), -1);
            assert_eq!(lexer.token_text(), None);
        }
        other => panic!("unknown lexer action op: {other}"),
    }
}

#[test]
fn lexer_matches_fixture_actions() {
    let fixture: Value = serde_json::from_str(include_str!("fixtures/tokenizer.json"))
        .expect("tokenizer.json valid JSON");

    let cases = fixture["cases"]
        .as_array()
        .expect("tokenizer.json.cases array");

    for case in cases {
        let source = case
            .get("source")
            .or_else(|| case.get("source_initial"))
            .and_then(Value::as_str)
            .expect("case.source or case.source_initial");
        let mut lexer = Lexer::default();
        lexer.init(source);

        for action in case["actions"].as_array().expect("case.actions array") {
            run_lexer_action(&mut lexer, action);
        }
    }
}

#[test]
fn lexer_additional_cases_from_fixture() {
    let fixture: Value = serde_json::from_str(include_str!("fixtures/tokenizer.json"))
        .expect("tokenizer.json valid JSON");

    let extra = fixture["extra_cases"]
        .as_array()
        .expect("tokenizer.json.extra_cases array");

    for case in extra {
        let name = case["name"].as_str().unwrap_or("unnamed");

        if case.get("expected_number").is_some() {
            let source = case["source"].as_str().expect("source");
            let expected = case["expected_number"].as_f64().expect("expected_number");
            let expression = parse_strict(source, name).unwrap();
            let mut host = MapHost::default();
            assert_eq!(
                execute(&expression, &mut host),
                MolangValue::Number(expected),
                "{name}"
            );
            continue;
        }

        if let Some(cases) = case.get("cases").and_then(Value::as_array) {
            for inner in cases {
                let source = inner[0].as_str().expect("inner[0]");
                let expected = inner[1].as_f64().expect("inner[1]");
                let expression = parse_strict(source, name).unwrap();
                let mut host = MapHost::default();
                assert_eq!(
                    execute(&expression, &mut host),
                    MolangValue::Number(expected),
                    "{name}::{source}"
                );
            }
            continue;
        }

        if let Some(sources) = case.get("sources").and_then(Value::as_array) {
            for source_v in sources {
                let source = source_v.as_str().expect("source");
                assert!(
                    !parse(source).diagnostics().is_empty(),
                    "expected parse diagnostics to be non-empty for {name}: {source}"
                );
            }
            continue;
        }

        panic!("unhandled lexer extra_case fixture: {name}");
    }
}

#[test]
fn identifiers_ending_in_underscores_allow_postfix_operators() {
    for (source, expected) in [("v.x_++", 2.0), ("v.x_--", 0.0)] {
        let expression = parse_strict(source, "test").unwrap();
        let mut host = MapHost::default();
        host.insert("v.x_", 1.0);
        assert_eq!(execute(&expression, &mut host), MolangValue::Number(1.0));
        assert_eq!(host.values()["v.x_"], MolangValue::Number(expected));
    }
}

#[test]
fn subtraction_of_a_negated_operand_is_not_postfix() {
    for source in ["v.x_--(1)", "v.x_--v.y", "v.x_-- v.y"] {
        let expr = parse_strict(source, "test").unwrap();
        let mut host = MapHost::default();
        host.insert("v.x_", 1.0);
        host.insert("v.y", 1.0);
        assert_eq!(
            execute(&expr, &mut host),
            MolangValue::Number(2.0),
            "{source}"
        );
        assert_eq!(host.values()["v.x_"], MolangValue::Number(1.0));
    }
}

#[test]
fn negated_arrays_and_blocks_do_not_decrement_the_left_operand() {
    for source in ["v.x_--[1]", "v.x_--{1;}"] {
        let expr = parse_strict(source, "test").unwrap();
        let mut host = MapHost::default();
        host.insert("v.x_", 4.0);
        execute(&expr, &mut host);
        assert_eq!(host.values()["v.x_"], MolangValue::Number(4.0), "{source}");
    }
}
