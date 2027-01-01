use super::*;
use salp_json::JsonDocument;
use serde_json::json;

#[test]
fn reference_cycles_report_where_validation_stopped() {
    // Each cycle reaches the depth limit without consuming the instance.
    for schema in [
        json!({"anyOf": [{"$ref": "#"}]}),
        json!({"allOf": [{"$ref": "#/definitions/a"}], "definitions": {
            "a": {"$ref": "#/definitions/a"}
        }}),
        json!({"allOf": [{"$ref": "#/definitions/a"}], "definitions": {
            "a": {"$ref": "#/definitions/b"},
            "b": {"not": {"$ref": "#/definitions/a"}}
        }}),
        json!({"properties": {"x": {"$ref": "#/definitions/loop"}}, "definitions": {
            "loop": {"oneOf": [{"$ref": "#/definitions/loop"}]}
        }}),
    ] {
        let found = TestValidator::new(&schema).findings(&json!({"x": 1}));
        assert!(
            found
                .iter()
                .any(|finding| finding.code == "validation-limit"
                    && finding.severity == Severity::Warning),
            "{schema}: {found:?}"
        );
    }
    // A cycle through the instance only follows the instance's depth.
    let tree = json!({"type": "array", "items": {"$ref": "#"}});
    let mut deep = json!("leaf");
    for _ in 0..salp_json::MAX_NESTING - 1 {
        deep = json!([deep]);
    }
    let found = TestValidator::new(&tree).findings(&deep);
    assert_eq!(found.len(), 1, "{found:?}");
    assert_eq!(found[0].code, "type");
    assert_eq!(found[0].severity, Severity::Error);
}

#[test]
fn stopped_checks_are_not_reused_as_accepted() {
    let schema = json!({
        "properties": {"x": {"$ref": "#/definitions/loop"}, "y": {"type": "string"}},
        "definitions": {"loop": {"anyOf": [{"$ref": "#/definitions/loop"}]}}
    });
    let validator = SchemaValidator::standalone(schema);
    let environment = Environment {
        schemas: None,
        context: None,
    };
    for source in [r#"{"x": {}, "y": "a"}"#, r#"{"x": {}, "y": "b"}"#] {
        let document = Arc::new(JsonDocument::parse(source));
        let found = validator
            .validate(environment, document.root().unwrap(), Some(&document))
            .unwrap();
        let codes: Vec<_> = found.iter().map(|finding| finding.code).collect();
        assert_eq!(codes, ["validation-limit"], "{source}");
    }
}

fn findings(schema: Value, instance: Value) -> Vec<BedrockSchemaDiagnostic> {
    let document = JsonDocument::parse(instance.to_string());
    SchemaValidator::standalone(schema)
        .validate(
            Environment {
                schemas: None,
                context: None,
            },
            document.root().unwrap(),
            None,
        )
        .unwrap()
}

#[test]
fn a_fault_found_twice_is_reported_once_in_its_first_place() {
    let rule = json!({"additionalProperties": {"type": "string"}});
    let validator = TestValidator::new(&json!({"allOf": [rule, rule]}));
    let found = validator.findings(&json!({"b": 1, "a": 2, "c": "fine", "d": 3}));
    let places = found.iter().map(|finding| finding.instance_path.as_str());
    assert_eq!(places.collect::<Vec<_>>(), ["/b", "/a", "/d"]);
}

#[test]
fn union_lists_are_shared_only_for_the_same_reference_sources() {
    let mut unions = Unions::default();
    let common: crate::Names = ["shared"].into_iter().collect();
    let owner: crate::Names = ["first"].into_iter().collect();
    let mut merge = |values| {
        let Options::Merged(list) = unions.merge(vec![
            Options::References(common.clone()),
            Options::References(values),
        ]) else {
            unreachable!()
        };
        list
    };
    let first = merge(owner.clone());
    assert!(Arc::ptr_eq(&first, &merge(owner)));
    let second = Options::Merged(merge(["second"].into_iter().collect()));
    assert_eq!(second.len(), 2);
    assert_eq!(second.text(0), Some("shared"));
    assert_eq!(second.text(1), Some("second"));
}

#[test]
fn repeated_unions_keep_each_order_and_remove_duplicates() {
    let left = json!({"enum":["ace","acb"]});
    let right = json!({"enum":["acd","ace"]});
    let validator = TestValidator::new(&json!({"items":{"properties":{
        "a":{"anyOf":[left,right]}, "b":{"anyOf":[right,left]}
    }}}));
    let findings = validator.findings(&json!([{"a":"ac","b":"ac"},{"a":"ac","b":"ac"}]));
    assert_eq!(findings.len(), 4);
    for finding in findings {
        let fixes = finding
            .fixes
            .iter()
            .map(|fix| fix.value.as_ref().unwrap().as_str().unwrap())
            .collect::<Vec<_>>();
        assert_eq!(
            fixes,
            if finding.instance_path.ends_with("/a") {
                ["ace", "acb", "acd"]
            } else {
                ["acd", "ace", "acb"]
            }
        );
    }
}

#[test]
fn distinct_keeps_first_appearances_in_order() {
    let values = vec![
        json!("b"),
        json!(1),
        json!("a"),
        json!("b"),
        json!(1),
        json!("1"),
    ];
    let schema = SchemaArc::from_value(&Value::Array(values));
    let mut unions = Unions::default();
    let inner = unions.merge(vec![Options::Values(schema.get().as_array().unwrap())]);
    let names: crate::Names = ["a", "é"].into_iter().collect();
    let merged = unions.merge(vec![inner, Options::References(names.clone())]);
    assert_eq!(
        (0..merged.len())
            .map(|i| merged.value(i))
            .collect::<Vec<_>>(),
        vec![json!("b"), json!(1), json!("a"), json!("1"), json!("é")]
    );
    assert!(std::ptr::eq(merged.text(4).unwrap(), names.get(1).unwrap()));
}

#[test]
fn large_union_borrows_names_and_keeps_the_first_three_tied_fixes() {
    let names: crate::Names = (0..4096).map(|i| format!("tile_{i:04}")).collect();
    let schema = SchemaArc::from_value(&json!(["tile_0002", "tile_0001", "tile_0002"]));
    let options = Unions::default().merge(vec![
        Options::Values(schema.get().as_array().unwrap()),
        Options::References(names.clone()),
    ]);
    assert_eq!(options.len(), names.len());
    assert!(std::ptr::eq(
        options.text(4095).unwrap(),
        names.get(4095).unwrap()
    ));
    let candidates = Spellings::default().candidates(&options, "tile_");
    assert_eq!(
        offered(&options, Some("tile_"), &candidates),
        [json!("tile_0002"), json!("tile_0001"), json!("tile_0000")]
    );
}

#[test]
fn unknown_properties_point_at_their_key_and_suggest_a_name() {
    let schema = json!({"properties": {"minecraft:health": {}}, "additionalProperties": false});
    let source = r#"{"minecraft:helth": 1}"#;
    let document = JsonDocument::parse(source.to_owned());
    let found = SchemaValidator::standalone(schema)
        .validate(
            Environment {
                schemas: None,
                context: None,
            },
            document.root().unwrap(),
            None,
        )
        .unwrap();
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].code, "unknown-property");
    assert_eq!(found[0].instance_path, "");
    assert_eq!(
        found[0].message,
        "Unknown property `minecraft:helth`. Did you mean `minecraft:health`?"
    );
    let span = found[0].span.unwrap();
    assert_eq!(
        &source[span.start as usize..span.end as usize],
        r#""minecraft:helth""#
    );
}

#[test]
fn property_name_enums_report_unknown_keys() {
    let found = findings(
        json!({"propertyNames": {"enum": ["alpha", "beta"]}}),
        json!({"alpah": 1, "beta": 2}),
    );
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].code, "property-name");
    assert_eq!(
        found[0].message,
        "Property name `alpah` is not allowed here. Did you mean `alpha`?"
    );
    assert_eq!(found[0].fixes[0].pointer, "/alpah");
    // The likely fix comes before deleting it.
    let renames: Vec<_> = found[0]
        .fixes
        .iter()
        .map(|fix| fix.rename.as_deref())
        .collect();
    assert_eq!(renames, [Some("alpha"), None]);
}

#[test]
fn unions_of_types_name_every_type() {
    let found = findings(
        json!({"anyOf": [{"type": "string"}, {"type": "object"}]}),
        json!(1),
    );
    assert_eq!(found[0].code, "type");
    assert_eq!(
        found[0].message,
        "Expected object or string, found a number."
    );
}

#[test]
fn unions_of_values_list_every_value() {
    let found = findings(
        json!({"anyOf": [{"const": "minecraft:egg"}, {"enum": ["minecraft:sniffer_egg"]}]}),
        json!("minecraft:eg"),
    );
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].code, "enum");
    assert_eq!(
        found[0].message,
        r#"Expected one of "minecraft:egg" or "minecraft:sniffer_egg"; found "minecraft:eg". Did you mean `minecraft:egg`?"#
    );
}

#[test]
fn unions_report_every_failure_of_the_closest_branch() {
    let schema = json!({"anyOf": [
        {"type": "string"},
        {"type": "object", "properties": {"a": {"type": "integer"}, "b": {"type": "string"}}}
    ]});
    let found = findings(schema, json!({"a": "x", "b": 2}));
    let paths = found
        .iter()
        .map(|finding| finding.instance_path.as_str())
        .collect::<Vec<_>>();
    assert_eq!(paths, ["/a", "/b"]);
}

#[test]
fn failed_patterns_show_the_schemas_message() {
    let first = |schema: Value, instance: Value| {
        let mut found = findings(schema, instance);
        assert_eq!(found.len(), 1);
        let found = found.remove(0);
        (found.code, found.message, found.fixes.len())
    };
    let plain = json!({"pattern": "^#[a-z]+$"});
    let explained = json!({
        "pattern": "^#[a-z]+$",
        "patternErrorMessage": "Start with `#`."
    });
    assert_eq!(
        first(plain.clone(), json!("glow")),
        (
            "validation",
            r#"Expected a string matching `^#[a-z]+$`; found "glow"."#.into(),
            0
        )
    );
    assert_eq!(
        first(explained.clone(), json!("glow")),
        (
            "validation",
            r#""glow" is not valid here. Start with `#`."#.into(),
            0
        )
    );
    assert_eq!(
        first(json!({"propertyNames": plain}), json!({"glow": 1})),
        (
            "property-name",
            "Property name `glow` must match `^#[a-z]+$`.".into(),
            1
        )
    );
    assert_eq!(
        first(json!({"propertyNames": explained}), json!({"glow": 1})),
        (
            "property-name",
            "`glow` is not a valid name. Start with `#`.".into(),
            1
        )
    );
    // The union reports the branch that wanted a string.
    assert_eq!(
        first(
            json!({"anyOf": [{"type": "boolean"}, explained]}),
            json!("glow")
        )
        .1,
        r#""glow" is not valid here. Start with `#`."#
    );
    // The message alone asserts nothing.
    assert!(findings(json!({"patternErrorMessage": "Unused."}), json!("glow")).is_empty());
}

/// Reusing what the version before accepted finds what a full pass finds,
/// also in broken text and with edits at several places.
#[test]
fn random_edits_find_what_a_full_pass_finds() {
    let schema = || {
        SchemaValidator::standalone(json!({
            "properties": {"groups": {"additionalProperties": {"$ref": "#/definitions/group"}}},
            "additionalProperties": false,
            "definitions": {"group": {
                "required": ["size"],
                "properties": {
                    "size": {"type": "integer", "maximum": 500},
                    "names": {"type": "array", "items": {"type": "string", "maxLength": 6}},
                    "on": {"anyOf": [{"type": "boolean"}, {"enum": ["yes", "no"]}]}
                },
                "additionalProperties": false
            }}
        }))
    };
    let environment = Environment {
        schemas: None,
        context: None,
    };
    let groups: Vec<_> = (0..90)
        .map(|at| format!(r#""g{at}":{{"size":{at},"names":["a{at}","b"],"on":"yes"}}"#))
        .collect();
    let original = format!("{{\"groups\":{{{}}}}}", groups.join(",\n"));
    let mut seed = 11_u64;
    let mut next = |bound: usize| {
        seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
        (seed >> 33) as usize % bound
    };
    let retaining = schema();
    let mut text = salp_revision::Revision::editable(original.clone());
    let mut found = 0;
    for step in 0..400 {
        let before = text.clone();
        let mut changes = salp_syntax::TextChanges::default();
        for _ in 0..=next(3) {
            let start = next(text.len());
            let end = (start + next(3)).min(text.len());
            let typed = ["x", "1", "\n", ",", "\"", "", "}", "\"k\":2,"][next(8)];
            text = text.replace(start..end, typed).unwrap();
            changes.push(salp_syntax::TextChange {
                start: start as u32,
                old_end: end as u32,
                new_end: (start + typed.len()) as u32,
            });
        }
        text.set_edit(&before, changes);
        let document = Arc::new(JsonDocument::parse(text.clone()));
        let root = document.root().unwrap();
        let reused = retaining.validate(environment, root, Some(&document));
        let full = schema().validate(environment, root, None);
        let (reused, full) = (reused.unwrap(), full.unwrap());
        assert_eq!(reused, full, "step {step}: {}", &*text);
        found += usize::from(!full.is_empty());
        // Broken text stays for a while, then the file is valid again.
        if next(6) == 0 {
            text = salp_revision::Revision::editable(original.clone());
        }
    }
    assert!(found > 100, "{found}");
}

#[test]
fn reused_acceptances_keep_the_reads_they_depended_on() {
    #[derive(Debug)]
    struct Items(Vec<String>);
    impl crate::SchemaReferenceSource for Items {
        fn reference_values(&self, _: &str, _: Option<&str>, _: &str) -> Vec<String> {
            self.0.clone()
        }
        fn block_state_domains(
            &self,
            _: &str,
        ) -> Option<std::collections::BTreeMap<String, Vec<Value>>> {
            None
        }
    }
    let context = |items: &[&str]| {
        BedrockSchemaContext::new(
            Default::default(),
            Default::default(),
            Default::default(),
            Some(Arc::new(Items(
                items.iter().map(|item| (*item).into()).collect(),
            ))),
            Default::default(),
        )
    };
    let validator = SchemaValidator::standalone(json!({"properties": {
        "items": {"type": "array", "items": {
            REFERENCE_SET_KEYWORD: {"kind": "item", "key": "identifier"}
        }},
        "x": {}
    }}));
    let pass = |x: u32, context: &BedrockSchemaContext| {
        let document = Arc::new(JsonDocument::parse(
            json!({"items": ["demo:food", "demo:stone"], "x": x}).to_string(),
        ));
        let environment = Environment {
            schemas: None,
            context: Some(context),
        };
        validator
            .validate(environment, document.root().unwrap(), Some(&document))
            .unwrap()
    };
    let known = context(&["demo:food", "demo:stone"]);
    assert!(pass(1, &known).is_empty());
    // An edit elsewhere reuses the items' acceptance, without reading the
    // set again.
    assert!(pass(2, &context(&["demo:food", "demo:stone"])).is_empty());
    // The project drops an item: the next edit must check the items again.
    let findings = pass(3, &context(&["demo:stone"]));
    assert!(
        findings
            .iter()
            .any(|finding| finding.instance_path == "/items/0"),
        "{findings:#?}"
    );
}

#[test]
fn reads_of_gone_names_do_not_pile_up() {
    // Every name asks for a set of its own.
    let mut properties: serde_json::Map<String, Value> = (0..200)
        .map(|at| {
            let set = json!({"kind": format!("kind{at}"), "key": "identifier"});
            (format!("name{at}"), json!({REFERENCE_SET_KEYWORD: set}))
        })
        .collect();
    properties.insert("others".into(), json!({"items": {"type": "integer"}}));
    let validator = SchemaValidator::standalone(json!({"properties": properties}));
    let context = BedrockSchemaContext::default();
    let reads_after = |document: Value| {
        let document = Arc::new(JsonDocument::parse(document.to_string()));
        let environment = Environment {
            schemas: None,
            context: Some(&context),
        };
        validator
            .validate(environment, document.root().unwrap(), Some(&document))
            .unwrap();
        let previous = validator.previous.lock().unwrap();
        previous.as_ref().unwrap().reads.len()
    };

    // A name is typed in a file of a hundred other values.
    let others = vec![1; 100];
    let most = (0..200)
        .map(|at| reads_after(json!({"others": others, format!("name{at}"): "x"})))
        .max()
        .unwrap();
    let limit = 100 / VALUES_PER_READ + 1;
    assert!((2..=limit + 1).contains(&most), "{most}");

    // A large file is checked, then a small one.
    let large: serde_json::Map<String, Value> = (0..200)
        .map(|at| (format!("name{at}"), json!("x")))
        .collect();
    assert!(reads_after(large.into()) >= 200);
    assert_eq!(reads_after(json!({"name0": "x"})), 1);
}

#[test]
fn unknown_project_names_are_told_apart_from_fixed_values() {
    #[derive(Debug)]
    struct Items;
    impl crate::SchemaReferenceSource for Items {
        fn reference_values(&self, _: &str, _: Option<&str>, _: &str) -> Vec<String> {
            vec!["demo:food".into()]
        }
        fn block_state_domains(
            &self,
            _: &str,
        ) -> Option<std::collections::BTreeMap<String, Vec<Value>>> {
            None
        }
    }
    let context = BedrockSchemaContext::new(
        Default::default(),
        Default::default(),
        Default::default(),
        Some(Arc::new(Items)),
        Default::default(),
    );
    let vanilla = json!({"type": "string", "enum": ["minecraft:egg"]});
    let project = json!({REFERENCE_SET_KEYWORD: {"kind": "item", "key": "identifier"}});
    let listed = json!({"anyOf": [vanilla, project]});
    let patterned = json!({"anyOf": [vanilla, project, {"type": "string", "pattern": "^x:"}]});
    let schema = json!({"properties": {
        "fixed": vanilla, "listed": listed, "patterned": patterned,
        "names": {"propertyNames": patterned}, "gated": {"items": false}
    }});
    let document = JsonDocument::parse(
        json!({
            "fixed": "demo:no", "listed": "demo:no", "patterned": "demo:no",
            "names": {"demo:no": 1, "demo:food": 1}, "gated": [1]
        })
        .to_string(),
    );
    let environment = Environment {
        schemas: None,
        context: Some(&context),
    };
    let codes = SchemaValidator::standalone(schema)
        .validate(environment, document.root().unwrap(), None)
        .unwrap()
        .into_iter()
        .map(|finding| (finding.instance_path, finding.code))
        .collect::<Vec<_>>();
    let found = |path: &str, code: &'static str| (path.to_owned(), code);
    assert_eq!(
        codes,
        [
            found("/fixed", "enum"),
            found("/listed", "reference"),
            found("/patterned", "reference"),
            found("/names", "reference-name"),
            found("/gated/0", "unavailable"),
        ]
    );
}

#[test]
fn conditional_switches_decide_as_each_condition_would() {
    // Discriminating conditions dispatch by value; the same conditions
    // with an always-true assertion added are evaluated one by one.
    let arms = |linear: bool| {
        let condition = |test: Value| {
            let mut condition = json!({"properties": {"test": test}});
            if linear {
                condition["minProperties"] = json!(0);
            }
            condition
        };
        json!([
            {"if": condition(json!({"const": "a"})), "then": {"required": ["a"]}},
            {"if": condition(json!({"enum": ["b", "c"]})), "then": {"required": ["bc"]}},
            {"if": condition(json!({"type": "string", "const": "c"})), "then": {"required": ["c"]},
             "else": {"properties": {"c": false}}},
            {"if": condition(json!({"const": "d"})), "then": {"properties": {"d": {"type": "integer"}}}},
            {"if": condition(json!({"enum": ["a", "d"]})), "else": {"required": ["not_ad"]}}
        ])
    };
    let switched = TestValidator::new(&json!({"allOf": arms(false)}));
    let linear = TestValidator::new(&json!({"allOf": arms(true)}));
    for instance in [
        json!({}),
        json!({"test": "a"}),
        json!({"test": "a", "a": 1}),
        json!({"test": "b"}),
        json!({"test": "c", "c": 1, "bc": 1}),
        json!({"test": "d", "d": "x"}),
        json!({"test": "e", "c": 1}),
        json!({"test": 5, "c": 1}),
        json!("not an object"),
        json!([1]),
    ] {
        assert_eq!(
            switched.findings(&instance),
            linear.findings(&instance),
            "{instance}"
        );
        assert_eq!(
            switched.is_valid(&instance),
            linear.is_valid(&instance),
            "{instance}"
        );
    }
}

#[test]
fn ref_siblings_are_ignored_and_cycles_terminate() {
    let schema = json!({
        "definitions": {"loop": {"$ref": "#/definitions/loop"}, "text": {"type": "string"}},
        "properties": {
            "a": {"$ref": "#/definitions/text", "type": "integer"},
            "b": {"$ref": "#/definitions/loop"}
        }
    });
    let found = findings(schema.clone(), json!({"a": "x", "b": 1}));
    let found: Vec<_> = found
        .iter()
        .map(|finding| (finding.code, finding.instance_path.as_str()))
        .collect();
    assert_eq!(found, [("validation-limit", "/b")]);
    assert_eq!(findings(schema, json!({"a": 1}))[0].code, "type");
}

#[test]
fn integer_fixes_keep_all_decimal_digits() {
    for number in [
        json!(9007199254740993_i64),
        json!(i64::MIN + 1),
        json!(u64::MAX),
    ] {
        let found = findings(json!({"type":"integer"}), json!(number.to_string()));
        assert_eq!(found[0].fixes[0].value.as_ref(), Some(&number));
    }
}

#[test]
fn number_subsumes_integer_in_diagnostics_and_repairs() {
    let found = findings(json!({"type":["number","integer"]}), json!("1.5"));
    assert_eq!(found[0].fixes.len(), 1);
    assert_eq!(found[0].fixes[0].value, Some(json!(1.5)));
    assert!(found[0].message.contains("number"));
    assert!(!found[0].message.contains("integer"));
}

#[test]
fn constant_folding_ignores_siblings_of_references() {
    let schema = json!({
        "definitions":{"s":{"type":"string"}},
        "not":{"$ref":"#/definitions/s","not":{}}
    });
    assert!(!findings(schema.clone(), json!("x")).is_empty());
    assert!(findings(schema, json!(1)).is_empty());
}

#[test]
fn integral_float_limits_apply_to_strings_arrays_and_objects() {
    for (schema, instance) in [
        (json!({"minLength":2.0}), json!("x")),
        (json!({"maxItems":0.0}), json!([1])),
        (json!({"minProperties":1.0}), json!({})),
    ] {
        assert!(!findings(schema.clone(), instance).is_empty(), "{schema}");
    }
    assert!(findings(json!({"minLength":1.5}), json!("x")).is_empty());
}

#[test]
fn large_number_divisor_has_one_decimal_meaning() {
    let schema = json!({"multipleOf":1.0000000000000001e18});
    for value in [json!(1000000000000000100_i64), json!(1.0000000000000001e18)] {
        assert!(findings(schema.clone(), value).is_empty());
    }
}

#[test]
fn large_number_repairs_do_not_round_an_unsafe_fraction() {
    for text in ["9007199254740993.1", "9999999999999999999.1"] {
        let found = findings(json!({"type":"integer"}), json!(text));
        assert!(found[0].fixes.is_empty(), "{text}: {:?}", found[0].fixes);
    }
}

#[test]
fn rounded_fraction_repairs_require_lossless_decimal_input() {
    for text in [
        "4503599627370496.5",
        "-4503599627370496.5",
        "1.49999999999999999",
    ] {
        for kind in ["integer", "number"] {
            let found = findings(json!({"type":kind}), json!(text));
            assert!(found[0].fixes.is_empty(), "{text}: {:?}", found[0].fixes);
        }
    }
    let found = findings(json!({"type":"integer"}), json!("1.5"));
    assert_eq!(found[0].fixes[0].value, Some(json!(2)));
}

#[test]
fn large_number_diagnostics_show_the_schema_minimum() {
    for (schema, value) in [
        (json!({"minLength":1e20}), json!("x")),
        (json!({"minItems":1e20}), json!([])),
        (json!({"minProperties":1e20}), json!({})),
    ] {
        let found = findings(schema, value);
        assert!(
            found[0].message.contains(&json!(1e20).to_string()),
            "{}",
            found[0].message
        );
    }
}

#[test]
fn decimal_boundary_keeps_integral_conversion_digits() {
    for text in [
        "9007199254740993.0",
        "9007199254740993e0",
        "90071992547409930e-1",
    ] {
        let found = findings(json!({"type":"integer"}), json!(text));
        assert_eq!(
            found[0].fixes[0].value,
            Some(json!(9007199254740993_i64)),
            "{text}"
        );
    }
}

#[test]
fn decimal_boundary_obeys_minima_above_u64() {
    for (schema, instance) in [
        (json!({"minLength":1e20}), json!("x")),
        (json!({"minItems":1e20}), json!([1])),
        (json!({"minProperties":1e20}), json!({"a":1})),
    ] {
        assert!(!findings(schema, instance).is_empty());
    }
}

#[test]
fn decimal_boundary_accepts_exact_multiples() {
    assert!(findings(json!({"multipleOf":0.07}), json!(140000000000000_i64)).is_empty());
}

#[test]
fn decimal_boundary_rejects_a_large_fractional_quotient() {
    assert!(!findings(json!({"multipleOf":8}), json!(4000000000000001.0)).is_empty());
}

#[test]
fn large_decimal_multiples_allow_division_roundoff() {
    let schema = json!({"multipleOf": 0.1});
    assert!(findings(schema.clone(), json!(100000000.1)).is_empty());
    assert!(!findings(schema, json!(100000000.15)).is_empty());
}

#[test]
fn large_quotients_still_require_a_multiple() {
    for number in [1000000001_i64, -1000000001, 9007199254740993] {
        let schema = json!({"multipleOf":2});
        assert!(
            !findings(schema.clone(), json!(number)).is_empty(),
            "{number}"
        );
        assert!(findings(schema, json!(number - 1)).is_empty());
    }
    assert!(!findings(json!({"multipleOf":0.5}), json!(500000000.25)).is_empty());
    assert!(findings(json!({"multipleOf":0.1}), json!(0.3)).is_empty());
}

#[test]
fn integer_validation_respects_the_authored_fraction() {
    let doc = JsonDocument::parse("[9007199254740992.5, 1e2]");
    let array = doc.root().unwrap();
    let integer = Types::named("integer");
    assert!(!integer.matches(array.get(0).unwrap()));
    assert!(integer.matches(array.get(1).unwrap()));
}

#[test]
fn keywords_follow_draft_7() {
    let cases = [
        (json!({"type": "integer"}), json!(1.0), true),
        (json!({"type": "integer"}), json!(1.5), false),
        (json!({"multipleOf": 0.1}), json!(0.3), true),
        (json!({"exclusiveMaximum": 3}), json!(3), false),
        (json!({"minLength": 2}), json!("é"), false),
        (json!({"pattern": "^a"}), json!("ba"), false),
        (json!({"format": "uri"}), json!("https://example.com"), true),
        (json!({"format": "uri"}), json!("not a uri"), false),
        (
            json!({"items": [{"type": "string"}], "additionalItems": false}),
            json!(["a", 1]),
            false,
        ),
        (json!({"uniqueItems": true}), json!([1, 1.0]), false),
        (json!({"contains": {"const": 2}}), json!([1, 2]), true),
        (
            json!({"dependencies": {"a": ["b"]}}),
            json!({"a": 1}),
            false,
        ),
        (
            json!({"dependencies": {"a": {"required": ["c"]}}}),
            json!({"b": 1}),
            true,
        ),
        (
            json!({"oneOf": [{"type": "number"}, {"type": "integer"}]}),
            json!(1),
            false,
        ),
        (json!({"not": {"type": "string"}}), json!(1), true),
        (
            json!({"if": {"const": 1}, "then": {"const": 2}, "else": {"const": 1}}),
            json!(3),
            false,
        ),
        (
            json!({"patternProperties": {"^x": {"type": "string"}}}),
            json!({"xa": 1}),
            false,
        ),
        (json!({"maxProperties": 1}), json!({"a": 1, "b": 2}), false),
        (json!(false), json!(null), false),
    ];
    for (schema, instance, valid) in cases {
        let document = JsonDocument::parse(instance.to_string());
        let validator = SchemaValidator::standalone(schema.clone());
        let environment = Environment {
            schemas: None,
            context: None,
        };
        let root = document.root().unwrap();
        assert_eq!(
            validator.is_valid(environment, root).unwrap(),
            valid,
            "{schema} {instance}"
        );
        assert_eq!(
            validator
                .validate(environment, root, None)
                .unwrap()
                .is_empty(),
            valid,
            "{schema} {instance}"
        );
    }
}

#[test]
fn values_still_being_typed_are_not_reported() {
    let document = JsonDocument::parse(r#"{"a": }"#.to_owned());
    let found = SchemaValidator::standalone(json!({"properties": {"a": {"type": "string"}}}))
        .validate(
            Environment {
                schemas: None,
                context: None,
            },
            document.root().unwrap(),
            None,
        )
        .unwrap();
    assert!(found.is_empty());
}

#[test]
fn a_fix_that_keeps_the_value_comes_before_one_that_replaces_it() {
    let found = findings(json!({"type": ["object", "integer"]}), json!("20"));
    let values = found[0].fixes.iter().map(|fix| fix.value.clone().unwrap());
    assert_eq!(values.collect::<Vec<_>>(), [json!(20), json!({})]);
}

#[test]
fn single_property_checks_the_last_value_of_a_repeated_key() {
    let validator = TestValidator::new(&json!({"properties": {"a": {"type": "string"}}}));
    let document = JsonDocument::parse(r#"{"a":"ok","other":true,"\u0061":42}"#);
    let findings = validator
        .validator
        .validate(validator.environment(), document.root().unwrap(), None)
        .unwrap();
    assert_eq!(findings.len(), 1);
    assert_eq!(findings[0].instance_path, "/a");
    assert_eq!(findings[0].code, "type");
}

#[test]
fn merged_additional_rules_keep_group_order_and_match_the_high_bit() {
    let mut groups = vec![json!({"properties": {"ignored": {}}}); MAX_MERGED];
    groups[1] = json!({"additionalProperties": {"type": "boolean"}});
    groups[MAX_MERGED - 1] = json!({
        "properties": {"known": {}},
        "patternProperties": {"^allowed": {}},
        "additionalProperties": {"type": "string"}
    });
    let validator = TestValidator::new(&json!({"allOf": groups}));
    assert!(validator.is_valid(&json!({"known": true, "allowed_key": true})));
    let findings = validator.findings(&json!({"other": 1}));
    assert_eq!(findings.len(), 2);
    assert!(findings[0].message.contains("boolean"));
    assert!(findings[1].message.contains("string"));
}

#[test]
fn merged_property_groups_keep_each_groups_additional_properties() {
    let schema = json!({
        "definitions": {"strict": {"properties": {"a": {"type": "string"}}, "additionalProperties": false}},
        "allOf": [
            {"$ref": "#/definitions/strict"},
            {"properties": {"b": {"type": "integer"}}, "patternProperties": {"^x": {"type": "boolean"}}},
            {"properties": {"a": {"minLength": 2}}, "additionalProperties": {"type": "null"}}
        ]
    });
    let validator = TestValidator::new(&schema);
    // The strict group admits only `a`, whatever the others allow; the
    // last group's `additionalProperties` sees only names it lacks.
    let loose = json!({
        "allOf": [
            {"properties": {"b": {"type": "integer"}}, "patternProperties": {"^x": {"type": "boolean"}}},
            {"properties": {"a": {"minLength": 2}}, "additionalProperties": {"type": "null"}}
        ]
    });
    let loose = TestValidator::new(&loose);
    for (instance, strict, open) in [
        (json!({"a": "xy"}), true, true),
        (json!({"a": "x"}), false, false),
        (json!({"a": 1}), false, true),
        (json!({"b": 1}), false, false),
        (json!({"b": null}), false, false),
        (json!({"xa": true}), false, false),
        (json!({"xa": null}), false, false),
        (json!({"c": null}), false, true),
        (json!({"a": "xy", "b": "no"}), false, false),
    ] {
        assert_eq!(validator.is_valid(&instance), strict, "{instance}");
        assert_eq!(
            validator.findings(&instance).is_empty(),
            strict,
            "{instance}"
        );
        assert_eq!(loose.is_valid(&instance), open, "loose {instance}");
        assert_eq!(
            loose.findings(&instance).is_empty(),
            open,
            "loose {instance}"
        );
    }
}

#[test]
fn deprecations_warn_from_the_branch_that_accepts_the_value() {
    let old = json!({"type": "string", "deprecationMessage": "Use an object."});
    let schema = json!({
        "definitions": {"old": old},
        "properties": {
            "list": {"items": {"anyOf": [old, {"type": "object"}]}},
            "one": {"oneOf": [{"type": "object"}, old]},
            // Another branch accepts the value without a deprecation.
            "either": {"anyOf": [old, {"const": "a"}]},
            // Questions about the value, not schemas for it.
            "asked": {"if": old, "then": {"const": "a"}},
            "contained": {"contains": old},
            "negated": {"not": {"allOf": [old, {"const": "b"}]}},
            "gone": {"x-salp-removed": true},
            "kept": {"x-salp-removed": false, "deprecationMessage": "Old."}
        }
    });
    let validator = |version: Option<&str>| {
        let mut validator = SchemaValidator::standalone(schema.clone());
        validator.format_version = version.map(Into::into);
        validator.document_version = DocumentVersion::parse(version);
        validator
    };
    let environment = Environment {
        schemas: None,
        context: None,
    };
    let check = |validator: &SchemaValidator, instance: &Value| {
        let document = Arc::new(JsonDocument::parse(instance.to_string()));
        let root = document.root().unwrap();
        let findings = validator
            .validate(environment, root, Some(&document))
            .unwrap();
        assert_eq!(
            validator.is_valid(environment, root).unwrap(),
            findings
                .iter()
                .all(|found| found.severity == Severity::Warning)
        );
        findings
            .into_iter()
            .map(|found| (found.instance_path, found.code))
            .collect::<Vec<_>>()
    };
    let found = |path: &str, code: &'static str| (path.to_owned(), code);
    let instance = |last: &str| {
        json!({
            "list": [{}, "x"], "one": "x", "either": "a", "asked": "a",
            "contained": ["a"], "negated": "a", "gone": 1, "kept": last
        })
    };
    let expected = [
        found("/gone", "removed"),
        found("/list/1", "deprecated"),
        found("/one", "deprecated"),
        found("/kept", "deprecated"),
    ];
    let retained = validator(Some("1.20.0"));
    // An edit elsewhere keeps the warnings of what it left alone.
    for last in ["x", "y"] {
        let mut findings = check(&retained, &instance(last));
        findings.sort();
        let mut expected = expected.to_vec();
        expected.sort();
        assert_eq!(findings, expected);
    }
    assert_eq!(check(&validator(None), &instance("x")), []);
}

#[test]
fn retained_documents_validate_like_fresh_ones_after_edits() {
    let schema = json!({
        "properties": {
            "groups": {"additionalProperties": {
                "properties": {"scale": {"type": "number", "minimum": 0}},
                "additionalProperties": false
            }},
            "list": {"items": {"enum": ["a", "b"]}}
        }
    });
    let retained = SchemaValidator::standalone(schema.clone());
    let environment = Environment {
        schemas: None,
        context: None,
    };
    let versions = [
        json!({"groups": {"g1": {"scale": 1}, "g2": {"scale": 2}}, "list": ["a", "b"]}),
        json!({"groups": {"g1": {"scale": -1}, "g2": {"scale": 2}}, "list": ["a", "b"]}),
        json!({"groups": {"g1": {"scale": -1}, "g2": {"scale": 2, "x": 1}}, "list": ["b", "c"]}),
        json!({"groups": {"g2": {"scale": 2}, "g1": {"scale": 1}}, "list": ["b", "a"]}),
        json!({"groups": {"g1": {"scale": 1}, "g2": {"scale": 2}}, "list": ["a", "b"]}),
    ];
    for version in versions {
        let document = Arc::new(JsonDocument::parse(version.to_string()));
        let root = document.root().unwrap();
        let incremental = retained
            .validate(environment, root, Some(&document))
            .unwrap();
        let fresh = SchemaValidator::standalone(schema.clone())
            .validate(environment, root, None)
            .unwrap();
        assert_eq!(incremental, fresh, "{version}");
    }
}

#[test]
fn retained_documents_survive_edits_that_reparse_the_rest() {
    let schema = json!({
        "additionalProperties": {
            "properties": {"v": {"type": "number"}},
            "additionalProperties": false
        }
    });
    let retained = SchemaValidator::standalone(schema.clone());
    let environment = Environment {
        schemas: None,
        context: None,
    };
    let versions = [
        r#"{"a": {"v": 1}, "b": {"v": 2}, "c": {"v": 3}}"#,
        r#"{"a": {"v": 1}, "b": {"v": "2}, "c": {"v": 3}}"#,
        r#"{"a": {"v": 1}, "b": {"v": 2, "w": 1}, "c": {"v": 3}}"#,
        r#"{"a": {"v": 1}, "c": {"v": 3}}"#,
        r#"{"a": {"v": 1}, /* "b": */ "c": {"v": "3"}}"#,
        r#"{"a": {"v": 1}, "b": {"v": 2}, "c": {"v": 3}}"#,
        r#"{"x": {"v": 1}, "a": {"v": 1}, "b": {"v": 2}, "c": {"v": 3}}"#,
    ];
    for version in versions {
        let document = Arc::new(JsonDocument::parse(version));
        let root = document.root().unwrap();
        let incremental = retained
            .validate(environment, root, Some(&document))
            .unwrap();
        let fresh = SchemaValidator::standalone(schema.clone())
            .validate(environment, root, None)
            .unwrap();
        assert_eq!(incremental, fresh, "{version}");
    }
}
