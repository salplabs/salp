use super::test_inputs::{context as fixture_context, References};
use super::*;
use crate::BedrockCatalog;

#[test]
fn unknown_engine_patch_is_not_invented_as_a_document_format() {
    let context = fixture_context(
        BedrockProjectSettings {
            target_version: Some("1.26.52".into()),
            ..Default::default()
        },
        &[],
        Default::default(),
    );
    let mut schema = json!({"x-salp-version":{"target":true}});
    project_schema(&mut schema, &context, true).unwrap();
    let validator = crate::catalog::TestValidator::new(&schema);
    assert!(validator.is_valid(&json!("1.26.50")));
    assert!(!validator.is_valid(&json!("1.26.52")));
    assert!(!validator.is_valid(&json!("1.26.60")));
}

#[test]
fn query_assertions_compose_with_existing_constraints() {
    let context = fixture_context(Default::default(), &[], Default::default());
    let mut schema =
        json!({"enum":["1.26.0"],"x-salp-version":{"minimum":"1.26.0","maximum":"1.26.60"}});
    project_schema(&mut schema, &context, true).unwrap();
    assert_eq!(schema["enum"], json!(["1.26.0"]));
}

#[test]
fn standalone_uuid_completion_remains_fresh_through_catalog_caches() {
    let catalog = BedrockCatalog::bundled().unwrap();
    let first = catalog
        .resolve_schema("/data/bedrock/schema/general/uuid.json", None)
        .and_then(|schema| schema.value_completions(&[], None::<&serde_json::Value>, "", 8))
        .unwrap();
    let second = catalog
        .resolve_schema("/data/bedrock/schema/general/uuid.json", None)
        .and_then(|schema| schema.value_completions(&[], None::<&serde_json::Value>, "", 8))
        .unwrap();
    assert!(!first.options.is_empty());
    assert_ne!(first.options, second.options);
}

#[test]
fn reference_set_descriptions_use_feature_labels_and_defining_paths() {
    let references = Arc::new(References(BTreeMap::from([
        (
            (
                "item".into(),
                "BP/items/new.json".into(),
                "identifier".into(),
            ),
            vec!["demo:sword".into()],
        ),
        (
            (
                "entity".into(),
                "BP/entities/cow.json".into(),
                "family".into(),
            ),
            vec!["mob".into()],
        ),
        (
            (
                "entity".into(),
                "BP/entities/pig.json".into(),
                "family".into(),
            ),
            vec!["mob".into()],
        ),
    ])));
    let context = BedrockSchemaContext::new(
        Default::default(),
        Default::default(),
        Default::default(),
        Some(references),
        Arc::new(BTreeMap::new()),
    );
    let labels = |kind: &str| match kind {
        "item" => "Item".into(),
        "entity" => "Behavior".into(),
        other => other.to_owned(),
    };
    let units = |kind: &str| match kind {
        "entity" => "behaviors".into(),
        other => format!("{other}s"),
    };
    let item = context.reference_set_descriptions(
        &IndexQuery {
            kind: "item".into(),
            key: "identifier".into(),
            ..Default::default()
        },
        &labels,
        &units,
    );
    assert_eq!(
        item.get("demo:sword").as_deref(),
        Some("Item · BP/items/new.json")
    );
    let family = context.reference_set_descriptions(
        &IndexQuery {
            kind: "entity".into(),
            key: "family".into(),
            ..Default::default()
        },
        &labels,
        &units,
    );
    assert_eq!(family.get("mob").as_deref(), Some("Family · 2 behaviors"));
    assert_eq!(item.get("demo:missing"), None);
    assert_eq!(
        item.get("demo:sword").as_deref(),
        Some("Item · BP/items/new.json")
    );
}

#[test]
fn sorted_file_queries_match_path_resolution_across_subpacks() {
    let files: Arc<BTreeSet<String>> = Arc::new(BTreeSet::from([
        "BP/functions/a.mcfunction".into(),
        "BP/subpacks/hard/functions/b.mcfunction".into(),
        "RP/textures/blocks/stone.PNG".into(),
        "RP/textures/blocks/dirt.png".into(),
        "RP/subpacks/hd/textures/blocks/glass.png".into(),
        "RP/subpacks/hd/textures/blocks/dirt.png".into(),
        "BP/loot_tables/chests/bonus.jsonc".into(),
        "textures/bare.png".into(),
    ]));
    let roots = PackRoots {
        behavior_pack: Some("BP".into()),
        resource_pack: Some("RP".into()),
        ..Default::default()
    };
    let context = BedrockSchemaContext::new(
        Default::default(),
        files,
        roots,
        None,
        Arc::new(BTreeMap::new()),
    );
    let tex_query = IndexQuery {
        path: Some(ReferencePath {
            pack: Some("resourcePack".into()),
            directory: "textures/blocks".into(),
            extensions: vec![".png".into()],
            strip_extension: true,
            fallback: None,
            output: FileOutput::PackRelative,
            base: ReferencePathBase::Pack,
        }),
        ..Default::default()
    };
    assert_eq!(
        context.reference_values(&tex_query),
        vec![
            "textures/blocks/dirt",
            "textures/blocks/glass",
            "textures/blocks/stone",
        ]
    );
    for (value, path) in [
        ("textures/blocks/dirt", "RP/textures/blocks/dirt.png"),
        (
            "textures/blocks/glass",
            "RP/subpacks/hd/textures/blocks/glass.png",
        ),
        ("textures/blocks/stone", "RP/textures/blocks/stone.PNG"),
    ] {
        assert_eq!(context.defining_paths(&tex_query, value), [path]);
    }
}

#[test]
fn reference_hover_distinguishes_identity_from_membership() {
    let references = Arc::new(References(BTreeMap::from([
        (
            (
                "item".into(),
                "BP/items/new.json".into(),
                "identifier".into(),
            ),
            vec!["demo:sword".into()],
        ),
        (
            (
                "entity".into(),
                "BP/entities/cow.json".into(),
                "family".into(),
            ),
            vec!["mob".into()],
        ),
        (
            (
                "entity".into(),
                "BP/entities/pig.json".into(),
                "family".into(),
            ),
            vec!["mob".into()],
        ),
    ])));
    let context = BedrockSchemaContext::new(
        Default::default(),
        Default::default(),
        Default::default(),
        Some(references),
        Arc::new(BTreeMap::new()),
    );
    let catalog = crate::BedrockCatalog::bundled().unwrap();
    let uri = |path: &str| Some(format!("file:///workspace/{path}"));
    let query = |kind: &str, key: &str| IndexQuery {
        kind: kind.into(),
        key: key.into(),
        ..Default::default()
    };
    let identity = catalog
        .reference_hover(&[query("item", "identifier")], "demo:sword", &context, &uri)
        .unwrap();
    assert!(identity.contains("`demo:sword`"), "{identity}");
    assert!(
        identity.contains("[Go to file](file:///workspace/BP/items/new.json)"),
        "{identity}"
    );
    let membership = catalog
        .reference_hover(&[query("entity", "family")], "mob", &context, &uri)
        .unwrap();
    assert!(membership.contains("Defined in 2"), "{membership}");
    assert!(
        membership.contains("file:///workspace/BP/entities/pig.json"),
        "{membership}"
    );
    assert!(catalog
        .reference_hover(
            &[query("item", "identifier")],
            "demo:missing",
            &context,
            &uri
        )
        .is_none());
}
