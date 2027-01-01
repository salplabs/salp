use salp_molang::{
    execute, lower_custom_syntax, minify, minify_string, parse_strict, resolve_static, MapHost,
    MinificationContext, MolangValue,
};
use serde_json::Value;

#[test]
fn minifier_matches_fixture() {
    let fixture: Value = serde_json::from_str(include_str!("fixtures/minifier.json"))
        .expect("minifier.json valid JSON");

    for case in fixture["minify_string_cases"]
        .as_array()
        .expect("minify_string_cases array")
    {
        let source = case["source"].as_str().expect("case.source");
        let expected = case["expected"].as_str().expect("case.expected");
        assert_eq!(minify_string(source).unwrap(), expected, "{source}");
    }

    for case in fixture["resolve_static_cases"]
        .as_array()
        .expect("resolve_static_cases array")
    {
        let source = case["source"].as_str().expect("case.source");
        let expected = case["expected"].as_str().expect("case.expected");
        let expression = parse_strict(source, "test").unwrap();
        assert_eq!(
            resolve_static(&expression).to_string(),
            expected,
            "{source}"
        );
    }

    for case in fixture["context_cases"]
        .as_array()
        .expect("context_cases array")
    {
        let name = case["name"].as_str().unwrap_or("context_case");

        if let Some(steps) = case.get("steps").and_then(Value::as_array) {
            // protected_variable_paths_and_chained_access
            let mut context = MinificationContext::default();

            for step in steps {
                let step_type = step["type"].as_str().unwrap_or("unknown");
                match step_type {
                    "protected" => {
                        let protect = step["protect"].as_str().expect("step.protect");
                        context.protected_variable_names.insert(protect.to_string());
                        let source = step["source"].as_str().expect("step.source");
                        let expected = step["expected"].as_str().expect("step.expected");
                        let expression = parse_strict(source, name).unwrap();
                        assert_eq!(
                            minify(&expression, &mut context).to_string(),
                            expected,
                            "{name}:{source}"
                        );
                    }
                    "chained_protected_assignment" => {
                        let source = step["source"].as_str().expect("step.source");
                        let expected = step["expected"].as_str().expect("step.expected");
                        let expression = parse_strict(source, name).unwrap();
                        assert_eq!(
                            minify(&expression, &mut MinificationContext::default()).to_string(),
                            expected,
                            "{name}:{source}"
                        );
                    }
                    other => panic!("unknown context step type in fixture: {other}"),
                }
            }
        } else if let Some(sequence) = case.get("sequence").and_then(Value::as_array) {
            // global_names_persist_and_temp_names_reset
            let mut context = MinificationContext::default();
            for step in sequence {
                let source = step["source"].as_str().expect("step.source");
                let expected = step["expected"].as_str().expect("step.expected");
                let expression = parse_strict(source, name).unwrap();
                assert_eq!(
                    minify(&expression, &mut context).to_string(),
                    expected,
                    "{name}:{source}"
                );
            }
        } else {
            panic!("unhandled context case fixture: {name}");
        }
    }
}

/// What `source` returns for `v.x = 10`, `v.y = 4` and `q.obj.size = 4`.
fn run(source: &str) -> MolangValue {
    let mut host = MapHost::default();
    host.insert("v.x", MolangValue::Number(10.0));
    host.insert("v.y", MolangValue::Number(4.0));
    let object = [("size".to_owned(), MolangValue::Number(4.0))];
    host.insert("q.obj", MolangValue::Object(object.into_iter().collect()));
    execute(&parse_strict(source, "minified").unwrap(), &mut host)
}

#[test]
fn chains_keep_their_value() {
    let operands = ["v.x", "v.y", "2", "3", "(-5)"];
    let families = [["+", "-"], ["*", "/"]];
    for ops in families {
        for (a, b) in operands.iter().flat_map(|a| operands.map(|b| (a, b))) {
            for (c, d) in operands.iter().flat_map(|c| operands.map(|d| (c, d))) {
                for bits in 0..8 {
                    let op = |at: usize| ops[bits >> at & 1];
                    let source = format!("{a}{}{b}{}{c}{}{d}", op(0), op(1), op(2));
                    let minified = minify_string(&source).unwrap();
                    let (before, after) = (run(&source).number(), run(&minified).number());
                    assert!(
                        (before - after).abs() <= 1e-9 * before.abs().max(1.0),
                        "{source} is {before}, {minified} is {after}"
                    );
                }
            }
        }
    }
}

#[test]
fn minified_source_is_valid_and_means_the_same() {
    for (source, expected) in [
        ("v.x-2-3", "v.x-5"),
        ("v.x-2+3", "1+v.x"),
        ("v.x/2*3", "1.5*v.x"),
        ("v.x-(-5)", "v.x- -5"),
        ("v.x - (-v.y)", "v.x-(-v.y)"),
        (
            "loop(3,{v.x=v.x+1;}); return v.x;",
            "loop(3,{v.x=v.x+1;});return v.x;",
        ),
        (
            "v.x ? {v.a=1;} : {v.b=2;}; return v.a;",
            "v.x?{v.a=1;}:{v.b=2;};return v.a;",
        ),
        (
            "v.x ? {return 1;} : {return 2;}",
            "v.x?{return 1;}:{return 2;}",
        ),
        ("v.a=q.obj; return v.a.size;", "v.a=q.obj;return v.a.size;"),
        ("v.foo=2; return v.v0;", "v.v1=2;return v.v0;"),
        ("t.foo=2; return t.v0;", "t.v1=2;return t.v0;"),
        ("1/0", "0"),
        ("v.a=-1/0; return v.a;", "v.a=0;return v.a;"),
        ("math.exp(1000)", "math.exp(1000)"),
        (
            "v.a=-math.exp(1000); return v.a;",
            "v.a=(-math.exp(1000));return v.a;",
        ),
        (r"return 'a\'b'=='c';", r"return 'a\'b'=='c';"),
        (r"return 'a\\'=='c';", r"return 'a\\'=='c';"),
    ] {
        let minified = minify_string(source).unwrap();
        assert_eq!(minified, expected, "{source}");
        assert_eq!(run(&minified), run(source), "{source}");
        assert_eq!(minify_string(&minified).unwrap().len(), minified.len());
    }
}

#[test]
fn generated_names_avoid_protected_ones() {
    let mut context = MinificationContext::default();
    context
        .protected_variable_names
        .insert("variable.v0".into());
    let expression = parse_strict("v.foo = 2;", "test").unwrap();
    assert_eq!(minify(&expression, &mut context).to_string(), "v.v1=2");
}

#[test]
fn variables_of_lowered_documents_are_renamed_once() {
    let source = "v.foo=2; v.v0=5; v.foo++; return v.foo;";
    let lowered = lower_custom_syntax(&parse_strict(source, "test").unwrap()).expression;
    let minified = minify(&lowered, &mut MinificationContext::default());
    assert_eq!(
        execute(&minified, &mut MapHost::default()),
        MolangValue::Number(3.0)
    );
    assert_eq!(run(&minified.to_string()), MolangValue::Number(3.0));
}

#[test]
fn arithmetic_identities_keep_numeric_coercion() {
    for source in [
        "'2'+0==2",
        "v.text+0==2",
        "v.text/1==2",
        "0+'2'==2",
        "'2'-0==2",
        "'2'*1==2",
        "'2'/1==2",
    ] {
        let expr = parse_strict(source, "test").unwrap();
        let mut host = MapHost::default();
        host.insert("v.text", "2");
        assert_eq!(
            execute(&expr, &mut host),
            MolangValue::Number(1.0),
            "{source}"
        );
        assert_eq!(
            execute(&resolve_static(&expr), &mut host),
            MolangValue::Number(1.0),
            "{source}"
        );
    }
}

#[test]
fn zero_numerator_keeps_a_possible_zero_divisor() {
    let expr = parse_strict("(0/v.x)==0", "test").unwrap();
    let mut host = MapHost::default();
    host.insert("v.x", 0.0);
    assert_eq!(execute(&expr, &mut host), MolangValue::Number(1.0));
    assert_eq!(
        execute(&resolve_static(&expr), &mut host),
        MolangValue::Number(1.0)
    );
    host.insert("v.x", f64::NAN);
    assert_eq!(execute(&expr, &mut host), MolangValue::Number(0.0));
    assert_eq!(
        execute(&resolve_static(&expr), &mut host),
        MolangValue::Number(0.0)
    );
}

#[test]
fn unassigned_reads_follow_prior_global_renaming() {
    let mut ctx = MinificationContext::default();
    let mut host = MapHost::default();
    let write = minify(&parse_strict("v.long_name=7", "test").unwrap(), &mut ctx);
    let read = minify(&parse_strict("v.long_name", "test").unwrap(), &mut ctx);
    execute(&write, &mut host);
    assert_eq!(execute(&read, &mut host), MolangValue::Number(7.0));
}

#[test]
fn zero_product_preserves_nonfinite_operands() {
    for source in [
        "0*math.inverse_lerp(0,0,v.z)==0",
        "math.inverse_lerp(0,0,v.z)*0==0",
        "0*v.y==0",
        "v.y*0==0",
    ] {
        let expr = parse_strict(source, "test").unwrap();
        let mut host = MapHost::default();
        host.insert("v.z", 1.0);
        host.insert("v.y", f64::INFINITY);
        let expected = execute(&expr, &mut host);
        assert_eq!(expected, MolangValue::Number(0.0), "{source}");
        let folded = resolve_static(&expr);
        assert_eq!(execute(&folded, &mut host), expected, "{source}");
        assert_eq!(
            execute(
                &parse_strict(&folded.to_string(), "test").unwrap(),
                &mut host
            ),
            expected,
            "{source}"
        );
    }
}
