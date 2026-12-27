use salp_molang::{
    execute, expression_is_static, parse, resolve_static, Lexer, MapHost, MolangHost,
    MolangLanguageService, MolangValue, TokenKind,
};

#[derive(Default)]
struct CountingHost {
    calls: usize,
}
impl MolangHost for CountingHost {
    fn get(&mut self, _: &[&str]) -> MolangValue {
        2.0.into()
    }
    fn set(&mut self, _: &[&str], _: MolangValue) {}
    fn call(&mut self, _: &[&str], args: &[MolangValue]) -> MolangValue {
        self.calls += 1;
        args.iter().map(MolangValue::number).sum::<f64>().into()
    }
}

#[test]
fn argument_storage_preserves_order_and_all_arguments() {
    for count in 0..=8 {
        let source = format!("query.outer({})", vec!["query.inner(1)"; count].join(","));
        let ast = parse(&source).expression;
        let mut host = CountingHost::default();
        assert_eq!(execute(&ast, &mut host).number(), count as f64);
        assert_eq!(host.calls, count + 1);
    }
    // Even arguments beyond a built-in's arity must be evaluated.
    let mut host = CountingHost::default();
    let ast = parse("math.abs(-2, query.extra(3))").expression;
    assert_eq!(execute(&ast, &mut host).number(), 2.0);
    assert_eq!(host.calls, 1);
}

#[test]
fn folding_preserves_host_calls_and_randomness() {
    for source in [
        "query.tick(1)*0",
        "0/query.tick(1)",
        "query.tick(1)-query.tick(1)",
        "query.tick(1)+query.tick(1)",
    ] {
        let ast = parse(source).expression;
        let folded = resolve_static(&ast);
        let mut original = CountingHost::default();
        let mut optimized = CountingHost::default();
        assert_eq!(
            execute(&ast, &mut original),
            execute(&folded, &mut optimized),
            "{source}"
        );
        assert_eq!(original.calls, optimized.calls, "{source}");
    }
    for name in ["random", "random_integer", "die_roll", "die_roll_integer"] {
        let ast = parse(&format!("math.{name}(2,3,4)")).expression;
        assert!(!expression_is_static(&ast));
        assert!(!expression_is_static(&resolve_static(&ast)));
    }
}

#[test]
fn lazy_lexer_text_survives_peeking_and_escaped_strings() {
    let mut lexer = Lexer::default();
    lexer.init("QuErY.Next 'a\\\'b' VARIABLE.Other");
    assert_eq!(lexer.next_token(true), TokenKind::Ident);
    assert_eq!(lexer.token_text(), Some("query"));
    assert_eq!(lexer.peek_ahead(), TokenKind::Dot);
    assert_eq!(lexer.token_text(), Some("query"));
    lexer.consume();
    lexer.consume();
    assert_eq!(lexer.next_token(true), TokenKind::Ident);
    assert_eq!(lexer.token_text(), Some("next"));
    lexer.consume();
    assert_eq!(lexer.next_token(true), TokenKind::String);
    assert_eq!(lexer.token_text(), Some("a\\\'b"));
}

#[test]
fn completion_cache_tracks_schema_and_version_changes() {
    let mut service = MolangLanguageService::default();
    let source = "custom";
    let parsed = parse(source);
    service
        .schema
        .symbols
        .insert("custom.symbol".into(), "Custom documentation".into());
    assert!(service
        .completions_parsed(source, lsp_types::Position::new(0, 6), &parsed)
        .iter()
        .any(|item| item.label == "custom.symbol"));
    let old = service.clone().with_target_version(Some("1.0.0".into()));
    let new = service.clone().with_target_version(Some("1.26.0".into()));
    let source = "query.";
    let parsed = parse(source);
    assert!(
        old.completions_parsed(source, lsp_types::Position::new(0, 6), &parsed)
            .len()
            < new
                .completions_parsed(source, lsp_types::Position::new(0, 6), &parsed)
                .len()
    );
}

#[test]
fn nested_host_updates_preserve_siblings() {
    let mut host = MapHost::default();
    let path = ["variable", "object", "value"];
    host.set(&path, 1.0.into());
    host.set(
        &["variable", "sibling"],
        MolangValue::Array(vec![4.0.into(); 16]),
    );
    host.set(&path, 2.0.into());
    assert_eq!(host.get(&path), 2.0.into());
    assert_eq!(
        host.get(&["variable", "sibling"]),
        MolangValue::Array(vec![4.0.into(); 16])
    );
    let long = ["variable".into(), "x".repeat(256)];
    host.insert(long.join("."), 5.0);
    assert_eq!(
        host.get(&long.iter().map(String::as_str).collect::<Vec<_>>()),
        5.0.into()
    );
    host.set(
        &long.iter().map(String::as_str).collect::<Vec<_>>(),
        6.0.into(),
    );
    assert_eq!(
        host.get(&long.iter().map(String::as_str).collect::<Vec<_>>()),
        6.0.into()
    );
}

#[test]
fn expression_parser_matches_editor_parser_without_metadata() {
    for source in [
        "Q.LIFE_TIME",
        "_local2.RETURN",
        "v._",
        "v.1",
        "v.",
        "v..x",
        "v.x + ) @ ; 'unterminated",
        "v. @ x + q. foo",
        "v.x.y. z",
        "1 + ) é #",
        "q.é",
        "variable . hand_bob",
        "true.x",
        "FALSE.x",
        "null.x",
        "return.x",
        "break.x",
        "continue.x",
        "loop.x",
        "for_each.x",
        "q.one.two(1).three + v.field",
        "1+2*3",
        "VARIABLE.Mixed=2;return variable.mixed;",
        "math.abs(query.value())",
        "\"invalid\"",
        "'unterminated",
        "loop(2,{t.x=t.x+1;});return t.x;",
        "return 1",
    ] {
        let editor = parse(source);
        let runtime = salp_molang::parse_expression(source);
        assert_eq!(editor.expression, runtime, "{source}");
        assert_eq!(
            editor
                .diagnostics()
                .iter()
                .map(|d| (d.message(), &d.span))
                .collect::<Vec<_>>(),
            runtime
                .issues()
                .iter()
                .map(|d| (d.message(), &d.span))
                .collect::<Vec<_>>(),
            "{source}"
        );
    }
}

#[test]
fn variable_index_matches_editor_reads_and_writes() {
    for source in [
        "v.x",
        "VARIABLE.speed_2",
        "V.Mixed",
        "v.3",
        "v.é",
        "v.speed++",
        "v.speed-- + v.acceleration",
        "v.speed = q.speed * 2;",
        "v.x = math.sin(query.life_time)+2;return variable.x;",
        "v.x = math.clamp(v.x, 0, 1); v.y = (v.x + v.z) / 3;",
        "v.x + v.y * v.z",
        "v.x = math.max((v.y + 1),math.min(v.a,v.b));",
        "v.x = q.time();",
        "v.x = v.y = v.z",
        "v.x == v.y",
        "v.x ? v.y : v.z",
        "v.x = (v.y,v.z)",
        "v.x = q.f(v.y,)",
        "v.x =",
        "v.x = @ v.y",
        "v.x = 'v.no'",
        "v.x = c.owning_entity->v.speed",
        "v.x + v.y++",
        "v.x = math.sin(v.y).z",
        "v.x = loop(2,{v.y++;})",
        "v.x = v.y",
        "v . x",
        "v.x.extra",
        "q.x",
        "c.owning_entity->v.speed",
        "v.x + @ ; 'unterminated",
    ] {
        let editor = parse(source);
        let variables = salp_molang::VariableExpression::parse(source);
        assert_eq!(
            variables.variable_accesses().collect::<Vec<_>>(),
            editor.expression.variable_accesses(),
            "{source}"
        );
        assert_eq!(
            variables.redirected_variable_accesses(),
            editor.expression.redirected_variable_accesses(),
            "{source}"
        );
    }
}

#[test]
fn map_host_finds_values_however_they_were_stored() {
    for others in [0, 20] {
        let mut host: MapHost = (0..others).map(|n| (format!("other.{n}"), 1.0)).collect();
        assert_eq!(host.get(&["v", "x", "y"]), MolangValue::Null);
        let inner = MolangValue::Object([("y".to_owned(), 2.0.into())].into());
        host.insert("v", MolangValue::Object([("x".to_owned(), inner)].into()));
        let ast = parse("v.x.y").expression;
        assert_eq!(execute(&ast, &mut host).number(), 2.0);
        // Roots need not be single names.
        host.insert(
            "a.b",
            MolangValue::Object([("c".to_owned(), 3.0.into())].into()),
        );
        assert_eq!(host.get(&["a.b", "c"]), 3.0.into());
        // A dotted key wins over a member.
        host.insert("v.x.y", 4.0);
        assert_eq!(execute(&ast, &mut host).number(), 4.0);
        assert_eq!(host.remove("v.x.y"), Some(4.0.into()));
        assert_eq!(execute(&ast, &mut host).number(), 2.0);

        let mut host: MapHost = (0..others).map(|n| (format!("other.{n}"), 1.0)).collect();
        host.set(&["t", "new", "z"], 5.0.into());
        assert_eq!(host.get(&["t", "new", "z"]), 5.0.into());
    }
}
