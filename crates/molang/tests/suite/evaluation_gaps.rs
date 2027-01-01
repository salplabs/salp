use salp_molang::{execute, parse_strict, try_execute, MapHost, MolangValue};

#[test]
fn assignment_creates_missing_intermediate_objects() {
    let mut host = MapHost::default();
    let expression = parse_strict("v.created.value = 3; return v.created.value;", "test").unwrap();
    assert_eq!(execute(&expression, &mut host), MolangValue::Number(3.0));

    // MolangJS materializes intermediate objects: `v.created` must exist as an object.
    let v_root = host.values().get("v").cloned().unwrap_or(MolangValue::Null);
    let created = match v_root {
        MolangValue::Object(map) => map.get("created").cloned().unwrap_or(MolangValue::Null),
        other => panic!("expected v to be an object, got {other:?}"),
    };
    match created {
        MolangValue::Object(map) => assert_eq!(map.get("value"), Some(&MolangValue::Number(3.0))),
        other => panic!("expected v.created to be an object, got {other:?}"),
    }
}

#[test]
fn top_level_null_coerces_to_zero() {
    let mut host = MapHost::default();
    let expression = parse_strict("v.missing", "test").unwrap();
    assert_eq!(execute(&expression, &mut host), MolangValue::Number(0.0));
}

#[test]
fn loop_nan_returns_runtime_error() {
    let mut host = MapHost::default();
    let expression = parse_strict("loop(math.sqrt(-1), { return 1; });", "test").unwrap();
    let error = try_execute(&expression, &mut host).expect_err("nan loop count");
    assert!(
        error
            .message
            .contains("First loop() argument must be of type number"),
        "{}",
        error.message
    );
}

#[test]
fn loop_too_large_returns_runtime_error() {
    let mut host = MapHost::default();
    let expression = parse_strict("loop(1025, { return 1; });", "test").unwrap();
    let error = try_execute(&expression, &mut host).expect_err("oversized loop");
    assert!(
        error.message.contains("Cannot loop more than 1024x times"),
        "{}",
        error.message
    );
}

#[test]
fn loop_non_integer_count_uses_ceil_like_typescript() {
    let mut host = MapHost::default();
    let expression = parse_strict(
        "t.count = 0; loop(2.5, { t.count = t.count + 1; }); return t.count;",
        "test",
    )
    .unwrap();
    assert_eq!(execute(&expression, &mut host), MolangValue::Number(3.0));
}

#[test]
fn array_growth_is_bounded() {
    let mut host = MapHost::default();
    host.insert("v.list", MolangValue::Array(vec![1.0.into()]));
    for source in [
        "v.list[math.exp(1000)] = 2;",
        "v.list[1000000000000000000] = 2;",
        "v.list[65536]++;",
    ] {
        let expression = parse_strict(source, "test").unwrap();
        let error = try_execute(&expression, &mut host).expect_err(source);
        assert_eq!(error.message, "Cannot grow an array beyond 65536 elements");
    }
    let expression = parse_strict("v.list[2] = 3; return v.list[2] + v.list[0];", "test").unwrap();
    assert_eq!(
        try_execute(&expression, &mut host).unwrap(),
        MolangValue::Number(4.0)
    );
}

#[test]
fn nested_invalid_loop_stops_evaluation() {
    for (count, message) in [
        ("1025", "Cannot loop more than 1024x times"),
        (
            "math.sqrt(-1)",
            "First loop() argument must be of type number",
        ),
    ] {
        let source = format!("1+loop({count},{{v.x=1;}})");
        let expression = parse_strict(&source, "test").unwrap();
        let error = try_execute(&expression, &mut MapHost::default()).unwrap_err();
        assert!(error.message.contains(message), "{}", error.message);
    }
}

#[test]
fn for_each_writes_indexed_target_before_the_body() {
    let mut host = MapHost::default();
    host.insert("v.values", MolangValue::Array(vec![0.0.into(), 0.0.into()]));
    let expression = parse_strict(
        "for_each(v.values[1],[2,3],{v.total=v.values[1];});return v.total;",
        "test",
    )
    .unwrap();
    assert_eq!(
        try_execute(&expression, &mut host).unwrap(),
        MolangValue::Number(3.0)
    );
    assert_eq!(
        host.values()["v.values"],
        MolangValue::Array(vec![0.0.into(), 3.0.into()])
    );
}

#[test]
fn for_each_resolves_the_index_once_before_reading_the_destination() {
    let mut host = MapHost::default();
    host.insert("v.a", MolangValue::Array(vec![10.0.into(), 0.0.into()]));
    let expr = parse_strict(
        "for_each(v.a[v.a[1]++],[7,8],{v.seen=v.a[0];});return v.seen;",
        "test",
    )
    .unwrap();
    assert_eq!(
        try_execute(&expr, &mut host).unwrap(),
        MolangValue::Number(8.0)
    );
    assert_eq!(
        host.values()["v.a"],
        MolangValue::Array(vec![8.0.into(), 1.0.into()])
    );
}

#[test]
fn evaluation_step_budget_stops_nested_loops() {
    let expr = parse_strict(
        "v.x = 0; loop(1024, { loop(1024, { v.x = v.x + 1; }); }); return v.x;",
        "budget",
    )
    .unwrap();
    for _ in 0..2 {
        let mut host = MapHost::default();
        let err = try_execute(&expr, &mut host).expect_err("step budget should trigger");
        assert!(err.message.contains("exceeded"), "{}", err.message);
    }
}

#[test]
fn struct_depth_and_width_budgets_stop_unbounded_growth() {
    // Depth > 32 via direct path.
    let deep_path = format!(
        "v.{}=1;",
        (0..33)
            .map(|i| format!("a{i}"))
            .collect::<Vec<_>>()
            .join(".")
    );
    let expr = parse_strict(&deep_path, "depth").unwrap();
    for _ in 0..2 {
        let mut host = MapHost::default();
        let err = try_execute(&expr, &mut host).expect_err("struct depth limit");
        assert!(err.message.contains("maximum depth"), "{}", err.message);
    }

    // Depth > 32 via dynamic self-nesting in a loop.
    let nested_loop =
        parse_strict("v.a.x = 1; loop(40, { v.a.x = v.a; });", "dynamic depth").unwrap();
    for _ in 0..2 {
        let mut host = MapHost::default();
        let err = try_execute(&nested_loop, &mut host).expect_err("dynamic struct depth limit");
        assert!(err.message.contains("maximum depth"), "{}", err.message);
    }

    // Width > 256 fields in one struct.
    let wide = (0..257).map(|i| format!("v.s.f{i}=1;")).collect::<String>();
    let wide_expr = parse_strict(&wide, "width").unwrap();
    for _ in 0..2 {
        let mut host = MapHost::default();
        let err = try_execute(&wide_expr, &mut host).expect_err("struct width limit");
        assert!(err.message.contains("maximum width"), "{}", err.message);
    }
}
