use salp_molang::{execute, parse_strict, MapHost, MolangValue};
use serde_json::Value;

fn number(source: &str) -> f64 {
    execute(
        &parse_strict(source, "math behavior").unwrap(),
        &mut MapHost::default(),
    )
    .number()
}

#[test]
fn deterministic_math_fixture_is_shared_with_javascript() {
    let fixture: Value =
        serde_json::from_str(include_str!("../../../../testdata/molang/math.json"))
            .expect("math.json valid JSON");
    for case in fixture["cases"].as_array().expect("math.json.cases array") {
        let source = case["source"].as_str().expect("case.source");
        let expected = case["expected"].as_f64().expect("case.expected");
        let expression = parse_strict(source, "math behavior").unwrap();
        for _ in 0..2 {
            assert_eq!(
                execute(&expression, &mut MapHost::default()).number(),
                expected,
                "{source}"
            );
        }
    }
}

#[test]
fn copy_sign_handles_signed_zero_variables_and_minification() {
    let expression = parse_strict("math.copy_sign(v.a, v.b)", "math behavior").unwrap();
    for (a, b, expected) in [(-3.0, 0.0, 3.0), (3.0, -0.0, -3.0), (3.0, -2.0, -3.0)] {
        let mut host = MapHost::default();
        host.insert("v.a", a);
        host.insert("v.b", b);
        for _ in 0..2 {
            assert_eq!(
                execute(&expression, &mut host).number(),
                expected,
                "copy_sign({a}, {b})"
            );
        }
    }
    let minified = salp_molang::minify_string("math.copy_sign(v.a, -0)").unwrap();
    let reparsed = parse_strict(&minified, "math behavior").unwrap();
    let mut host = MapHost::default();
    host.insert("v.a", 3.0);
    assert_eq!(execute(&reparsed, &mut host).number(), -3.0, "{minified}");
}

#[test]
fn random_functions_respect_bounds() {
    for _ in 0..32 {
        let random = number("math.random(2, 3)");
        assert!((2.0..=3.0).contains(&random));
        let integer = number("math.random_integer(2, 3)");
        assert!((2.0..=3.0).contains(&integer));
    }
}

#[test]
fn object_values_support_member_reads_and_writes() {
    use std::collections::BTreeMap;
    let mut root = BTreeMap::new();
    root.insert("value".into(), 1.0.into());
    let mut host = MapHost::default();
    host.insert("obj", MolangValue::Object(root));
    let expression = parse_strict("obj.value = obj.value + 2; obj.value", "math behavior").unwrap();
    assert_eq!(execute(&expression, &mut host), MolangValue::Number(3.0));
}

#[test]
fn circular_in_out_reaches_the_midpoint_and_endpoint() {
    assert_eq!(number("math.ease_in_out_circ(0,1,0.5)"), 0.5);
    assert_eq!(number("math.ease_in_out_circ(0,1,1)"), 1.0);
}

#[test]
fn bedrock_easing_and_trig_edge_cases() {
    // Exponential easing has no t=0/t=1 jump.
    assert_eq!(
        number("math.ease_in_expo(1, 5, 0)"),
        1.0 + 4.0 * 2.0_f64.powi(-10)
    );
    assert_eq!(
        number("math.ease_out_expo(1, 5, 1)"),
        1.0 + 4.0 * (1.0 - 2.0_f64.powi(-10))
    );
    assert_eq!(
        number("math.ease_in_out_expo(1, 5, 0)"),
        1.0 + 4.0 * (2.0_f64.powi(-10) / 2.0)
    );
    // Unclamped t for easing.
    assert_eq!(number("math.ease_in_quad(0, 10, 2)"), 40.0);
    // Bedrock ease_in_out_elastic formula at t=0, 0.25, 0.5, 0.75, 1.
    assert_eq!(number("math.ease_in_out_elastic(1, 5, 0)"), 1.0);
    assert_eq!(number("math.ease_in_out_elastic(1, 5, 1)"), 5.0);
    assert_eq!(number("math.ease_in_out_elastic(1, 5, 0.5)"), 3.0);
    let expected_quarter = 1.0
        - 0.5
            * 4.0
            * 2.0_f64.powf(10.0 * -0.5)
            * ((-0.5 - 0.075) * std::f64::consts::TAU / 0.3).sin();
    assert!((number("math.ease_in_out_elastic(1, 5, 0.25)") - expected_quarter).abs() < 1e-12);
    let expected_three_quarter = 1.0
        + (0.5
            * 4.0
            * 2.0_f64.powf(-10.0 * 0.5)
            * ((0.5 - 0.075) * std::f64::consts::TAU / 0.3).sin()
            + 4.0);
    assert!(
        (number("math.ease_in_out_elastic(1, 5, 0.75)") - expected_three_quarter).abs() < 1e-12
    );

    // asin/acos clamp drift up to 1.0005, leave > 1.0005 as NaN.
    assert_eq!(number("math.asin(1.0005)"), 90.0);
    assert_eq!(number("math.asin(-1.0005)"), -90.0);
    assert_eq!(number("math.acos(1.0005)"), 0.0);
    assert_eq!(number("math.acos(-1.0005)"), 180.0);
    assert!(number("math.asin(1.0006)").is_nan());
    assert!(number("math.acos(-1.0006)").is_nan());

    // inverse_lerp has no zero-guard.
    assert_eq!(number("math.inverse_lerp(5, 5, 7) + 1"), f64::INFINITY);
    assert_eq!(number("math.inverse_lerp(5, 5, 3)"), f64::NEG_INFINITY);
    assert!(number("math.inverse_lerp(5, 5, 5) + 1").is_nan());
}

#[test]
fn random_functions_sort_inverted_bounds_and_floor_die_roll_bounds() {
    for _ in 0..64 {
        let r = number("math.random(5, 2)");
        assert!((2.0..=5.0).contains(&r), "{r}");
        let ri = number("math.random_integer(5, 2)");
        assert!((2.0..=5.0).contains(&ri) && ri.fract() == 0.0, "{ri}");
        let d = number("math.die_roll(2.9, 4.9, 2.7)");
        assert!((4.0..=8.0).contains(&d), "{d}");
        let di = number("math.die_roll_integer(2.9, 4.9, 2.7)");
        assert!((4.0..=8.0).contains(&di) && di.fract() == 0.0, "{di}");
    }
    // Uniform integer distribution hits endpoints roughly as often as interior values.
    let mut counts = [0usize; 3];
    for _ in 0..3000 {
        let v = number("math.random_integer(0, 2)") as usize;
        counts[v] += 1;
    }
    for (bucket, count) in counts.iter().enumerate() {
        assert!(
            *count > 750 && *count < 1250,
            "expected uniform bucket {bucket} in {counts:?}"
        );
    }
}

#[test]
fn bedrock_operator_precedence_and_resource_array_wrapping() {
    // `/` binds tighter than `*`: 6 * 1 / 0 -> 6 * (1 / 0) = 0, and AST structure is Multiply(a, Divide(b, c)).
    let mul_div = parse_strict("v.a * v.b / v.c", "precedence").unwrap();
    assert!(matches!(
        mul_div.root().kind(),
        salp_molang::MolangKind::Binary {
            op: salp_molang::BinaryOp::Multiply,
            ..
        }
    ));
    let mut host = MapHost::default();
    host.insert("v.a", 6.0);
    host.insert("v.b", 1.0);
    host.insert("v.c", 0.0);
    for _ in 0..2 {
        assert_eq!(execute(&mul_div, &mut host).number(), 0.0);
    }

    // `??` binds looser than `?:`.
    let ternary_coalesce = parse_strict("v.a ? v.b : v.c ?? v.d", "precedence").unwrap();
    assert!(matches!(
        ternary_coalesce.root().kind(),
        salp_molang::MolangKind::Binary {
            op: salp_molang::BinaryOp::Coalesce,
            ..
        }
    ));
    let mut host = MapHost::default();
    host.insert("v.a", 0.0);
    host.insert("v.b", 10.0);
    host.insert("v.d", 42.0);
    for _ in 0..2 {
        assert_eq!(execute(&ternary_coalesce, &mut host).number(), 42.0);
    }

    // `v.a ? v.b ?? v.c : v.d` is a parse error because `??` cannot appear unparenthesized in `yes`.
    assert!(parse_strict("v.a ? v.b ?? v.c : v.d", "precedence").is_err());

    // `array.*` clamps negative/non-finite indices to 0 and wraps positive indices modulo length;
    // generic arrays keep out-of-bounds null/0.
    let mut host = MapHost::default();
    host.insert(
        "array.skins",
        MolangValue::Array(vec!["a".into(), "b".into(), "c".into()]),
    );
    host.insert(
        "v.plain",
        MolangValue::Array(vec![10.0.into(), 20.0.into()]),
    );
    for (source, expected) in [
        ("array.skins[0]", MolangValue::from("a")),
        ("array.skins[1.9]", MolangValue::from("b")),
        ("array.skins[3]", MolangValue::from("a")),
        ("array.skins[5]", MolangValue::from("c")),
        ("array.skins[-1]", MolangValue::from("a")),
        ("array.skins[-3]", MolangValue::from("a")),
        ("array.skins[math.sqrt(-1)]", MolangValue::from("a")),
        ("v.plain[5]", MolangValue::Number(0.0)),
    ] {
        let expr = parse_strict(source, "array wrap").unwrap();
        for _ in 0..2 {
            assert_eq!(execute(&expr, &mut host), expected, "{source}");
        }
    }
}
