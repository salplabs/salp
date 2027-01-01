use salp_bedrock_data::BedrockData;
use std::hint::black_box;

use criterion::{criterion_group, criterion_main, Criterion, Throughput};
use salp_bedrock::{BedrockProjectFile, BedrockProjectIndex};
use salp_bedrock_catalog::{BedrockCatalog, BedrockProjectSettings};
use salp_json::JsonPathSegment;

fn large_entity_json() -> String {
    let mut source = String::from("{\n  \"format_version\": \"1.20.0\",\n");
    source.push_str("  \"minecraft:entity\": {\n    \"description\": {\n      \"identifier\": \"demo:bench\",\n      \"is_spawnable\": true\n    },\n    \"component_groups\": {\n");
    for index in 0..250 {
        let comma = if index == 249 { "" } else { "," };
        source.push_str(&format!(
            "      \"group_{index}\": {{\n        \"minecraft:scale\": {{ \"value\": {index}.0 }}\n      }}{comma}\n"
        ));
    }
    source.push_str(
        "    },\n    \"components\": {\n      \"minecraft:movement\": { \"value\": 0.25 }\n    }\n  }\n}\n",
    );
    source
}

fn bench_project_files(count: usize) -> Vec<BedrockProjectFile> {
    (0..count)
        .map(|index| BedrockProjectFile {
            path: format!("entities/entity_{index}.json"),
            source: large_entity_json().into(),
        })
        .collect()
}

fn schema_validation(c: &mut Criterion) {
    let catalog = BedrockCatalog::bundled().unwrap();
    let source = large_entity_json();
    let definition_id = catalog
        .classify("entities/bench.json", &source)
        .unwrap_or("entity");
    // Validation and schema traversal read the parsed document directly.
    let document = salp_json::JsonDocument::parse(source.as_str());
    let root = document.root().unwrap();
    let path = vec![
        JsonPathSegment::Property("minecraft:entity".into()),
        JsonPathSegment::Property("components".into()),
        JsonPathSegment::Property("minecraft:movement".into()),
    ];

    let mut classify_group = c.benchmark_group("schema_classify");
    // Classification reads the path only, not the source body.
    classify_group.throughput(Throughput::Elements(1));
    classify_group.bench_function("entity", |b| {
        b.iter(|| {
            let definition = catalog
                .classify(black_box("entities/bench.json"), black_box(&source))
                .unwrap();
            black_box(definition);
        })
    });
    let paths = [
        "entities/bench.json",
        "/Users/example/projects/My Addon/BP/entities/bench.json",
        "/Users/example/projects/My Addon/RP/models/entity/bench.jsonc",
        r"C:\Users\example\My Addon\BP\animations\walk.json",
        r"C:\Users\example\My Addon\RP\animations\walk.json",
        "RP/textures/entity/bench.png",
        "RP/textures/armor/chainmail.texture_set.json",
        "RP/sounds/mob/cow.ogg",
        "BP/sounds/sound_definitions.json",
        "BP/poi/blocks/custom/nested.jsonc",
        "RP/manifest.json",
        "BP/functions/bench.mcfunction",
        "RP/poi/blocks/wrong-pack.json",
        "scripts/unrecognized.bin",
    ];
    classify_group.throughput(Throughput::Elements(paths.len() as u64));
    classify_group.bench_function("mixed-paths", |b| {
        b.iter(|| {
            for path in paths {
                black_box(catalog.classify(black_box(path), ""));
            }
        })
    });
    classify_group.throughput(Throughput::Elements(1));
    classify_group.bench_function("content-edit-query", |b| {
        use salp_bedrock::index_queries::{classify_file, IndexDatabase, SourceFile};

        let mut db = IndexDatabase::default();
        let file = SourceFile::new(
            db.write(),
            "BP/entities/bench.json".into(),
            "{}".into(),
            false,
        );
        black_box(classify_file(&db, file));
        let sources = ["{}", "{\"minecraft:entity\":{}}"];
        let mut edit = 0;
        b.iter(|| {
            edit ^= 1;
            file.set_revision(db.write(), sources[edit].into());
            black_box(classify_file(&db, file));
        });
    });
    classify_group.finish();

    let mut property_group = c.benchmark_group("schema_properties");
    property_group.bench_function("properties_at_location/components", |b| {
        b.iter(|| {
            let properties = catalog
                .resolve_schema(definition_id, None)
                .and_then(|schema| schema.properties(black_box(&path), Some(root), false))
                .unwrap();
            black_box(properties);
        })
    });
    property_group.finish();

    let mut validation_group = c.benchmark_group("schema_validation");
    validation_group.throughput(Throughput::Bytes(source.len() as u64));
    validation_group.bench_function("validate/no-context", |b| {
        b.iter(|| {
            let findings = catalog.validate(definition_id, root).unwrap();
            black_box(findings);
        })
    });

    let index = BedrockProjectIndex::default();
    let context = catalog.validation_context(index.schema_context());
    validation_group.bench_function("validate_with_context/cached-schemas", |b| {
        b.iter(|| {
            let findings = catalog
                .resolve_schema(definition_id, Some(&context))
                .and_then(|schema| schema.validate(root))
                .unwrap();
            black_box(findings);
        })
    });
    validation_group.finish();
}

fn project_index_benches(c: &mut Criterion) {
    let files = bench_project_files(100);
    let mut group = c.benchmark_group("project_index");
    let files_500 = bench_project_files(500);
    for (name, inputs) in [
        ("build/100-entities", &files),
        ("build/500-entities", &files_500),
    ] {
        group.throughput(Throughput::Elements(inputs.len() as u64));
        group.bench_function(name, |b| {
            b.iter(|| {
                let index = BedrockProjectIndex::build(
                    BedrockProjectSettings::default(),
                    black_box(inputs.clone()),
                );
                black_box(index);
            })
        });
    }
    group.bench_function("schema_context/100-entities", |b| {
        let index = BedrockProjectIndex::build(BedrockProjectSettings::default(), files.clone());
        b.iter(|| {
            let docs = index.schema_context();
            black_box(docs);
        })
    });
    group.bench_function("file_lookup/500-entities", |b| {
        let index = salp_bedrock::ProjectIndexSession::from_files(
            BedrockProjectSettings::default(),
            files_500.clone(),
            Default::default(),
        );
        b.iter(|| {
            let file = index.file(black_box("entities/entity_499.json"));
            black_box(file);
        });
    });
    group.bench_function("apply_file_change/500-entities", |b| {
        let mut index = salp_bedrock::ProjectIndexSession::from_files(
            BedrockProjectSettings::default(),
            files_500.clone(),
            Default::default(),
        );
        // Match the eagerly initialized baseline: this benchmark measures
        // edits to an already loaded workspace, not its first lazy derivation.
        black_box(index.index());
        let sources = [
            large_entity_json().replace("demo:bench", "demo:edited_a"),
            large_entity_json().replace("demo:bench", "demo:edited_b"),
        ];
        let mut edit = 0;
        b.iter(|| {
            edit ^= 1;
            index.apply_file_change(
                "entities/entity_499.json",
                Some(sources[edit].clone().into()),
            );
            black_box(index.index());
        });
    });
    group.finish();
}

/// Body edits followed by an all-key cache request, with catalog-derived textures.
fn resolved_cache_edits(c: &mut Criterion) {
    use salp_bedrock::index_queries::{
        cache_data, IndexDatabase, IndexWorkspace, IndexWorkspaceInputs, SourceFile,
    };
    let mut db = IndexDatabase::default();
    let files: Vec<_> = (0..500).map(|i| SourceFile::new(db.write(),
        format!("BP/blocks/block_{i}.json"),
        format!(r#"{{"minecraft:block":{{"description":{{"identifier":"demo:block_{i}"}},"components":{{"minecraft:material_instances":{{"*":{{"texture":"bench"}}}},"minecraft:destroy_time":1}}}}}}"#).into(), false)).collect();
    let edited = files[499];
    let mut files = files;
    files.push(SourceFile::new(
        db.write(),
        "RP/textures/terrain_texture.json".into(),
        r#"{"texture_data":{"bench":{"textures":["textures/bench_a","textures/bench_b"]}}}"#.into(),
        false,
    ));
    for name in ["a", "b"] {
        files.push(SourceFile::new(
            db.write(),
            format!("RP/textures/bench_{name}.png"),
            String::new().into(),
            false,
        ));
    }
    let workspace = IndexWorkspace::new(
        db.write(),
        IndexWorkspaceInputs {
            behavior_pack: Some("BP".into()),
            resource_pack: Some("RP".into()),
            files,
            ..Default::default()
        },
    );
    let source = edited.revision(&db).clone();
    let sources = [
        source.clone(),
        source
            .as_ref()
            .replace("destroy_time\":1", "destroy_time\":2")
            .into(),
    ];
    assert_ne!(sources[0], sources[1]);
    assert!(!cache_data(&db, workspace, "block", None, None).values["texturePath"].is_empty());
    let mut edit = 0;
    c.bench_function("project_index/all-key-cache-body-edit/500-blocks", |b| {
        b.iter(|| {
            edit ^= 1;
            edited.set_revision(db.write(), sources[edit].clone());
            black_box(cache_data(&db, workspace, "block", None, None));
        })
    });
    use salp_bedrock::index_queries::pack_feature_groups;
    black_box(pack_feature_groups(&db, workspace));
    c.bench_function("project_index/pack-groups-body-edit/500-blocks", |b| {
        b.iter(|| {
            edit ^= 1;
            edited.set_revision(db.write(), sources[edit].clone());
            black_box(pack_feature_groups(&db, workspace));
        });
    });
}

/// Keystrokes in one open buffer of a large project, alone and while a
/// background reader still holds the previous snapshot, as in hosts.
fn keystroke_index_snapshot(c: &mut Criterion) {
    use salp_bedrock::index_queries::{
        index_snapshot, IndexDatabase, IndexWorkspace, IndexWorkspaceInputs, SourceFile,
    };
    let db_files = 4000;
    let mut db = IndexDatabase::default();
    let block = |i: usize, time: u32| {
        format!(
            r#"{{"minecraft:block":{{"description":{{"identifier":"demo:block_{i}"}},"components":{{"minecraft:destroy_time":{time}}}}}}}"#
        )
    };
    let files: Vec<_> = (0..db_files)
        .map(|i| {
            SourceFile::new(
                db.write(),
                format!("BP/blocks/block_{i:05}.json"),
                block(i, 1).into(),
                false,
            )
        })
        .collect();
    let edited = files[db_files / 2];
    let workspace = IndexWorkspace::new(
        db.write(),
        IndexWorkspaceInputs {
            behavior_pack: Some("BP".into()),
            resource_pack: Some("RP".into()),
            files,
            ..Default::default()
        },
    );
    black_box(index_snapshot(&db, workspace));
    let mut time = 1;
    c.bench_function("project_index/keystroke-index-snapshot/4000-blocks", |b| {
        b.iter(|| {
            time += 1;
            edited.set_revision(db.write(), block(db_files / 2, time).into());
            black_box(index_snapshot(&db, workspace));
        });
    });
    c.bench_function(
        "project_index/keystroke-under-a-snapshot/4000-blocks",
        |b| {
            b.iter(|| {
                time += 1;
                let reader = db.clone();
                edited.set_revision(db.write(), block(db_files / 2, time).into());
                black_box(index_snapshot(&db, workspace));
                drop(reader);
            });
        },
    );
}

fn data_load_benches(c: &mut Criterion) {
    let path = salp_bedrock_data::checkout::default_bundle_directory()
        .join(salp_bedrock_data::BEDROCK_BUNDLE_NAME);
    let mut group = c.benchmark_group("bedrock_data");
    group.bench_function("from_file/lazy-lightning", |b| {
        b.iter(|| black_box(BedrockData::from_file(&path).unwrap()))
    });
    group.bench_function("from_file+validate_lightning_caches", |b| {
        b.iter(|| {
            let data = BedrockData::from_file(&path).unwrap();
            let resources = salp_bedrock::LightningResources::new(std::sync::Arc::new(data));
            resources.validate_lightning_caches().unwrap();
            black_box(resources)
        })
    });
    group.finish();
}

criterion_group!(
    benches,
    data_load_benches,
    keystroke_index_snapshot,
    schema_validation,
    project_index_benches,
    resolved_cache_edits
);
criterion_main!(benches);
