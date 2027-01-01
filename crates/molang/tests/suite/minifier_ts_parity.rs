use salp_molang::{minify, minify_string, parse_strict, resolve_static, MinificationContext};

#[test]
fn minify_statements_from_ts() {
    for (source, expected) in [
        // Accessor renaming
        ("query.foo.bar", "q.foo.bar"),
        ("variable.test.property", "v.test.property"), // Not assigned, so not renamed
        // Variable renaming - only assigned variables get renamed
        ("return temp.my_var;", "return t.my_var;"), // Not assigned, so not renamed
        // Short variable names should not be renamed (even if assigned, they're too short)
        ("variable.x", "v.x"),
        ("variable.y", "v.y"),
        ("temp.z", "t.z"),
        ("variable.x + variable.y", "v.x+v.y"),
        // Static expression resolution
        ("20 + 50", "70"),
        ("10 * 5", "50"),
        ("(2 + 3) * 4", "20"),
        ("100 / 4", "25"),
        // Preserve numeric conversion for unknown values.
        ("variable.x + 0", "v.x+0"),
        ("0 + variable.x", "0+v.x"),
        ("variable.x - 0", "v.x-0"),
        ("variable.x * 1", "v.x*1"),
        ("1 * variable.x", "1*v.x"),
        ("variable.x / 1", "v.x/1"),
        ("variable.x * 0", "v.x*0"),
        ("0 * variable.x", "0*v.x"),
        // Combined optimizations
        ("query.life_time * 2 + 0", "q.life_time*2"),
        (
            "variable.test = 1; variable.test + variable.test",
            "v.v0=1;2*v.v0;",
        ), // Assigned, so renamed; optimized to 2*v.v0
        ("variable.test + variable.test", "2*v.test"), // Not assigned, so not renamed; optimized to 2*v.test
        ("variable.test - variable.test", "0"), // Not assigned, so not renamed; optimized to 0
        ("variable.x + variable.x", "2*v.x"),   // Short names (3 chars) are not renamed
        ("10 + variable.x + 5", "15+v.x"),
        ("variable.x * 2 + variable.x * 3", "v.x*2+v.x*3"), // Not factored (only x+x -> 2*x is optimized)
        // Function calls with renaming
        ("math.sin(query.angle)", "math.sin(q.angle)"),
        ("math.cos(variable.rotation)", "math.cos(v.rotation)"), // Not assigned, so not renamed
        (
            "variable.rotation = 0; math.cos(variable.rotation)",
            "v.v0=0;math.cos(v.v0);",
        ), // Assigned, so renamed
        ("query.life_time() * 2", "q.life_time()*2"),
        // Complex statements
        (
            "variable.a = 1; variable.b = 2; return variable.a + variable.b;",
            "v.a=1;v.b=2;return v.a+v.b;",
        ), // Short names stay as-is
        (
            "temp.result = query.value * 2; return temp.result;",
            "t.v0=q.value*2;return t.v0;",
        ), // temp.result is assigned, so renamed
        // Nested expressions
        ("(query.x + query.y) * 2", "(q.x+q.y)*2"),
        (
            "variable.base + (variable.offset * 2)",
            "v.base+(v.offset*2)",
        ), // Not assigned, so not renamed
        (
            "variable.base = 1; variable.offset = 2; variable.base + (variable.offset * 2)",
            "v.v0=1;v.v1=2;v.v0+(v.v1*2);",
        ), // Assigned variables get renamed
    ] {
        assert_eq!(minify_string(source).unwrap(), expected, "{source}");
    }
}

#[test]
fn minification_context_and_renaming_from_ts() {
    // Minification context - shared global variables
    {
        let mut context = MinificationContext::default();
        let ast1 = parse_strict("variable.long_name = 1; variable.long_name + 1", "test").unwrap();
        let result1 = minify(&ast1, &mut context);
        assert_eq!(result1.to_string(), "v.v0=1;v.v0+1;");

        let ast2 = parse_strict("variable.long_name = 2; variable.long_name + 2", "test").unwrap();
        let result2 = minify(&ast2, &mut context);
        assert_eq!(result2.to_string(), "v.v0=2;v.v0+2;");

        let ast3 = parse_strict("variable.another_long_name = 3", "test").unwrap();
        let result3 = minify(&ast3, &mut context);
        assert_eq!(result3.to_string(), "v.v1=3");

        let ast4 =
            parse_strict("variable.long_name = 4; variable.yet_another = 5", "test").unwrap();
        let result4 = minify(&ast4, &mut context);
        assert_eq!(result4.to_string(), "v.v0=4;v.v2=5;");
    }

    // Minification context - temporary variables reset per call
    {
        let mut context = MinificationContext::default();
        let ast1 = parse_strict(
            "temp.first_temp = 1; temp.second_temp = 2; temp.first_temp + temp.second_temp",
            "test",
        )
        .unwrap();
        let result1 = minify(&ast1, &mut context);
        assert_eq!(result1.to_string(), "t.v0=1;t.v1=2;t.v0+t.v1;");

        let ast2 = parse_strict(
            "temp.first_temp = 3; temp.second_temp = 4; temp.first_temp + temp.second_temp",
            "test",
        )
        .unwrap();
        let result2 = minify(&ast2, &mut context);
        assert_eq!(result2.to_string(), "t.v0=3;t.v1=4;t.v0+t.v1;");

        let ast3 = parse_strict("variable.global_var = 5", "test").unwrap();
        let result3 = minify(&ast3, &mut context);
        assert_eq!(result3.to_string(), "v.v0=5");
    }

    // Minification context - mixed global and temp variables
    {
        let mut context = MinificationContext::default();
        let ast1 = parse_strict(
            "variable.global1 = 1; temp.temp1 = 2; variable.global1 + temp.temp1",
            "test",
        )
        .unwrap();
        let result1 = minify(&ast1, &mut context);
        assert_eq!(result1.to_string(), "v.v0=1;t.v0=2;v.v0+t.v0;");

        let ast2 = parse_strict(
            "variable.global1 = 3; temp.temp1 = 4; variable.global1 + temp.temp1",
            "test",
        )
        .unwrap();
        let result2 = minify(&ast2, &mut context);
        assert_eq!(result2.to_string(), "v.v0=3;t.v0=4;v.v0+t.v0;");

        let ast3 = parse_strict(
            "variable.global2 = 5; temp.temp1 = 6; variable.global2 + temp.temp1",
            "test",
        )
        .unwrap();
        let result3 = minify(&ast3, &mut context);
        assert_eq!(result3.to_string(), "v.v1=5;t.v0=6;v.v1+t.v0;");
    }

    // Minification context - single AST with multiple statements
    {
        let mut context = MinificationContext::default();
        let ast = parse_strict(
            "variable.first_var = 1; variable.second_var = 2; return variable.first_var + variable.second_var;",
            "test",
        )
        .unwrap();
        let result = minify(&ast, &mut context);
        assert_eq!(result.to_string(), "v.v0=1;v.v1=2;return v.v0+v.v1;");

        let ast2 = parse_strict("variable.third_var", "test").unwrap();
        let result2 = minify(&ast2, &mut context);
        assert_eq!(result2.to_string(), "v.third_var");
    }

    // Minification context - backward compatibility
    {
        assert_eq!(
            minify_string(
                "variable.long_name = 1; variable.another_long_name = 2; variable.long_name + variable.another_long_name"
            )
            .unwrap(),
            "v.v0=1;v.v1=2;v.v0+v.v1;"
        );
        assert_eq!(
            minify_string(
                "variable.long_name = 3; variable.another_long_name = 4; variable.long_name + variable.another_long_name"
            )
            .unwrap(),
            "v.v0=3;v.v1=4;v.v0+v.v1;"
        );
        assert_eq!(minify_string("variable.long_name = 5").unwrap(), "v.v0=5");
    }

    // Variable renaming - only assigned variables are renamed
    {
        let ast1 = parse_strict("variable.unassigned_var", "test").unwrap();
        let result1 = minify(&ast1, &mut MinificationContext::default());
        assert_eq!(result1.to_string(), "v.unassigned_var");

        let ast2 =
            parse_strict("variable.assigned_var = 1; variable.assigned_var", "test").unwrap();
        let result2 = minify(&ast2, &mut MinificationContext::default());
        assert_eq!(result2.to_string(), "v.v0=1;v.v0;");

        let ast3 = parse_strict(
            "variable.assigned = 1; variable.unassigned + variable.assigned",
            "test",
        )
        .unwrap();
        let result3 = minify(&ast3, &mut MinificationContext::default());
        assert_eq!(result3.to_string(), "v.v0=1;v.unassigned+v.v0;");

        let ast4 = parse_strict("temp.unassigned_temp", "test").unwrap();
        let result4 = minify(&ast4, &mut MinificationContext::default());
        assert_eq!(result4.to_string(), "t.unassigned_temp");

        let ast5 = parse_strict("temp.assigned_temp = 2; temp.assigned_temp", "test").unwrap();
        let result5 = minify(&ast5, &mut MinificationContext::default());
        assert_eq!(result5.to_string(), "t.v0=2;t.v0;");
    }

    // Variable renaming - protected variables are not renamed
    {
        let mut ctx1 = MinificationContext::default();
        ctx1.protected_variable_names
            .insert("variable.life_time".into());
        let ast1 = parse_strict(
            "variable.life_time = 10; return variable.life_time;",
            "test",
        )
        .unwrap();
        let result1 = minify(&ast1, &mut ctx1);
        assert_eq!(result1.to_string(), "v.life_time=10;return v.life_time;");

        let mut ctx2 = MinificationContext::default();
        ctx2.protected_variable_names.insert("v.health".into());
        let ast2 = parse_strict("variable.health = 100; return variable.health;", "test").unwrap();
        let result2 = minify(&ast2, &mut ctx2);
        assert_eq!(result2.to_string(), "v.health=100;return v.health;");

        let mut ctx3 = MinificationContext::default();
        ctx3.protected_variable_names
            .insert("variable.life_time".into());
        ctx3.protected_variable_names.insert("v.health".into());
        ctx3.protected_variable_names.insert("temp.frame".into());
        let ast3 = parse_strict(
            "variable.life_time = 1; variable.health = 2; temp.frame = 3; variable.custom = 4;",
            "test",
        )
        .unwrap();
        let result3 = minify(&ast3, &mut ctx3);
        assert_eq!(
            result3.to_string(),
            "v.life_time=1;v.health=2;t.frame=3;v.v0=4;"
        );

        let mut ctx4 = MinificationContext::default();
        ctx4.protected_variable_names
            .insert("variable.life_time".into());
        let ast4 = parse_strict("return variable.life_time;", "test").unwrap();
        let result4 = minify(&ast4, &mut ctx4);
        assert_eq!(result4.to_string(), "return v.life_time;");
    }

    // Variable renaming - chained property access
    {
        let ast1 = parse_strict("variable.test.property", "test").unwrap();
        let result1 = minify(&ast1, &mut MinificationContext::default());
        assert_eq!(result1.to_string(), "v.test.property");

        let ast2 = parse_strict(
            "variable.test = q.some_struct; return variable.test.property;",
            "test",
        )
        .unwrap();
        let result2 = minify(&ast2, &mut MinificationContext::default());
        assert_eq!(
            result2.to_string(),
            "v.v0=q.some_struct;return v.v0.property;"
        );
    }
}

#[test]
fn resolve_static_from_ts() {
    for (source, expected) in [
        ("variable.test+0", "variable.test+0"),
        ("variable.test-0", "variable.test-0"),
        ("0+variable.test", "0+variable.test"),
        ("variable.test/1", "variable.test/1"),
        ("variable.test*1", "variable.test*1"),
        ("1*variable.test", "1*variable.test"),
        ("1/variable.test", "1/variable.test"),
        ("variable.test/0", "variable.test/0"),
        ("0/variable.test", "0/variable.test"),
        ("0*variable.test", "0*variable.test"),
        // Test rearrangement
        (
            "math.sin(query.life_time*180*.5-5)*4*0.2-0.1233",
            "0.8*math.sin(90*query.life_time-5)-0.1233",
        ),
        (
            "3 * 10 * 0.3 * variable.test * 10 * 20 * 100",
            "180000*variable.test",
        ),
        (
            "3 * 10 * 0.3 + 10 * variable.test * 10 * 20 * 100",
            "9+200000*variable.test",
        ),
        ("1+variable.test+2", "3+variable.test"),
        (
            "3 * 10 * 0.3 * variable.test * 10 * variable.x * 100",
            "9000*variable.test*variable.x",
        ),
        (
            "3 + 10 + 1 * 0.2 * variable.test * 10 * variable.x * 100 + 10",
            "23+200*variable.test*variable.x",
        ),
        (
            "math.cos(((query.life_time - 2.0) * 180 / 3)) * 0.05 + 1",
            "math.cos(((query.life_time-2)*60))*0.05+1",
        ),
        (
            "math.cos(((query.life_time - 2.0) / 180 / 3)) * 0.05 + 1",
            "math.cos(((query.life_time-2)/540))*0.05+1",
        ),
        (
            "math.cos(((query.life_time - 2.0) / 180 * 3)) * 0.05 + 1",
            // The original multiplied by 60, which is the inverse.
            "math.cos((0.016666666666666666*(query.life_time-2)))*0.05+1",
        ),
        (
            "3 / 10 * 0.3 * variable.test * 20 * variable.x / 100",
            "1.7999999999999998*variable.test*variable.x/100",
        ),
        (
            "3 - 10 + 0.3 + variable.test * 20 * variable.x+ 20 - 100",
            "-86.7+variable.test*20*variable.x",
        ),
        (
            "3 - 10 - 2 - variable.test - 2 - 5 - 20",
            "-36-variable.test",
        ),
        (
            "3 - 10 - 2 - variable.test - 2 - 5 + 1 - 20",
            "-35-variable.test",
        ),
        (
            "3 - 10 - 2 - variable.test - 2 - 5 + 1 - 20 + (34 * 10 - 30) / 2",
            "120-variable.test",
        ),
        (
            "3 - 10 - 2 - variable.test - 2 - 5 + 1 - 20 + (34 * 10 - 30 * variable.x) / 2",
            "-35-variable.test+(340-30*variable.x)/2",
        ),
        // More tests, making sure of the order of operations
        ("(1 + 2) * 3", "9"),
        ("1 + 2 * 3 + 4", "11"),
        ("(1 + 2) * (3 + 4)", "21"),
        ("1 + 2 * 3 + 4 * 5", "27"),
    ] {
        let expression = parse_strict(source, "test").unwrap();
        assert_eq!(
            resolve_static(&expression).to_string(),
            expected,
            "{source}"
        );
    }
}
