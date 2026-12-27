use salp_molang::{
    execute, parse_strict, transform_custom_syntax, try_transform_custom_syntax, MapHost,
    MolangHost, MolangValue,
};

#[derive(Default)]
struct FunctionHost(MapHost);
impl MolangHost for FunctionHost {
    fn get(&mut self, path: &[&str]) -> MolangValue {
        self.0.get(path)
    }
    fn set(&mut self, path: &[&str], value: MolangValue) {
        self.0.set(path, value)
    }
    fn call(&mut self, path: &[&str], args: &[MolangValue]) -> MolangValue {
        match path.join(".").as_str() {
            "test" | "math.add" => (args[0].number() + args[1].number()).into(),
            "query.get_position" => 0.0.into(),
            _ => MolangValue::Null,
        }
    }
}

#[test]
fn parsed_asts_resolve_the_current_host_values() {
    let expression = parse_strict("v.value", "test").unwrap();
    let mut host = MapHost::default();
    host.insert("v.value", 1.0);
    assert_eq!(execute(&expression, &mut host), MolangValue::Number(1.0));
    host.insert("v.value", 2.0);
    assert_eq!(execute(&expression, &mut host), MolangValue::Number(2.0));
}

#[test]
fn transformed_postfix_preserves_value_and_updates_storage() {
    for (source, path, initial, expected) in
        [("v.x++", "v.x", 5.0, 6.0), ("v.y--*2", "v.y", 4.0, 3.0)]
    {
        let expression = transform_custom_syntax(&parse_strict(source, "test").unwrap());
        let mut host = MapHost::default();
        host.insert(path, initial);
        execute(&expression, &mut host);
        assert_eq!(host.values()[path], MolangValue::Number(expected));
    }
}

#[test]
fn postfix_updates_array_slots() {
    let expression = transform_custom_syntax(&parse_strict("v.array[0]++", "test").unwrap());
    let mut host = MapHost::default();
    host.insert("v.array", MolangValue::Array(vec![2.0.into()]));
    assert_eq!(execute(&expression, &mut host), MolangValue::Number(2.0));
    assert_eq!(
        host.values()["v.array"],
        MolangValue::Array(vec![3.0.into()])
    );
}

#[test]
fn ports_basic_molang_execution_table() {
    for (source, expected) in [
        ("(0.5f)+1", MolangValue::Number(1.5)),
        ("true&&false", MolangValue::Number(0.0)),
        ("-4+3", MolangValue::Number(-1.0)),
        ("1+1*2", MolangValue::Number(3.0)),
        ("0<=0", MolangValue::Number(1.0)),
        ("0==0", MolangValue::Number(1.0)),
        ("0!=0", MolangValue::Number(0.0)),
        ("4/2==2", MolangValue::Number(1.0)),
        ("0?1:2", MolangValue::Number(2.0)),
        ("(0?1:2)?3:4", MolangValue::Number(3.0)),
        ("1??2", MolangValue::Number(1.0)),
    ] {
        let expression = parse_strict(source, "test").unwrap();
        assert_eq!(
            execute(&expression, &mut MapHost::default()),
            expected,
            "{source}"
        );
    }
}

#[test]
fn ports_loop_break_continue_and_for_each_cases() {
    let mut host = MapHost::default();
    let expression = parse_strict("v.x=0;loop(10,{v.x=v.x+1;});return v.x;", "test").unwrap();
    assert_eq!(execute(&expression, &mut host), MolangValue::Number(10.0));

    let mut host = MapHost::default();
    host.insert(
        "texture.skin_id",
        MolangValue::Array(
            (1..=10)
                .map(|number| MolangValue::Number(number as f64))
                .collect(),
        ),
    );
    let expression = parse_strict("t.total=0;for_each(t.current,texture.skin_id,{math.mod(t.current,2)?continue;t.total=t.total+t.current;});return t.total;", "test").unwrap();
    assert_eq!(execute(&expression, &mut host), MolangValue::Number(30.0));
}

#[test]
fn ports_host_function_call_cases() {
    let mut host = FunctionHost::default();
    for (source, expected) in [
        ("test(1+1,3+3)", 8.0),
        ("math.add(1,5)", 6.0),
        ("2+math.pow(2,3)", 10.0),
        ("query.get_position(0)>=0&&query.get_position(0)<=0", 1.0),
    ] {
        assert_eq!(
            execute(&parse_strict(source, "test").unwrap(), &mut host),
            MolangValue::Number(expected),
            "{source}"
        );
    }
}

#[test]
fn rejects_non_assignable_postfix_targets() {
    let expression = parse_strict("5++", "test").unwrap();
    assert!(try_transform_custom_syntax(&expression).is_err());
}

/// Expressions of the MolangJS reference suite whose results Bedrock shares.
/// They run in order on one host, so later ones read earlier variables.
#[test]
fn evaluates_the_reference_expressions() {
    let mut host = MapHost::default();
    host.insert("variable.value", 2.0);
    host.insert("variable.nothing", 0.0);
    host.insert("query.item_x", "diamond");
    for (source, expected) in [
        ("18 - 2 * -0.5", 19.0),
        ("10 * -0.2f", -2.0),
        ("12 / 2 / 2", 3.0),
        ("-1 - -2", 1.0),
        ("true ? 10", 10.0),
        ("false ? 5 : 10", 10.0),
        ("!variable.value ? 100 : (10 + !variable.nothing)", 11.0),
        ("Math.copy_sign(-5, 30) + Math.sign(-100)", 4.0),
        ("temp.test = 4; return temp.test; return 5;", 4.0),
        ("Math.pow(Math.clamp(500, 0, 3), 2)", 9.0),
        ("Math.lerprotate(10, 380, 0.5) + Math.lerprotate(50, -10, 0.25)", 380.0),
        ("math.min_angle(360*-20 + 20) + math.min_angle(359)", 19.0),
        (
            "math.inverse_lerp(10, 50, 20) == 0.25 ? Math.round(Math.ease_out_cubic(4, 100, 0.6))",
            94.0,
        ),
        ("Math.round(Math.acos(-1) + Math.atan2(2, 4))", 207.0),
        ("(variable.non_existent ?? 3) + (variable.value ?? 9)", 5.0),
        ("(query.item_x == 'diamond')*2 + (query.item_x == 'coal')*3", 2.0),
        ("Math.pow()", 1.0),
        ("null + non_existant_function() + query.not_a_query(1, 2) + 40", 40.0),
        ("v.test = 2; (v.test > 1) ? { v.test = v.test + 3; }; return v.test * 2;", 10.0),
        ("v.test", 5.0),
        (
            "v.count = 0; true ? { loop(10, { v.count = v.count + 1; v.count == 5 ? break; }); }; return v.count;",
            5.0,
        ),
        ("t.r = 10; false ? { true ? { t.r = 1; } : { t.r = 0.5; }; }; return t.r;", 10.0),
        (
            "v.count = 0; true ? { loop(8, { v.count = v.count + 1; true ? continue : break; v.count = v.count + 1; }); }; return v.count;",
            8.0,
        ),
        (
            "v.count = 0; true ? { loop(10, { v.count = v.count + 1; v.count == 5 ? return v.count * 11; }); }; return v.count;",
            55.0,
        ),
    ] {
        let expression = parse_strict(source, "reference").unwrap();
        // The second run prepares a plan.
        for _ in 0..2 {
            assert_eq!(execute(&expression, &mut host).number(), expected, "{source}");
        }
    }
}

#[test]
fn indexed_postfix_reads_and_writes_the_same_slot() {
    let expression = parse_strict("v.a[v.i++]++", "test").unwrap();
    for ast in [
        &expression,
        &try_transform_custom_syntax(&expression).unwrap(),
    ] {
        let mut host = MapHost::default();
        host.insert("v.i", 0.0);
        host.insert("v.a", MolangValue::Array(vec![10.0.into(), 20.0.into()]));
        assert_eq!(execute(ast, &mut host), MolangValue::Number(10.0));
        assert_eq!(host.values()["v.i"], MolangValue::Number(1.0));
        assert_eq!(
            host.values()["v.a"],
            MolangValue::Array(vec![11.0.into(), 20.0.into()])
        );
    }
}

#[test]
fn indexed_postfix_preserves_index_writes_in_the_same_array() {
    let expression = parse_strict("v.a[v.a[1]++]++", "test").unwrap();
    for ast in [
        &expression,
        &try_transform_custom_syntax(&expression).unwrap(),
    ] {
        let mut host = MapHost::default();
        host.insert("v.a", MolangValue::Array(vec![10.0.into(), 0.0.into()]));
        assert_eq!(execute(ast, &mut host), MolangValue::Number(10.0));
        assert_eq!(
            host.values()["v.a"],
            MolangValue::Array(vec![11.0.into(), 1.0.into()])
        );
    }
}

#[test]
fn lowered_postfix_calls_the_index_query_once() {
    #[derive(Default)]
    struct NextHost {
        data: MapHost,
        calls: u32,
    }
    impl MolangHost for NextHost {
        fn get(&mut self, path: &[&str]) -> MolangValue {
            self.data.get(path)
        }
        fn set(&mut self, path: &[&str], value: MolangValue) {
            self.data.set(path, value)
        }
        fn call(&mut self, path: &[&str], _: &[MolangValue]) -> MolangValue {
            assert_eq!(path, ["q", "next"]);
            self.calls += 1;
            f64::from(self.calls - 1).into()
        }
    }
    let expression = parse_strict("v.a[q.next()]++", "test").unwrap();
    let lowered = try_transform_custom_syntax(&expression).unwrap();
    assert!(!lowered.to_string().contains("++"));
    for ast in [
        &lowered,
        &parse_strict(&lowered.to_string(), "test").unwrap(),
    ] {
        let mut host = NextHost::default();
        host.data.insert(
            "v.a",
            MolangValue::Array(vec![10.0.into(), 20.0.into(), 30.0.into()]),
        );
        assert_eq!(execute(ast, &mut host), MolangValue::Number(10.0));
        assert_eq!(host.calls, 1);
        assert_eq!(
            host.data.values()["v.a"],
            MolangValue::Array(vec![11.0.into(), 20.0.into(), 30.0.into()])
        );
    }
}

#[test]
fn lowering_does_not_replace_a_temporary_array_with_an_object() {
    let expr = parse_strict("t[v.i]++", "test").unwrap();
    assert!(try_transform_custom_syntax(&expr).is_err());
    assert!(salp_molang::try_lower_custom_syntax(&expr).is_err());
    let mut host = MapHost::default();
    host.insert("t", MolangValue::Array(vec![10.0.into(), 20.0.into()]));
    host.insert("v.i", 0.0);
    let lowered = transform_custom_syntax(&expr);
    assert_eq!(execute(&lowered, &mut host), MolangValue::Number(10.0));
    assert_eq!(
        host.values()["t"],
        MolangValue::Array(vec![11.0.into(), 20.0.into()])
    );
}

#[test]
fn dynamic_index_inside_a_function_preserves_the_callers_temp() {
    let source = "function('bump','i',{v.a[arg.i]++;});t.v0__m0=7;f.bump(0);return t.v0__m0;";
    let lowered = salp_molang::lower_custom_syntax_strict(source, "test").unwrap();
    let mut host = MapHost::default();
    host.insert("v.a", MolangValue::Array(vec![10.0.into()]));
    assert_eq!(execute(&lowered, &mut host), MolangValue::Number(7.0));
    assert_eq!(host.values()["v.a"], MolangValue::Array(vec![11.0.into()]));
}

#[test]
fn static_index_does_not_require_a_temporary() {
    for source in ["t[(0)]++", "t[1+0]++"] {
        let expr = parse_strict(source, "test").unwrap();
        let lowered = try_transform_custom_syntax(&expr).unwrap();
        let run = |expression| {
            let mut host = MapHost::default();
            host.insert("t", MolangValue::Array(vec![10.0.into(), 20.0.into()]));
            (execute(expression, &mut host), host.values()["t"].clone())
        };
        assert_eq!(run(&expr), run(&lowered));
        assert_eq!(
            run(&expr),
            run(&salp_molang::try_lower_custom_syntax(&expr).unwrap())
        );
    }
}

#[test]
fn lowered_postfix_preserves_the_original_value() {
    for source in [
        "v.a[0]++",
        "v.x--",
        "return v.a[0]++;",
        "v.old=v.x--;return v.old;",
        "return v.a[v.i++]++ == 'red';",
        "return v.a[0]++ == v.x--;",
    ] {
        let expr = parse_strict(source, "test").unwrap();
        let run = |ast| {
            let mut host = MapHost::default();
            host.insert("v.a", MolangValue::Array(vec!["red".into()]));
            host.insert("v.x", "red");
            host.insert("v.i", 0.0);
            let result = execute(ast, &mut host);
            (
                result,
                host.values()["v.a"].clone(),
                host.values()["v.x"].clone(),
                host.values()["v.i"].clone(),
            )
        };
        let expected = run(&expr);
        let lowered = try_transform_custom_syntax(&expr).unwrap();
        assert_eq!(run(&lowered), expected, "{source}");
        let text = lowered.to_string();
        assert_eq!(
            run(&parse_strict(&text, "test").unwrap()),
            expected,
            "{text}"
        );
    }
}

#[test]
fn consumed_postfix_needs_an_unused_temp_namespace() {
    for source in [
        "return t[0]++;",
        "v.x=temp[0]--;",
        "return math.sin(t[1]++);",
        "return 2*t[0]++;",
    ] {
        let expr = parse_strict(source, "test").unwrap();
        let err = salp_molang::try_lower_custom_syntax(&expr).unwrap_err();
        assert_eq!(
            err.diagnostics[0].kind,
            salp_molang::CustomDiagnosticKind::TemporaryConflict
        );
    }
    let expr = parse_strict("v.x=1;\nreturn t[0]++;", "test").unwrap();
    let err = salp_molang::try_lower_custom_syntax(&expr).unwrap_err();
    assert!(err.diagnostics[0].message.starts_with("Line 2:"));
    for source in ["t[0]++;", "temp[0]--;return 1;"] {
        let expr = parse_strict(source, "test").unwrap();
        assert!(salp_molang::try_lower_custom_syntax(&expr).is_ok());
    }
}

#[test]
fn imported_postfix_uses_reachable_paths_and_safe_diagnostics() {
    let literal = parse_strict("1", "test").unwrap();
    let replaced = salp_molang::walk(&literal, &mut |_| {
        Some(parse_strict("return t[0]++;", "other").unwrap())
    });
    let err = salp_molang::try_lower_custom_syntax(&replaced).unwrap_err();
    assert_eq!(
        err.diagnostics[0].kind,
        salp_molang::CustomDiagnosticKind::TemporaryConflict
    );
    let replaced = salp_molang::walk(&replaced, &mut |node| {
        matches!(node.kind(), salp_molang::MolangKind::Path(_))
            .then(|| parse_strict("v.a", "other").unwrap())
    });
    assert!(salp_molang::try_lower_custom_syntax(&replaced).is_ok());
}

#[test]
fn postfix_in_a_macro_uses_the_callers_value_context() {
    for source in [
        "function('bump','i',{t[0]++;});f.bump(0);return 1;",
        "function('bump','i',{t[0]++;});return 1;",
        "function('bump','i',{arg.i;});f.bump(t[0]++);return 1;",
    ] {
        salp_molang::lower_custom_syntax_strict(source, "test").unwrap();
    }
    let source = "function('bump','i',{t[0]++;});return f.bump(0);";
    assert!(salp_molang::lower_custom_syntax_strict(source, "test").is_err());
}

#[test]
fn shared_macro_loop_input_keeps_the_postfix_value() {
    let source =
        "function('each','x',{for_each(v.item,arg.x,arg.x);});f.each(v.a++);return v.item;";
    let lowered = salp_molang::lower_custom_syntax_strict(source, "test").unwrap();
    let mut host = MapHost::default();
    host.insert("v.a", MolangValue::Array(vec!["red".into()]));
    assert_eq!(execute(&lowered, &mut host), MolangValue::from("red"));
}

#[test]
fn scalar_temporary_postfix_reports_a_conflict() {
    for source in ["t++", "temp--"] {
        let expr = parse_strict(source, "test").unwrap();
        let err = salp_molang::try_lower_custom_syntax(&expr).unwrap_err();
        assert_eq!(
            err.diagnostics[0].kind,
            salp_molang::CustomDiagnosticKind::TemporaryConflict
        );
    }
}

#[test]
fn extracted_postfix_is_an_expression_even_when_the_return_was_terminated() {
    let extract = |source| {
        let doc = parse_strict(source, "test").unwrap();
        let salp_molang::MolangKind::Return(operand) = doc.root().kind() else {
            panic!("expected return");
        };
        operand.to_owned()
    };
    let lowered = salp_molang::try_lower_custom_syntax(&extract("return v.x++;")).unwrap();
    let mut host = MapHost::default();
    host.insert("v.x", "red");
    assert_eq!(execute(&lowered, &mut host), MolangValue::from("red"));
    assert!(salp_molang::try_lower_custom_syntax(&extract("return t++;")).is_err());
}

#[test]
fn redirected_postfix_can_discard_its_value() {
    let expr = parse_strict("c.owner->t[0]++;return 1;", "test").unwrap();
    salp_molang::try_lower_custom_syntax(&expr).unwrap();
    let expr = parse_strict("return c.owner->t[0]++;", "test").unwrap();
    assert!(salp_molang::try_lower_custom_syntax(&expr).is_err());
}

#[test]
fn coalesced_postfix_can_discard_its_value() {
    let expr = parse_strict("v.missing??t[0]++;return 1;", "test").unwrap();
    salp_molang::try_lower_custom_syntax(&expr).unwrap();
    for source in ["return v.missing??t[0]++;", "t[0]++??1;return 1;"] {
        let expr = parse_strict(source, "test").unwrap();
        assert!(salp_molang::try_lower_custom_syntax(&expr).is_err());
    }
}
