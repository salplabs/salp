use salp_molang::{execute, parse_strict, MapHost, MolangHost, MolangValue};
use serde_json::Value;

fn evaluate(source: &str) -> MolangValue {
    let mut host = MapHost::default();
    host.insert("variable.existent", 2.0);
    host.insert("q.variant", 11.0);
    execute(&parse_strict(source, "Molang behavior").unwrap(), &mut host)
}

#[derive(Default)]
struct EvaluationHost(MapHost);

impl EvaluationHost {
    fn with_environment() -> Self {
        let mut host = Self::default();
        host.0.insert("variable.existent", 2.0);
        host.0.insert("variable.temp", "test");
        host.0.insert("variable.foo", 0.0);
        host.0.insert("q.variant", 11.0);
        host.0.insert("rider.slot", 1.0);
        host.0.insert("c.position.y", 2.0);
        host.0.insert("context.other.query.test", 1.0);
        host.0.insert(
            "texture.variants",
            MolangValue::Array(vec![
                "1".into(),
                2.0.into(),
                3.0.into(),
                4.0.into(),
                5.0.into(),
                6.0.into(),
                6.0.into(),
            ]),
        );
        host.0.insert(
            "texture.skin_id",
            MolangValue::Array((1..=10).map(|value| (value as f64).into()).collect()),
        );
        host.0
            .insert("texture.mark_variants", MolangValue::Array(vec![]));
        host
    }
}

impl MolangHost for EvaluationHost {
    fn get(&mut self, path: &[&str]) -> MolangValue {
        if path == ["context", "other"] {
            return MolangValue::Object([("query.test".into(), 1.0.into())].into());
        }
        match self.0.get(path) {
            MolangValue::Null => 0.0.into(),
            value => value,
        }
    }

    fn redirect(
        &mut self,
        subject: MolangValue,
        expression: salp_molang::MolangNode<'_>,
    ) -> Result<MolangValue, String> {
        let MolangValue::Object(values) = subject else {
            return Ok(0.0.into());
        };
        let mut host: MapHost = values.into_iter().collect();
        salp_molang::try_execute(&expression.to_owned(), &mut host)
            .map_err(|error| error.to_string())
    }

    fn set(&mut self, path: &[&str], value: MolangValue) {
        self.0.set(path, value);
    }

    fn call(&mut self, path: &[&str], args: &[MolangValue]) -> MolangValue {
        match path.join(".").as_str() {
            "test" | "math.add" => (args[0].number() + args[1].number()).into(),
            "math.random" | "query.get_position" => 0.0.into(),
            "query.get_equipped_item_name" => {
                MolangValue::String(format!("diamond_sword_{}", args[0].number() as i64))
            }
            "rider.is" => args[0].clone(),
            "c.position.x" => 1.0.into(),
            "rider.get_length" => match &args[0] {
                MolangValue::String(value) => (value.len() as f64).into(),
                MolangValue::Array(value) => (value.len() as f64).into(),
                _ => 0.0.into(),
            },
            _ => MolangValue::Null,
        }
    }
}

fn evaluate_environment(source: &str) -> MolangValue {
    execute(
        &parse_strict(source, "Molang behavior").unwrap(),
        &mut EvaluationHost::with_environment(),
    )
}

fn expected_from_fixture(expected: &Value) -> MolangValue {
    let expected_type = expected["type"].as_str().expect("expected.type");
    match expected_type {
        "number" => MolangValue::Number(expected["value"].as_f64().expect("expected.value")),
        "string" => MolangValue::String(expected["value"].as_str().expect("expected.value").into()),
        other => panic!("unknown expected.type: {other}"),
    }
}

/// Molang retains Bedrock's odd rule that a top-level `return` needs a
/// terminating semicolon to yield its value.
#[test]
fn molang_evaluation_basic_fixture_cases() {
    let fixture: Value =
        serde_json::from_str(include_str!("../../../../testdata/molang/evaluation.json"))
            .expect("evaluation.json valid JSON");

    for case in fixture["basic"]
        .as_array()
        .expect("evaluation.json.basic array")
    {
        let source = case["source"].as_str().expect("case.source");
        let expected = expected_from_fixture(&case["expected"]);
        assert_eq!(evaluate(source), expected, "{source}");
    }
}

#[test]
fn molang_evaluation_environment_fixture_cases() {
    let fixture: Value =
        serde_json::from_str(include_str!("../../../../testdata/molang/evaluation.json"))
            .expect("evaluation.json valid JSON");

    for case in fixture["environment"]
        .as_array()
        .expect("evaluation.json.environment array")
    {
        let source = case["source"].as_str().expect("case.source");
        let expected = expected_from_fixture(&case["expected"]);
        assert_eq!(evaluate_environment(source), expected, "{source}");
        // Browser previews share this parser and must accept every fixture.
        assert!(
            salp_molang::program::compile_preview(source).is_ok(),
            "{source}"
        );
    }
}

#[test]
fn renames_leave_another_subjects_variables_alone() {
    let expression =
        salp_molang::parse_strict("v.long_name=1;return c.other->v.long_name;", "test").unwrap();
    let rewritten = salp_molang::minify(
        &expression,
        &mut salp_molang::MinificationContext::default(),
    );
    let mut host = EvaluationHost(MapHost::default());
    host.0.insert(
        "c.other",
        MolangValue::Object([("v.long_name".into(), 7.0.into())].into()),
    );
    for expr in [&expression, &rewritten] {
        assert_eq!(
            salp_molang::try_execute(expr, &mut host).unwrap(),
            MolangValue::Number(7.0)
        );
    }
}

#[test]
fn redirected_macro_argument_keeps_its_original_name() {
    let mut context = salp_molang::MinificationContext::default();
    let assignment = salp_molang::parse_strict("v.long_name=1", "test").unwrap();
    salp_molang::minify(&assignment, &mut context);
    let lowered = salp_molang::lower_custom_syntax_strict(
        "function('f','a',{arg.a;return c.other->arg.a;});return f.f(v.long_name);",
        "test",
    )
    .unwrap();
    let rewritten = salp_molang::minify(&lowered, &mut context);
    let mut host = EvaluationHost(MapHost::default());
    host.0.insert(
        "c.other",
        MolangValue::Object([("v.long_name".into(), 7.0.into())].into()),
    );
    for expr in [&lowered, &rewritten] {
        assert_eq!(
            salp_molang::try_execute(expr, &mut host).unwrap(),
            MolangValue::Number(7.0),
            "{expr}"
        );
    }
}

#[test]
fn redirect_renaming_reports_only_one_local_write() {
    let expression =
        salp_molang::parse_strict("v.long_name=1;return c.other->v.long_name;", "test").unwrap();
    let rewritten = salp_molang::minify(
        &expression,
        &mut salp_molang::MinificationContext::default(),
    );
    let accesses = rewritten.variable_accesses();
    assert_eq!(accesses.len(), 1, "{accesses:?}");
    assert!(accesses[0].assigned);
    assert_eq!(accesses[0].name, "v0");
}
