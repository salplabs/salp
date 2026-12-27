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
        assert_eq!(number(source), expected, "{source}");
    }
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
