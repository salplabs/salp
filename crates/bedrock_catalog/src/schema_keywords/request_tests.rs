use super::test_inputs::context as fixture_context;
use super::*;

#[test]
fn incomplete_documents_still_have_file_identity_suggestions() {
    let context = fixture_context(Default::default(), &[], Default::default()).with_active_parts(
        "BP/entities/unfinished.json".into(),
        None,
        None,
    );
    let mut schema =
        json!({"x-salp-completion":{"source":"template","parts":[{"context":"file.stem"}]}});
    project_schema(&mut schema, &context, false).unwrap();
    assert_eq!(schema["enum"], json!(["unfinished"]));
}

#[test]
fn uuid_suggestions_are_valid_fresh_values_and_never_validation_enums() {
    let context = BedrockSchemaContext::default();
    let first = context.completion(&CompletionSource::Uuid);
    let second = context.completion(&CompletionSource::Uuid);
    assert_ne!(first, second);
    assert!(uuid::Uuid::parse_str(first["enum"][0].as_str().unwrap()).is_ok());
    let mut schema = json!({"type":"string","format":"uuid","x-salp-completion":{"source":"uuid"}});
    project_schema(&mut schema, &context, true).unwrap();
    assert!(schema.get("enum").is_none());
}

#[test]
fn file_queries_respect_custom_pack_roots_and_exclude_the_other_pack() {
    let context = fixture_context(
        Default::default(),
        &[
            "custom/resource/textures/demo.png",
            "custom/behavior/textures/other.png",
        ],
        PackRoots {
            behavior_pack: Some("custom/behavior".into()),
            resource_pack: Some("custom/resource".into()),
            ..Default::default()
        },
    );
    let mut schema = json!({"x-salp-completion":{"source":"files","pack":"resourcePack","directory":"textures","extensions":["png"],"stripExtension":true,"output":"packRelative"}});
    project_schema(&mut schema, &context, false).unwrap();
    assert_eq!(editor_values(&context, &schema), json!(["textures/demo"]));
}

#[test]
fn pack_agnostic_file_references_resolve_default_subpacks_after_configured_roots() {
    let custom = "custom/resource/texts/common.lang";
    let subpack = "BP/subpacks/demo/texts/legacy.lang";
    let context = fixture_context(
        Default::default(),
        &[custom, subpack, "BP/texts/common.lang"],
        PackRoots {
            behavior_pack: Some("custom/behavior".into()),
            resource_pack: Some("custom/resource".into()),
            ..Default::default()
        },
    );
    let mut query = IndexQuery {
        path: Some(ReferencePath {
            pack: None,
            directory: "texts".into(),
            extensions: vec![".lang".into()],
            strip_extension: true,
            fallback: None,
            output: FileOutput::Relative,
            base: ReferencePathBase::Pack,
        }),
        ..Default::default()
    };
    assert_eq!(context.defining_paths(&query, "common"), [custom]);
    assert!(context
        .reference_values(&query)
        .iter()
        .any(|entry| entry == "legacy"));
    assert_eq!(context.defining_paths(&query, "legacy"), [subpack]);
    query.path.as_mut().unwrap().pack = Some("behaviorPack".into());
    assert!(context.defining_paths(&query, "legacy").is_empty());
}

#[test]
fn pack_agnostic_file_queries_use_all_roots_and_directory_boundaries() {
    let paths = [
        "custom/behavior/texts/b.lang",
        "custom/resource/texts/r.lang",
        "custom/skin/texts/s.lang",
        "custom/world/texts/w.lang",
        "BP/texts/bp.lang",
        "BP/subpacks/demo/texts/legacy.lang",
        "RP/texts/rp.lang",
        "SP/texts/sp.lang",
        "WT/texts/wt.lang",
        "texts/relative.lang",
        "custom/resource-other/texts/excluded.lang",
        "unrelated/texts/excluded.lang",
        "custom/resource/texts/ignored.txt",
    ];
    let context = fixture_context(
        Default::default(),
        &paths,
        PackRoots {
            behavior_pack: Some("custom/behavior".into()),
            resource_pack: Some("custom/resource/".into()),
            skin_pack: Some("custom/skin".into()),
            world_template: Some("custom/world".into()),
        },
    );
    let mut schema = json!({"x-salp-completion":{
        "source":"files", "directory":"texts", "extensions":["lang"], "stripExtension":true
    }});
    project_schema(&mut schema, &context, false).unwrap();
    assert_eq!(
        editor_values(&context, &schema),
        json!(["b", "bp", "legacy", "r", "relative", "rp", "s", "sp", "w", "wt"])
    );
    let catalog = crate::BedrockCatalog::bundled().unwrap();
    let metadata = catalog
        .resolve_schema(
            "/data/bedrock/schema/langDef/main.json",
            Some(&catalog.validation_context(Arc::new(context.clone()))),
        )
        .and_then(|schema| {
            schema.value_metadata(
                &[salp_json::JsonPathSegment::ArrayIndex(0)],
                Some(&json!([""])),
            )
        })
        .unwrap();
    assert!(metadata
        .iter()
        .flat_map(|property| &property.value_options)
        .any(|option| option.value == "r"));
}

#[test]
fn active_overlays_reverify_shared_reads_after_document_changes() {
    let base = fixture_context(Default::default(), &[], Default::default());
    let overlay = |event: &str| {
        base.with_active_parts(
            "BP/entities/demo.json".into(),
            None,
            Some(SchemaDocumentReferences {
                kind: "entity".into(),
                values: BTreeMap::from([("event".into(), vec![event.into()])]),
                schemas: BTreeMap::new(),
            }),
        )
    };
    let query = IndexQuery {
        kind: "entity".into(),
        key: "event".into(),
        scope: QueryScope::Document,
        ..Default::default()
    };
    let first = overlay("old");
    let (_, reads) = recording_reads(|| first.reference_values(&query));
    let reads: Arc<[ContextRead]> = reads.into();
    assert!(first.answers_match(&reads));
    assert!(overlay("old").answers_match(&reads));

    let changed = overlay("new");
    assert_eq!(changed.reference_values(&query), vec!["new"]);
    assert!(!changed.answers_match(&reads));
    // A negative result is also local to the overlay that checked it.
    assert!(changed
        .with_active_parts(
            "BP/entities/demo.json".into(),
            None,
            first.active_entry.as_deref().cloned(),
        )
        .answers_match(&reads));
}

#[test]
fn context_ids_survive_allocation_reuse_and_active_overlay_changes() {
    let first = fixture_context(Default::default(), &[], Default::default()).id;
    let next = fixture_context(Default::default(), &[], Default::default());
    assert_ne!(first, next.id);
    assert_ne!(
        next.id,
        next.with_active_parts("BP/entities/demo.json".into(), None, None)
            .id
    );
}
