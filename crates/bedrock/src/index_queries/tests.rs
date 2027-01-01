use super::*;
use crate::derived::ForEachFact;
use crate::pack_spider::LightningStore;
use std::collections::BTreeSet;

fn workspace(db: &mut IndexInputs, files: Vec<SourceFile>) -> IndexWorkspace {
    IndexWorkspace::new(
        db,
        IndexWorkspaceInputs {
            behavior_pack: Some("BP".into()),
            resource_pack: Some("RP".into()),
            files,
            ..Default::default()
        },
    )
}

/// Every member's rows.
fn rows(db: &IndexDatabase, workspace: IndexWorkspace) -> BTreeMap<String, SharedLightningEntry> {
    let store: &LightningStore = &workspace.state(db).facts.store;
    let files = workspace.files(db).iter();
    files
        .filter_map(|file| {
            let path = file.path(db);
            Some((path.clone(), store.shared(path)?.clone()))
        })
        .collect()
}

fn same(left: &SharedLightningEntry, right: &SharedLightningEntry) -> bool {
    std::ptr::eq(left.value(), right.value())
}

/// The paths whose rows were made again, or are gone, since `before`.
fn replaced(
    before: &BTreeMap<String, SharedLightningEntry>,
    db: &IndexDatabase,
    workspace: IndexWorkspace,
) -> Vec<String> {
    let after = rows(db, workspace);
    let kept = |path: &String, entry| after.get(path).is_some_and(|next| same(entry, next));
    before
        .iter()
        .filter(|(path, entry)| !kept(path, entry))
        .map(|(path, _)| path.clone())
        .collect()
}

/// Write `text` as an editor does, which knows the parse before. The path says
/// what that is a parse of; `set_parse_base` asserts it.
fn edit(db: &mut IndexDatabase, file: SourceFile, text: impl Into<salp_revision::Revision>) {
    use salp_source::ParseBase;
    let older = file.parse_base(db).clone();
    let base = match file.path(db).rsplit('.').next() {
        Some("json" | "jsonc" | "material") => {
            let parse = json_parse(db, file);
            let tokens = Some(parse.tokens().clone());
            Some(ParseBase::json(parse.document().clone(), tokens).after(older.as_ref()))
        }
        Some("mcfunction") => Some(ParseBase::document(mcfunction_analysis(db, file).clone())),
        Some("lang") => Some(ParseBase::document(lang_analysis(db, file).clone())),
        _ => None,
    };
    file.set_revision(db.write(), text.into());
    salp_source::set_parse_base(db.write(), file, base);
}

/// Move `file`. The parse before belongs to the path an editor opened, so no
/// host moves a file that has one; `set_path` asserts it.
fn rename(db: &mut IndexDatabase, file: SourceFile, path: &str) {
    if file.path(db) == path {
        return;
    }
    salp_source::set_parse_base(db.write(), file, None);
    file.set_path(db.write(), path.into());
}

/// The project as a database that never held anything else has it. A file an
/// edit broke has the text of its last valid version there.
fn copy(db: &IndexDatabase, workspace: IndexWorkspace) -> (IndexDatabase, IndexWorkspace) {
    let mut fresh = IndexDatabase::default();
    let mut copies = BTreeMap::new();
    let mut inputs = workspace.state(db).pack(db).inputs.clone();
    let mut copy = |file: &mut SourceFile| {
        *file = *copies.entry(*file).or_insert_with(|| {
            let copy = SourceFile::new(
                fresh.write(),
                file.path(db).clone(),
                salp_source::last_valid_json(db, *file)
                    .map_or(file.revision(db), |valid| valid.revision())
                    .as_ref()
                    .into(),
                *file.overlay(db),
            );
            copy.set_bytes(fresh.write(), file.bytes(db).clone());
            copy
        });
    };
    inputs.files.iter_mut().for_each(&mut copy);
    inputs.built_outputs.iter_mut().for_each(&mut copy);
    for (_, users) in &mut inputs.fragments {
        users.iter_mut().for_each(&mut copy);
    }
    let workspace = IndexWorkspace::new(fresh.write(), inputs);
    (fresh, workspace)
}

type Project<'a> = (&'a IndexDatabase, IndexWorkspace);
type Compare = fn(Project<'_>, Project<'_>);

/// How to compare each fact with one that a fresh database made.
const COMPARISONS: ForEachFact<Compare> = ForEachFact {
    outputs: |(db, workspace), (fresh, copied)| {
        // The index makes them, if at all.
        let outputs = |db, workspace: IndexWorkspace| {
            index_snapshot(db, workspace);
            let outputs = workspace.state(db).facts.derived.outputs.get();
            outputs.map(|outputs| (outputs.properties.clone(), outputs.words.len()))
        };
        assert_eq!(outputs(db, workspace), outputs(fresh, copied));
    },
    others: |(db, workspace), (fresh, copied)| {
        let outputs = workspace.built_outputs(db).iter();
        for (&output, &other) in outputs.zip(copied.built_outputs(fresh)) {
            assert_eq!(
                workspace.state(db).rows(db, output).as_deref(),
                copied.state(fresh).rows(fresh, other).as_deref(),
                "{}",
                output.path(db)
            );
        }
    },
    schema_contexts: |(db, workspace), (fresh, copied)| {
        let kinds = kinds(db, workspace);
        let context = &schema_context(db, workspace).context;
        let expected = &schema_context(fresh, copied).context;
        assert_eq!(
            facts_of(context, &kinds, db, workspace),
            facts_of(expected, &kinds, db, workspace)
        );
    },
    unused_keys: |project, fresh| {
        let unused = |(db, workspace)| {
            index_snapshot(db, workspace)
                .unreferenced_translations()
                .clone()
        };
        assert_eq!(unused(project), unused(fresh));
    },
    index: same_index,
    layer: |(db, workspace), (fresh, copied)| {
        assert_eq!(pack_layer(db, workspace), pack_layer(fresh, copied));
    },
    graph: |(db, workspace), (fresh, copied)| {
        let graph = |db, workspace: IndexWorkspace| {
            let graph: &Arc<crate::PackSpiderGraph> = workspace.state(db).fact(db);
            graph.clone()
        };
        assert_eq!(graph(db, workspace), graph(fresh, copied));
    },
    references: |(db, workspace), (fresh, copied)| {
        let references: &Arc<crate::ReferenceGraph> = workspace.state(db).fact(db);
        assert_eq!(references, copied.state(fresh).fact(fresh));
    },
    feature_groups: |(db, workspace), (fresh, copied)| {
        let groups = pack_feature_groups(db, workspace);
        assert_eq!(groups, pack_feature_groups(fresh, copied));
    },
    jigsaw: |project, fresh| {
        let jigsaw = |(db, workspace): Project<'_>| match &jigsaw_pack(db, workspace).pack {
            Ok(pack) => {
                let views = pack
                    .structure_files()
                    .map(|path| {
                        let file = workspace.state(db).file(db, path);
                        file.map(|file| Arc::clone(jigsaw_template(db, file)))
                    })
                    .collect::<Vec<_>>();
                Ok((format!("{pack:?}"), views))
            }
            Err(error) => Err(error.clone()),
        };
        assert_eq!(jigsaw(project), jigsaw(fresh));
    },
    unused_files: |(db, workspace), (fresh, copied)| {
        let unused = pack_unused_files(db, workspace);
        assert_eq!(unused, pack_unused_files(fresh, copied));
    },
};

/// Also what equality of an index leaves out.
fn same_index((db, workspace): Project<'_>, (fresh, copied): Project<'_>) {
    let index = index_snapshot(db, workspace);
    let expected = index_snapshot(fresh, copied);
    assert_eq!(index, expected);
    assert_eq!(
        index.declarations_fingerprint(),
        expected.declarations_fingerprint()
    );
    assert_eq!(index.has_scripts(), expected.has_scripts());
    for event in ["demo:wake", "demo:other"] {
        assert_eq!(
            index.entity_event_use(event),
            expected.entity_event_use(event)
        );
    }
    assert_eq!(
        index.transformation_adds_group("demo:cow", "g1"),
        expected.transformation_adds_group("demo:cow", "g1")
    );
}

fn kinds(db: &IndexDatabase, workspace: IndexWorkspace) -> Vec<String> {
    let store = &workspace.state(db).facts.store;
    store.kinds().map(str::to_owned).collect()
}

/// Compare every fact of the table and all that is answered from them.
fn assert_matches_fresh(db: &IndexDatabase, workspace: IndexWorkspace) {
    let (fresh, copied) = copy(db, workspace);
    assert_eq!(rows(db, workspace), rows(&fresh, copied));
    for (_, compare) in COMPARISONS.named() {
        compare((db, workspace), (&fresh, copied));
    }
    assert_eq!(
        project_has_scripts(db, workspace),
        project_has_scripts(&fresh, copied)
    );
    assert_eq!(
        project_declarations(db, workspace).digest(),
        project_declarations(&fresh, copied).digest()
    );
    let kinds = kinds(db, workspace);
    for kind in &kinds {
        assert_eq!(
            pack_feature_catalog(db, workspace, kind),
            pack_feature_catalog(&fresh, copied, kind)
        );
        assert_eq!(
            cache_data(db, workspace, kind, None, None),
            cache_data(&fresh, copied, kind, None, None)
        );
    }
    for (&file, &other) in workspace.files(db).iter().zip(copied.files(&fresh)) {
        let path = file.path(db).as_str();
        let text = |db, file| crate::file_facts::text(db, file);
        assert_eq!(
            built_output(db, workspace, file).map(|file| text(db, file)),
            built_output(&fresh, copied, other).map(|file| text(&fresh, file)),
        );
        let roots = workspace.pack_roots(db);
        let kind = file_definition(db, file, roots);
        assert_eq!(kind, file_definition(&fresh, other, roots), "{path}");
        assert_eq!(
            pack_feature_group(db, workspace, path),
            pack_feature_group(&fresh, copied, path)
        );
        assert_eq!(
            pack_file_references(db, workspace, path),
            pack_file_references(&fresh, copied, path)
        );
        assert_eq!(
            pack_model_assets(db, workspace, path),
            pack_model_assets(&fresh, copied, path)
        );
        assert_eq!(
            pack_feature_visual(db, workspace, path),
            pack_feature_visual(&fresh, copied, path)
        );
        // Questions at the caret of a file that typing broke read its current
        // text, which the fresh copy does not have.
        if salp_source::last_valid_json(db, file).is_some() {
            continue;
        }
        for pointer in pointers(db, file) {
            assert_eq!(
                definition_targets(db, workspace, path, &pointer),
                definition_targets(&fresh, copied, path, &pointer),
                "{path} {pointer}"
            );
        }
        let context = &active_schema_context(db, workspace, file).context;
        let expected = &active_schema_context(&fresh, copied, other).context;
        assert_eq!(
            facts_of(context, &kinds, db, workspace),
            facts_of(expected, &kinds, db, workspace),
            "{path}"
        );
        assert_eq!(
            problems(db, file, kind, context),
            problems(&fresh, other, kind, expected),
            "{path}"
        );
        assert_eq!(
            problems(db, file, kind, &unscoped_schema_context(db, file).context),
            problems(
                &fresh,
                other,
                kind,
                &unscoped_schema_context(&fresh, other).context
            ),
            "{path}"
        );
    }
}

/// Derive one result, so the next write finds it without the others.
fn read_one(db: &IndexDatabase, workspace: IndexWorkspace, which: usize) {
    match which {
        0 => drop(index_snapshot(db, workspace).clone()),
        1 => drop(schema_context(db, workspace).clone()),
        2 => drop(pack_layer(db, workspace)),
        3 => drop(pack_feature_groups(db, workspace).clone()),
        4 => drop(
            workspace
                .state(db)
                .fact::<crate::ReferenceGraph>(db)
                .clone(),
        ),
        5 => drop(pack_unused_files(db, workspace).clone()),
        6 => drop(jigsaw_pack(db, workspace).clone()),
        7 => {
            for &file in workspace.files(db) {
                active_schema_context(db, workspace, file);
            }
        }
        _ => {
            workspace.state(db);
        }
    }
}

/// The pointers of every string of a JSON file.
fn pointers(db: &IndexDatabase, file: SourceFile) -> Vec<String> {
    fn visit(value: &serde_json::Value, at: &str, found: &mut Vec<String>) {
        match value {
            serde_json::Value::Object(members) => {
                for (name, value) in members {
                    let name = name.replace('~', "~0").replace('/', "~1");
                    visit(value, &format!("{at}/{name}"), found);
                }
            }
            serde_json::Value::Array(items) => {
                for (index, value) in items.iter().enumerate() {
                    visit(value, &format!("{at}/{index}"), found);
                }
            }
            serde_json::Value::String(_) => found.push(at.to_owned()),
            _ => {}
        }
    }
    let mut found = Vec::new();
    if let Ok(value) = serde_json::from_str(file.revision(db).as_ref()) {
        visit(&value, "", &mut found);
    }
    found
}

/// What a schema context answers for every name the project has.
fn facts_of(
    context: &crate::BedrockSchemaContext,
    kinds: &[String],
    db: &IndexDatabase,
    workspace: IndexWorkspace,
) -> Vec<(String, bool, Vec<String>)> {
    use salp_bedrock_catalog::{IndexQuery, QueryScope};
    let mut facts = vec![(String::new(), context.is_built(), Vec::new())];
    for kind in kinds {
        facts.push((kind.clone(), context.may_change(kind), Vec::new()));
        let values = cache_data(db, workspace, kind, None, None).values;
        for key in values.keys() {
            for scope in [QueryScope::Project, QueryScope::Document] {
                let query = IndexQuery {
                    kind: kind.clone(),
                    key: key.clone(),
                    scope,
                    ..Default::default()
                };
                let values = context.reference_values(&query);
                let may_miss = context.may_miss(&query, values.is_empty(), None);
                facts.push((format!("{kind} {key} {scope:?}"), may_miss, values));
            }
        }
    }
    facts
}

/// What the schema of `kind` says about the file in `context`.
fn problems(
    db: &IndexDatabase,
    file: SourceFile,
    kind: Option<&str>,
    context: &Arc<crate::BedrockSchemaContext>,
) -> String {
    let document = json_parse(db, file).document();
    let Some(kind) = kind.filter(|_| document.is_strict()) else {
        return String::new();
    };
    let catalog = salp_bedrock_catalog::BedrockCatalog::bundled().unwrap();
    let context = catalog.validation_context(Arc::clone(context));
    match catalog.resolve_schema(kind, Some(&context)) {
        Ok(schema) => format!("{:?}", schema.validate_shared(document)),
        Err(_) => String::new(),
    }
}

fn entity(identifier: &str) -> String {
    format!(r#"{{"minecraft:entity":{{"description":{{"identifier":"{identifier}"}}}}}}"#)
}

/// A `.mcstructure` whose one jigsaw block targets `pool`.
fn jigsaw_bytes(pool: &str) -> Arc<[u8]> {
    use salp_bedrock_formats::{write_nbt, NbtCompound, NbtTag};
    let compound = |members: Vec<(&str, NbtTag)>| {
        NbtTag::Compound(
            members
                .into_iter()
                .map(|(key, value)| (key.to_owned(), value))
                .collect::<NbtCompound>(),
        )
    };
    let entity = compound(vec![
        ("id", NbtTag::String("JigsawBlock".into())),
        ("target_pool", NbtTag::String(pool.into())),
    ]);
    let NbtTag::Compound(root) = compound(vec![(
        "structure",
        compound(vec![(
            "palette",
            compound(vec![(
                "default",
                compound(vec![(
                    "block_position_data",
                    compound(vec![("0", compound(vec![("block_entity_data", entity)]))]),
                )]),
            )]),
        )]),
    )]) else {
        unreachable!()
    };
    Arc::from(write_nbt(&root).unwrap())
}

#[test]
fn hosts_load_bytes_only_for_files_whose_cache_reads_nbt() {
    assert!(crate::indexes_binary_contents(
        "BP/structures/demo/house.mcstructure"
    ));
    assert!(crate::indexes_binary_contents(
        "BP/structures/HOUSE.MCSTRUCTURE"
    ));
    assert!(!crate::indexes_binary_contents(
        "RP/textures/blocks/stone.png"
    ));
    assert!(!crate::indexes_binary_contents("BP/entities/cow.json"));
}

#[test]
fn jigsaw_groups_follow_pools_named_by_structure_connectors() {
    let mut db = IndexDatabase::default();
    let mut json = |path: &str, value: serde_json::Value| {
        SourceFile::new(db.write(), path.into(), value.to_string().into(), false)
    };
    let pool = |identifier: &str, location: &str| {
        serde_json::json!({"format_version": "1.21.20", "minecraft:template_pool": {
            "description": {"identifier": identifier},
            "elements": [{"element": {"element_type": "minecraft:single_pool_element",
                "location": location}, "weight": 1}]}})
    };
    let mut files = vec![
        json(
            "BP/worldgen/structures/town.json",
            serde_json::json!({"format_version": "1.21.20", "minecraft:jigsaw": {
                "description": {"identifier": "demo:town"}, "start_pool": "demo:start"}}),
        ),
        json(
            "BP/worldgen/template_pools/start.json",
            pool("demo:start", "demo:house"),
        ),
        json(
            "BP/worldgen/template_pools/street.json",
            pool("demo:street", "demo:road"),
        ),
        SourceFile::new(
            db.write(),
            "BP/structures/demo/road.mcstructure".into(),
            "".into(),
            false,
        ),
    ];
    let house = SourceFile::new(
        db.write(),
        "BP/structures/demo/house.mcstructure".into(),
        "".into(),
        false,
    );
    house.set_bytes(db.write(), Some(jigsaw_bytes("demo:street")));
    files.push(house);
    let workspace = workspace(db.write(), files);
    let members = |db: &IndexDatabase| {
        let groups = pack_feature_groups(db, workspace);
        let [group] = groups.groups.as_slice() else {
            panic!("one jigsaw feature: {groups:?}");
        };
        assert_eq!(
            group.seed_path.as_deref(),
            Some("BP/worldgen/structures/town.json")
        );
        group
            .members
            .iter()
            .map(|member| member.path.clone())
            .collect::<BTreeSet<_>>()
    };
    let reached = members(&db);
    for path in [
        "BP/worldgen/template_pools/start.json",
        "BP/structures/demo/house.mcstructure",
        "BP/worldgen/template_pools/street.json",
        "BP/structures/demo/road.mcstructure",
    ] {
        assert!(reached.contains(path), "missing {path}: {reached:?}");
    }
    // Retargeting the connector drops the pool it named.
    house.set_bytes(db.write(), Some(jigsaw_bytes("minecraft:empty")));
    let reached = members(&db);
    assert!(!reached.contains("BP/worldgen/template_pools/street.json"));
    assert!(reached.contains("BP/structures/demo/house.mcstructure"));
}

#[test]
fn jigsaw_previews_assemble_from_indexed_sources_and_reuse_the_pack_view() {
    use crate::jigsaw_assembly::tests::piece;
    let mut db = IndexDatabase::default();
    let json = |db: &mut IndexInputs, path: &str, value: &str| {
        SourceFile::new(db, path.into(), value.into(), false)
    };
    let template = |db: &mut IndexInputs, path: &str, bytes: Vec<u8>| {
        let file = SourceFile::new(db, path.into(), "".into(), false);
        file.set_bytes(db, Some(Arc::from(bytes)));
        file
    };
    let child = template(
        db.write(),
        "BP/structures/demo/child.mcstructure",
        piece(("minecraft:gold_block", 1), 0, 4, &[("name", "demo:door")]),
    );
    let unrelated = json(
        db.write(),
        "BP/entities/cow.json",
        r#"{"minecraft:entity":{}}"#,
    );
    let root_template = template(
        db.write(),
        "BP/structures/demo/root.mcstructure",
        piece(
            ("minecraft:stone", 0),
            1,
            5,
            &[("target", "demo:door"), ("target_pool", "demo:children")],
        ),
    );
    let files = vec![
        json(
            db.write(),
            "BP/worldgen/structure_sets/root.json",
            r#"{"format_version":"1.21.20","minecraft:structure_set":{"description":{"identifier":"demo:root_set"},"placement":{"type":"minecraft:random_spread","salt":1,"spacing":8,"separation":4},"structures":[{"structure":"demo:root","weight":1}]}}"#,
        ),
        json(
            db.write(),
            "BP/worldgen/structures/root.json",
            r#"{"minecraft:jigsaw":{"description":{"identifier":"demo:root"},"start_pool":"demo:start","max_depth":1}}"#,
        ),
        json(
            db.write(),
            "BP/worldgen/template_pools/start.json",
            r#"{"minecraft:template_pool":{"description":{"identifier":"demo:start"},"elements":[{"element":{"element_type":"minecraft:single_pool_element","location":"demo/root"},"weight":1}]}}"#,
        ),
        json(
            db.write(),
            "BP/worldgen/template_pools/children.json",
            r#"{"minecraft:template_pool":{"description":{"identifier":"demo:children"},"elements":[{"element":{"element_type":"minecraft:single_pool_element","location":"demo/child"},"weight":1}]}}"#,
        ),
        root_template,
        child,
        unrelated,
    ];
    let workspace = workspace(db.write(), files);
    let preview = |db: &IndexDatabase| {
        jigsaw_preview_sources(db, workspace, "BP/worldgen/structures/root.json")
            .unwrap()
            .assemble("BP/worldgen/structures/root.json", 42, None)
            .unwrap()
    };
    let result = preview(&db);
    assert_eq!(result.piece_count, 2, "{:?}", result.error);
    let graph = result.graph.unwrap();
    assert_eq!(graph.templates.len(), 2);
    assert!(graph
        .templates
        .iter()
        .all(|template| template.error.is_none()));

    // The parses of closed files are gone again.
    for file in workspace.files(&db) {
        assert!(!Arc::ptr_eq(&json_read(&db, *file), &json_read(&db, *file)));
    }

    // A structure set's preview presents the whole feature's jigsaw files.
    let related = jigsaw_preview_sources(&db, workspace, "BP/worldgen/structure_sets/root.json")
        .unwrap()
        .related_paths;
    assert_eq!(
        related,
        [
            "BP/structures/demo/child.mcstructure",
            "BP/structures/demo/root.mcstructure",
            "BP/worldgen/structure_sets/root.json",
            "BP/worldgen/structures/root.json",
            "BP/worldgen/template_pools/children.json",
            "BP/worldgen/template_pools/start.json",
        ]
    );

    // An edit outside the jigsaw sources keeps the same view.
    let before = jigsaw_pack(&db, workspace).pack.clone().unwrap();
    unrelated.set_revision(
        db.write(),
        r#"{"minecraft:entity":{"components":{}}}"#.into(),
    );
    assert!(Arc::ptr_eq(
        &before,
        &jigsaw_pack(&db, workspace).pack.clone().unwrap()
    ));

    // New blocks show up even when the connectors stay the same.
    child.set_bytes(
        db.write(),
        Some(Arc::from(piece(
            ("minecraft:diamond_block", 1),
            0,
            4,
            &[("name", "demo:door")],
        ))),
    );
    let palette = preview(&db).preview.palette;
    assert!(palette
        .iter()
        .any(|block| block.name == "minecraft:diamond_block"));

    // The templates are saved compressed, as Salp writes them. The child's
    // bytes are read from the index: without them it is a template that
    // could not be read, and assembly stops there.
    child.set_bytes(db.write(), None);
    assert_eq!(preview(&db).piece_count, 1);

    // An unsaved buffer stands in for the template for one preview.
    let mut sources =
        jigsaw_preview_sources(&db, workspace, "BP/worldgen/structures/root.json").unwrap();
    sources.overlay(
        "BP/structures/demo/child.mcstructure",
        Arc::from(piece(
            ("minecraft:gold_block", 1),
            0,
            4,
            &[("name", "demo:door")],
        )),
    );
    sources.overlay(
        "BP/structures/demo/unknown.mcstructure",
        Arc::from([0u8].as_slice()),
    );
    let result = sources
        .assemble("BP/worldgen/structures/root.json", 42, None)
        .unwrap();
    assert_eq!(result.piece_count, 2);
}

#[test]
fn facts_reuse_path_classification_and_keep_content_guessing_live() {
    let mut db = IndexDatabase::default();
    let file = SourceFile::new(
        db.write(),
        "outside.json".into(),
        entity("demo:one").into(),
        false,
    );
    let facts = |db: &IndexDatabase| {
        crate::file_facts::extract(db, file, &PackRoots::default(), &BTreeSet::new())
    };
    assert_eq!(classify_file(&db, file).kind(), None);
    let first = facts(&db).unwrap();
    assert_eq!(first.file_type, "entity");
    assert_eq!(first.data("identifier").unwrap().to_vec(), ["demo:one"]);

    file.set_revision(
        db.write(),
        r#"{"minecraft:item":{"description":{"identifier":"demo:two"}}}"#.into(),
    );
    let second = facts(&db).unwrap();
    assert_eq!(second.file_type, "item");
    assert_eq!(second.data("identifier").unwrap().to_vec(), ["demo:two"]);

    // A recognized path wins over content guesses, including after rename.
    file.set_path(db.write(), "BP/entities/renamed.json".into());
    assert_eq!(classify_file(&db, file).kind(), Some("entity"));
    assert_eq!(facts(&db).unwrap().file_type, "entity");
    // Empty asset stubs still have no lightning entry.
    file.set_revision(db.write(), "".into());
    assert!(facts(&db).is_none());
}

#[test]
fn configured_pack_classification_changes_with_roots_and_ignores_content() {
    let mut db = IndexDatabase::default();
    let path = "custom/items/sword.json";
    let file = SourceFile::new(db.write(), path.into(), "{}".into(), false);
    let behavior = PackRoots {
        behavior_pack: Some("custom".into()),
        ..Default::default()
    };
    let resource = PackRoots {
        resource_pack: Some("custom".into()),
        ..Default::default()
    };
    for text in ["{}".to_owned(), entity("demo:sword"), "{broken".to_owned()] {
        file.set_revision(db.write(), text.into());
        for (roots, kind) in [(&behavior, "item"), (&resource, "clientItem")] {
            assert_eq!(classify_pack_file(&db, file, roots).kind(), Some(kind));
            assert_eq!(file_definition(&db, file, roots), Some(kind));
        }
    }
}

#[test]
fn function_sites_name_only_the_function_they_call() {
    let mut db = IndexDatabase::default();
    let file = |db: &mut IndexInputs, path: &str, content: &str| {
        SourceFile::new(db, path.into(), content.into(), false)
    };
    let caller = "function main\nfunction sub/main\n";
    let files = vec![
        file(db.write(), "BP/functions/caller.mcfunction", caller),
        file(db.write(), "BP/functions/main.mcfunction", "say main\n"),
        file(db.write(), "BP/functions/sub/main.mcfunction", "say sub\n"),
    ];
    let workspace = workspace(db.write(), files);
    let outgoing = pack_file_references(&db, workspace, "BP/functions/caller.mcfunction").outgoing;
    let sites = outgoing
        .iter()
        .map(|link| {
            let values = link
                .sites
                .iter()
                .map(|site| &caller[site.range.clone().unwrap()])
                .collect::<Vec<_>>();
            (link.path.as_str(), values)
        })
        .collect::<Vec<_>>();
    assert_eq!(
        sites,
        [
            ("BP/functions/main.mcfunction", vec!["main"]),
            ("BP/functions/sub/main.mcfunction", vec!["sub/main"]),
        ]
    );
}

#[test]
fn only_behavior_pack_scripts_count_as_project_scripts() {
    let mut db = IndexDatabase::default();
    let files = [
        "eslint.config.cjs",
        "BP/types/env.d.ts",
        "BP/scripts/main.mts",
    ]
    .map(|path| SourceFile::new(db.write(), path.into(), "export {}".into(), false));
    let tooling = workspace(db.write(), vec![files[0], files[1]]);
    assert!(!project_has_scripts(&db, tooling));
    let scripted = workspace(db.write(), vec![files[0], files[2]]);
    assert!(project_has_scripts(&db, scripted));
}

#[test]
fn file_references_keep_direct_block_texture_paths() {
    let mut db = IndexDatabase::default();
    let image = "RP/textures/blocks/direct.png";
    let block = SourceFile::new(db.write(), "BP/blocks/demo.json".into(),
        r#"{"format_version":"1.21.0","minecraft:block":{"description":{"identifier":"demo:block"},"components":{"minecraft:material_instances":{"*":{"texture":"textures/blocks/direct"}}}}}"#.into(), false);
    let texture = SourceFile::new(db.write(), image.into(), "png".into(), false);
    let workspace = workspace(db.write(), vec![block, texture]);
    let result = pack_file_references(&db, workspace, image);
    let incoming = &result.incoming;
    assert_eq!(incoming.len(), 1);
    assert_eq!(incoming[0].sites.len(), 1);
    assert_eq!(
        incoming[0].sites[0].pointer,
        "/minecraft:block/components/minecraft:material_instances/*/texture"
    );
}

#[test]
fn file_references_follow_pack_spider_edges_both_ways() {
    let mut db = IndexDatabase::default();
    let file = |db: &mut IndexInputs, path: &str, content: &str| {
        SourceFile::new(db, path.into(), content.into(), false)
    };
    let main = file(
        db.write(),
        "BP/functions/main.mcfunction",
        "say hi\nfunction demo/start\n",
    );
    let start = file(
        db.write(),
        "BP/functions/demo/start.mcfunction",
        "function main\n",
    );
    let tick = file(
        db.write(),
        "BP/functions/tick.json",
        r#"{"values":["main"]}"#,
    );
    let client = file(
        db.write(),
        "RP/entity/cow.json",
        r#"{"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:cow","geometry":{"default":"geometry.demo.cow"},"textures":{"default":"textures/entity/cow"},"materials":{"default":"cow"}}}}"#,
    );
    let geometry = file(
        db.write(),
        "RP/models/entity/cow.geo.json",
        r#"{"format_version":"1.12.0","minecraft:geometry":[{"description":{"identifier":"geometry.demo.cow"}}]}"#,
    );
    let texture = file(db.write(), "RP/textures/entity/cow.png", "png");
    let unused = file(db.write(), "RP/textures/entity/unused.png", "png");
    let workspace = workspace(
        db.write(),
        vec![main, start, tick, client, geometry, texture, unused],
    );
    let references = |db: &IndexDatabase, path: &str| pack_file_references(db, workspace, path);
    let paths = |links: &[crate::ReferenceLink]| {
        links
            .iter()
            .map(|link| link.path.clone())
            .collect::<Vec<_>>()
    };

    let main_refs = references(&db, "BP/functions/main.mcfunction");
    assert_eq!(main_refs.kind, "function");
    assert_eq!(
        paths(&main_refs.incoming),
        [
            "BP/functions/demo/start.mcfunction",
            "BP/functions/tick.json"
        ]
    );
    assert_eq!(
        paths(&main_refs.outgoing),
        ["BP/functions/demo/start.mcfunction"]
    );
    // A command's site is its argument's source range.
    let call = &main_refs.outgoing[0].sites[0];
    assert_eq!(
        &"say hi\nfunction demo/start\n"[call.range.clone().unwrap()],
        "demo/start"
    );
    let caller = &main_refs.incoming[0].sites[0];
    assert_eq!(&"function main\n"[caller.range.clone().unwrap()], "main");
    assert_eq!(main_refs.incoming[1].sites[0].pointer, "/values/0");

    let geometry_refs = references(&db, "RP/models/entity/cow.geo.json");
    assert_eq!(paths(&geometry_refs.incoming), ["RP/entity/cow.json"]);
    assert_eq!(
        geometry_refs.incoming[0].sites[0].pointer,
        "/minecraft:client_entity/description/geometry/default"
    );

    let texture_refs = references(&db, "RP/textures/entity/cow.png");
    assert_eq!(texture_refs.kind, "texture");
    assert_eq!(paths(&texture_refs.incoming), ["RP/entity/cow.json"]);
    assert_eq!(
        texture_refs.incoming[0]
            .sites
            .iter()
            .map(|site| site.pointer.as_str())
            .collect::<Vec<_>>(),
        ["/minecraft:client_entity/description/textures/default"]
    );
    assert!(references(&db, "RP/textures/entity/unused.png")
        .incoming
        .is_empty());

    // An unsaved edit that drops the call drops the edge.
    start.set_revision(db.write(), "say bye\n".into());
    let main_refs = references(&db, "BP/functions/main.mcfunction");
    assert_eq!(paths(&main_refs.incoming), ["BP/functions/tick.json"]);
    // A cycle is two edges, not a walk.
    start.set_revision(db.write(), "function main\n".into());
    let start_refs = references(&db, "BP/functions/demo/start.mcfunction");
    assert_eq!(
        paths(&start_refs.incoming),
        ["BP/functions/main.mcfunction"]
    );
    assert_eq!(
        paths(&start_refs.outgoing),
        ["BP/functions/main.mcfunction"]
    );
}

#[test]
fn loot_tables_named_by_any_loot_table_field_are_used() {
    let mut db = IndexDatabase::default();
    let entity = |component: &str, field: &str| {
        format!(
            r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"demo:mob"}},"components":{{"{component}":{{"{field}":"loot_tables/used.json"}}}}}}}}"#
        )
    };
    let entity_path = "BP/entities/mob.json";
    let sources = [
        (entity_path, entity("minecraft:loot", "table")),
        (entity_path, entity("minecraft:equipment", "table")),
        (entity_path, entity("minecraft:barter", "barter_table")),
        (entity_path, entity("minecraft:behavior.sneeze", "loot_table")),
        (entity_path, entity("minecraft:behavior.drop_item_for", "loot_table")),
        (entity_path, entity("minecraft:behavior.eat_mob", "loot_table")),
        (
            entity_path,
            entity("minecraft:behavior.random_search_and_dig", "item_table"),
        ),
        (
            entity_path,
            r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:mob"},"component_groups":{"demo:armed":{"minecraft:equipment":{"table":"loot_tables/used.json"}}}}}"#.to_owned(),
        ),
        (
            // Names a vanilla table, so only `used.json` can be reported.
            "BP/loot_tables/chests/simple_dungeon.json",
            r#"{"pools":[{"rolls":1,"entries":[{"type":"item","name":"minecraft:chest","functions":[{"function":"fill_container","loot_table":"loot_tables/used.json"}]}]}]}"#.to_owned(),
        ),
        (
            // Names a vanilla table, so only `used.json` can be reported.
            "BP/trading/butcher_trades.json",
            r#"{"tiers":[{"groups":[{"num_to_select":1,"trades":[{"wants":[{"item":"minecraft:emerald"}],"gives":[{"choice":[{"item":"minecraft:chest","functions":[{"function":"fill_container","loot_table":"loot_tables/used.json"}]}]}]}]}]}]}"#.to_owned(),
        ),
        (
            "BP/loot_tables/chests/simple_dungeon.json",
            r#"{"pools":[{"rolls":1,"entries":[{"type":"loot_table","name":"loot_tables/used.json"}]}]}"#.to_owned(),
        ),
        (
            "BP/worldgen/processors/ruins.json",
            r#"{"format_version":"1.21.20","minecraft:processor_list":{"description":{"identifier":"demo:ruins"},"processors":[{"processor_type":"minecraft:rule","rules":[{"block_entity_modifier":{"type":"minecraft:append_loot","loot_table":"loot_tables/used.json"}}]}]}}"#.to_owned(),
        ),
    ];
    // The schema accepts each path without its extension.
    let bare = sources
        .clone()
        .map(|(path, source)| (path, source.replace("used.json", "used")));
    for (path, source) in sources.into_iter().chain(bare) {
        let files = vec![
            SourceFile::new(db.write(), path.into(), source.as_str().into(), false),
            SourceFile::new(
                db.write(),
                "BP/loot_tables/used.json".into(),
                r#"{"pools":[]}"#.into(),
                false,
            ),
        ];
        let workspace = workspace(db.write(), files);
        let unused = pack_unused_files(&db, workspace);
        assert!(unused.files.is_empty(), "{source}: {:?}", unused.files);
    }
}

#[test]
fn only_images_can_change_what_a_texture_set_names() {
    let need = crate::index_facts::inventory_need(Some("textureSet"));
    assert!(need.reads("RP/textures/a.png"));
    assert!(!need.reads("RP/texts/en_US.lang"));
    assert!(!need.reads("BP/loot_tables/a.json"));
}

#[test]
fn texture_set_reference_survives_an_image_with_the_same_stem() {
    let mut db = IndexDatabase::default();
    let owner = "RP/entity/cow.json";
    for suffix in ["json", "jsonc"] {
        let texture = format!("textures/entity/cow.texture_set.{suffix}");
        let sidecar = format!("RP/{texture}");
        let source = serde_json::json!({"minecraft:client_entity":{"description":{
            "identifier":"demo:cow","textures":{"default":texture}
        }}})
        .to_string();
        let files = vec![
            SourceFile::new(db.write(), owner.into(), source.into(), false),
            SourceFile::new(db.write(), sidecar.clone(), "{}".into(), false),
            SourceFile::new(db.write(), format!("{sidecar}.png"), "".into(), false),
        ];
        let workspace = workspace(db.write(), files);
        assert_eq!(
            cache_data(
                &db,
                workspace,
                "clientEntity",
                Some(owner),
                Some("texturePath")
            )
            .values["texturePath"],
            [sidecar]
        );
    }
}

#[test]
fn unused_files_follow_jsonc_ui_textures() {
    let mut db = IndexDatabase::default();
    let files = vec![
        SourceFile::new(
            db.write(),
            "RP/textures/custom_ui/panel.png".into(),
            "png".into(),
            false,
        ),
        SourceFile::new(
            db.write(),
            "RP/ui/hud_screen.jsonc".into(),
            r#"{/* HUD */"panel":{"type":"image","texture":"textures/custom_ui/panel"}}"#.into(),
            false,
        ),
    ];
    let workspace = workspace(db.write(), files);
    let unused = pack_unused_files(&db, workspace);
    assert!(unused.files.is_empty(), "{:?}", unused.files);
}

#[test]
fn a_model_that_another_one_inherits_from_is_used() {
    let mut db = IndexDatabase::default();
    let files = [
        (
            "RP/entity/king.json",
            r#"{"minecraft:client_entity":{"description":{"identifier":"demo:king","geometry":{"default":"geometry.demo.king"}}}}"#,
        ),
        (
            "RP/models/entity/king.json",
            r#"{"format_version":"1.8.0","geometry.demo.king:geometry.demo.knight":{"bones":[]}}"#,
        ),
        (
            "RP/models/entity/knight.json",
            r#"{"format_version":"1.8.0","geometry.demo.knight":{"bones":[]}}"#,
        ),
    ];
    let files = files
        .map(|(path, source)| SourceFile::new(db.write(), path.into(), source.into(), false))
        .to_vec();
    let workspace = workspace(db.write(), files);
    let unused = pack_unused_files(&db, workspace);
    assert!(unused.files.is_empty(), "{:?}", unused.files);
}

#[test]
fn unused_files_skip_references_vanilla_replacements_mentions_and_kept_files() {
    let mut db = IndexDatabase::default();
    let file = |db: &mut IndexInputs, path: &str, content: &str| {
        SourceFile::new(db, path.into(), content.into(), false)
    };
    let geometry = |identifier: &str| {
        format!(
            r#"{{"format_version":"1.12.0","minecraft:geometry":[{{"description":{{"identifier":"{identifier}"}}}}]}}"#
        )
    };
    let files = vec![
        file(
            db.write(),
            "RP/entity/cow.json",
            r#"{"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:cow","geometry":{"default":"geometry.demo.cow"},"textures":{"default":"textures/entity/cow"}}}}"#,
        ),
        file(
            db.write(),
            "RP/models/entity/cow.geo.json",
            &geometry("geometry.demo.cow"),
        ),
        file(
            db.write(),
            "RP/models/entity/orphan.geo.json",
            &geometry("geometry.demo.orphan"),
        ),
        file(
            db.write(),
            "RP/models/entity/pig.geo.json",
            &geometry("geometry.pig.v1.8"),
        ),
        file(db.write(), "RP/textures/entity/cow.png", "png"),
        file(db.write(), "RP/textures/entity/orphan.png", "png"),
        file(db.write(), "RP/textures/entity/pig/pig.png", "png"),
        file(db.write(), "RP/textures/entity/scripted.png", "png"),
        file(db.write(), "RP/textures/entity/scripted..png", "png"),
        file(db.write(), "RP/textures/custom_ui/panel.png", "png"),
        file(
            db.write(),
            "RP/ui/hud_screen.json",
            r#"{"panel":{"type":"image","texture":"textures/custom_ui/panel"}}"#,
        ),
        file(db.write(), "RP/textures/entity/kept.png", "png"),
        file(db.write(), "RP/textures/ui/button.png", "png"),
        file(
            db.write(),
            "BP/loot_tables/entities/drop.json",
            r#"{"pools":[]}"#,
        ),
        file(
            db.write(),
            "BP/loot_tables/entities/orphan.json",
            r#"{"pools":[]}"#,
        ),
        file(
            db.write(),
            "BP/functions/drop.mcfunction",
            "loot spawn ~ ~ ~ loot \"entities/drop\"\n",
        ),
        file(
            db.write(),
            "BP/scripts/main.js",
            "form.button('Go', 'textures/entity/scripted');\n",
        ),
    ];
    let workspace = workspace(db.write(), files);
    workspace.set_keep(db.write(), vec!["RP/textures/entity/kept.png".into()]);
    let unused = |db: &IndexDatabase| {
        pack_unused_files(db, workspace)
            .files
            .iter()
            .map(|file| (file.path.clone(), file.kind.clone()))
            .collect::<Vec<_>>()
    };
    assert_eq!(
        unused(&db),
        [
            (
                "BP/loot_tables/entities/orphan.json".to_owned(),
                "lootTable".to_owned()
            ),
            (
                "RP/models/entity/orphan.geo.json".to_owned(),
                "geometry".to_owned()
            ),
            (
                "RP/textures/entity/orphan.png".to_owned(),
                "texture".to_owned()
            ),
            (
                "RP/textures/entity/scripted..png".to_owned(),
                "texture".to_owned()
            ),
        ]
    );
    // Editing the keep list updates the answer.
    workspace.set_keep(db.write(), Vec::new());
    assert!(unused(&db)
        .iter()
        .any(|(path, _)| path == "RP/textures/entity/kept.png"));
}

#[test]
fn pack_spider_uses_workspace_classification_for_unindexed_members() {
    let mut db = IndexDatabase::default();
    let path = "custom/items/tool.json";
    let file = SourceFile::new(db.write(), path.into(), "".into(), false);
    let workspace = IndexWorkspace::new(
        db.write(),
        IndexWorkspaceInputs {
            resource_pack: Some("custom".into()),
            files: vec![file],
            ..Default::default()
        },
    );
    let groups = &pack_feature_group(&db, workspace, path).groups;
    let member = groups[0]
        .members
        .iter()
        .find(|member| member.path == path)
        .unwrap();
    assert_eq!(member.kind, "clientItem");
}

#[test]
fn shared_definition_agrees_with_catalog_path_and_content_routing() {
    let mut db = IndexDatabase::default();
    let roots = PackRoots {
        behavior_pack: Some("custom/gameplay".into()),
        resource_pack: Some("custom/art".into()),
        ..Default::default()
    };
    let catalog = indexing_catalog().unwrap();
    let scoped = catalog.with_pack_roots("/project".into(), roots.clone());
    let entity = r#"{"minecraft:entity":{"description":{"identifier":"demo:test"}}}"#;
    let cases = [
        ("custom/gameplay/items/tool.json", entity, Some("item")),
        ("custom/art/items/tool.jsonc", entity, Some("clientItem")),
        (
            "custom/art/subpacks/blue/models/entity/test.geo.json",
            "{}",
            Some("geometry"),
        ),
        ("custom/art/unmatched.json", entity, None),
        ("other/mislabeled.json", entity, Some("entity")),
        ("other/broken.json", r#"{"minecraft:entity":{},}"#, None),
        ("other/readme.txt", entity, None),
    ];
    for (path, source, expected) in cases {
        let file = SourceFile::new(db.write(), path.into(), source.into(), false);
        let id = &roots;
        let definition = file_definition(&db, file, id);
        assert_eq!(definition, expected, "{path}");
        assert_eq!(
            definition,
            catalog.classify_with_pack_roots(path, source, &roots),
            "{path}"
        );
        assert_eq!(
            definition,
            scoped.classify(&format!("/project/{path}"), source),
            "{path}"
        );
        if path == "other/mislabeled.json" {
            assert_eq!(file_definition(&db, file, id), Some("entity"));
            file.set_revision(db.write(), "{}".into());
            assert_eq!(file_definition(&db, file, &roots), None);
        }
    }
}

#[test]
fn classification_depends_only_on_the_file_path() {
    let mut db = IndexDatabase::default();
    let file = SourceFile::new(
        db.write(),
        "BP/animations/walk.json".into(),
        "{}".into(),
        false,
    );
    assert_eq!(classify_file(&db, file).kind(), Some("animation"));

    file.set_revision(db.write(), "{\"animations\":{}}".into());
    file.set_overlay(db.write(), true);
    assert_eq!(classify_file(&db, file).kind(), Some("animation"));

    file.set_path(db.write(), "RP/animations/walk.json".into());
    assert_eq!(classify_file(&db, file).kind(), Some("clientAnimation"));

    file.set_path(db.write(), "notes.txt".into());
    assert_eq!(classify_file(&db, file).kind(), None);
}

#[test]
fn swapping_transformation_groups_changes_the_declarations() {
    let mut db = IndexDatabase::default();
    let body = |cow: &str, pig: &str| {
        format!(
            r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"demo:zombie"}},"component_groups":{{
                "a":{{"minecraft:transformation":{{"into":"demo:cow","add":{{"component_groups":["{cow}"]}}}}}},
                "b":{{"minecraft:transformation":{{"into":"demo:pig","add":{{"component_groups":["{pig}"]}}}}}}
            }}}}}}"#
        )
    };
    let zombie = SourceFile::new(
        db.write(),
        "BP/entities/zombie.json".into(),
        body("g1", "g2").into(),
        false,
    );
    let workspace = workspace(db.write(), vec![zombie]);
    let before = project_declarations(&db, workspace).clone();
    let index = Arc::clone(index_snapshot(&db, workspace));
    assert_eq!(
        index.transformation_adds_group("demo:cow", "g1"),
        crate::Lookup::Found
    );
    assert!(index
        .transformation_adds_group("demo:cow", "g2")
        .is_missing());

    // The same values, paired the other way round.
    zombie.set_revision(db.write(), body("g2", "g1").into());
    assert_ne!(before, project_declarations(&db, workspace));
    let index = Arc::clone(index_snapshot(&db, workspace));
    assert_eq!(
        index.transformation_adds_group("demo:cow", "g2"),
        crate::Lookup::Found
    );
    assert!(index
        .transformation_adds_group("demo:cow", "g1")
        .is_missing());
}

#[test]
fn value_only_edits_keep_the_index_allocation_and_identifier_edits_replace_it() {
    let mut db = IndexDatabase::default();
    let body = |identifier: &str, health: u32| {
        format!(
            r#"{{"minecraft:entity":{{"description":{{"identifier":"{identifier}"}},"components":{{"minecraft:health":{{"value":{health}}}}}}}}}"#
        )
    };
    let edited = SourceFile::new(
        db.write(),
        "BP/entities/one.json".into(),
        body("demo:one", 10).into(),
        false,
    );
    let language = SourceFile::new(
        db.write(),
        "RP/texts/en_US.lang".into(),
        "entity.demo:one.name=One\n".into(),
        false,
    );
    let script = SourceFile::new(
        db.write(),
        "BP/scripts/main.js".into(),
        "blockComponentRegistry.registerCustomComponent('demo:a', {});\n".into(),
        false,
    );
    let workspace = workspace(db.write(), vec![edited, language, script]);
    let index = Arc::clone(index_snapshot(&db, workspace));
    let context = Arc::clone(&schema_context(&db, workspace).context);
    let signature = project_declarations(&db, workspace).clone();

    // A body edit re-parses one file, and every cross-file query backdates.
    edited.set_revision(db.write(), body("demo:one", 20).into());
    assert!(Arc::ptr_eq(&index, index_snapshot(&db, workspace)));
    assert!(Arc::ptr_eq(
        &context,
        &schema_context(&db, workspace).context
    ));
    assert_eq!(signature, project_declarations(&db, workspace));
    assert_eq!(
        edited.revision(&db).as_ref(),
        body("demo:one", 20),
        "file bodies are read from per-file queries, not the index"
    );

    // A whitespace-only script edit keeps registration names. Provenance
    // ranges may move, so component Arc identity need not be reused.
    script.set_revision(
        db.write(),
        "\nblockComponentRegistry.registerCustomComponent('demo:a', {});\n".into(),
    );
    let after_whitespace = Arc::clone(index_snapshot(&db, workspace));
    assert_eq!(
        after_whitespace.custom_component_names("block"),
        vec!["demo:a"]
    );
    assert_eq!(
        *index.custom_components,
        *after_whitespace.custom_components
    );

    edited.set_revision(db.write(), body("demo:renamed", 20).into());
    let renamed = Arc::clone(index_snapshot(&db, workspace));
    assert!(!Arc::ptr_eq(&after_whitespace, &renamed));
    assert_eq!(
        renamed.lightning_cache_data_for("entity", None, Some("identifier"))["identifier"],
        vec!["demo:renamed".to_owned()]
    );
    assert!(Arc::ptr_eq(
        &after_whitespace.translations,
        &renamed.translations
    ));
    assert!(Arc::ptr_eq(
        &after_whitespace.custom_components,
        &renamed.custom_components
    ));
    assert_ne!(signature, project_declarations(&db, workspace));

    language.set_revision(db.write(), "entity.demo:one.name=Renamed\n".into());
    let translated = Arc::clone(index_snapshot(&db, workspace));
    assert_eq!(
        translated.translation_matches("entity.demo:one.name")[0].value,
        "Renamed"
    );
    assert_eq!(
        translated
            .language_document("RP/texts/en_US.lang")
            .unwrap()
            .entry(0)
            .value(),
        "Renamed"
    );
    assert!(Arc::ptr_eq(&renamed.lightning, &translated.lightning));

    script.set_revision(
        db.write(),
        "itemComponentRegistry.registerCustomComponent('demo:b', {});\n".into(),
    );
    let registered = Arc::clone(index_snapshot(&db, workspace));
    assert!(registered.custom_component_names("block").is_empty());
    assert_eq!(registered.custom_component_names("item"), vec!["demo:b"]);
    assert!(Arc::ptr_eq(
        &translated.translations,
        &registered.translations
    ));
}

#[test]
fn file_membership_and_roots_update_resolved_asset_relationships() {
    let mut db = IndexDatabase::default();
    let item=SourceFile::new(db.write(),"RP/entity/demo.json".into(),r#"{"minecraft:client_entity":{"description":{"identifier":"demo:item","textures":{"default":"textures/demo"}}}}"#.into(),false);
    let png = SourceFile::new(
        db.write(),
        "RP/textures/demo.png".into(),
        String::new().into(),
        false,
    );
    let workspace = workspace(db.write(), vec![item, png]);
    let before = Arc::clone(index_snapshot(&db, workspace));
    assert!(
        before
            .lightning_find(
                "clientEntity",
                "texturePath",
                &["RP/textures/demo.png".into()],
                true
            )
            .len()
            == 1
    );
    workspace.set_files(db.write(), vec![item]);
    assert!(!index_snapshot(&db, workspace).contains_file("RP/textures/demo.png"));
    assert!(
        before.contains_file("RP/textures/demo.png"),
        "retained snapshots keep their original inventory"
    );
    let tga = SourceFile::new(
        db.write(),
        "custom/resources/textures/demo.tga".into(),
        String::new().into(),
        false,
    );
    workspace.set_resource_pack(db.write(), Some("custom/resources".into()));
    workspace.set_files(db.write(), vec![item, tga]);
    assert_eq!(
        index_snapshot(&db, workspace).lightning_find(
            "clientEntity",
            "texturePath",
            &["custom/resources/textures/demo.tga".into()],
            true
        ),
        vec!["RP/entity/demo.json"]
    );
    assert_eq!(before.pack_roots().resource_pack.as_deref(), Some("RP"));
}

#[test]
fn text_analysis_is_shared_by_declarative_facts_and_updates_without_stale_values() {
    let mut db = IndexDatabase::default();
    let command_source = "execute as @s run function demo:next\r\ntag @s add visible\nscoreboard objectives add count dummy\n";
    let function = SourceFile::new(
        db.write(),
        "BP/functions/main.mcfunction".into(),
        command_source.into(),
        false,
    );
    let language = SourceFile::new(
        db.write(),
        "RP/texts/en_US.lang".into(),
        "# action.fake=x\r\naction.real=Use=now\r\nother=ignored\n".into(),
        false,
    );
    let workspace = workspace(db.write(), vec![function, language]);
    let commands = Arc::clone(mcfunction_analysis(&db, function));
    let translations = Arc::clone(lang_analysis(&db, language));
    let command_again = mcfunction_analysis(&db, function);
    assert!(Arc::ptr_eq(&commands, command_again));
    let index = index_snapshot(&db, workspace).clone();
    assert_eq!(
        index
            .lightning_cache_data_for("function", None, Some("functionPath"))
            .get("functionPath")
            .cloned()
            .unwrap_or_default(),
        vec!["BP/functions/demo/next.mcfunction".to_owned()]
    );
    assert_eq!(
        index
            .lightning_cache_data_for("function", None, Some("entityTag"))
            .get("entityTag")
            .cloned()
            .unwrap_or_default(),
        vec!["visible".to_owned()]
    );
    assert_eq!(
        index
            .lightning_cache_data_for("function", None, Some("scoreboardObjective"))
            .get("scoreboardObjective")
            .cloned()
            .unwrap_or_default(),
        vec!["count".to_owned()]
    );
    assert_eq!(
        index
            .lightning_cache_data_for("lang", None, Some("key"))
            .get("key")
            .cloned()
            .unwrap_or_default(),
        vec!["action.real".to_owned(), "other".to_owned()]
    );
    assert!(Arc::ptr_eq(&translations, lang_analysis(&db, language)));
    assert!(Arc::ptr_eq(&commands, mcfunction_analysis(&db, function)));
    let facts = workspace.state(&db).rows(&db, function).unwrap();
    for value in facts.rows() {
        assert_eq!(
            &command_source[value.range.clone().unwrap()],
            match value.cache_key {
                "functionPath" => "demo:next",
                "entityTag" => "visible",
                _ => "count",
            }
        );
    }
    function.set_revision(db.write(), "tag @s remove changed".into());
    let updated = index_snapshot(&db, workspace).clone();
    assert!(updated
        .lightning_cache_data_for("function", None, Some("functionPath"))
        .get("functionPath")
        .cloned()
        .unwrap_or_default()
        .is_empty());
    assert!(
        updated
            .lightning_cache_data_for("function", None, Some("entityTag"))
            .get("entityTag")
            .cloned()
            .unwrap_or_default()
            .is_empty(),
        "removing a tag must not define it"
    );
    assert_eq!(
        index
            .lightning_cache_data_for("function", None, Some("entityTag"))
            .get("entityTag")
            .cloned()
            .unwrap_or_default(),
        vec!["visible".to_owned()]
    );
    assert!(Arc::ptr_eq(&translations, lang_analysis(&db, language)));
}
#[test]
fn embedded_command_analysis_survives_unrelated_host_edits() {
    let mut db = IndexDatabase::default();
    let host = |health| {
        format!(
            r#"{{"minecraft:entity":{{"components":{{"minecraft:health":{{"value":{health}}}}},"events":{{"go":{{"queue_command":{{"command":"/execute as @s run function demo:start"}}}}}}}}}}"#
        )
    };
    let file = SourceFile::new(
        db.write(),
        "BP/entities/demo.json".into(),
        host(10).into(),
        false,
    );
    let workspace = workspace(db.write(), vec![file]);
    let command = |db: &IndexDatabase| {
        let document = json_parse(db, file).document();
        let node = document
            .root()
            .and_then(|root| root.get("minecraft:entity"))
            .and_then(|entity| entity.get("events"))
            .and_then(|events| events.get("go"))
            .and_then(|go| go.get("queue_command"))
            .and_then(|queue| queue.get("command"))
            .expect("the command string")
            .id();
        Arc::clone(
            embedded_commands(db, file, "entity")
                .at_node(node)
                .expect("an embedded command"),
        )
    };
    let before = command(&db);
    let table = embedded_commands(&db, file, "entity");
    assert_eq!(
        index_snapshot(&db, workspace).lightning_cache_data_for(
            "entity",
            None,
            Some("functionPath")
        )["functionPath"],
        vec!["BP/functions/demo/start.mcfunction".to_owned()]
    );
    file.set_revision(db.write(), host(20).into());
    assert!(Arc::ptr_eq(&table, &embedded_commands(&db, file, "entity")));
    let shifted = host(20).replace(r#""events":"#, r#""extra":true,"events":"#);
    file.set_revision(db.write(), shifted.into());
    assert!(!Arc::ptr_eq(
        &table,
        &embedded_commands(&db, file, "entity")
    ));
    assert!(Arc::ptr_eq(&before, &command(&db)));
    let facts = workspace.state(&db).rows(&db, file).unwrap();
    let provenance = facts
        .rows()
        .find(|value| value.cache_key == "functionPath")
        .unwrap();
    assert_eq!(
        provenance.path,
        "/minecraft:entity/events/go/queue_command/command"
    );
    assert!(provenance.range.is_none());
    file.set_revision(
        db.write(),
        host(20).replace("demo:start", "demo:changed").into(),
    );
    assert!(!Arc::ptr_eq(&before, &command(&db)));
    assert_eq!(
        index_snapshot(&db, workspace).lightning_cache_data_for(
            "entity",
            None,
            Some("functionPath")
        )["functionPath"],
        vec!["BP/functions/demo/changed.mcfunction".to_owned()]
    );
}
#[test]
fn normalized_function_cache_paths_match_navigation_and_keep_nested_functions_folders() {
    let mut db = IndexDatabase::default();
    let source = "function functions/foo.mcfunction\nfunction demo:next\n";
    let main = SourceFile::new(
        db.write(),
        "BP/functions/main.mcfunction".into(),
        source.into(),
        false,
    );
    let nested = SourceFile::new(
        db.write(),
        "BP/functions/functions/foo.mcfunction".into(),
        "".into(),
        false,
    );
    let next = SourceFile::new(
        db.write(),
        "BP/functions/demo/next.mcfunction".into(),
        "".into(),
        false,
    );
    let workspace = workspace(db.write(), vec![main, nested, next]);
    let index = index_snapshot(&db, workspace).clone();
    let mut targets = mcfunction_analysis(&db, main)
        .function_references()
        .iter()
        .map(|reference| {
            [nested, next]
                .into_iter()
                .find(|file| {
                    salp_language_analysis::function_name_from_path(file.path(&db)).as_deref()
                        == Some(reference.name.as_ref())
                })
                .unwrap()
                .path(&db)
                .clone()
        })
        .collect::<Vec<_>>();
    targets.sort();
    assert_eq!(
        targets,
        vec![
            "BP/functions/demo/next.mcfunction",
            "BP/functions/functions/foo.mcfunction"
        ]
    );
    assert_eq!(
        index.lightning_cache_data_for("function", None, Some("functionPath"))["functionPath"],
        targets
    );
}

#[test]
fn thin_lookups_ignore_body_edits_and_offline_contexts_share_command_semantics() {
    let mut db = IndexDatabase::default();
    let source = r#"{"minecraft:entity":{"description":{"identifier":"demo:test"},"events":{"go":{"queue_command":{"command":" /function functions/foo.mcfunction"}}}}}"#;
    let file = SourceFile::new(
        db.write(),
        "BP/entities/demo.json".into(),
        source.into(),
        false,
    );
    let spawn = SourceFile::new(
        db.write(),
        "BP/spawn_rules/demo.json".into(),
        r#"{"minecraft:spawn_rules":{"description":{"identifier":"demo:test"}}}"#.into(),
        false,
    );
    let workspace = workspace(db.write(), vec![file, spawn]);
    let index = index_snapshot(&db, workspace).clone();
    let active = crate::BedrockProjectFile {
        path: file.path(&db).clone(),
        source: file.revision(&db).clone(),
    };
    let offline = index.schema_context_for_active(Some(&active), None);
    let live = active_schema_context(&db, workspace, file);
    for key in [
        "identifier",
        "event",
        "function",
        "entityTag",
        "scoreboardObjective",
    ] {
        let query = salp_bedrock_catalog::IndexQuery {
            kind: "entity".into(),
            key: key.into(),
            scope: salp_bedrock_catalog::QueryScope::Document,
            ..Default::default()
        };
        assert_eq!(
            offline.reference_values(&query),
            live.context.reference_values(&query),
            "{key}"
        );
    }
    let original = cache_data(&db, workspace, "entity", None, Some("identifier")).clone();
    let targets = definition_targets(
        &db,
        workspace,
        spawn.path(&db),
        "/minecraft:spawn_rules/description/identifier",
    )
    .clone();
    assert!(targets
        .targets
        .iter()
        .any(|target| target.path == "BP/entities/demo.json"));
    let mut edited: serde_json::Value = serde_json::from_str(source).unwrap();
    edited["minecraft:entity"]["components"] = serde_json::json!({"minecraft:health":{"value":20}});
    file.set_revision(db.write(), edited.to_string().into());
    assert_eq!(
        original,
        cache_data(&db, workspace, "entity", None, Some("identifier"))
    );
    assert_eq!(
        targets,
        definition_targets(
            &db,
            workspace,
            spawn.path(&db),
            "/minecraft:spawn_rules/description/identifier"
        )
    );
}
#[test]
fn active_schema_context_survives_edits_that_change_none_of_its_inputs() {
    let mut db = IndexDatabase::default();
    let body = |health: u32| {
        format!(
            r#"{{"minecraft:entity":{{"description":{{"identifier":"demo:a","properties":{{"demo:size":{{"type":"int","range":[0,3]}}}}}},"components":{{"minecraft:health":{{"value":{health}}}}}}}}}"#
        )
    };
    let file = SourceFile::new(
        db.write(),
        "BP/entities/a.json".into(),
        body(10).into(),
        false,
    );
    let workspace = workspace(db.write(), vec![file]);
    let first = Arc::clone(&active_schema_context(&db, workspace, file).context);

    // A component value is neither a reference nor a provider input.
    file.set_revision(db.write(), body(20).into());
    let same = Arc::clone(&active_schema_context(&db, workspace, file).context);
    assert!(Arc::ptr_eq(&first, &same));

    // Renaming the entity changes its document references.
    file.set_revision(db.write(), body(20).replace("demo:a", "demo:b").into());
    let renamed = active_schema_context(&db, workspace, file);
    assert!(!Arc::ptr_eq(&first, &renamed.context));
    let entry = workspace.state(&db).rows(&db, file).unwrap();
    assert!(entry
        .data("property")
        .is_some_and(|names| names.iter().any(|name| name == "demo:size")));
    let schema = entry
        .schemas()
        .and_then(|schemas| schemas.get("property"))
        .and_then(|schemas| schemas.get("demo:size"));
    assert_eq!(
        schema,
        Some(&serde_json::json!({"maximum":3,"minimum":0,"type":"number"}))
    );
}
#[test]
fn active_schema_contexts_are_per_document_and_memoized() {
    let mut db = IndexDatabase::default();
    let first = SourceFile::new(
        db.write(),
        "BP/entities/a.json".into(),
        entity("demo:a").into(),
        false,
    );
    let second = SourceFile::new(
        db.write(),
        "BP/entities/b.json".into(),
        entity("demo:b").into(),
        false,
    );
    let workspace = workspace(db.write(), vec![first, second]);
    let first_file = first;
    let first = active_schema_context(&db, workspace, first);
    let second = active_schema_context(&db, workspace, second);
    // Sharing the project base must not merge document-local state.
    // Active contexts extend the base by cloning its shared parts, so
    // none copies the project's file list.
    assert!(!Arc::ptr_eq(&first.context, &second.context));
    assert_eq!(first, active_schema_context(&db, workspace, first_file));
}
#[test]
fn resolved_texture_and_pack_queries_survive_body_edits_and_track_catalogs() {
    let mut db = IndexDatabase::default();
    let source = r#"{"minecraft:block":{"description":{"identifier":"demo:block"},"components":{"minecraft:material_instances":{"*":{"texture":"demo"}},"minecraft:destroy_time":1}}}"#;
    let block = SourceFile::new(
        db.write(),
        "BP/blocks/demo.json".into(),
        source.into(),
        false,
    );
    let catalog = SourceFile::new(
        db.write(),
        "RP/textures/terrain_texture.json".into(),
        r#"{"texture_data":{"demo":{"textures":["textures/z","textures/a"]}}}"#.into(),
        false,
    );
    let z = SourceFile::new(
        db.write(),
        "RP/textures/z.png".into(),
        String::new().into(),
        false,
    );
    let a = SourceFile::new(
        db.write(),
        "RP/textures/a.png".into(),
        String::new().into(),
        false,
    );
    let workspace = workspace(db.write(), vec![block, catalog, z, a]);
    let entry = rows(&db, workspace)[block.path(&db)].clone();
    let cache = cache_data(&db, workspace, "block", None, None).clone();
    assert_eq!(
        cache.values["texturePath"],
        ["RP/textures/z.png", "RP/textures/a.png"]
    );
    let group = pack_feature_group(&db, workspace, block.path(&db)).clone();
    let groups = pack_feature_groups(&db, workspace).clone();
    let snapshot = index_snapshot(&db, workspace).clone();
    assert_eq!(
        cache.values,
        snapshot.lightning_cache_data_for("block", None, None)
    );
    assert_eq!(groups.groups.len(), 1);
    // Only single-group queries carry connections, shared records and references.
    let mut single = group.groups.clone();
    let connections: BTreeSet<_> = single[0]
        .connections
        .take()
        .expect("single-group connections")
        .into_iter()
        .map(|edge| (edge.from, edge.to))
        .collect();
    assert_eq!(
        connections,
        BTreeSet::from(
            [
                "RP/textures/a.png",
                "RP/textures/terrain_texture.json",
                "RP/textures/z.png",
            ]
            .map(|to| ("BP/blocks/demo.json".to_owned(), to.to_owned()))
        )
    );
    for member in single.iter_mut().flat_map(|group| group.members.iter_mut()) {
        member.records = None;
        member.references = None;
        member.owned = None;
    }
    assert_eq!(single, groups.groups);
    block.set_revision(
        db.write(),
        source
            .replace("destroy_time\":1", "destroy_time\":2")
            .into(),
    );
    assert_eq!(cache, cache_data(&db, workspace, "block", None, None));
    assert!(same(&entry, &rows(&db, workspace)[block.path(&db)]));
    assert!(Arc::ptr_eq(&snapshot, index_snapshot(&db, workspace)));
    assert_eq!(group, pack_feature_group(&db, workspace, block.path(&db)));
    assert_eq!(&groups, pack_feature_groups(&db, workspace));
    catalog.set_revision(
        db.write(),
        r#"{"texture_data":{"demo":{"textures":"textures/a"}}}"#.into(),
    );
    assert_eq!(
        cache_data(&db, workspace, "block", None, None).values["texturePath"],
        ["RP/textures/a.png"]
    );
    assert_ne!(
        pack_feature_group(&db, workspace, block.path(&db)),
        group,
        "catalog edits change the block's texture members"
    );
    // Extension probing and root changes also invalidate derived textures.
    let tga = SourceFile::new(
        db.write(),
        "RP/textures/a.tga".into(),
        String::new().into(),
        false,
    );
    workspace.set_files(db.write(), vec![block, catalog, z, tga]);
    assert_eq!(
        cache_data(&db, workspace, "block", None, None).values["texturePath"],
        ["RP/textures/a.tga"]
    );
    workspace.set_resource_pack(db.write(), Some("AlternateRP".into()));
    assert_eq!(
        cache_data(&db, workspace, "block", None, None).values["texturePath"],
        ["AlternateRP/textures/a.png"]
    );
}

fn block(identifier: &str, texture: &str) -> String {
    format!(
        r#"{{"minecraft:block":{{"description":{{"identifier":"{identifier}"}},"components":{{"minecraft:material_instances":{{"*":{{"texture":"{texture}"}}}}}}}}}}"#
    )
}
#[test]
fn file_set_and_root_changes_match_a_fresh_build() {
    let mut db = IndexDatabase::default();
    let one = SourceFile::new(
        db.write(),
        "BP/blocks/one.json".into(),
        block("demo:one", "one").into(),
        false,
    );
    let catalog = SourceFile::new(
        db.write(),
        "RP/textures/terrain_texture.json".into(),
        r#"{"texture_data":{"one":{"textures":"textures/one"},"two":{"textures":"textures/two"}}}"#
            .into(),
        false,
    );
    let workspace = workspace(db.write(), vec![one, catalog]);
    assert_matches_fresh(&db, workspace);
    let before = Arc::clone(&workspace.state(&db).facts.store);

    // Inventory: the image now exists, with sidecar and alternate extension.
    let png = SourceFile::new(
        db.write(),
        "RP/textures/one.png".into(),
        String::new().into(),
        false,
    );
    let sidecar = SourceFile::new(
        db.write(),
        "RP/textures/one.texture_set.json".into(),
        "{}".into(),
        false,
    );
    workspace.set_files(db.write(), vec![one, catalog, png, sidecar]);
    assert_matches_fresh(&db, workspace);
    assert_ne!(before, workspace.state(&db).facts.store);

    // Adding a dependent file resolves it against the retained catalogs.
    let two = SourceFile::new(
        db.write(),
        "BP/blocks/two.json".into(),
        block("demo:two", "one").into(),
        false,
    );
    workspace.set_files(db.write(), vec![one, catalog, png, sidecar, two]);
    assert_matches_fresh(&db, workspace);
    assert_eq!(
        cache_data(
            &db,
            workspace,
            "block",
            Some("BP/blocks/two.json"),
            Some("texturePath")
        )
        .values["texturePath"],
        ["RP/textures/one.png"]
    );

    // Removing the catalog leaves every block unresolved.
    workspace.set_files(db.write(), vec![one, png, sidecar, two]);
    assert_matches_fresh(&db, workspace);
    assert!(
        cache_data(&db, workspace, "block", None, Some("texturePath"))
            .values
            .get("texturePath")
            .is_none_or(Vec::is_empty)
    );

    // Pack roots re-resolve everything.
    workspace.set_files(db.write(), vec![one, catalog, png, sidecar, two]);
    workspace.set_resource_pack(db.write(), Some("AlternateRP".into()));
    assert_matches_fresh(&db, workspace);
}

#[test]
fn an_edit_reads_only_its_file_and_keeps_every_other_table() {
    let mut db = IndexDatabase::default();
    let mut files: Vec<_> = (0..200)
        .map(|i| {
            let source = block(&format!("demo:b{i}"), "one");
            let path = format!("BP/blocks/b{i:03}.json");
            SourceFile::new(db.write(), path, source.into(), false)
        })
        .collect();
    files.push(SourceFile::new(
        db.write(),
        "RP/texts/en_US.lang".into(),
        "tile.demo:b1.name=One\n".into(),
        false,
    ));
    let edited = files[70];
    let path = edited.path(&db).clone();
    let workspace = workspace(db.write(), files.clone());
    assert_matches_fresh(&db, workspace);
    let before = rows(&db, workspace);
    let index = Arc::clone(index_snapshot(&db, workspace));
    let paths = Arc::clone(&workspace.state(&db).facts.paths);
    let parsed = Arc::clone(json_parse(&db, files[71]).document());

    edited.set_revision(db.write(), block("demo:renamed", "one").into());
    assert_eq!(replaced(&before, &db, workspace), [path]);
    assert!(Arc::ptr_eq(&parsed, json_parse(&db, files[71]).document()));
    let next = index_snapshot(&db, workspace);
    assert!(!Arc::ptr_eq(&index, next));
    assert!(Arc::ptr_eq(&index.translations, &next.translations));
    assert!(Arc::ptr_eq(&paths, &workspace.state(&db).facts.paths));
    let names = |index: &BedrockProjectIndex| {
        index.lightning_cache_data_for("block", None, Some("identifier"))["identifier"].clone()
    };
    assert!(names(next).contains(&"demo:renamed".to_owned()));
    // The held index keeps what it was built from.
    assert!(names(&index).contains(&"demo:b70".to_owned()));
    assert_matches_fresh(&db, workspace);
}

#[test]
fn body_edits_keep_the_schema_context() {
    let mut db = IndexDatabase::default();
    let body = |health: u32| {
        format!(
            r#"{{"minecraft:entity":{{"description":{{"identifier":"demo:one"}},"components":{{"minecraft:health":{{"value":{health}}}}}}}}}"#
        )
    };
    let path = "BP/entities/one.json";
    let file = SourceFile::new(db.write(), path.into(), body(1).into(), false);
    let workspace = workspace(db.write(), vec![file]);
    let context = Arc::clone(&schema_context(&db, workspace).context);
    let snapshot = db.clone();
    for health in 2..6 {
        file.set_revision(db.write(), body(health).into());
        assert!(Arc::ptr_eq(
            &context,
            &schema_context(&db, workspace).context
        ));
    }
    assert!(Arc::ptr_eq(
        &context,
        &schema_context(&snapshot, workspace).context
    ));
}

#[test]
fn strict_diagnostics_and_tolerant_facts_share_one_parse() {
    let mut db = IndexDatabase::default();
    let path = "BP/entities/one.json";
    let file = SourceFile::new(db.write(), path.into(), entity("demo:one").into(), false);
    let workspace = workspace(db.write(), vec![file]);
    let parsed = Arc::clone(parsed_document(&db, file).strict().unwrap());
    index_snapshot(&db, workspace);
    assert!(Arc::ptr_eq(&parsed, json_parse(&db, file).document()));
    assert!(Arc::ptr_eq(
        &parsed,
        &parsed_document(&db.clone(), file).document
    ));

    file.set_revision(
        db.write(),
        r#"{"minecraft:entity":{"description":{"identifier":"demo:edited",}}}"#.into(),
    );
    let parsed = parsed_document(&db, file);
    assert!(parsed.strict().is_none());
    assert!(!parsed.diagnostics.is_empty());
    assert!(
        parsed.tolerant().is_some(),
        "trailing-comma documents retain tolerant indexing facts"
    );
}

#[test]
fn script_imports_follow_missing_exact_and_shadowed_paths() {
    use crate::lightning_cache::SCRIPTS_READ;
    use crate::lightning_entry::import_probe;

    let mut db = IndexDatabase::default();
    let path = "BP/scripts/main.ts";
    let main = SourceFile::new(
        db.write(),
        path.into(),
        "import './lib'; import '../assets/a.json';".into(),
        false,
    );
    let workspace = workspace(db.write(), vec![main]);
    let check = |db: &IndexDatabase, expected: &[&str], probes: &[&str], skipped: &[&str]| {
        let entries = rows(db, workspace);
        let entry = &entries[path];
        let imports = entry
            .data("scriptImportPath")
            .map(|v| v.to_vec())
            .unwrap_or_default();
        assert_eq!(imports, expected);
        for candidate in probes {
            assert!(
                entry.import_probes().contains(&import_probe(candidate)),
                "{candidate}"
            );
        }
        for other in skipped {
            assert!(
                !entry.import_probes().contains(&import_probe(other)),
                "{other}"
            );
        }
        assert_matches_fresh(db, workspace);
    };
    let folder = "BP/scripts/lib/index.js";
    let asset = "BP/assets/a.json";
    let module = "BP/scripts/lib.ts";
    let exact = "BP/scripts/lib";
    let other = "BP/unrelated.json";
    check(&db, &[], &[folder, asset, module, exact], &[other]);
    let unrelated = SourceFile::new(db.write(), other.into(), "{}".into(), false);
    SCRIPTS_READ.set(0);
    workspace.set_files(db.write(), vec![main, unrelated]);
    assert!(rows(&db, workspace).contains_key(path));
    assert_eq!(SCRIPTS_READ.get(), 0);

    let index = SourceFile::new(db.write(), folder.into(), "".into(), false);
    let json = SourceFile::new(db.write(), asset.into(), "{}".into(), false);
    workspace.set_files(db.write(), vec![main, index, json]);
    check(
        &db,
        &[asset, folder],
        &[module, exact],
        &["BP/scripts/lib/index.cjs"],
    );
    let ts = SourceFile::new(db.write(), module.into(), "".into(), false);
    workspace.set_files(db.write(), vec![main, index, json, ts]);
    check(&db, &[asset, module], &[exact, module], &[folder]);
    let bare = SourceFile::new(db.write(), exact.into(), "".into(), false);
    workspace.set_files(db.write(), vec![main, index, json, ts, bare]);
    check(&db, &[asset, exact], &[exact], &[module, folder]);
    workspace.set_files(db.write(), vec![main, index]);
    check(&db, &[folder], &[asset, exact, module], &[]);
}

#[test]
fn a_new_image_changes_only_the_files_that_name_it() {
    let mut db = IndexDatabase::default();
    let entity_file = SourceFile::new(
        db.write(),
        "BP/entities/demo.json".into(),
        entity("demo:test").into(),
        false,
    );
    let client = SourceFile::new(
        db.write(),
        "RP/entity/demo.json".into(),
        r#"{"minecraft:client_entity":{"description":{"identifier":"demo:test","textures":{"default":"textures/entity/demo"}}}}"#.into(),
        false,
    );
    let workspace = workspace(db.write(), vec![entity_file, client]);
    let texture = |db: &IndexDatabase| {
        let rows = rows(db, workspace);
        rows["RP/entity/demo.json"]
            .data("texturePath")
            .unwrap()
            .to_vec()
    };
    let before = rows(&db, workspace);
    assert_eq!(texture(&db), ["RP/textures/entity/demo.png"]);
    let path = "RP/textures/entity/demo.tga";
    let image = SourceFile::new(db.write(), path.into(), "".into(), false);
    workspace.set_files(db.write(), vec![entity_file, client, image]);
    assert_eq!(texture(&db), [path]);
    assert_eq!(replaced(&before, &db, workspace), ["RP/entity/demo.json"]);
}

#[test]
fn unsorted_projects_with_empty_files_match_and_warm_nothing_project_wide() {
    let mut db = IndexDatabase::default();
    let files: Vec<_> = (0..100)
        .rev()
        .map(|i| {
            let source = if i % 3 == 0 {
                String::new()
            } else {
                entity(&format!("demo:e{i}"))
            };
            let path = format!("BP/entities/e{i:03}.json");
            SourceFile::new(db.write(), path, source.into(), false)
        })
        .collect();
    let workspace = workspace(db.write(), files.clone());
    for &file in &files {
        workspace.read_ahead(&db, file);
    }
    pack_file_references(&db, workspace, "BP/entities/e001.json");
    let state = workspace.state(&db);
    let derived = &state.facts.derived;
    assert!(derived.graph.get().is_none() && derived.references.get().is_none());
    assert!(derived.index.get().is_none());
    assert_matches_fresh(&db, workspace);
    files[0].set_revision(db.write(), entity("demo:added").into());
    files[1].set_revision(db.write(), "".into());
    assert_matches_fresh(&db, workspace);
}

#[test]
fn growing_and_shrinking_projects_keep_path_order() {
    let mut db = IndexDatabase::default();
    let files: Vec<_> = (0..1025)
        .rev()
        .map(|i| {
            let source = block("demo:shared", "textures/shared");
            let path = format!("BP/blocks/{i:04}.json");
            SourceFile::new(db.write(), path, source.into(), false)
        })
        .collect();
    let workspace = workspace(db.write(), vec![]);
    for len in [64, 65, 1024, 1025, 1024, 65, 64] {
        workspace.set_files(db.write(), files[..len].to_vec());
        let expected: Vec<_> = files[..len]
            .iter()
            .rev()
            .map(|file| file.path(&db).clone())
            .collect();
        assert_eq!(
            lightning_paths(
                &db,
                workspace,
                &["block".into()],
                "identifier",
                &["demo:shared".into()],
                true
            )
            .paths,
            expected
        );
        assert_matches_fresh(&db, workspace);
    }
}

#[test]
fn catalog_language_and_new_file_edits_touch_only_what_they_change() {
    let mut db = IndexDatabase::default();
    let mut files = Vec::new();
    let mut entries = Vec::new();
    let mut add = |db: &mut IndexInputs, path: String, text: String| {
        let file = SourceFile::new(db, path, text.into(), false);
        files.push(file);
        file
    };
    for i in 0..80 {
        let name = format!("tex_{i:03}");
        let path = format!("BP/blocks/b_{i:03}.json");
        add(db.write(), path, block(&format!("demo:b_{i:03}"), &name));
        let path = format!("RP/textures/blocks/b_{i:03}.png");
        add(db.write(), path, String::new());
        entries.push(format!(
            r#""{name}":{{"textures":"textures/blocks/b_{i:03}"}}"#
        ));
    }
    let atlas_text = format!(r#"{{"texture_data":{{{}}}}}"#, entries.join(","));
    let atlas_path = "RP/textures/terrain_texture.json";
    let atlas = add(db.write(), atlas_path.into(), atlas_text.clone());
    let lang_text = "tile.demo:b_000.name=Zero\ntile.demo:b_001.name=One\n";
    let lang = add(db.write(), "RP/texts/en_US.lang".into(), lang_text.into());
    let workspace = workspace(db.write(), files.clone());
    workspace.set_namespace(db.write(), Some("demo".into()));
    assert_matches_fresh(&db, workspace);

    // One key of the atlas, which one block names.
    let before = rows(&db, workspace);
    let edit = atlas_text.replace("textures/blocks/b_005", "textures/blocks/b_006");
    atlas.set_revision(db.write(), edit.into());
    assert_eq!(
        replaced(&before, &db, workspace),
        ["BP/blocks/b_005.json", atlas_path]
    );
    assert_matches_fresh(&db, workspace);

    // A translation's text. No row holds one.
    let before = rows(&db, workspace);
    let index = Arc::clone(index_snapshot(&db, workspace));
    let paths = Arc::clone(&workspace.state(&db).facts.paths);
    lang.set_revision(db.write(), lang_text.replace("Zero", "Nought").into());
    assert!(replaced(&before, &db, workspace)
        .iter()
        .all(|path| path == "RP/texts/en_US.lang"));
    let next = index_snapshot(&db, workspace);
    assert!(Arc::ptr_eq(&paths, &workspace.state(&db).facts.paths));
    assert!(Arc::ptr_eq(
        &index.custom_components,
        &next.custom_components
    ));
    assert_matches_fresh(&db, workspace);

    // A new entity.
    let before = rows(&db, workspace);
    let path = "BP/entities/new.json";
    let added = SourceFile::new(db.write(), path.into(), entity("demo:new").into(), false);
    files.push(added);
    workspace.set_files(db.write(), files);
    assert!(replaced(&before, &db, workspace).is_empty());
    assert_eq!(
        cache_data(&db, workspace, "entity", None, Some("identifier")).values["identifier"],
        ["demo:new"]
    );
    assert_matches_fresh(&db, workspace);
}

const COMMANDS: &str = "BP/functions/main.mcfunction";

/// A function's document while it is alive.
fn commands(db: &IndexDatabase, file: SourceFile) -> std::sync::Weak<impl Sized + use<>> {
    Arc::downgrade(mcfunction_analysis(db, file))
}

#[test]
fn dropped_branches_leave_nothing_in_the_database_they_came_from() {
    let mut db = IndexDatabase::default();
    let file = SourceFile::new(db.write(), COMMANDS.into(), "say master".into(), false);
    let workspace = workspace(db.write(), vec![file]);
    let master = commands(&db, file);
    let index = Arc::clone(index_snapshot(&db, workspace));
    let mut held = Vec::new();
    for i in 0..50 {
        let mut branch = db.clone();
        file.set_revision(branch.write(), format!("say {i}").into());
        held.push(commands(&branch, file));
        // A branch of the branch, and one more text on it.
        let mut second = branch.clone();
        assert!(held[held.len() - 1].ptr_eq(&commands(&second, file)));
        file.set_revision(second.write(), format!("say again {i}").into());
        held.push(commands(&second, file));
        index_snapshot(&second, workspace);
        assert_eq!(file.revision(&branch).as_ref(), format!("say {i}"));
        drop((branch, second));
        assert!(held.iter().all(|document| document.upgrade().is_none()));
        assert!(master.ptr_eq(&commands(&db, file)));
    }
    assert!(Arc::ptr_eq(&index, index_snapshot(&db, workspace)));
}

#[test]
fn replaced_results_go_with_the_first_read_or_clone_after_any_number_of_writes() {
    let mut db = IndexDatabase::default();
    let files: Vec<_> = (0..200)
        .map(|i| {
            let path = format!("BP/functions/f{i:03}.mcfunction");
            SourceFile::new(db.write(), path, format!("say {i}").into(), false)
        })
        .collect();
    let read =
        |db: &IndexDatabase| -> Vec<_> { files.iter().map(|file| commands(db, *file)).collect() };
    let edit = |db: &mut IndexInputs, text: &str| {
        // One borrow of the sources, as when an owner syncs all of them.
        let sources: &mut salp_source::Database = db;
        for file in &files[1..] {
            file.set_revision(sources, text.into());
        }
    };
    let first = read(&db);
    edit(db.write(), "say one");
    let kept = commands(&db, files[0]);
    assert!(first[0].ptr_eq(&kept));
    assert!(first[1..].iter().all(|held| held.upgrade().is_none()));

    let second = read(&db);
    edit(db.write(), "say two");
    let snapshots: Vec<_> = (0..20).map(|_| db.clone()).collect();
    assert!(second[1..].iter().all(|held| held.upgrade().is_none()));
    // Snapshots of one text share its results, whoever reads first.
    let third = read(&snapshots[7]);
    assert!(third.iter().zip(read(&db)).all(|(a, b)| a.ptr_eq(&b)));

    // A snapshot keeps its results, and only until it goes.
    edit(db.write(), "say three");
    read(&db);
    assert!(third.iter().all(|held| held.upgrade().is_some()));
    drop(snapshots);
    assert!(third[1..].iter().all(|held| held.upgrade().is_none()));
    assert!(third[0].upgrade().is_some());
}

#[test]
fn indexing_keeps_no_parse_of_files_only_it_reads() {
    let mut db = IndexDatabase::default();
    let events = r#"{"minecraft:entity":{"description":{"identifier":"demo:one"},"events":{"go":{"queue_command":{"command":"/function demo:start"}}}}}"#;
    let function = SourceFile::new(db.write(), COMMANDS.into(), "tag @s add a".into(), false);
    let path = "BP/entities/one.json";
    let entity = SourceFile::new(db.write(), path.into(), events.into(), false);
    let workspace = workspace(db.write(), vec![function, entity]);
    let kept = |db: &IndexDatabase, file| db.files.held(&db.source, file).is_some();
    let tags = |db: &IndexDatabase| {
        cache_data(db, workspace, "function", None, Some("entityTag")).values["entityTag"].clone()
    };
    let calls = |db: &IndexDatabase| {
        cache_data(db, workspace, "entity", None, Some("functionPath")).values["functionPath"]
            .clone()
    };
    assert_eq!(tags(&db), ["a"]);
    assert_eq!(calls(&db), ["BP/functions/demo/start.mcfunction"]);
    assert!(!kept(&db, function) && !kept(&db, entity));

    // The same holds for later texts, and a branch keeps its own answers.
    let snapshot = db.clone();
    function.set_revision(db.write(), "tag @s add b".into());
    entity.set_revision(db.write(), events.replace("start", "next").into());
    assert_eq!(tags(&db), ["b"]);
    assert_eq!(calls(&db), ["BP/functions/demo/next.mcfunction"]);
    assert_eq!(tags(&snapshot), ["a"]);
    assert_eq!(calls(&snapshot), ["BP/functions/demo/start.mcfunction"]);
    assert!(!kept(&db, function) && !kept(&snapshot, function));
    assert_matches_fresh(&db, workspace);

    // What a reader kept is taken, and an editor's text is parsed for all.
    let held = Arc::clone(mcfunction_analysis(&db, function));
    assert!(Arc::ptr_eq(&held, &mcfunction_read(&db, function)));
    function.set_revision(db.write(), "tag @s add c".into());
    function.set_overlay(db.write(), true);
    assert_eq!(tags(&db), ["c"]);
    assert!(kept(&db, function));
    assert!(Arc::ptr_eq(
        &mcfunction_read(&db, function),
        mcfunction_analysis(&db, function)
    ));
}

#[test]
fn a_file_two_frontends_read_keeps_both_results() {
    let mut db = IndexDatabase::default();
    let file = SourceFile::new(db.write(), COMMANDS.into(), "a.b=c".into(), false);
    let commands = Arc::clone(mcfunction_analysis(&db, file));
    let lang = Arc::clone(lang_analysis(&db, file));
    assert!(Arc::ptr_eq(&commands, mcfunction_analysis(&db, file)));
    assert!(Arc::ptr_eq(&lang, lang_analysis(&db, file)));
    assert_eq!(lang.entry(0).key(), "a.b");
}

#[test]
fn snapshots_and_branches_keep_their_own_answers() {
    let mut db = IndexDatabase::default();
    let files = ["one", "two"].map(|name| {
        let path = format!("BP/entities/{name}.json");
        SourceFile::new(
            db.write(),
            path,
            entity(&format!("demo:{name}")).into(),
            false,
        )
    });
    let workspace = workspace(db.write(), files.to_vec());
    let active = Arc::clone(&active_schema_context(&db, workspace, files[0]).context);
    let index = Arc::clone(index_snapshot(&db, workspace));
    let snapshot = db.clone();
    assert!(Arc::ptr_eq(
        &active,
        &active_schema_context(&snapshot, workspace, files[0]).context
    ));

    // Neither of these has been read since its write when it is cloned.
    files[0].set_revision(db.write(), entity("demo:left").into());
    let unread = db.clone();
    let mut right = snapshot.clone();
    files[0].set_revision(right.write(), entity("demo:right").into());
    workspace.set_files(right.write(), vec![files[0]]);

    let names = |db: &IndexDatabase| {
        cache_data(db, workspace, "entity", None, Some("identifier")).values["identifier"].clone()
    };
    assert_eq!(names(&right), ["demo:right"]);
    assert_eq!(names(&db), ["demo:left", "demo:two"]);
    assert_eq!(names(&unread), ["demo:left", "demo:two"]);
    assert_eq!(names(&snapshot), ["demo:one", "demo:two"]);
    // The snapshot of the same sources shares what the other derived.
    assert!(Arc::ptr_eq(
        index_snapshot(&unread, workspace),
        index_snapshot(&db, workspace)
    ));
    assert!(Arc::ptr_eq(&index, index_snapshot(&snapshot, workspace)));
    for db in [&db, &unread, &right, &snapshot] {
        assert_matches_fresh(db, workspace);
    }
}

#[test]
fn a_clone_that_indexes_in_the_background_answers_for_the_live_database() {
    let mut db = IndexDatabase::default();
    let files: Vec<_> = (0..8)
        .map(|i| {
            let path = format!("BP/entities/e{i}.json");
            SourceFile::new(
                db.write(),
                path,
                entity(&format!("demo:e{i}")).into(),
                false,
            )
        })
        .collect();
    let workspace = workspace(db.write(), files.clone());
    for (round, file) in files[..3].iter().enumerate() {
        let reader = db.clone();
        let index = std::thread::spawn(move || {
            let mut stage = 0;
            while warm_index_stage(&reader, workspace, stage) {
                stage += 1;
            }
            Arc::clone(index_snapshot(&reader, workspace))
        })
        .join()
        .unwrap();
        assert!(Arc::ptr_eq(&index, index_snapshot(&db, workspace)));
        file.set_revision(db.write(), entity(&format!("demo:r{round}")).into());
        assert_matches_fresh(&db, workspace);
    }
}

#[test]
fn replacing_a_project_keeps_shared_facts_and_drops_foreign_ones() {
    let mut db = IndexDatabase::default();
    let mut files: Vec<_> = (0..200)
        .map(|i| {
            let path = format!("BP/entities/e{i:03}.json");
            SourceFile::new(
                db.write(),
                path,
                entity(&format!("demo:e{i}")).into(),
                false,
            )
        })
        .collect();
    let workspace = workspace(db.write(), files.clone());
    let inputs = |files: &[SourceFile]| IndexWorkspaceInputs {
        behavior_pack: Some("BP".into()),
        resource_pack: Some("RP".into()),
        files: files.to_vec(),
        ..Default::default()
    };
    let before = rows(&db, workspace);
    let index = Arc::clone(index_snapshot(&db, workspace));
    let members = workspace.membership_generation(&db);

    // The same project again.
    workspace.replace(db.write(), inputs(&files));
    assert_eq!(workspace.membership_generation(&db), members);
    assert!(replaced(&before, &db, workspace).is_empty());

    // A few files and settings differ.
    let gone = files.pop().unwrap();
    let mut next = inputs(&files);
    next.namespace = Some("demo".into());
    next.keep = vec!["BP/**".into()];
    workspace.replace(db.write(), next);
    let relisted = workspace.membership_generation(&db);
    assert!(relisted > members);
    assert_eq!(replaced(&before, &db, workspace), [gone.path(&db).clone()]);
    assert_eq!(workspace.settings(&db).namespace.as_deref(), Some("demo"));
    assert_matches_fresh(&db, workspace);
    drop(before);

    // Mostly other files, another pack and another root with equal pack
    // roots each release the old project at once.
    let held = Arc::downgrade(index_snapshot(&db, workspace));
    let other: Vec<_> = (0..200)
        .map(|i| {
            let path = format!("BP/blocks/b{i:03}.json");
            SourceFile::new(db.write(), path, block("demo:b", "one").into(), false)
        })
        .collect();
    workspace.replace(db.write(), inputs(&other));
    assert!(held.upgrade().is_none());
    assert_matches_fresh(&db, workspace);

    let held = Arc::downgrade(index_snapshot(&db, workspace));
    workspace.set_behavior_pack(db.write(), Some("Other".into()));
    assert!(held.upgrade().is_none());
    assert_matches_fresh(&db, workspace);

    let held = Arc::downgrade(index_snapshot(&db, workspace));
    let members = workspace.membership_generation(&db);
    workspace.set_root_uri(db.write(), "file:///elsewhere".into());
    assert!(held.upgrade().is_none());
    assert!(workspace.membership_generation(&db) > members);
    assert_matches_fresh(&db, workspace);
    // The first index is held by this test alone, and still whole.
    assert!(index.contains_file("BP/entities/e199.json"));
}

#[test]
fn membership_generations_are_unique_across_branches() {
    let mut left = IndexDatabase::default();
    let files = ["a.json", "b.json"]
        .map(|path| SourceFile::new(left.write(), path.into(), "{}".into(), false));
    let workspace = workspace(left.write(), files.to_vec());
    let mut right = left.clone();
    let first = workspace.membership_generation(&left);
    assert_eq!(first, workspace.membership_generation(&right));
    // Texts and settings are no part of it.
    files[0].set_revision(left.write(), "[]".into());
    workspace.set_keep(left.write(), vec!["a".into()]);
    workspace.set_files(left.write(), files.to_vec());
    assert_eq!(first, workspace.membership_generation(&left));
    workspace.set_files(left.write(), vec![files[0]]);
    workspace.set_files(right.write(), vec![files[1]]);
    let stamps = [&left, &right].map(|db| workspace.membership_generation(db));
    assert!(stamps[0] != stamps[1] && !stamps.contains(&first));
    // Going back is a change too.
    workspace.set_files(left.write(), files.to_vec());
    assert!(workspace.membership_generation(&left) > stamps[0]);
}

#[test]
fn files_that_trade_paths_keep_translation_uses_right() {
    let mut db = IndexDatabase::default();
    let mut file =
        |path: &str, text: &str| SourceFile::new(db.write(), path.into(), text.into(), false);
    let one = file("RP/ui/one.json", r#"{"a":"demo.quest.one"}"#);
    let two = file("RP/ui/two.json", r#"{"a":"demo.quest.two"}"#);
    let lang = file(
        "RP/texts/en_US.lang",
        "demo.quest.one=1\ndemo.quest.two=2\ndemo.quest.three=3\n",
    );
    let workspace = workspace(db.write(), vec![one, two, lang]);
    workspace.set_namespace(db.write(), Some("demo".into()));
    workspace.set_built(db.write(), Some(true));
    let unused = |db: &IndexDatabase| -> Vec<String> {
        let index = index_snapshot(db, workspace);
        let names = index.unreferenced_translations().iter();
        names.map(str::to_owned).collect()
    };
    assert_eq!(unused(&db), ["demo.quest.three"]);
    one.set_path(db.write(), "RP/ui/two.json".into());
    two.set_path(db.write(), "RP/ui/one.json".into());
    assert_eq!(unused(&db), ["demo.quest.three"]);
    assert_matches_fresh(&db, workspace);
    // Out of the project's texts, and back.
    one.set_path(db.write(), "node_modules/x/two.json".into());
    assert_eq!(unused(&db), ["demo.quest.one", "demo.quest.three"]);
    assert_matches_fresh(&db, workspace);
    one.set_path(db.write(), "RP/ui/three.json".into());
    two.set_revision(db.write(), r#"{"a":"demo.quest.three"}"#.into());
    assert_eq!(unused(&db), ["demo.quest.two"]);
    assert_matches_fresh(&db, workspace);
}

/// The facts `edit` made again, of all that were read before and after it.
fn rebuilt(
    db: &mut IndexDatabase,
    workspace: IndexWorkspace,
    edit: impl FnOnce(&mut IndexInputs),
) -> Vec<&'static str> {
    let places = |db: &IndexDatabase| {
        (0..8).for_each(|which| read_one(db, workspace, which));
        workspace.state(db).facts.derived.places()
    };
    let before = places(db);
    // As long as the old facts are held, no new one can take their place.
    let held = db.clone();
    edit(db.write());
    let after = places(db);
    drop(held);
    let changed = before.iter().zip(&after).filter(|(old, new)| old != new);
    changed.map(|((name, _), _)| *name).collect()
}

#[test]
fn an_edit_rebuilds_only_what_reads_it() {
    let mut db = IndexDatabase::default();
    let mut file =
        |path: &str, text: &str| SourceFile::new(db.write(), path.into(), text.into(), false);
    let cow = file("BP/entities/cow.json", &entity("demo:cow"));
    let function = file("BP/functions/a.mcfunction", "say hi");
    let texture = file("RP/textures/items/hat.png", "");
    let lang = file("RP/texts/en_US.lang", "demo.quest.a=A");
    let workspace = workspace(db.write(), vec![cow, function, texture, lang]);

    // Only commands, scripts and JSON UI name files in their text.
    assert_eq!(
        rebuilt(&mut db, workspace, |db| {
            function.set_revision(db, "say bye".into());
        }),
        ["unused_files"]
    );
    assert!(rebuilt(&mut db, workspace, |db| {
        let text = entity("demo:cow").replace('{', "{ ");
        cow.set_revision(db, text.as_str().into());
    })
    .is_empty());
    // Another name.
    assert_eq!(
        rebuilt(&mut db, workspace, |db| {
            cow.set_revision(db, entity("demo:bull").into());
        }),
        [
            "schema_contexts",
            "unused_keys",
            "index",
            "layer",
            "graph",
            "references",
            "feature_groups",
            "unused_files",
        ]
    );
    assert_eq!(
        rebuilt(&mut db, workspace, |db| {
            lang.set_revision(db, "demo.quest.a=B".into());
        }),
        ["unused_keys", "index"]
    );
    // One file less. What names mean is the same, except for paths.
    assert_eq!(
        rebuilt(&mut db, workspace, |db| {
            workspace.set_files(db, vec![cow, function, lang]);
        }),
        [
            "outputs",
            "schema_contexts",
            "unused_keys",
            "index",
            "layer",
            "graph",
            "references",
            "feature_groups",
            "jigsaw",
            "unused_files",
        ]
    );
}

/// Each kind of edit in a project in which every fact is made. An edit must not
/// make more facts again than listed here.
#[test]
fn facts_survive_edits_of_what_they_do_not_read() {
    let mut db = IndexDatabase::default();
    let mut file =
        |path: &str, text: &str| SourceFile::new(db.write(), path.into(), text.into(), false);
    let shape = |width: u32| {
        format!(
            r#"{{"format_version":"1.12.0","minecraft:geometry":[{{"description":{{"identifier":"geometry.bee","texture_width":{width}}}}}]}}"#
        )
    };
    let town = |depth: u32| {
        format!(
            r#"{{"minecraft:jigsaw":{{"description":{{"identifier":"demo:town"}},"start_pool":"demo:start","max_depth":{depth}}}}}"#
        )
    };
    let hat = |texture: &str| {
        format!(
            r#"{{"minecraft:attachable":{{"description":{{"identifier":"demo:hat","textures":{{"default":"{texture}"}}}}}}}}"#
        )
    };
    let loot = |before: &str| {
        format!(
            r#"{{"pools":[{before}{{"rolls":1,"entries":[{{"type":"item","name":"demo:hat"}}]}}]}}"#
        )
    };
    let component = |name: &str| {
        format!(
            "event.blockComponentRegistry.registerCustomComponent(\"{name}\", {{ onTick() {{}} }});"
        )
    };
    let cow = file("BP/entities/cow.json", &entity("demo:cow"));
    let function = file("BP/functions/a.mcfunction", "say hi");
    let script = file("BP/scripts/main.js", &component("demo:one"));
    let lang = file("RP/texts/en_US.lang", "demo.quest.a=A\ndemo.quest.b=B");
    let languages = file("RP/texts/languages.json", r#"["en_US"]"#);
    let model = file("RP/models/entity/bee.geo.json", &shape(16));
    let town_file = file("BP/worldgen/structures/town.json", &town(1));
    let hat_file = file("RP/attachables/hat.json", &hat("textures/items/hat"));
    let chest = file("BP/loot_tables/chest.json", &loot(""));
    let image = file("RP/textures/items/hat.png", "");
    let notes = file("BP/notes.txt", "");
    let stale = file("BP/entities/cow.json", &entity("demo:cow"));
    let mut files = vec![cow, function, script, lang, languages, model, town_file];
    files.extend([hat_file, chest, image]);
    let workspace = workspace(db.write(), files.clone());
    workspace.update(db.write(), |inputs| {
        inputs.namespace = Some("demo".into());
        inputs.built_outputs = vec![stale];
        inputs.built = Some(true);
    });
    let mut check = |what: &str, expected: &str, edit: &mut dyn FnMut(&mut IndexInputs)| {
        let output_rows = |db: &IndexDatabase| workspace.state(db).rows(db, stale).unwrap();
        let before = output_rows(&db);
        let mut changed = rebuilt(&mut db, workspace, edit);
        // `others` holds rows of several files, each with its own lifetime.
        changed.retain(|fact| *fact != "others");
        if !same(&before, &output_rows(&db)) {
            changed.insert(0, "output_rows");
        }
        assert_eq!(changed.join(" "), expected, "{what}");
        assert_matches_fresh(&db, workspace);
    };
    check("nothing but spaces", "", &mut |db| {
        cow.set_revision(db, entity("demo:cow").replace('{', "{ ").as_str().into());
    });
    check("words no key has", "unused_keys unused_files", &mut |db| {
        function.set_revision(db, "say demo.other.x".into());
    });
    check(
        "the first use of a key",
        "unused_keys index unused_files",
        &mut |db| {
            function.set_revision(db, "say demo.quest.a".into());
        },
    );
    check(
        "where a name is",
        "index layer graph references feature_groups unused_files",
        &mut |db| {
            chest.set_revision(db, loot("{},").as_str().into());
        },
    );
    check(
        "a texture that is named",
        "schema_contexts index layer graph references feature_groups unused_files",
        &mut |db| {
            hat_file.set_revision(db, hat("textures/items/cap").as_str().into());
        },
    );
    check(
        "a custom component",
        "schema_contexts unused_keys index layer graph references feature_groups unused_files",
        &mut |db| {
            script.set_revision(db, component("demo:two").as_str().into());
        },
    );
    check("the rest of a block document", "layer", &mut |db| {
        model.set_revision(db, shape(32).as_str().into());
    });
    check("the rest of a jigsaw file", "jigsaw", &mut |db| {
        town_file.set_revision(db, town(2).as_str().into());
    });
    check(
        "an identifier",
        "schema_contexts unused_keys index layer graph references feature_groups unused_files",
        &mut |db| {
            cow.set_revision(db, entity("demo:calf").as_str().into());
        },
    );
    check("a translation", "unused_keys index", &mut |db| {
        lang.set_revision(db, "demo.quest.a=C\ndemo.quest.b=B".into());
    });
    check("the list of languages", "unused_keys index", &mut |db| {
        languages.set_revision(db, r#"["de_DE"]"#.into());
    });
    check(
        "a stale output",
        "output_rows outputs schema_contexts unused_keys index unused_files",
        &mut |db| {
            stale.set_revision(db, entity("demo:calf").as_str().into());
        },
    );
    check(
        "a setting",
        "outputs schema_contexts unused_keys index unused_files",
        &mut |db| {
            workspace.set_keep(db, vec!["RP/textures/items/hat.png".into()]);
        },
    );
    check("a new file", "output_rows outputs schema_contexts unused_keys index layer graph references feature_groups jigsaw unused_files", &mut |db| {
        files.push(notes);
        workspace.set_files(db, files.clone());
    });
}

#[test]
fn a_file_hidden_by_another_at_its_path_appears_once_it_moves() {
    let mut db = IndexDatabase::default();
    let path = "BP/entities/one.json";
    let [hidden, shown] = ["demo:hidden", "demo:shown"]
        .map(|name| SourceFile::new(db.write(), path.into(), entity(name).into(), false));
    let workspace = workspace(db.write(), vec![hidden, shown]);
    let names = |db: &IndexDatabase| {
        cache_data(db, workspace, "entity", None, Some("identifier")).values["identifier"].clone()
    };
    assert_eq!(names(&db), ["demo:shown"]);
    hidden.set_path(db.write(), "BP/entities/two.json".into());
    assert_eq!(names(&db), ["demo:hidden", "demo:shown"]);
    assert_matches_fresh(&db, workspace);
}

#[test]
fn a_new_generator_may_use_every_translation() {
    let mut db = IndexDatabase::default();
    let lang = SourceFile::new(
        db.write(),
        "RP/texts/en_US.lang".into(),
        "demo.quest.a=A".into(),
        false,
    );
    let workspace = workspace(db.write(), vec![lang]);
    workspace.set_namespace(db.write(), Some("demo".into()));
    let unused = |db: &IndexDatabase| {
        let index = index_snapshot(db, workspace);
        index.unreferenced_translations().iter().count()
    };
    assert_eq!(unused(&db), 1);
    let path = "BP/entities/made.gen.ts";
    let generator = SourceFile::new(db.write(), path.into(), "".into(), false);
    workspace.set_files(db.write(), vec![lang, generator]);
    assert_eq!(unused(&db), 0);
    assert_matches_fresh(&db, workspace);
}

#[test]
fn words_follow_the_pack_a_file_is_in() {
    let mut db = IndexDatabase::default();
    let mut file =
        |path: &str, text: &str| SourceFile::new(db.write(), path.into(), text.into(), false);
    // Only the user interface of a resource pack names textures in its text.
    let files = vec![
        file("other/ui/hud.json", r#"{"a":"textures/items/hat"}"#),
        file("other/textures/items/hat.png", ""),
    ];
    let workspace = workspace(db.write(), files);
    pack_unused_files(&db, workspace);
    workspace.set_resource_pack(db.write(), Some("other".into()));
    assert_matches_fresh(&db, workspace);
}

#[test]
fn random_edits_on_branches_match_fresh_databases() {
    for seed in crate::project_index_session::tests::seeds(6) {
        edit_branches(seed);
    }
}

/// Without any one effect of its inputs, an edit below leaves a fact stale.
#[test]
fn every_rule_is_needed() {
    use crate::derived::{LEFT_OUT, RULES};
    use crate::facts::Effect;
    make_one_edit_of_each_kind();
    let mut for_nothing = Vec::new();
    for (fact, effects) in RULES.named() {
        for effect in Effect::ALL {
            // These only come with `Rows`.
            let implied = matches!(effect, Effect::Content | Effect::Names)
                && effects & Effect::Rows.bit() != 0;
            if effects & effect.bit() == 0 || implied {
                continue;
            }
            LEFT_OUT.set(Some((fact, effect.bit())));
            if std::panic::catch_unwind(make_one_edit_of_each_kind).is_ok() {
                for_nothing.push((fact, effect));
            }
        }
    }
    LEFT_OUT.set(None);
    assert!(
        for_nothing.is_empty(),
        "nothing gets stale without these effects of their inputs: {for_nothing:?}\n\
         Read a narrower input, or add the edit that needs them to `make_one_edit_of_each_kind`."
    );
}

fn make_one_edit_of_each_kind() {
    let mut db = IndexDatabase::default();
    let mut file =
        |path: &str, text: &str| SourceFile::new(db.write(), path.into(), text.into(), false);
    let atlas = r#"{"texture_data":{"glow":{"textures":"textures/blocks/gold"}}}"#;
    let lamp = r#"{"minecraft:block":{"description":{"identifier":"demo:lamp"},"components":{"minecraft:material_instances":{"*":{"texture":"glow"}}}}}"#;
    let hat = |texture: &str| {
        format!(
            r#"{{"minecraft:attachable":{{"description":{{"identifier":"demo:hat","textures":{{"default":"{texture}"}}}}}}}}"#
        )
    };
    let sounds = r#"{"sound_definitions":{"demo.ping":{"sounds":["sounds/ping"]}}}"#;
    let shape = |width: u32| {
        format!(
            r#"{{"format_version":"1.12.0","minecraft:geometry":[{{"description":{{"identifier":"geometry.bee","texture_width":{width}}}}}]}}"#
        )
    };
    let town = |pool: &str| {
        format!(
            r#"{{"minecraft:jigsaw":{{"description":{{"identifier":"demo:town"}},"start_pool":"{pool}"}}}}"#
        )
    };
    let cow = file("BP/entities/cow.json", &entity("demo:cow"));
    let function = file("BP/functions/a.mcfunction", "say hi");
    let lang = file(
        "RP/texts/en_US.lang",
        "demo.quest.a=A\nentity.demo:bee.name=B",
    );
    let model = file("RP/models/entity/bee.geo.json", &shape(16));
    let town_file = file("BP/worldgen/structures/town.json", &town("demo:start"));
    let gold = file("RP/textures/blocks/gold.png", "");
    let hud = file("RP/ui/hud.json", "{}");
    let notes = file("BP/notes.txt", "");
    let mut files = vec![cow, function, lang, model, town_file, gold, hud, notes];
    files.push(file("RP/textures/terrain_texture.json", atlas));
    files.push(file("BP/blocks/lamp.json", lamp));
    files.push(file("RP/sounds/sound_definitions.json", sounds));
    let loot = |before: &str| {
        format!(r#"{{"pools":[{before}{{"entries":[{{"type":"item","name":"demo:hat"}}]}}]}}"#)
    };
    let chest = file("BP/loot_tables/chest.json", &loot(""));
    files.push(chest);
    let hat_file = file("RP/attachables/hat.json", &hat("textures/items/hat"));
    let languages = file("RP/texts/languages.json", r#"["en_US"]"#);
    files.extend([hat_file, languages]);
    let image = file("RP/textures/items/hat.png", "");
    let ping = file("RP/sounds/ping.wav", "");
    let old_sounds = file("RP/sounds/sound_definitions.json", sounds);
    let late = file("BP/late.txt", "");
    let made = file(
        "BP/entities/made.json",
        r#"{"minecraft:entity":{"description":{"identifier":"demo:made","properties":{"demo:mode":{"type":"bool","default":true}}}},"text":"demo.quest.a"}"#,
    );
    let workspace = workspace(db.write(), files.clone());
    workspace.set_namespace(db.write(), Some("demo".into()));
    let check = |db: &IndexDatabase| assert_matches_fresh(db, workspace);
    // The next answer starts from this state, in which nothing else was asked.
    let read_nothing_else = |db: &IndexDatabase| {
        workspace.state(db);
    };
    check(&db);

    // Another name, then two names that trade places.
    cow.set_revision(db.write(), entity("demo:calf").into());
    check(&db);
    for (identifier, other) in [("demo:calf", "demo:bee"), ("demo:bee", "demo:calf")] {
        let text = format!(
            r#"{{"minecraft:entity":{{"description":{{"identifier":"{identifier}"}}}},"other":"{other}"}}"#
        );
        cow.set_revision(db.write(), text.into());
        check(&db);
    }

    // The same names in another place.
    chest.set_revision(db.write(), loot("{},").as_str().into());
    check(&db);

    // Another file is used.
    hat_file.set_revision(db.write(), hat("textures/blocks/gold").into());
    check(&db);

    // A text uses a translation key. The index from before may only come back
    // if nothing else changed.
    function.set_revision(db.write(), "say demo.quest.a".into());
    check(&db);
    function.set_revision(db.write(), "say demo.other.a".into());
    read_nothing_else(&db);
    cow.set_revision(db.write(), entity("demo:cow").into());
    check(&db);
    function.set_revision(db.write(), "say demo.other.b".into());
    read_nothing_else(&db);
    languages.set_revision(db.write(), r#"["de_DE"]"#.into());
    check(&db);
    function.set_revision(db.write(), "say demo.other.c".into());
    read_nothing_else(&db);
    notes.set_path(db.write(), "BP/other.txt".into());
    check(&db);
    function.set_revision(db.write(), "say demo.other.d".into());
    read_nothing_else(&db);
    workspace.set_keep(db.write(), vec!["RP/textures/items/hat.png".into()]);
    check(&db);

    // Another translation key, then other languages.
    lang.set_revision(db.write(), "demo.quest.b=B".into());
    check(&db);
    languages.set_revision(db.write(), r#"["en_US"]"#.into());
    check(&db);
    // Settings and builds.
    workspace.set_namespace(db.write(), Some("other".into()));
    check(&db);
    workspace.set_namespace(db.write(), Some("demo".into()));
    check(&db);
    for built in [Some(false), Some(true), None] {
        workspace.set_built(db.write(), built);
        check(&db);
    }
    // Only documents of block and jigsaw previews.
    model.set_revision(db.write(), shape(32).into());
    check(&db);
    town_file.set_revision(db.write(), town("demo:street").into());
    check(&db);

    // Files come and go.
    files.extend([image, ping]);
    workspace.set_files(db.write(), files.clone());
    check(&db);
    // Only a text uses the new image, then nothing, then another file.
    workspace.set_keep(db.write(), Vec::new());
    check(&db);
    hud.set_revision(db.write(), r#"{"a":"textures/items/hat"}"#.into());
    check(&db);
    hud.set_revision(db.write(), "{}".into());
    check(&db);
    for texture in ["textures/items/hat", "textures/blocks/gold"] {
        hat_file.set_revision(db.write(), hat(texture).into());
        check(&db);
    }
    gold.set_path(db.write(), "RP/textures/blocks/silver.png".into());
    check(&db);
    gold.set_path(db.write(), "RP/textures/blocks/gold.png".into());
    check(&db);
    notes.set_path(
        db.write(),
        "RP/textures/blocks/gold.texture_set.json".into(),
    );
    check(&db);
    // A generator may use any translation key.
    notes.set_path(db.write(), "BP/entities/made.gen.ts".into());
    check(&db);
    notes.set_path(db.write(), "BP/notes.txt".into());
    check(&db);

    // A build leaves outputs. The one of the sounds is stale, and a sound it
    // names goes.
    lang.set_revision(db.write(), "demo.quest.a=A".into());
    files.extend([made, late]);
    workspace.set_files(db.write(), files);
    check(&db);
    workspace.set_built_outputs(db.write(), vec![old_sounds, made]);
    check(&db);
    ping.set_path(db.write(), "RP/sounds/pong.wav".into());
    check(&db);
    // Another file hides an output. Until a build worked, any key may be used.
    workspace.set_built(db.write(), Some(true));
    check(&db);
    late.set_path(db.write(), "BP/entities/made.json".into());
    check(&db);
    workspace.set_built_outputs(db.write(), Vec::new());
    check(&db);
}

fn edit_branches(seed: u64) {
    let mut pool = crate::project_index_session::tests::edit_pool();
    if seed % 2 == 0 {
        // Files only a build reads may use any name, so with them none is unused.
        let only_builds_read = [".gen.ts", ".bbmodel", ".yaml"];
        pool.retain(|(path, _)| !only_builds_read.iter().any(|end| path.ends_with(end)));
    }
    let mut x = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1;
    let mut random = |n: usize| {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        (x >> 20) as usize % n
    };
    let mut db = IndexDatabase::default();
    let workspace = workspace(db.write(), Vec::new());
    workspace.set_namespace(db.write(), Some("demo".into()));
    let mut branches: Vec<IndexDatabase> = Vec::new();
    for step in 0..120 {
        let (path, texts) = &pool[random(pool.len())];
        let text = texts[random(texts.len())].as_str();
        let mut files = workspace.files(&db).clone();
        let at = files.iter().position(|file| file.path(&db) == path);
        let action = random(19);
        eprintln!("seed {seed} step {step}: {action} {path} {text:?}");
        match (action, at) {
            (0..=7, Some(at)) if path.ends_with(".mcstructure") => {
                let bytes = (!text.is_empty()).then(|| jigsaw_bytes(text));
                files[at].set_bytes(db.write(), bytes);
            }
            (0..=7, Some(at)) => {
                let before = files[at].revision(&db).clone();
                let text = crate::project_index_session::tests::typed(&before, text);
                if action < 5 {
                    edit(&mut db, files[at], text);
                } else {
                    files[at].set_revision(db.write(), text);
                }
            }
            (0..=8, None) => {
                files.push(SourceFile::new(
                    db.write(),
                    (*path).into(),
                    text.into(),
                    false,
                ));
                workspace.set_files(db.write(), files);
            }
            (8, Some(at)) => {
                files.swap_remove(at);
                workspace.set_files(db.write(), files);
            }
            (9 | 10, None) if !files.is_empty() => {
                rename(&mut db, files[random(files.len())], path);
            }
            (9 | 10, Some(at)) => {
                let other = files[random(files.len())];
                let held = other.path(&db).clone();
                rename(&mut db, other, path);
                rename(&mut db, files[at], &held);
            }
            (11, Some(at)) => {
                // A build changed this file. Its output stands for it, or
                // is already stale.
                let output = SourceFile::new(db.write(), (*path).into(), text.into(), false);
                let mut outputs = workspace.built_outputs(&db).clone();
                outputs.retain(|output| output.path(&db) != path);
                outputs.push(output);
                workspace.set_built_outputs(db.write(), outputs);
                if random(2) == 0 {
                    files[at] = output;
                    workspace.set_files(db.write(), files);
                }
            }
            (12, _) => {
                let built = [None, Some(false), Some(true)][random(3)];
                workspace.set_built(db.write(), built);
            }
            (13, _) => {
                let mut inputs = workspace.state(&db).pack(&db).inputs.clone();
                inputs.keep = vec![(*path).into()];
                inputs.custom_sources = random(4) == 0;
                inputs.resource_pack = (random(4) != 0).then(|| "RP".into());
                inputs.behavior_pack = [Some("BP".into()), None, Some("other".into())]
                    [random(12).saturating_sub(9)]
                .clone();
                inputs.namespace = (random(6) != 0).then(|| "demo".into());
                inputs.config_only = random(8) == 0;
                workspace.replace(db.write(), inputs);
            }
            (16, _) => {
                // A template with the outputs that hold its text, or none.
                let mut fragments = workspace.fragments(&db).clone();
                fragments.retain(|(held, _)| held != path);
                if random(3) != 0 {
                    let users = workspace.built_outputs(&db).iter().copied();
                    let users = users.filter(|_| random(2) == 0).collect();
                    fragments.push(((*path).into(), users));
                    fragments.sort_by(|a, b| a.0.cmp(&b.0));
                }
                workspace.set_fragments(db.write(), fragments);
            }
            (17, Some(at)) => {
                // Two files at one path: the last counts.
                let other = files[random(files.len())];
                if other != files[at] {
                    rename(&mut db, other, path);
                }
            }
            (18, _) => {
                // The text of a stale output changes.
                let outputs = workspace.built_outputs(&db);
                if !outputs.is_empty() {
                    let output = outputs[random(outputs.len())];
                    output.set_revision(db.write(), text.into());
                }
            }
            (14, _) if branches.len() < 3 => branches.push(db.clone()),
            (15, _) if !branches.is_empty() => {
                // Go on from an older database; this one becomes the branch.
                let at = random(branches.len());
                std::mem::swap(&mut db, &mut branches[at]);
            }
            _ => {}
        }
        // Some writes land before anything reads the previous one, or after
        // only one result was read.
        match random(4) {
            0 => {}
            1 => read_one(&db, workspace, random(9)),
            _ => assert_matches_fresh(&db, workspace),
        }
    }
    for branch in &branches {
        assert_matches_fresh(branch, workspace);
    }
}

/// While the file is broken its rows are the very ones of the last valid
/// version, and the next valid one is compared with that.
#[test]
fn a_broken_file_keeps_its_names_until_it_is_valid_again() {
    let mut db = IndexDatabase::default();
    let path = "BP/entities/cow.json";
    let file = SourceFile::new(db.write(), path.into(), entity("demo:cow").into(), true);
    let workspace = workspace(db.write(), vec![file]);
    let names = |db: &IndexDatabase| {
        let mut data = index_snapshot(db, workspace).lightning_cache_data_for(
            "entity",
            None,
            Some("identifier"),
        );
        data.remove("identifier").unwrap_or_default()
    };
    assert_eq!(names(&db), ["demo:cow"]);
    let valid = rows(&db, workspace);
    for broken in ["", "{", &entity("demo:pig").replace("}}}", "")] {
        edit(&mut db, file, broken);
        assert_eq!(names(&db), ["demo:cow"], "{broken:?}");
        assert!(replaced(&valid, &db, workspace).is_empty());
        assert_matches_fresh(&db, workspace);
    }
    edit(&mut db, file, entity("demo:pig"));
    assert_eq!(names(&db), ["demo:pig"]);
    // Text from disk says what the names are, broken or not.
    file.set_revision(db.write(), "{".into());
    assert!(names(&db).is_empty());
    edit(&mut db, file, "{{");
    assert!(names(&db).is_empty());
}

#[test]
fn detached_parses_go_with_their_snapshot() {
    let mut db = IndexDatabase::default();
    let mut file =
        |path: &str, text: &str| SourceFile::new(db.write(), path.into(), text.into(), false);
    let lang = file("a.lang", "a=b");
    let json = file("a.json", "[1]");
    let commands = file(COMMANDS, "say a");
    let held = |db: &IndexDatabase, file| {
        let node = db.files.held(&db.source, file);
        node.is_some_and(Node::is_parsed)
    };
    let parse = |db: &IndexDatabase| {
        lang_analysis(db, lang);
        parsed_document(db, json);
        mcfunction_analysis(db, commands);
    };
    // With no page made yet, and with a neighbour's results in it.
    for neighbour in [false, true] {
        if neighbour {
            lang_analysis(&db, lang);
        }
        let mut job = db.clone();
        for file in [json, commands] {
            job.detach_parses(file);
        }
        parse(&job);
        assert!([json, commands].iter().all(|&file| held(&job, file)));
        assert!([json, commands].iter().all(|&file| !held(&db, file)));
        drop(job);
    }
    // What the live database has parsed is not parsed again.
    parse(&db);
    let mut job = db.clone();
    for file in [lang, json, commands] {
        job.detach_parses(file);
        assert!(held(&job, file));
    }
}

/// A slot nobody read before the edit holds no result to tell the two texts
/// apart by.
#[test]
fn a_file_first_read_after_a_snapshot_has_its_own_results_on_each_side() {
    // With nothing read yet, and with a neighbour's results in place.
    for neighbour in [false, true] {
        for snapshot_first in [false, true] {
            let mut db = IndexDatabase::default();
            let other = SourceFile::new(db.write(), "a.lang".into(), "a=b".into(), false);
            let file = SourceFile::new(db.write(), COMMANDS.into(), "say old".into(), false);
            let json = SourceFile::new(db.write(), "a.json".into(), "[1]".into(), false);
            if neighbour {
                lang_analysis(&db, other);
            }
            let snapshot = db.clone();
            file.set_revision(db.write(), "say new".into());
            json.set_revision(db.write(), "[2]".into());
            let check = |db: &IndexDatabase| {
                for file in [file, json] {
                    let text = file.revision(db);
                    assert!(mcfunction_analysis(db, file).ast().revision().same(text));
                    assert!(parsed_document(db, file).source().same(text));
                }
            };
            let mut order = [&db, &snapshot];
            if snapshot_first {
                order.reverse();
            }
            order.into_iter().for_each(check);
            order.into_iter().for_each(check);
        }
    }
}

#[test]
fn branches_adding_different_files_at_one_index_keep_their_own_results() {
    for neighbour in [false, true] {
        let mut left = IndexDatabase::default();
        let first = SourceFile::new(left.write(), "a.lang".into(), "a=b".into(), false);
        if neighbour {
            lang_analysis(&left, first);
        }
        let mut right = left.clone();
        let add = |db: &mut IndexInputs, text: &str| {
            SourceFile::new(db, COMMANDS.into(), text.into(), false)
        };
        let (one, two) = (add(left.write(), "say 1"), add(right.write(), "say 2"));
        assert_eq!(one, two);
        assert_eq!(
            mcfunction_analysis(&left, one).ast().revision().as_ref(),
            "say 1"
        );
        assert_eq!(
            mcfunction_analysis(&right, two).ast().revision().as_ref(),
            "say 2"
        );
    }
}
