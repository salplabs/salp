use salp_molang::{
    execute, lower_custom_syntax, minify, parse_strict, CustomDiagnosticKind, CustomLowering,
    MapHost, MinificationContext, MolangHost, MolangValue,
};
use std::collections::BTreeMap;

#[derive(Default)]
struct ObjectCallHost(MapHost);

impl MolangHost for ObjectCallHost {
    fn get(&mut self, path: &[&str]) -> MolangValue {
        self.0.get(path)
    }
    fn set(&mut self, path: &[&str], value: MolangValue) {
        self.0.set(path, value);
    }
    fn call(&mut self, path: &[&str], _: &[MolangValue]) -> MolangValue {
        if path == ["c".to_owned(), "position".to_owned()] {
            let mut object = BTreeMap::new();
            object.insert("x".into(), 1.0.into());
            object.insert("y".into(), 2.0.into());
            object.into()
        } else {
            MolangValue::Null
        }
    }
}

fn lower(source: &str) -> salp_molang::MolangDocument {
    let expression = parse_strict(source, "custom syntax").unwrap();
    let lowered = lower_custom_syntax(&expression);
    assert!(lowered.diagnostics.is_empty(), "{:?}", lowered.diagnostics);
    lowered.expression
}

#[test]
fn function_macro_substitutes_argument() {
    let expression = lower(
        "function('double', 'value', { return arg.value + arg.value; }); return f.double(3);",
    );
    assert_eq!(
        execute(&expression, &mut MapHost::default()),
        MolangValue::Number(6.0)
    );
}

#[test]
fn function_macro_hygienically_renames_temporaries() {
    let expression = lower(
        "function('next', 'value', { t.local = arg.value + 1; return t.local; }); return f.next(1) + f.next(2);",
    );
    assert_eq!(
        execute(&expression, &mut MapHost::default()),
        MolangValue::Number(5.0)
    );
}

#[test]
fn class_constructor_persists_this_state() {
    let expression = lower(
        "class('pet', 'name', { this.name = arg.name; function('get', 'ignored', { return this.name; }); }); v.my_pet = c.pet('Milo'); return v.my_pet.get(0);",
    );
    let mut host = MapHost::default();
    assert_eq!(
        execute(&expression, &mut host),
        MolangValue::String("Milo".into())
    );
}

#[test]
fn malformed_macro_and_undefined_method_recover() {
    let expression = parse_strict("function('x'); return f.missing(1);", "custom syntax").unwrap();
    let lowered = lower_custom_syntax(&expression);
    assert!(lowered.diagnostics.len() >= 2);
}

#[test]
fn this_outside_class_is_diagnosed() {
    let expression = parse_strict("return this.value;", "custom syntax").unwrap();
    let lowered = lower_custom_syntax(&expression);
    assert!(lowered
        .diagnostics
        .iter()
        .any(|diagnostic| diagnostic.kind == salp_molang::CustomDiagnosticKind::InvalidThis));
}

#[test]
fn external_call_member_access_reads_object_values() {
    let expression = parse_strict("c.position().x + c.position().y", "custom syntax").unwrap();
    let mut host = ObjectCallHost::default();
    assert_eq!(execute(&expression, &mut host), MolangValue::Number(3.0));
}

#[test]
fn arguments_are_lowered_where_they_are_written() {
    for (body, expected) in [
        ("return f.next(f.next(f.next(1)) * 2);", 7.0),
        // `arg.a` and `t.x` belong to the caller, not to the callee of the
        // same names.
        ("return f.twice(3);", 8.0),
        // The outer call keeps its temporaries while the inner one runs.
        ("return f.through(f.through(1));", 9.0),
        // Constructors have their own temporaries as well.
        ("t.x = 1; v.p = c.temp(t.x); return v.p.age + t.x;", 2.0),
        ("t.x = 5; return f.next(t.x) + t.x;", 11.0),
        (
            "v.p = c.pet(f.next(1)); return v.p.older(f.next(v.p.older(1)));",
            6.0,
        ),
    ] {
        let expression = lower(&format!(
            "function('next','a',{{t.x = arg.a + 1; return t.x;}});
             function('twice','a',{{t.x = arg.a + 1; return f.next(t.x) + arg.a;}});
             function('sum','a',{{t.x = arg.a * 2; return arg.a + t.x;}});
             function('through','a',{{return f.sum(arg.a);}});
             class('temp','a',{{t.x = 9; this.age = arg.a;}});
             class('pet','a',{{this.age = arg.a; function('older','a',{{return this.age + arg.a;}});}});
             {body}"
        ));
        assert_eq!(
            execute(&expression, &mut MapHost::default()),
            MolangValue::Number(expected),
            "{body}: {expression}"
        );
    }
}

#[test]
fn repeated_arguments_are_bounded_in_size() {
    let source = format!(
        "function('f','a',{{arg.a + arg.a;}}); {}1{};",
        "f.f(".repeat(40),
        ")".repeat(40)
    );
    let (lowered, messages) = recursive(&source);
    assert_eq!(messages.len(), 1);
    assert!(messages[0].ends_with("arguments expand to more than 1048576 nodes"));
    assert!(lowered.expression.to_string().len() < 10_000_000);
}

#[test]
fn arguments_after_an_exactly_used_bound_are_reported() {
    // The argument is counted once where it is lowered and once per use.
    let source = format!(
        "function('m','a',{{{}}}); function('g','a',{{v.r = arg.a;}}); f.m([{}]); f.g(7);",
        "arg.a;".repeat(1023),
        vec!["0"; 1023].join(",")
    );
    let (_, messages) = recursive(&source);
    assert_eq!(messages.len(), 1);
    assert!(messages[0].starts_with("7: "), "{}", &messages[0]);
}

fn recursive(source: &str) -> (CustomLowering, Vec<String>) {
    let lowered = lower_custom_syntax(&parse_strict(source, "custom syntax").unwrap());
    assert!(lowered
        .diagnostics
        .iter()
        .all(|diagnostic| diagnostic.kind == CustomDiagnosticKind::RecursiveExpansion));
    let messages = lowered
        .diagnostics
        .iter()
        .map(|diagnostic| {
            let at = &source[diagnostic.span.clone()];
            format!("{at}: {}", diagnostic.message)
        })
        .collect();
    (lowered, messages)
}

#[test]
fn recursive_declarations_are_expanded_once() {
    for (source, expected, messages) in [
        (
            "class('k','a',{v.y = c.k(1); this.a = arg.a;}); v.x = c.k(2);",
            "{;v.x.a=2;};",
            &["v.y = c.k(1): recursive constructor expansion `k`"][..],
        ),
        (
            "function('f','a',{f.f(arg.a); f.f(2);}); f.f(1);",
            "{;;};",
            &[
                "f.f(arg.a): recursive function expansion `f`",
                "f.f(2): recursive function expansion `f`",
            ],
        ),
        (
            "function('f','a',{f.g(1);}); function('g','a',{f.f(1);}); f.f(1);",
            "{{;};};",
            &["f.f(1): recursive function expansion `f`"],
        ),
        (
            "class('k','a',{function('m','a',{v.x.m(1);});}); v.x = c.k(1); v.x.m(1);",
            "{};{;};",
            &["v.x.m(1): recursive method expansion"],
        ),
    ] {
        let (lowered, found) = recursive(source);
        assert_eq!(lowered.expression.to_string(), expected, "{source}");
        assert_eq!(found, messages, "{source}");
    }
}

#[test]
fn expansions_are_bounded_in_number() {
    let functions: String = (1..32)
        .map(|n| format!("function('f{n}','a',{{f.f{0}(1); f.f{0}(2);}});", n + 1))
        .collect();
    let source = format!("{functions}function('f32','a',{{v.x = arg.a;}}); f.f1(1);");
    let (lowered, messages) = recursive(&source);
    assert!(messages[0].ends_with("custom syntax expands more than 16384 times"));
    // Only calls that were waiting when the bound was reached are reported.
    assert!(messages.len() <= 32);
    assert!(lowered.expression.records().len() < 100_000);
}

#[test]
fn printed_arguments_stay_grouped() {
    let run = |expression: &salp_molang::MolangDocument| {
        let mut host = MapHost::default();
        host.insert("v.x", MolangValue::Number(3.0));
        let value = execute(expression, &mut host);
        (
            value,
            execute(&parse_strict("v.y", "y").unwrap(), &mut host),
        )
    };
    for body in [
        "return -arg.a;",
        "return !arg.a;",
        "return -arg.a * 2;",
        "return 2 - arg.a;",
        "return arg.a * 2;",
        "return arg.a ? 5 : 6;",
        "return 1 ? arg.a : 7;",
        "return 0 ? arg.a : 7;",
        "return 0 ? 7 : arg.a;",
        "return arg.a;",
        "v.z = arg.a; return v.z;",
        "return math.abs(arg.a);",
        "return [4,5,6][arg.a];",
    ] {
        for argument in [
            "v.x + 1",
            "v.x - 3",
            "v.x * 2",
            "v.x == 3",
            "v.x ?? 1",
            "-v.x",
            "!v.x",
            "v.x ? 0 : 2",
            "v.x ? 2",
            "0 ? 2",
            "0 ? 1 : 0 ? 2",
            "v.y = 2",
        ] {
            let source = format!("function('f','a',{{{body}}}); return f.f({argument});");
            let lowered = lower(&source);
            let printed = lowered.to_string();
            let again = parse_strict(&printed, "printed").expect(&printed);
            assert_eq!(run(&again), run(&lowered), "{source} prints {printed}");
            let minified = minify(&lowered, &mut MinificationContext::default());
            // `v.y` is one letter and keeps its name.
            let printed = minified.to_string();
            let again = parse_strict(&printed, "minified").expect(&printed);
            assert_eq!(run(&again), run(&lowered), "{source} minifies to {printed}");
        }
    }
    for (body, argument, expected) in [
        ("-arg.a;", "v.x+1", "-(v.x+1)"),
        ("!arg.a;", "v.x+1", "!(v.x+1)"),
        ("-arg.a;", "v.x*2", "-v.x*2"),
        ("!arg.a;", "v.x*2", "!(v.x*2)"),
    ] {
        let printed = lower(&format!("function('f','a',{{{body}}}); f.f({argument});")).to_string();
        assert_eq!(printed, format!("{{{expected};}};"));
    }
}

#[test]
fn lone_declarations_are_checked_and_removed() {
    let bad = "function('x');";
    let lowered = lower_custom_syntax(&parse_strict(bad, "test").unwrap());
    assert!(lowered
        .diagnostics
        .iter()
        .any(|d| d.kind == CustomDiagnosticKind::MalformedDeclaration));
    assert!(salp_molang::lower_custom_syntax_strict(bad, "test").is_err());
    assert!(!lower("function('x','a',{return arg.a;});")
        .to_string()
        .contains("function"));
}

#[test]
fn generated_temporaries_preserve_the_callers_variables() {
    let expr =
        lower("function('f','a',{t.x=1;return t.x;}); t.x__m0=9; v.r=f.f(0); return t.x__m0;");
    assert_eq!(
        execute(&expr, &mut MapHost::default()),
        MolangValue::Number(9.0)
    );
}

const CLASSES: &str = "class('a','x',{function('get','x',{return 1;});}); class('b','x',{this.score=arg.x;function('get','x',{return 2;});});";

#[test]
fn method_dispatch_uses_the_constructed_class() {
    for body in [
        "v.pet=c.b(0); return v.pet.get(0);",
        "v.a=c.b(0); return v.a.get(0);",
        "variable.pet=c.b(0); return v.pet.get(0);",
        "v.pet=c.b(0); return variable.pet.get(0);",
        "v.pet=c.a(0); t.pet=c.b(0); return temp.pet.get(0);",
        "temp.pet=c.b(0); return t.pet.get(0);",
        "v.flag?{v.pet=c.b(0);}:{v.pet=c.b(1);}; loop(2,{v.pet=c.b(2);}); return v.pet.get(0);",
        "function('make','x',{v.pet=c.b(arg.x);}); f.make(3); return v.pet.get(0);",
    ] {
        let expr = lower(&format!("{CLASSES} {body}"));
        assert_eq!(
            execute(&expr, &mut MapHost::default()),
            MolangValue::Number(2.0),
            "{body}"
        );
    }
}

#[test]
fn a_second_class_is_an_error_at_the_conflicting_assignment() {
    for (first, second) in [("v.pet", "variable.PET"), ("temp.pet", "t.pet")] {
        let assignment = format!("{second}=c.b(1)");
        let source = format!("{CLASSES}\n  {first}=c.a(0);\n{assignment};");
        let expr = parse_strict(&source, "test").unwrap();
        let err = salp_molang::try_lower_custom_syntax(&expr).unwrap_err();
        assert_eq!(err.diagnostics.len(), 1);
        let diagnostic = &err.diagnostics[0];
        assert_eq!(&source[diagnostic.span.clone()], assignment);
        for text in ["pet", "`a`", "`b`", "line 2", "column 3", "second variable"] {
            assert!(diagnostic.message.contains(text), "{diagnostic:?}");
        }
    }
}

#[test]
fn class_bindings_follow_script_and_entity_scopes() {
    for body in [
        "v.pet=c.a(0); c.other->{v.pet=c.b(1);}; return v.pet.get(0);",
        "function('unused','x',{v.pet=c.b(0);}); v.pet=c.a(0); return v.pet.get(0);",
        "v.pet=c.a(0); v.pet=c.unknown(0); return v.pet.get(0);",
        "t.pet=c.a(0); function('make','x',{t.pet=c.b(1);}); f.make(0); return t.pet.get(0);",
    ] {
        let expr = lower(&format!("{CLASSES} {body}"));
        assert_eq!(
            execute(&expr, &mut MapHost::default()),
            MolangValue::Number(1.0),
            "{body}"
        );
    }
}

#[test]
fn class_changes_are_checked_in_expanded_branches_and_loops() {
    for body in [
        "v.flag?{v.pet=c.a(0);}:{v.pet=c.b(0);};",
        "v.pet=c.b(0); loop(v.count,{v.pet=c.a(0);});",
        "function('make','x',{v.pet=c.b(0);}); v.pet=c.a(0); f.make(0);",
    ] {
        let source = format!("{CLASSES} {body}");
        let expr = parse_strict(&source, "test").unwrap();
        let err = salp_molang::try_lower_custom_syntax(&expr).unwrap_err();
        assert!(
            err.diagnostics
                .iter()
                .any(|d| d.message.contains("second variable")),
            "{err:?}"
        );
    }
}

#[test]
fn class_arguments_bind_only_where_used() {
    for body in [
        "function('remote','x',{c.other->{arg.x;};}); v.pet=c.a(0); f.remote(v.pet=c.b(1));",
        "function('ignore','x',{return 0;}); v.pet=c.a(0); f.ignore({v.pet=c.b(1);});",
        "function('remote','x',{c.other->{arg.x;};}); function('pass','p',{f.remote(arg.p);}); v.pet=c.a(0); f.pass(v.pet=c.b(1));",
    ] {
        lower(&format!("{CLASSES} {body}"));
    }
    let source =
        format!("{CLASSES} function('here','x',{{arg.x;}}); v.pet=c.a(0); f.here(v.pet=c.b(1));");
    let err =
        salp_molang::try_lower_custom_syntax(&parse_strict(&source, "test").unwrap()).unwrap_err();
    assert_eq!(
        err.diagnostics[0].kind,
        CustomDiagnosticKind::ConflictingClass
    );
}

#[test]
fn loop_method_can_precede_the_constructor_in_source() {
    let expr = lower(&format!(
        "{CLASSES} v.i=0;loop(2,{{v.i?{{v.r=v.pet.get(0);}};v.pet=c.b(0);v.i=1;}});return v.r;"
    ));
    assert_eq!(
        execute(&expr, &mut MapHost::default()),
        MolangValue::Number(2.0)
    );
}

#[test]
fn constructor_fields_share_the_long_and_short_namespace() {
    for prefix in ["variable", "temp"] {
        let expr = lower(&format!(
            "{CLASSES} {prefix}.pet=c.b(7); return {prefix}.pet.score;"
        ));
        assert_eq!(
            execute(&expr, &mut MapHost::default()),
            MolangValue::Number(7.0)
        );
    }
}

#[test]
fn forward_class_binding_survives_expansion() {
    let body = "function('make','x',{v.pet=c.b(0);}); v.i=0;loop(2,{v.i?{v.r=v.pet.get(0);};f.make(0);v.i=1;});return v.r;";
    assert_dispatches_to_b(body);
}

#[test]
fn repeated_argument_uses_the_same_class() {
    let body = "function('use','x',{v.flag?{arg.x;};v.pet=c.b(7);return arg.x;});v.flag=0;return f.use(v.pet.get(0));";
    assert_dispatches_to_b(body);
}

fn assert_dispatches_to_b(body: &str) {
    let expr = lower(&format!("{CLASSES} {body}"));
    assert_eq!(
        execute(&expr, &mut MapHost::default()),
        MolangValue::Number(2.0),
        "{body}"
    );
}

#[test]
fn conditional_class_fields_keep_their_namespace() {
    let expr = lower(&format!("{CLASSES} variable.pet.extra=7;v.flag=0;v.flag?{{v.pet=c.b(1);}};return variable.pet.extra;"));
    assert_eq!(
        execute(&expr, &mut MapHost::default()),
        MolangValue::Number(7.0)
    );
}

#[test]
fn forward_method_can_introduce_another_class_binding() {
    assert_dispatches_to_b("class('maker','x',{function('make','x',{v.pet=c.b(0);});});v.i=0;loop(3,{v.i==2?{v.r=v.pet.get(0);};v.i==1?{v.maker.make(0);};v.maker=c.maker(0);v.i=v.i+1;});return v.r;");
}

#[test]
fn grouped_fields_use_the_same_namespace_as_ungrouped_fields() {
    for name in ["variable", "temp"] {
        let expr = lower(&format!("{CLASSES} {name}.pet.extra=7;v.flag=0;v.flag?{{{name}.pet=c.b(1);}};return ({name}.pet.extra);"));
        assert_eq!(
            execute(&expr, &mut MapHost::default()),
            MolangValue::Number(7.0)
        );
    }
}
