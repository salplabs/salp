use super::paths::pack_root;
use super::test_inputs::{context as fixture_context, References};
use super::*;

fn project(context: &BedrockSchemaContext, mut schema: Value, validation: bool) -> Value {
    project_schema(&mut schema, context, validation).unwrap();
    schema
}

#[test]
fn undo_cannot_validate_a_list_replaced_by_a_rename() {
    const ENTITIES: &str =
        "bedrock/schema/general/reference/identifiers.json#/definitions/entity_identifiers";

    #[derive(Debug)]
    struct Undo {
        catalog: crate::BedrockCatalog,
        renamed: BedrockSchemaContext,
        worker: std::sync::Once,
    }

    impl SchemaReferenceSource for Undo {
        fn reference_values(&self, kind: &str, _: Option<&str>, key: &str) -> Vec<String> {
            if (kind, key) != ("entity", "identifier") {
                return Vec::new();
            }
            // Finish the older worker while the undo checks the original list.
            self.worker.call_once(|| {
                std::thread::scope(|scope| {
                    scope.spawn(|| {
                        let names = self
                            .catalog
                            .schema_reference_values(ENTITIES, &self.renamed);
                        assert!(names.contains("demo:troll"));
                    });
                });
            });
            vec!["demo:goblin".into()]
        }

        fn block_state_domains(&self, _: &str) -> Option<BTreeMap<String, Vec<Value>>> {
            None
        }
    }

    let catalog = crate::BedrockCatalog::bundled().unwrap();
    let entities = |name: &str| {
        Arc::new(References(BTreeMap::from([(
            (
                "entity".into(),
                "BP/entities/a.json".into(),
                "identifier".into(),
            ),
            vec![name.into()],
        )])))
    };
    let original = fixture_context(Default::default(), &[], Default::default())
        .with_references(Some(entities("demo:goblin")), Default::default());
    let names = |context| catalog.schema_reference_values(ENTITIES, context);
    assert!(names(&original).contains("demo:goblin"));
    let renamed = original.with_references(Some(entities("demo:troll")), Default::default());
    let undo = Arc::new(Undo {
        catalog: catalog.clone(),
        renamed: renamed.clone(),
        worker: std::sync::Once::new(),
    });
    let restored = renamed.with_references(Some(undo.clone()), Default::default());
    assert!(names(&restored).contains("demo:goblin"));
    assert!(undo.worker.is_completed());
    assert!(names(&restored).contains("demo:goblin"));
}

#[test]
fn unbuilt_paths_preserve_extension_case_and_generator_boundaries() {
    for extension in ["js", "ts", "mjs", "mts"] {
        assert!(is_unbuilt_source(&format!("BP/name.gen.{extension}")));
        assert!(!is_unbuilt_source(&format!(
            "BP/name.gen/other.{extension}"
        )));
    }
    for path in ["a.bbmodel", "a.YaMl", ".yml", "dir.b/b.YML"] {
        assert!(is_unbuilt_source(path), "{path}");
    }
    for path in [
        "",
        "a.BBMODEL",
        "name.gen.TS",
        "yml",
        "a.json",
        "a.mcfunction",
    ] {
        assert!(!is_unbuilt_source(path), "{path}");
    }
}

#[test]
fn shared_projections_follow_the_limits_and_kind_of_the_active_document() {
    let base = fixture_context(Default::default(), &[], Default::default())
        .with_build(BuildState::Complete);
    let projected = |kind: &str, size: &[u32]| {
        // Only a document with names has entries for them.
        let entries = |maximum: &u32| {
            let limit = json!({"type":"number","maximum":maximum});
            let limits = BTreeMap::from([("demo:size".to_owned(), limit)]);
            ("property".to_owned(), limits)
        };
        let names = |_: &u32| ("property".to_owned(), vec!["demo:size".to_owned()]);
        let context = base.with_active_parts(
            "BP/entities/demo.json".into(),
            None,
            Some(SchemaDocumentReferences {
                kind: kind.into(),
                values: size.iter().map(names).collect(),
                schemas: size.iter().map(entries).collect(),
            }),
        );
        let schema = json!({"x-salp-reference":{
            "kind":"entity","key":"property","scope":"document","output":"properties",
            "check":"exists"
        }});
        let (schema, reads) = recording_reads(|| project(&context, schema, true));
        (schema, Arc::<[ContextRead]>::from(reads), context)
    };
    let documents = [
        ("entity", &[5][..]),
        ("entity", &[99]),
        ("entity", &[]),
        ("block", &[]),
    ];
    for (kind, size) in documents {
        let (schema, reads, _) = projected(kind, size);
        for (other_kind, other_size) in documents {
            let (other, _, context) = projected(other_kind, other_size);
            assert_eq!(
                context.answers_match(&reads),
                schema == other,
                "{kind} {size:?} in {other_kind} {other_size:?}: {schema} and {other}"
            );
        }
    }
}

#[test]
fn path_references_open_the_source_a_build_reads() {
    let spec: ReferencePath = serde_json::from_value(json!({
        "pack": "behaviorPack", "directory": "loot_tables",
        "extensions": [".json"], "output": "packRelative"
    }))
    .unwrap();
    let roots = PackRoots {
        behavior_pack: Some("BP".into()),
        ..Default::default()
    };
    let files: BTreeSet<String> = [
        "BP/loot_tables/commented.jsonc",
        "BP/loot_tables/plain.yaml",
        "BP/loot_tables/upper.JSON",
        "BP/loot_tables/boss.v2.json",
        "BP/subpacks/easy/loot_tables/other.json",
        "BP/subpacks/hard/loot_tables/hard.json",
    ]
    .map(String::from)
    .into();
    for (value, file) in [
        (
            "loot_tables/commented.json",
            Some("BP/loot_tables/commented.jsonc"),
        ),
        (
            "loot_tables/commented",
            Some("BP/loot_tables/commented.jsonc"),
        ),
        (
            "loot_tables/plain.yaml.json",
            Some("BP/loot_tables/plain.yaml"),
        ),
        (
            "loot_tables/hard.json",
            Some("BP/subpacks/hard/loot_tables/hard.json"),
        ),
        ("loot_tables/upper", Some("BP/loot_tables/upper.JSON")),
        ("loot_tables/boss.v2", Some("BP/loot_tables/boss.v2.json")),
        ("loot_tables/plain.json", None),
    ] {
        assert_eq!(
            resolve_reference_path_files(&spec, value, &roots, &files).as_deref(),
            file,
            "{value}"
        );
    }
}

#[test]
fn relative_project_paths_take_the_longest_file_at_a_segment_boundary() {
    let roots = PackRoots::default();
    let files = BTreeSet::from([
        "BP/entities/a.json".to_owned(),
        "entities/a.json".to_owned(),
        "a.json".to_owned(),
    ]);
    for (active, expected) in [
        ("/home/me/project/BP/entities/a.json", "BP/entities/a.json"),
        ("BP/entities/a.json", "BP/entities/a.json"),
        ("/x/sub/entities/a.json", "entities/a.json"),
        ("C:\\project\\BP\\entities\\a.json", "BP/entities/a.json"),
        // A file name is not matched inside a longer segment; with no
        // match the path stays as it is.
        ("/x/xa.json", "x/xa.json"),
    ] {
        assert_eq!(
            relative_project_path(active, &files, &roots),
            expected,
            "{active}"
        );
    }
}

#[test]
fn pack_texts_directory_follows_the_manifest_even_from_an_absolute_path() {
    let roots = PackRoots {
        behavior_pack: Some("BP".into()),
        resource_pack: Some("RP".into()),
        skin_pack: Some("SP".into()),
        world_template: Some("WT".into()),
    };
    let files = BTreeSet::from([
        "BP/manifest.json".to_owned(),
        "BP/texts/en_US.lang".to_owned(),
        "RP/texts/en_US.lang".to_owned(),
        "manifest.json".to_owned(),
    ]);
    assert_eq!(
        pack_texts_directory(&relative_project_path(
            "/salp/workspace/demo/BP/manifest.json",
            &files,
            &roots,
        )),
        "BP/texts"
    );
    assert_eq!(
        pack_texts_directory(&relative_project_path("RP/manifest.json", &files, &roots)),
        "RP/texts"
    );
    assert_eq!(
        pack_texts_directory(&relative_project_path(
            "/tmp/SP/manifest.json",
            &BTreeSet::new(),
            &roots
        )),
        "SP/texts"
    );
    assert_eq!(
        pack_texts_directory(&relative_project_path(
            "WT/behavior_packs/demo/manifest.json",
            &BTreeSet::new(),
            &roots,
        )),
        "WT/behavior_packs/demo/texts"
    );
    assert!(path_in_directory("BP/texts/en_US.lang", "BP/texts"));
    assert!(!path_in_directory("RP/texts/en_US.lang", "BP/texts"));
    assert!(!path_in_directory("BP/texts_extra/en_US.lang", "BP/texts"));
    assert_eq!(pack_root(&roots, "resourcePack"), "RP");
    assert_eq!(
        pack_root(
            &PackRoots {
                resource_pack: Some("custom/resource".into()),
                ..Default::default()
            },
            "resourcePack"
        ),
        "custom/resource"
    );
    assert_eq!(
        query_pack_directory(
            &PackRoots {
                behavior_pack: Some("BP".into()),
                ..Default::default()
            },
            QueryScope::ResourcePack
        )
        .as_deref(),
        Some("RP")
    );
    assert_eq!(
        query_pack_directory(&roots, QueryScope::ResourcePack).as_deref(),
        Some("RP")
    );
}

#[test]
fn completion_templates_do_not_constrain_persisted_identifiers() {
    let context = fixture_context(
        BedrockProjectSettings {
            namespace: Some("demo".into()),
            ..Default::default()
        },
        &[],
        PackRoots::default(),
    )
    .with_active_parts("BP/entities/my.entity.json".into(), None, None);
    let schema = json!({"x-salp-completion":{"source":"template","parts":[{"context":"project.namespace"},":",{"context":"file.stem"}]}});
    assert_eq!(
        project(&context, schema.clone(), false)["enum"],
        json!(["demo:my.entity"])
    );
    let validation = project(&context, schema, true);
    assert!(validation.get("enum").is_none());
    assert!(crate::catalog::TestValidator::new(&validation).is_valid(&json!("another:identifier")));
}

#[test]
fn reference_checks_accept_only_names_the_project_declares() {
    let context = fixture_context(Default::default(), &[], Default::default());
    let strict = project(
        &context,
        json!({"x-salp-reference":{"kind":"entity","key":"identifier","check":"exists"}}),
        true,
    );
    let validator = crate::catalog::TestValidator::with_context(&strict, Arc::new(context.clone()));
    assert!(!validator.is_valid(&json!("demo:missing")));
    let schema = json!({"x-salp-reference":{
        "kind":"entity","key":"identifier","check":"declared","declare":"entities"}});
    let findings = |settings: BedrockProjectSettings, name: &str| {
        let context = fixture_context(settings, &[], Default::default());
        let declared = project(&context, schema.clone(), true);
        crate::catalog::TestValidator::with_context(&declared, Arc::new(context))
            .findings(&json!(name))
    };
    let found = findings(Default::default(), "demo:external");
    assert_eq!(found.len(), 1, "{found:#?}");
    assert_eq!(found[0].code, "undeclared");
    let undeclared = found[0].declare.as_ref().unwrap();
    assert_eq!(
        (undeclared.list.as_str(), undeclared.name.as_str()),
        ("entities", "demo:external")
    );
    let settings = || BedrockProjectSettings {
        declared: BTreeMap::from([("entities".into(), BTreeSet::from(["demo:ext*".into()]))]),
        ..Default::default()
    };
    assert!(findings(settings(), "demo:external").is_empty());
    assert_eq!(findings(settings(), "demo:internal").len(), 1);
}

#[test]
fn active_document_values_do_not_fetch_the_index_they_replace() {
    #[derive(Debug)]
    struct IndexedReads(std::sync::atomic::AtomicUsize);
    impl SchemaReferenceSource for IndexedReads {
        fn reference_values(&self, _: &str, _: Option<&str>, _: &str) -> Vec<String> {
            self.0.fetch_add(1, Ordering::Relaxed);
            vec!["indexed".into()]
        }
        fn block_state_domains(&self, _: &str) -> Option<BTreeMap<String, Vec<Value>>> {
            None
        }
    }
    let references = Arc::new(IndexedReads(std::sync::atomic::AtomicUsize::new(0)));
    let base = BedrockSchemaContext::new(
        Default::default(),
        Default::default(),
        Default::default(),
        Some(references.clone()),
        Default::default(),
    );
    let context = base.with_active_parts(
        "BP/entities/one.json".into(),
        None,
        Some(SchemaDocumentReferences {
            kind: "entity".into(),
            values: BTreeMap::from([("event".into(), vec!["unsaved".into()])]),
            schemas: Default::default(),
        }),
    );
    let query = IndexQuery {
        kind: "entity".into(),
        key: "event".into(),
        scope: QueryScope::Document,
        ..Default::default()
    };
    assert_eq!(context.reference_values(&query), vec!["unsaved"]);
    assert!(context
        .reference_values(&IndexQuery {
            key: "missing".into(),
            ..query.clone()
        })
        .is_empty());
    assert!(context
        .reference_values(&IndexQuery {
            kind: "item".into(),
            ..query.clone()
        })
        .is_empty());
    assert_eq!(references.0.load(Ordering::Relaxed), 0);
    let indexed = base.with_active_parts("BP/entities/one.json".into(), None, None);
    assert_eq!(indexed.reference_values(&query), vec!["indexed"]);
    assert_eq!(references.0.load(Ordering::Relaxed), 1);
}

#[test]
fn document_queries_use_supplied_overlay_and_stay_local() {
    let references = Arc::new(References(BTreeMap::from([
        (
            (
                "entity".into(),
                "BP/entities/one.json".into(),
                "event".into(),
            ),
            vec!["old".into()],
        ),
        (
            (
                "entity".into(),
                "BP/entities/two.json".into(),
                "event".into(),
            ),
            vec!["other".into()],
        ),
    ])));
    let base = BedrockSchemaContext::new(
        Default::default(),
        Default::default(),
        Default::default(),
        Some(references.clone()),
        Arc::new(BTreeMap::new()),
    );
    let context = base.with_active_parts(
        "BP/entities/one.json".into(),
        None,
        Some(SchemaDocumentReferences {
            kind: "entity".into(),
            values: BTreeMap::from([("event".into(), vec!["unsaved".into()])]),
            schemas: BTreeMap::new(),
        }),
    );
    let query = IndexQuery {
        kind: "entity".into(),
        key: "event".into(),
        scope: QueryScope::Document,
        ..Default::default()
    };
    assert_eq!(context.reference_values(&query), vec!["unsaved"]);
    // Project references retain the captured snapshot and include the other document.
    assert_eq!(
        context.reference_values(&IndexQuery {
            scope: QueryScope::Project,
            ..query
        }),
        vec!["old", "other"]
    );
    assert_eq!(
        references.reference_values("entity", Some("BP/entities/one.json"), "event"),
        vec!["old"]
    );
}

#[test]
fn typed_property_reference_preserves_enums_and_numeric_ranges() {
    let context = fixture_context(Default::default(), &[], Default::default()).with_active_parts(
        "BP/entities/one.json".into(),
        None,
        Some(SchemaDocumentReferences {
            kind: "entity".into(),
            values: BTreeMap::from([(
                "property".into(),
                vec!["demo:mode".into(), "demo:level".into(), "demo:flag".into()],
            )]),
            schemas: BTreeMap::from([(
                "property".into(),
                BTreeMap::from([
                    ("demo:mode".into(), json!({"enum":["a","b"]})),
                    (
                        "demo:level".into(),
                        json!({"type":"number","minimum":1,"maximum":3}),
                    ),
                ]),
            )]),
        }),
    );
    let schema = project(
        &context,
        json!({"type":"object","x-salp-reference":{"kind":"entity","key":"property","scope":"document","output":"properties","check":"exists"}}),
        true,
    );
    let validator = crate::catalog::TestValidator::new(&schema);
    assert!(validator.is_valid(&json!({"demo:mode":"a","demo:level":2})));
    assert!(!validator.is_valid(&json!({"demo:mode":"missing"})));
    assert!(!validator.is_valid(&json!({"demo:level":4})));
}

#[test]
fn numeric_version_ranges_compare_numbers_and_reject_invalid_bounds() {
    let range = json!({"minimum":"1.9.0","exclusiveMaximum":"1.26.0"});
    assert_eq!(version_range_matches(&range, "1.10.0"), Some(true));
    assert_eq!(version_range_matches(&range, "1.8.0"), Some(false));
    assert_eq!(version_range_matches(&range, "1.26.0"), Some(false));
    let mut bad = json!({"x-salp-version":{"minimum":"1.2"}});
    assert!(project_schema(&mut bad, &Default::default(), true).is_err());
}

#[test]
fn version_checks_preserve_numeric_order_and_malformed_spec_behavior() {
    for (left, right, expected) in [
        ("1.9.0", "1.10.0", Some(std::cmp::Ordering::Less)),
        ("01.002.3", "1.2.3", Some(std::cmp::Ordering::Equal)),
        ("4294967295.0.0", "2.0.0", Some(std::cmp::Ordering::Greater)),
        ("4294967296.0.0", "2.0.0", None),
        ("1.2", "1.2.0", None),
        ("1.2.3.4", "1.2.3", None),
        ("1..3", "1.2.3", None),
        ("1.2.3-beta", "1.2.3", None),
    ] {
        assert_eq!(compare_versions(left, right), expected, "{left} vs {right}");
    }
    for spec in [
        Value::Null,
        json!({"minimum":1}),
        json!({"maximum":false}),
        json!({"exclusiveMaximum":[]}),
        json!({"target":"true"}),
        json!({"unknown":true}),
    ] {
        assert_eq!(version_range_matches(&spec, "1.2.3"), None, "{spec}");
        let mut schema = json!({"x-salp-version":spec});
        assert!(project_schema(&mut schema, &Default::default(), true).is_err());
    }
    assert_eq!(version_range_matches(&json!([]), "1.2.3"), Some(true));
    assert_eq!(
        version_range_matches(&json!({"minimum":null,"target":true}), "1.2.3"),
        Some(true)
    );
    assert_eq!(version_range_matches(&json!({}), "1.2"), None);
    assert_eq!(
        version_range_matches(&json!({"maximum":"1.2.3"}), "1.2.3"),
        Some(true)
    );
    assert_eq!(
        version_range_matches(&json!({"exclusiveMaximum":"1.2.3"}), "1.2.3"),
        Some(false)
    );
    // Preserve ordered checks: a failed lower bound short-circuits before
    // an invalid later bound. Projection still validates every bound.
    let spec = json!({"minimum":"9.0.0","maximum":"bad"});
    assert_eq!(version_range_matches(&spec, "1.2.3"), Some(false));
    assert_eq!(version_range_matches(&spec, "10.0.0"), None);
    assert!(project_schema(
        &mut json!({"x-salp-version":spec}),
        &Default::default(),
        true
    )
    .is_err());
}

#[test]
fn target_version_inequality_allows_other_versions() {
    let context = fixture_context(
        BedrockProjectSettings {
            target_version: Some("1.26.60".into()),
            ..Default::default()
        },
        &[],
        Default::default(),
    );
    for (excluded, hidden) in [("1.26.50", false), ("1.26.60", true)] {
        let rule = json!({"x-salp-requires":{"targetVersion":["!=",excluded]}});
        let projected = project(&context, rule, false);
        assert_eq!(projected["doNotSuggest"] == true, hidden, "{excluded}");
    }
}

fn structure_query() -> IndexQuery {
    IndexQuery {
        path: Some(ReferencePath {
            pack: Some("behaviorPack".into()),
            directory: "structures".into(),
            extensions: vec![".mcstructure".into()],
            strip_extension: true,
            fallback: Some(".mcstructure".into()),
            output: FileOutput::StructureIdentifier,
            base: ReferencePathBase::Pack,
        }),
        ..Default::default()
    }
}

#[test]
fn structure_identifiers_find_their_defining_file() {
    let paths = [
        "BP/structures/demo/town/house.mcstructure",
        "BP/structures/example.mcstructure",
        "BP/structures/mystructure/town/tower.mcstructure",
    ];
    let context = fixture_context(Default::default(), &paths, Default::default());
    let query = structure_query();
    let offered = context.reference_values(&query);
    for (id, path) in [
        ("demo:town/house", paths[0]),
        ("demo/town/house", paths[0]),
        ("mystructure:example", paths[1]),
        ("town/tower", paths[2]),
        ("mystructure:town/tower", paths[2]),
    ] {
        assert!(offered.iter().any(|value| value == id), "{id}");
        assert_eq!(context.defining_paths(&query, id), [path], "{id}");
    }
}

#[test]
fn path_resolution_keeps_namespaces_separate() {
    let path = "BP/structures/demo/house.mcstructure";
    let context = fixture_context(Default::default(), &[path], Default::default());
    let query = structure_query();
    assert!(context
        .defining_paths(&query, "mystructure:demo/house")
        .is_empty());
}

#[test]
fn path_resolution_handles_quoted_structure_arguments() {
    let path = "BP/structures/demo/house.mcstructure";
    let context = fixture_context(Default::default(), &[path], Default::default());
    let query = structure_query();
    assert_eq!(context.defining_paths(&query, r#""demo:house""#), [path]);
}

#[test]
fn path_resolution_keeps_every_matching_pack_relative_name() {
    let context = fixture_context(
        Default::default(),
        &["packs/texts/art/texts/de_DE.lang"],
        PackRoots {
            behavior_pack: Some("packs".into()),
            resource_pack: Some("packs/texts/art".into()),
            ..Default::default()
        },
    );
    let schema = project(
        &context,
        json!({"x-salp-completion":{
            "source":"files", "directory":"texts", "extensions":["lang"], "stripExtension":true
        }}),
        false,
    );
    assert_eq!(
        editor_values(&context, &schema),
        json!(["art/texts/de_DE", "de_DE"])
    );
}

#[test]
fn path_review_configured_pack_takes_precedence() {
    let context = fixture_context(
        Default::default(),
        &["BP/functions/start.mcfunction"],
        PackRoots {
            behavior_pack: Some("BP/functions".into()),
            ..Default::default()
        },
    );
    let schema = project(
        &context,
        json!({"x-salp-completion":{
            "source":"files","pack":"behaviorPack", "directory":"functions", "extensions":["mcfunction"], "stripExtension":true
        }}),
        false,
    );
    assert!(!editor_values(&context, &schema)
        .as_array()
        .is_some_and(|values| values.iter().any(|v| v == "start")));
}

#[test]
fn unscoped_structure_aliases_keep_existing_configured_matches() {
    let custom = "custom/behavior/structures/mystructure/house.mcstructure";
    let context = fixture_context(
        Default::default(),
        &[
            custom,
            "BP/structures/house.mcstructure",
            "BP/structures/shed.mcstructure",
        ],
        PackRoots {
            behavior_pack: Some("custom/behavior".into()),
            ..Default::default()
        },
    );
    let mut query = structure_query();
    query.path.as_mut().unwrap().pack = None;
    assert_eq!(context.defining_paths(&query, "house"), [custom]);
    assert_eq!(
        context.defining_paths(&query, "shed"),
        ["BP/structures/shed.mcstructure"]
    );
}

#[test]
fn structure_aliases_follow_completion_extension_precedence() {
    let short = "BP/structures/house.mcstructure.mcstructure";
    let nested = "BP/structures/mystructure/house.mcstructure";
    let context = fixture_context(Default::default(), &[short, nested], Default::default());
    let mut query = structure_query();
    let name = "mystructure:house.mcstructure";
    for (strip, expected) in [(true, short), (false, nested)] {
        query.path.as_mut().unwrap().strip_extension = strip;
        assert!(context
            .reference_values(&query)
            .iter()
            .any(|entry| entry == name));
        assert_eq!(context.defining_paths(&query, name), [expected]);
        assert_eq!(
            context.defining_paths(&query, "house.mcstructure"),
            [expected]
        );
    }
}

#[test]
fn structure_aliases_without_fallback_only_match_supported_extensions() {
    let short = "BP/structures/house.mcstructure.mcstructure";
    let nested = "BP/structures/mystructure/house.mcstructure";
    let json = "BP/structures/demo/house.json";
    let context = fixture_context(
        Default::default(),
        &[short, nested, json],
        Default::default(),
    );
    let mut query = structure_query();
    query.path.as_mut().unwrap().fallback = None;
    assert_eq!(
        context.defining_paths(&query, "mystructure:house.mcstructure"),
        [short]
    );
    assert!(context.defining_paths(&query, "demo:house.json").is_empty());
}

#[test]
fn structure_file_extensions_follow_the_query() {
    let path = "BP/structures/demo/house.mcstructure";
    let doubled = "BP/structures/demo/house.mcstructure.mcstructure";
    let mut query = structure_query();
    query.path.as_mut().unwrap().strip_extension = false;
    let context = fixture_context(Default::default(), &[path], Default::default());
    for name in ["demo/house.mcstructure", "demo:house.mcstructure"] {
        assert!(context
            .reference_values(&query)
            .iter()
            .any(|entry| entry == name));
        assert_eq!(context.defining_paths(&query, name), [path]);
    }
    let context = fixture_context(Default::default(), &[path, doubled], Default::default());
    assert_eq!(
        context.defining_paths(&query, "demo:house.mcstructure"),
        [path]
    );
    query.path.as_mut().unwrap().strip_extension = true;
    assert_eq!(
        context.defining_paths(&query, "demo:house.mcstructure"),
        [doubled]
    );
}

#[test]
fn path_review_dotted_structure_matches_the_structure_file() {
    let path = "BP/structures/demo/house.json.mcstructure";
    let context = fixture_context(
        Default::default(),
        &["BP/structures/demo/house.json", path],
        Default::default(),
    );
    let query = structure_query();
    assert!(context
        .reference_values(&query)
        .iter()
        .any(|id| id == "demo:house.json"));
    assert_eq!(context.defining_paths(&query, "demo:house.json"), [path]);
}

#[test]
fn path_resolution_does_not_reinterpret_a_pack_as_a_directory() {
    let context = fixture_context(
        Default::default(),
        &["functions/start.mcfunction"],
        PackRoots {
            behavior_pack: Some("functions".into()),
            ..Default::default()
        },
    );
    let schema = project(
        &context,
        json!({"x-salp-completion":{
            "source":"files","pack":"behaviorPack", "directory":"functions", "extensions":["mcfunction"], "stripExtension":true
        }}),
        false,
    );
    assert!(!editor_values(&context, &schema)
        .as_array()
        .is_some_and(|values| values.iter().any(|v| v == "start")));
}

#[test]
fn overlapping_pack_roots_keep_directory_completions() {
    let context = fixture_context(
        Default::default(),
        &["packs/art/texts/de_DE.lang", "packs/texts/en_US.lang"],
        PackRoots {
            behavior_pack: Some("packs".into()),
            resource_pack: Some("packs/art".into()),
            ..Default::default()
        },
    );
    let schema = project(
        &context,
        json!({"x-salp-completion":{
            "source":"files", "directory":"texts", "extensions":["lang"], "stripExtension":true
        }}),
        false,
    );
    assert_eq!(editor_values(&context, &schema), json!(["de_DE", "en_US"]));
}

#[test]
fn requirements_hide_unavailable_fields_and_compose_with_references() {
    let context = fixture_context(
        BedrockProjectSettings {
            target_version: Some("1.26.50".into()),
            ..Default::default()
        },
        &[],
        Default::default(),
    );
    let schema = json!({"$ref":"other.json","x-salp-requires":{"targetVersion":[">=","1.26.60"]}});
    let schema = project(&context, schema, false);
    assert_eq!(schema["doNotSuggest"], true);
    assert!(schema.get("$ref").is_none());
    assert_eq!(schema["allOf"][0]["$ref"], "other.json");
}

#[test]
fn format_version_requirements_stay_shared_and_unprojected() {
    let requires = |rule: Value| json!({"x-salp-requires": {"formatVersion": rule}});
    for rule in [
        json!(">=1.26.30"),
        json!([">=", "beta"]),
        json!(["~", "1.26.30"]),
    ] {
        assert!(project_schema(&mut requires(rule), &Default::default(), true).is_err());
    }
    let gated = requires(json!({"minimum": "1.26.30"}));
    let object = gated.as_object().unwrap();
    assert!(!reads_context(object, "x-salp-requires"));
    let mixed = json!({"x-salp-requires": {
        "formatVersion": {"minimum": "1.26.30"},
        "targetVersion": [">=", "1.26.30"]
    }});
    assert!(reads_context(mixed.as_object().unwrap(), "x-salp-requires"));
    // An older document never projects the bound away: it is checked
    // where the document is read.
    let context = BedrockSchemaContext::default().with_active_parts(
        "BP/entities/old.json".into(),
        Some("1.26.20"),
        None,
    );
    assert_eq!(project(&context, gated.clone(), true), gated);
    let mut referenced = json!({"$ref": "other.json", "x-salp-requires": gated["x-salp-requires"]});
    compose_requirements(&mut referenced).unwrap();
    assert_eq!(
        referenced,
        json!({"x-salp-requires": gated["x-salp-requires"], "allOf": [{"$ref": "other.json"}]})
    );
    let requirement = |version| {
        format_requirement(crate::schema_ir::SchemaArc::from_value(&gated).get())
            .unwrap()
            .admits(version)
    };
    assert!(!requirement(Some("1.26.20")));
    assert!(requirement(Some("1.26.30")));
    assert!(!requirement(Some("beta")));
    assert!(requirement(None));
    let legacy = json!({"x-salp-requires": {"formatVersion": {
        "minimum": "1.10.0",
        "exclusiveMaximum": "1.20.0"
    }}});
    let legacy =
        format_requirement(crate::schema_ir::SchemaArc::from_value(&legacy).get()).unwrap();
    assert!(legacy.admits(Some("1.10")));
    assert!(!legacy.admits(Some("1.20.0")));
    assert!(!legacy.admits(Some("1.8.0")));
    assert_eq!(legacy.to_string(), ">= 1.10.0 and < 1.20.0");

    let beta = requires(json!("beta"));
    assert_eq!(project(&context, beta.clone(), true), beta);
    let beta = format_requirement(crate::schema_ir::SchemaArc::from_value(&beta).get()).unwrap();
    assert!(beta.admits(Some("beta")));
    assert!(!beta.admits(Some("1.26.70")));
    assert!(!beta.admits(None));

    let including_beta = requires(json!({"minimum": "1.26.30", "includeBeta": true}));
    assert_eq!(
        project(&context, including_beta.clone(), true),
        including_beta
    );
    let including_beta =
        format_requirement(crate::schema_ir::SchemaArc::from_value(&including_beta).get()).unwrap();
    assert!(including_beta.admits(Some("beta")));
    assert!(!including_beta.admits(Some("1.26.20")));
}

#[test]
fn unknown_keywords_and_providers_are_reported_without_interpreting_examples() {
    for mut schema in [
        json!({"x-salp-completion":{"source":"javascript"}}),
        json!({"x-salp-reference":{"kind":"entity","key":"identifier","typo":true}}),
        json!({"x-salp-reference":["entity","identifier"]}),
        json!({"x-salp-index":{"key":"id","script":"anything"}}),
        json!({"x-salp-requires":{"targetVerison":[">=","1.0.0"]}}),
    ] {
        assert!(project_schema(&mut schema, &Default::default(), false).is_err());
    }
    let schema = json!({"examples":[{"x-salp-completion":{"source":"literal user content"}}]});
    assert_eq!(project(&Default::default(), schema.clone(), true), schema);
}

#[test]
fn nested_extensions_validate_through_recursive_refs_and_conditionals() {
    let references = References(BTreeMap::from([(
        (
            "entity".into(),
            "BP/entities/example.json".into(),
            "event".into(),
        ),
        vec!["demo:tick".into()],
    )]));
    let context = BedrockSchemaContext::new(
        Default::default(),
        Default::default(),
        Default::default(),
        Some(Arc::new(references)),
        Arc::new(BTreeMap::new()),
    );
    let reference = json!({"x-salp-reference":{
        "kind":"entity", "key":"event", "check":"exists"
    }});
    let authored = json!({
        "$ref":"#/definitions/node",
        "definitions":{"node":{
            "type":"object", "required":["event"],
            "properties":{
                "event":{"oneOf":[reference, {
                    "type":"object", "required":["name"], "properties":{"name":reference}
                }]},
                "next":{"anyOf":[{"type":"null"},{"$ref":"#/definitions/node"}]}
            },
            "allOf":[{
                "if":{"properties":{"event":{"type":"object"}},"required":["event"]},
                "then":{"required":["format"],"properties":{"format":{
                    "x-salp-version":{"minimum":"1.26.50","maximum":"1.26.50"}
                }}}
            }]
        }}
    });
    let context = Arc::new(context);
    for validation in [false, true] {
        let schema = project(&context, authored.clone(), validation);
        let event = schema.pointer("/definitions/node/properties/event/oneOf/0");
        // Validators and editor features both read the context's shared
        // list instead of an inline `enum` copy.
        assert!(event.and_then(|event| event.get("enum")).is_none());
        let query: IndexQuery = serde_json::from_value(
            event
                .and_then(|event| event.get(REFERENCE_SET_KEYWORD))
                .unwrap()
                .clone(),
        )
        .unwrap();
        assert_eq!(context.reference_values(&query), ["demo:tick"]);
        let validator = crate::catalog::TestValidator::with_context(&schema, Arc::clone(&context));
        for valid in [
            json!({"event":"demo:tick","next":null}),
            json!({"event":"demo:tick","next":{"event":{"name":"demo:tick"},"format":"1.26.50"}}),
        ] {
            assert!(
                validator.is_valid(&valid),
                "validation={validation}: {valid}"
            );
        }
        for invalid in [
            json!({"event":"missing"}),
            json!({"event":"demo:tick","next":{"event":{"name":"missing"},"format":"1.26.50"}}),
            json!({"event":{"name":"demo:tick"}}),
            json!({"event":{"name":"demo:tick"},"format":"1.26.40"}),
        ] {
            assert!(
                !validator.is_valid(&invalid),
                "validation={validation}: {invalid}"
            );
        }
    }
}

fn draft7_validator(schema: &Value) -> crate::catalog::TestValidator {
    crate::catalog::TestValidator::new(schema)
}

#[test]
fn combined_requirements_gate_only_the_field_and_preserve_ref_constraints() {
    let authored = json!({
        "type":"object", "definitions":{"level":{"type":"integer","minimum":1}},
        "properties":{"level":{
            "$ref":"#/definitions/level", "allOf":[{"maximum":3}],
            "x-salp-requires":{"targetVersion":[">=","1.26.50"],
                "experimentalGameplay":["upcomingCreatorFeatures"],"bdsProject":true}
        }}
    });
    for (version, experiment, bds, available) in [
        ("1.26.50", true, true, true),
        ("1.26.40", true, true, false),
        ("1.26.50", false, true, false),
        ("1.26.50", true, false, false),
    ] {
        let context = fixture_context(
            BedrockProjectSettings {
                target_version: Some(version.into()),
                experimental_gameplay: BTreeMap::from([(
                    "upcomingCreatorFeatures".into(),
                    experiment,
                )]),
                bds_project: Some(bds),
                ..Default::default()
            },
            &[],
            Default::default(),
        );
        let completion = project(&context, authored.clone(), false);
        assert_eq!(
            completion["properties"]["level"]["doNotSuggest"] == true,
            !available
        );
        let validation = project(&context, authored.clone(), true);
        let validator = draft7_validator(&validation);
        assert!(
            validator.is_valid(&json!({})),
            "a gated optional field must not reject its container"
        );
        assert_eq!(validator.is_valid(&json!({"level":2})), available);
        for value in [json!(0), json!(4), json!("2")] {
            assert!(!validator.is_valid(&json!({"level":value})));
        }
        assert_eq!(
            validation["properties"]["level"]["allOf"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
    }
}

#[test]
fn literal_defaults_examples_and_snippets_are_preserved_in_both_projections() {
    // These intentionally malformed annotations are user data, not schemas.
    let literal = json!({"properties":{"x-salp-reference":{"kind":"missing"}},
        "x-salp-completion":{"source":"not-a-provider"},"x-salp-unknown":true});
    let authored = json!({"type":"object", "properties":{"value":{
        "type":"string", "x-salp-completion":{"source":"template","parts":["suggestion"]},
        "default":literal,"examples":[literal],"defaultSnippets":[{"body":literal}]
    }}});
    let context = BedrockSchemaContext::default();
    for validation in [false, true] {
        let schema = project(&context, authored.clone(), validation);
        for annotation in ["default", "examples", "defaultSnippets"] {
            assert_eq!(
                schema["properties"]["value"][annotation],
                authored["properties"]["value"][annotation]
            );
        }
        assert_eq!(
            schema["properties"]["value"].get("enum").is_some(),
            !validation
        );
        if validation {
            assert!(draft7_validator(&schema).is_valid(&json!({"value":"persisted"})));
        }
    }
}

#[test]
fn semantic_file_inputs_preserve_pack_paths_and_project_format_versions() {
    let context = fixture_context(
        BedrockProjectSettings {
            namespace: Some("demo".into()),
            target_version: Some("1.20.50".into()),
            ..Default::default()
        },
        &[
            "BP/functions/a/test.mcfunction",
            "BP/structures/demo/town/house.mcstructure",
            "BP/structures/example.mcstructure",
            "BP/loot_tables/entities/meteor.json",
        ],
        Default::default(),
    );
    for (schema, expected) in [
        (
            json!({"x-salp-completion":{"source":"files","pack":"behaviorPack","directory":"functions","extensions":["mcfunction"],"stripExtension":true}}),
            json!(["a/test"]),
        ),
        (
            json!({"x-salp-completion":{"source":"files","pack":"behaviorPack","directory":"structures","extensions":["mcstructure"],"stripExtension":true,"output":"structureIdentifier"}}),
            json!([
                "demo/town/house",
                "demo:town/house",
                "example",
                "mystructure:example"
            ]),
        ),
        (
            json!({"x-salp-completion":{"source":"files","pack":"behaviorPack","directory":"loot_tables","extensions":["json"],"output":"packRelative"}}),
            json!(["loot_tables/entities/meteor.json"]),
        ),
    ] {
        let projected = project(&context, schema, false);
        assert_eq!(editor_values(&context, &projected), expected);
    }
    let formats = project(
        &context,
        json!({"x-salp-completion":{"source":"formatVersions"}}),
        false,
    );
    let formats = editor_values(&context, &formats);
    let versions = formats.as_array().unwrap();
    assert!(versions.contains(&json!("1.20.50")));
    assert!(!versions.contains(&json!("1.21.80")));
}

#[test]
fn semantic_providers_project_active_recipe_keys_and_custom_components() {
    let context = BedrockSchemaContext::new(
        Default::default(),
        Default::default(),
        Default::default(),
        None,
        Arc::new(BTreeMap::from([(
            "block".into(),
            BTreeSet::from(["demo:activate".into()]),
        )])),
    )
    .with_active_parts(
        "BP/recipes/demo.json".into(),
        None,
        Some(SchemaDocumentReferences {
            kind: "recipe".into(),
            values: BTreeMap::from([("recipeKey".into(), vec!["A".into(), "B".into()])]),
            schemas: BTreeMap::new(),
        }),
    );
    let keys = project(
        &context,
        json!({"x-salp-reference":{"kind":"recipe","key":"recipeKey","scope":"document","check":"exists"}}),
        false,
    );
    assert_eq!(editor_values(&context, &keys), json!(["A", "B"]));
    let components = project(
        &context,
        json!({"x-salp-completion":{"source":"provider","provider":"customComponents","kind":"block"}}),
        false,
    );
    assert!(components["properties"].get("demo:activate").is_some());
}

#[test]
fn unchecked_translation_reference_suggests_without_constraining_values() {
    let references = References(BTreeMap::from([(
        ("lang".into(), "RP/texts/en_US.lang".into(), "key".into()),
        vec!["tile.demo.name".into(), "item.only.de".into()],
    )]));
    let context = BedrockSchemaContext::new(
        Default::default(),
        Default::default(),
        Default::default(),
        Some(Arc::new(references)),
        Arc::new(BTreeMap::new()),
    );
    let schema = json!({"type":"string","x-salp-reference":{"kind":"lang","key":"key"}});
    assert_eq!(
        editor_values(&context, &project(&context, schema.clone(), false)),
        json!(["item.only.de", "tile.demo.name"])
    );
    let validation = project(&context, schema, true);
    assert!(validation.get("enum").is_none());
    assert!(validation.get(REFERENCE_SET_KEYWORD).is_none());
    assert!(crate::catalog::TestValidator::new(&validation).is_valid(&json!("Hello there")));
}

#[test]
fn reference_projections_support_properties_as_well_as_values() {
    let references = References(BTreeMap::from([(
        ("block".into(), "BP/blocks/demo.json".into(), "event".into()),
        vec!["demo:on_activate".into()],
    )]));
    let context = BedrockSchemaContext::new(
        Default::default(),
        Default::default(),
        Default::default(),
        Some(Arc::new(references)),
        Arc::new(BTreeMap::new()),
    );
    let result = project(
        &context,
        json!({"x-salp-reference":{"kind":"block","key":"event","output":"properties"}}),
        false,
    );
    assert!(result["properties"].get("demo:on_activate").is_some());
}

#[test]
fn every_authored_extension_has_valid_typed_configuration() {
    // The installed bundle holds only the IR; the sources are the
    // checkout's, as the bundle compiler reads them (expanded).
    let sources = crate::compiled::json_sources();
    assert!(sources.len() > 1000, "{} documents", sources.len());
    for (key, source) in sources {
        let schema = crate::catalog::sources::parse(key, source).unwrap();
        for validation in [false, true] {
            project_schema(&mut schema.clone(), &Default::default(), validation)
                .unwrap_or_else(|error| panic!("{key}: {error}"));
        }
    }
}
