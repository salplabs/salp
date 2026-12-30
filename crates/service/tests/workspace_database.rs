//! Build, index and language consumers must see the same source revision.
//! An edit can publish a fresh snapshot while a worker still reads the old one.
#![cfg(all(feature = "build", feature = "language", feature = "world"))]

use salp_analysis::queries::json_diagnostics;
use salp_bedrock::index_queries::{parsed_document, IndexDatabase};
use salp_pipeline::{load_json_document, BuiltinLoadError, LoadOutput, ModuleContent};
use salp_project_config::BuildMode;
use salp_source::{json_document, Database, SourceFile};
use std::sync::Arc;

fn entity(identifier: &str) -> Arc<str> {
    format!(
        r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"{identifier}"}},"components":{{"minecraft:health":{{"value":10}}}}}}}}"#
    )
    .into()
}

#[allow(clippy::result_large_err)] // the loader's own error type
fn load(db: &Database, file: SourceFile) -> Result<LoadOutput, BuiltinLoadError> {
    load_json_document(
        file.path(db).as_str().into(),
        json_document(db, file),
        BuildMode::Production,
        &Default::default(),
    )
}

fn read_all(db: &IndexDatabase, file: SourceFile) -> Arc<salp_json::JsonDocument> {
    let loaded = load(db, file).unwrap();
    let ModuleContent::Document { document, .. } = loaded.content else {
        panic!("an untransformed JSON load stays a document");
    };
    assert!(json_diagnostics(db, file).is_empty());
    assert!(Arc::ptr_eq(&document, &parsed_document(db, file).document));
    assert_eq!(document.source().as_ptr(), file.revision(db).as_ptr());
    document
}

#[test]
fn edits_replace_only_the_changed_parse() {
    let mut db = IndexDatabase::new().with_editor_tokens();
    let file = SourceFile::new(
        &mut db,
        "BP/entities/demo.json".into(),
        entity("demo:a").into(),
        false,
    );
    let other = SourceFile::new(
        &mut db,
        "BP/entities/other.json".into(),
        entity("demo:b").into(),
        false,
    );
    let before = read_all(&db, file);
    let untouched = read_all(&db, other);
    assert!(Arc::ptr_eq(&before, &read_all(&db, file)));
    file.set_revision(&mut db, entity("demo:c").into());
    let after = read_all(&db, file);
    assert_eq!(after.source(), entity("demo:c").as_ref());
    assert!(!Arc::ptr_eq(&before, &after));
    assert!(Arc::ptr_eq(&untouched, &read_all(&db, other)));
}

#[test]
fn held_reader_shares_the_parse_and_never_blocks_an_edit() {
    let mut db = IndexDatabase::new().with_editor_tokens();
    let file = SourceFile::new(
        &mut db,
        "BP/entities/demo.json".into(),
        entity("demo:a").into(),
        false,
    );
    let reader = db.clone();
    let (release, resume) = std::sync::mpsc::channel();
    let (ready, parsed) = std::sync::mpsc::channel();
    let worker = std::thread::spawn(move || {
        let before = read_all(&reader, file);
        ready.send(before.clone()).unwrap();
        resume
            .recv_timeout(std::time::Duration::from_secs(10))
            .expect("writer waited for a reader");
        assert!(Arc::ptr_eq(&before, &read_all(&reader, file)));
        assert_eq!(before.source(), entity("demo:a").as_ref());
    });
    let shared = parsed.recv().unwrap();
    assert!(Arc::ptr_eq(&shared, &read_all(&db, file)));
    file.set_revision(&mut db, entity("demo:b").into());
    assert_eq!(read_all(&db, file).source(), entity("demo:b").as_ref());
    release.send(()).unwrap();
    worker.join().unwrap();
}

#[test]
fn a_malformed_revision_is_parsed_once_and_rejected_only_by_strict_consumers() {
    let mut db = IndexDatabase::new().with_editor_tokens();
    let file = SourceFile::new(
        &mut db,
        "BP/entities/demo.json".into(),
        entity("demo:a").into(),
        false,
    );
    read_all(&db, file);

    let broken: Arc<str> =
        r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:b""#
            .into();
    file.set_revision(&mut db, Arc::clone(&broken).into());
    let broken_load = load(&db, file);
    assert!(broken_load.is_err(), "the build accepts strict JSON only");
    assert!(!json_diagnostics(&db, file).is_empty());
    let parsed = parsed_document(&db, file);
    assert!(
        parsed.tolerant().is_none(),
        "no index facts from a malformed revision"
    );
    assert!(
        parsed.document.root().is_some(),
        "the editor reads the recovered tree"
    );
    assert!(std::ptr::eq(parsed.document.source(), broken.as_ref()));
    assert!(Arc::ptr_eq(
        &parsed.document,
        &parsed_document(&db, file).document
    ));

    file.set_revision(&mut db, entity("demo:b").into());
    assert!(load(&db, file).is_ok());
    assert!(json_diagnostics(&db, file).is_empty());
    assert!(parsed_document(&db, file).tolerant().is_some());
    read_all(&db, file);
}

/// The build and language engines of one root run on separate databases but
/// share a parse store: a parse one engine holds serves the other. The index
/// reads every file once and holds none, so an unopened project costs no
/// syntax trees.
#[test]
fn build_and_language_engines_of_one_root_share_the_parses_they_hold() {
    let store = salp_analysis::ArtifactStore::new();
    let text = entity("demo:shared");
    let index = || {
        let mut analysis = salp_analysis::Analysis::try_new().unwrap();
        analysis.share_artifacts(Arc::clone(&store), None);
        analysis
            .install_project(salp_analysis::WorkspaceSnapshot {
                root_uri: "file:///workspace".into(),
                config_source: OUTPUT_CONFIG.into(),
                files: vec![salp_analysis::WorkspaceFileEntry {
                    bytes: None,
                    path: "BP/entities/demo.json".into(),
                    source: Arc::clone(&text).into(),
                }],
                revision: 0,
            })
            .unwrap();
        analysis.project_index().unwrap();
        analysis
    };
    let _first = index();

    let mut capture = salp_project::SourceCapture::new();
    capture.share_artifacts(Arc::clone(&store));
    let upsert = |text: Arc<str>| salp_workspace::ProjectChange::Upsert {
        path: "BP/entities/demo.json".into(),
        source: salp_workspace::SourceContent::Text(text.into()),
    };
    capture.apply_source_changes([upsert(Arc::clone(&text))]);
    let file = capture.file("BP/entities/demo.json").unwrap();
    let loaded = load(capture.db(), file).unwrap();
    let ModuleContent::Document { document, .. } = loaded.content else {
        panic!("an untransformed JSON load stays a document");
    };
    assert_eq!(store.hits(), 0, "the index kept a closed file's parse");
    assert!(std::ptr::eq(document.source(), text.as_ref()));

    // The build's module holds its document, so an index made now reads it.
    let _second = index();
    assert_eq!(store.hits(), 1, "the index reused the build's parse");

    // Equal text in another allocation keeps the input's allocation, so
    // nothing runs again and the store is not consulted.
    let copy: Arc<str> = Arc::from(text.as_ref());
    capture.apply_source_changes([upsert(copy)]);
    let after = capture.file("BP/entities/demo.json").unwrap();
    assert_eq!(file, after);
    assert_eq!(after.revision(capture.db()).as_ptr(), text.as_ptr());
    assert_eq!(store.hits(), 1);
}

const OUTPUT_CONFIG: &str = r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#;

/// The language engine indexes a build's effective outputs: a generated file
/// adds its facts, a transformed file's fresh output replaces the authored
/// facts, and an authored edit makes that output stale until the next build.
#[test]
fn the_index_reads_fresh_build_outputs_instead_of_authored_files() {
    let store = salp_analysis::ArtifactStore::new();
    let authored = entity("demo:authored");
    let mut analysis = salp_analysis::Analysis::try_new().unwrap();
    analysis.share_artifacts(std::sync::Arc::clone(&store), None);
    analysis
        .install_project(salp_analysis::WorkspaceSnapshot {
            root_uri: "file:///workspace".into(),
            config_source: OUTPUT_CONFIG.into(),
            files: vec![salp_analysis::WorkspaceFileEntry {
                bytes: None,
                path: "BP/entities/a.json".into(),
                source: Arc::clone(&authored).into(),
            }],
            revision: 0,
        })
        .unwrap();
    let identifiers = |analysis: &salp_analysis::Analysis| {
        let mut identifiers = std::collections::BTreeSet::new();
        analysis
            .project_index()
            .unwrap()
            .for_each_declared_identifier(|_, _, identifier| {
                identifiers.insert(identifier.to_owned());
            });
        identifiers
    };
    assert_eq!(identifiers(&analysis), ["demo:authored".to_owned()].into());

    let generated = salp_json::JsonDocument::parse(entity("demo:generated"));
    let generated = std::sync::Arc::new(generated);
    store.publish_outputs(
        store.begin_outputs(),
        salp_analysis::OutputProvenance::Development {
            config: OUTPUT_CONFIG.into(),
            editor: None,
        },
        vec![
            salp_analysis::EffectiveOutput {
                path: "BP/entities/a.json".into(),
                text: entity("demo:built").into(),
                authored: Some(Arc::clone(&authored).into()),
                inputs: Vec::new(),
                global: false,
            },
            salp_analysis::EffectiveOutput {
                path: "BP/entities/generated.json".into(),
                text: generated.revision().clone(),
                authored: None,
                inputs: Vec::new(),
                global: false,
            },
        ],
        std::slice::from_ref(&generated),
    );
    assert!(analysis.commit_project_now());
    assert_eq!(
        identifiers(&analysis),
        ["demo:built".to_owned(), "demo:generated".to_owned()].into()
    );
    // The generated document was published by the build and not parsed again.
    assert!(store.hits() >= 1);

    // Editing the authored file makes its output stale: authored facts return.
    assert!(analysis.apply_workspace_file_change(
        "BP/entities/a.json",
        Some(&entity("demo:edited")),
        None
    ));
    analysis.commit_project_now();
    assert_eq!(
        identifiers(&analysis),
        ["demo:edited".to_owned(), "demo:generated".to_owned()].into()
    );
}

/// Translation keys follow the entities a build generates. Until the current
/// text of a generator is built, whatever it names may be defined.
#[test]
fn unused_translation_keys_read_generated_content() {
    const GENERATOR: &str = "BP/entities/mobs.gen.ts";
    const CONFIG: &str = r#"{"name":"test","namespace":"demo","targetVersion":"1.21.90","packs":{"behaviorPack":"BP","resourcePack":"RP"}}"#;
    let store = salp_analysis::ArtifactStore::new();
    let generator: Arc<str> = "mob(`demo:${size}_cow`); old('demo:gone')".into();
    let file = |path: &str, source: Arc<str>| salp_analysis::WorkspaceFileEntry {
        bytes: None,
        path: path.into(),
        source: source.into(),
    };
    let mut analysis = salp_analysis::Analysis::try_new().unwrap();
    analysis.share_artifacts(std::sync::Arc::clone(&store), None);
    analysis
        .install_project(salp_analysis::WorkspaceSnapshot {
            root_uri: "file:///workspace".into(),
            config_source: CONFIG.into(),
            files: vec![
                file(GENERATOR, Arc::clone(&generator)),
                file(
                    "RP/texts/en_US.lang",
                    "entity.demo:big_cow.name=Cow\nentity.demo:gone.name=Gone\n".into(),
                ),
            ],
            revision: 0,
        })
        .unwrap();
    let unused = |analysis: &salp_analysis::Analysis| {
        let index = analysis.project_index().unwrap();
        let keys = index.unreferenced_translations().iter();
        keys.map(str::to_owned).collect::<Vec<_>>()
    };
    assert!(unused(&analysis).is_empty());

    let publish = |generator: Arc<str>, data: bool| {
        let mut inputs = vec![(GENERATOR.into(), generator.into())];
        if data {
            inputs.push(("data/mobs.json".into(), "[]".into()));
        }
        store.publish_outputs(
            store.begin_outputs(),
            salp_analysis::OutputProvenance::Development {
                config: CONFIG.into(),
                editor: None,
            },
            vec![salp_analysis::EffectiveOutput {
                path: "BP/entities/big_cow.json".into(),
                text: entity("demo:big_cow").into(),
                authored: None,
                inputs,
                global: false,
            }],
            &[],
        );
    };
    publish(generator, false);
    assert!(analysis.commit_project_now());
    assert_eq!(unused(&analysis), ["entity.demo:gone.name"]);

    const EDITED: &str = "mob('demo:gone')";
    analysis.apply_workspace_file_change(GENERATOR, Some(EDITED), None);
    analysis.commit_project_now();
    assert!(unused(&analysis).is_empty());

    // Building the edit to the same outputs still refreshes the findings.
    publish(EDITED.into(), false);
    assert!(analysis.commit_project_now());
    assert_eq!(unused(&analysis), ["entity.demo:gone.name"]);

    // A syntax error in a file of its own may hide what it defines, built or
    // not.
    const BROKEN: &str = r#"{"minecraft:entity":{"description":{"identifier":}}}"#;
    analysis.apply_workspace_file_change("BP/entities/gone.json", Some(BROKEN), None);
    analysis.commit_project_now();
    assert!(unused(&analysis).is_empty());
    analysis.apply_workspace_file_change("BP/entities/gone.json", None, None);
    analysis.commit_project_now();
    assert_eq!(unused(&analysis), ["entity.demo:gone.name"]);

    // An edit to data the project does not hold may generate more, until a
    // build has read it.
    publish(EDITED.into(), true);
    analysis.commit_project_now();
    assert_eq!(unused(&analysis), ["entity.demo:gone.name"]);
    store.note_changes(["data/mobs.json".into()], false);
    assert!(analysis.commit_project_now());
    assert!(unused(&analysis).is_empty());
    // Also when the editor holds its text by then.
    analysis.apply_workspace_file_change("data/mobs.json", Some("[1]"), None);
    analysis.commit_project_now();
    assert!(unused(&analysis).is_empty());
    let generation = store.outputs().generation;
    store.confirm_outputs(store.begin_outputs(), generation);
    assert!(analysis.commit_project_now());
    assert_eq!(unused(&analysis), ["entity.demo:gone.name"]);
    // Text the index compares itself does not outdate anything.
    store.note_changes([GENERATOR.into()], false);
    assert!(!analysis.commit_project_now());
}

/// Which changes the outputs an editor holds miss, for data outside the packs.
#[test]
fn outputs_are_up_to_date_for_the_editor_that_holds_them() {
    const CONFIG: &str = r#"{"name":"test","namespace":"demo","targetVersion":"1.21.90","packs":{"behaviorPack":"BP","resourcePack":"RP"}}"#;
    const DATA: &str = "file:///workspace/data/mobs.json";
    let store = salp_analysis::ArtifactStore::new();
    let editor = |id: &str| {
        let mut analysis = salp_analysis::Analysis::try_new().unwrap();
        analysis.set_case_insensitive_paths(true);
        analysis.share_artifacts(Arc::clone(&store), Some(id.into()));
        let file = |path: &str, source: Arc<str>| salp_analysis::WorkspaceFileEntry {
            bytes: None,
            path: path.into(),
            source: source.into(),
        };
        analysis
            .install_project(salp_analysis::WorkspaceSnapshot {
                root_uri: "file:///workspace".into(),
                config_source: CONFIG.into(),
                files: vec![
                    file("BP/mobs.gen.ts", "mobs()".into()),
                    file("RP/texts/en_US.lang", "entity.demo:gone.name=Gone\n".into()),
                ],
                revision: 0,
            })
            .unwrap();
        analysis
    };
    let publish = |lane: Option<&str>, data: &str| {
        store.publish_outputs(
            store.begin_outputs(),
            salp_analysis::OutputProvenance::Development {
                config: CONFIG.into(),
                editor: lane.map(str::to_owned),
            },
            vec![salp_analysis::EffectiveOutput {
                path: "BP/entities/cow.json".into(),
                text: entity("demo:cow").into(),
                authored: None,
                inputs: vec![
                    ("BP/mobs.gen.ts".into(), "mobs()".into()),
                    ("Data/mobs.json".into(), data.into()),
                ],
                global: false,
            }],
            &[],
        );
    };
    let built = |analysis: &mut salp_analysis::Analysis| {
        analysis.commit_project_now();
        assert!(!analysis.awaits_effective_outputs());
        let index = analysis.project_index().unwrap();
        index.unreferenced_translations().iter().count() == 1
    };
    let open = |analysis: &mut salp_analysis::Analysis, uri: &str, text: &str| {
        analysis.open_document(uri.into(), "json".into(), 1, text.into(), false);
    };

    let (mut first, mut second) = (editor("first"), editor("second"));
    publish(None, "[]");
    assert!(built(&mut first) && built(&mut second));

    // Files no build reads do not matter, others do in any spelling.
    store.note_changes(["README.md".into()], false);
    assert!(built(&mut first));
    store.note_changes(["data/mobs.json".into()], false);
    assert!(!built(&mut first) && !built(&mut second));

    // The outputs of one editor do not refresh what another one holds.
    publish(Some("first"), "[]");
    assert!(built(&mut first) && !built(&mut second));
    publish(Some("second"), "[]");
    assert!(built(&mut first) && built(&mut second));
    store.note_changes(["data".into()], false);
    assert!(!built(&mut first));
    publish(None, "[]");
    assert!(built(&mut first) && built(&mut second));

    // Opening a file changes nothing. A build of the saved files does not
    // read an unsaved edit, whenever it starts.
    open(&mut first, DATA, "[]");
    assert!(built(&mut first));
    open(&mut first, DATA, "[1]");
    first.share_edits();
    assert!(!built(&mut first) && built(&mut second));
    publish(None, "[]");
    assert!(!built(&mut first) && built(&mut second));
    publish(Some("first"), "[1]");
    assert!(built(&mut first));

    // Closing it without saving leaves outputs of the lost edit, until a
    // build that starts later.
    first.close_document(DATA);
    let early = store.begin_outputs();
    first.share_edits();
    assert!(!built(&mut first));
    let generation = store.outputs().generation;
    store.confirm_outputs(early, generation);
    assert!(!built(&mut first));
    store.confirm_outputs(store.begin_outputs(), generation);
    assert!(built(&mut first));

    let running = store.expect_outputs();
    assert!(first.awaits_effective_outputs());
    drop(running);
    assert!(!first.awaits_effective_outputs());
}

/// An extension's hook can change a file without a mark in its source, so an
/// edit to one the last build changed waits for the next build.
#[test]
fn files_a_build_changed_without_a_mark_wait_for_the_next_one() {
    const CONFIG: &str = r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#;
    const COW: &str = "BP/entities/cow.json";
    let store = salp_analysis::ArtifactStore::new();
    let mut analysis = salp_analysis::Analysis::try_new().unwrap();
    analysis.share_artifacts(Arc::clone(&store), None);
    let cow = entity("demo:cow");
    analysis
        .install_project(salp_analysis::WorkspaceSnapshot {
            root_uri: "file:///workspace".into(),
            config_source: CONFIG.into(),
            files: vec![salp_analysis::WorkspaceFileEntry {
                bytes: None,
                path: COW.into(),
                source: Arc::clone(&cow).into(),
            }],
            revision: 0,
        })
        .unwrap();
    let event = |analysis: &salp_analysis::Analysis| {
        analysis
            .project_index()
            .unwrap()
            .entity_event_use("demo:angry")
    };
    assert!(event(&analysis).is_missing());
    let hooked = cow.replace(
        r#""minecraft:entity":{"#,
        r#""minecraft:entity":{"events":{"a":{"trigger":"demo:angry"}},"#,
    );
    assert_ne!(*hooked, *cow);
    store.publish_outputs(
        store.begin_outputs(),
        salp_analysis::OutputProvenance::Development {
            config: CONFIG.into(),
            editor: None,
        },
        vec![salp_analysis::EffectiveOutput {
            path: COW.into(),
            text: hooked.into(),
            authored: Some(Arc::clone(&cow).into()),
            inputs: Vec::new(),
            global: false,
        }],
        &[],
    );
    analysis.commit_project_now();
    assert_eq!(event(&analysis), salp_bedrock::Lookup::Found);
    analysis.apply_workspace_file_change(COW, Some(&format!("{cow} ")), None);
    analysis.commit_project_now();
    assert_eq!(event(&analysis), salp_bedrock::Lookup::Unknown);
}

/// A member that only looks as if a transform replaces it keeps unused files
/// from being reported until a build shows that nothing does.
#[test]
fn unused_files_wait_for_the_build_of_what_may_name_them() {
    const CONFIG: &str = r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#;
    const ITEM: &str = "BP/items/wand.json";
    let store = salp_analysis::ArtifactStore::new();
    let mut analysis = salp_analysis::Analysis::try_new().unwrap();
    analysis.share_artifacts(Arc::clone(&store), None);
    let item: Arc<str> =
        r#"{"$note":1,"minecraft:item":{"description":{"identifier":"demo:wand"}}}"#.into();
    let file = |path: &str, source: Arc<str>| salp_analysis::WorkspaceFileEntry {
        bytes: None,
        path: path.into(),
        source: source.into(),
    };
    let table: Arc<str> = r#"{"pools":[]}"#.into();
    analysis
        .install_project(salp_analysis::WorkspaceSnapshot {
            root_uri: "file:///workspace".into(),
            config_source: CONFIG.into(),
            files: vec![
                file(ITEM, Arc::clone(&item)),
                file("BP/loot_tables/orphan.json", Arc::clone(&table)),
            ],
            revision: 0,
        })
        .unwrap();
    assert!(analysis.unused_files().0.is_empty());

    let copied = |path: &str, text: &Arc<str>| salp_analysis::EffectiveOutput {
        path: path.into(),
        text: Arc::clone(text).into(),
        authored: Some(Arc::clone(text).into()),
        inputs: Vec::new(),
        global: false,
    };
    // Also when the next build finds the same texts.
    for _ in 0..2 {
        store.publish_outputs(
            store.begin_outputs(),
            salp_analysis::OutputProvenance::Development {
                config: CONFIG.into(),
                editor: None,
            },
            vec![
                copied(ITEM, &item),
                copied("BP/loot_tables/orphan.json", &table),
            ],
            &[],
        );
        analysis.commit_project_now();
        assert_eq!(analysis.unused_files().0.len(), 1);
    }
    // Nor can what it reads have changed since.
    let base: Arc<str> = r#"{"note":1}"#.into();
    analysis.apply_workspace_file_change("BP/base.json", Some(&base), None);
    let mut reading = copied(ITEM, &item);
    reading.inputs = vec![("BP/base.json".into(), Arc::clone(&base).into())];
    store.publish_outputs(
        store.begin_outputs(),
        salp_analysis::OutputProvenance::Development {
            config: CONFIG.into(),
            editor: None,
        },
        vec![reading, copied("BP/loot_tables/orphan.json", &table)],
        &[],
    );
    analysis.commit_project_now();
    assert_eq!(analysis.unused_files().0.len(), 1);
    analysis.apply_workspace_file_change("BP/base.json", Some(r#"{"note":2}"#), None);
    analysis.commit_project_now();
    assert!(analysis.unused_files().0.is_empty());
    analysis.apply_workspace_file_change("BP/base.json", Some(&base), None);

    let edited = item.replace("$note", "$text");
    analysis.apply_workspace_file_change(ITEM, Some(&edited), None);
    analysis.commit_project_now();
    assert!(analysis.unused_files().0.is_empty());
}

/// On a case-insensitive host a build can spell an authored path in other
/// case; its output still replaces that file while fresh.
#[test]
fn an_output_spelled_in_other_case_replaces_its_authored_file() {
    let store = salp_analysis::ArtifactStore::new();
    let authored = entity("demo:authored");
    let mut analysis = salp_analysis::Analysis::try_new().unwrap();
    analysis.set_case_insensitive_paths(true);
    analysis.share_artifacts(std::sync::Arc::clone(&store), None);
    analysis
        .install_project(salp_analysis::WorkspaceSnapshot {
            root_uri: "file:///workspace".into(),
            config_source: OUTPUT_CONFIG.into(),
            files: vec![salp_analysis::WorkspaceFileEntry {
                bytes: None,
                path: "BP/entities/Cow.json".into(),
                source: Arc::clone(&authored).into(),
            }],
            revision: 0,
        })
        .unwrap();
    store.publish_outputs(
        store.begin_outputs(),
        salp_analysis::OutputProvenance::Development {
            config: OUTPUT_CONFIG.into(),
            editor: None,
        },
        vec![salp_analysis::EffectiveOutput {
            path: "BP/entities/cow.json".into(),
            text: entity("demo:built").into(),
            authored: Some(Arc::clone(&authored).into()),
            inputs: Vec::new(),
            global: false,
        }],
        &[],
    );
    assert!(analysis.commit_project_now());
    let mut identifiers = std::collections::BTreeSet::new();
    analysis
        .project_index()
        .unwrap()
        .for_each_declared_identifier(|_, _, identifier| {
            identifiers.insert(identifier.to_owned());
        });
    assert_eq!(identifiers, ["demo:built".to_owned()].into());
}

/// A property only a build output declares stays known to other entities'
/// filters while that output is stale.
#[test]
fn a_stale_output_still_declares_its_properties() {
    let store = salp_analysis::ArtifactStore::new();
    let authored = entity("demo:merged");
    let built: Arc<str> = r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:merged","properties":{"demo:imported":{"type":"bool","default":false}}},"components":{}}}"#.into();
    let reader: Arc<str> = r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:reader"},"components":{"minecraft:environment_sensor":{"triggers":[{"filters":{"test":"has_property","subject":"other","value":"demo:imported"},"event":"e"}]}},"events":{"e":{}}}}"#.into();
    let mut analysis = salp_analysis::Analysis::try_new().unwrap();
    analysis.share_artifacts(std::sync::Arc::clone(&store), None);
    analysis
        .install_project(salp_analysis::WorkspaceSnapshot {
            root_uri: "file:///workspace".into(),
            config_source: OUTPUT_CONFIG.into(),
            files: vec![
                salp_analysis::WorkspaceFileEntry {
                    bytes: None,
                    path: "BP/entities/merged.json".into(),
                    source: Arc::clone(&authored).into(),
                },
                salp_analysis::WorkspaceFileEntry {
                    bytes: None,
                    path: "BP/entities/reader.json".into(),
                    source: reader.into(),
                },
            ],
            revision: 0,
        })
        .unwrap();
    store.publish_outputs(
        store.begin_outputs(),
        salp_analysis::OutputProvenance::Development {
            config: OUTPUT_CONFIG.into(),
            editor: None,
        },
        vec![salp_analysis::EffectiveOutput {
            path: "BP/entities/merged.json".into(),
            text: built.into(),
            authored: Some(authored.into()),
            inputs: Vec::new(),
            global: false,
        }],
        &[],
    );
    assert!(analysis.commit_project_now());
    let unknown = |analysis: &mut salp_analysis::Analysis| {
        analysis
            .prepare_lint(&["BP/entities/reader.json".to_owned()])
            .run()
            .unwrap()[0]
            .findings
            .iter()
            .any(|finding| finding.rule == "std/entity/unknown-property")
    };
    assert!(!unknown(&mut analysis), "the fresh output declares it");
    // Editing the authored file makes the output stale.
    assert!(analysis.apply_workspace_file_change(
        "BP/entities/merged.json",
        Some(&entity("demo:merged_edited")),
        None
    ));
    analysis.commit_project_now();
    assert!(
        !unknown(&mut analysis),
        "the stale output still declares it"
    );
}

/// Freshness follows dependencies: editing only a source an output read (an
/// `@extend` base) makes the output stale, and deleting it too.
#[test]
fn an_output_is_stale_once_a_source_it_read_changes() {
    let store = salp_analysis::ArtifactStore::new();
    let child = entity("demo:child");
    let base = entity("demo:base");
    let mut analysis = salp_analysis::Analysis::try_new().unwrap();
    analysis.share_artifacts(std::sync::Arc::clone(&store), None);
    analysis
        .install_project(salp_analysis::WorkspaceSnapshot {
            root_uri: "file:///workspace".into(),
            config_source: OUTPUT_CONFIG.into(),
            files: vec![
                salp_analysis::WorkspaceFileEntry {
                    bytes: None,
                    path: "BP/entities/child.json".into(),
                    source: Arc::clone(&child).into(),
                },
                salp_analysis::WorkspaceFileEntry {
                    bytes: None,
                    path: "BP/other/base.json".into(),
                    source: Arc::clone(&base).into(),
                },
            ],
            revision: 0,
        })
        .unwrap();
    store.publish_outputs(
        store.begin_outputs(),
        salp_analysis::OutputProvenance::Development {
            config: OUTPUT_CONFIG.into(),
            editor: None,
        },
        vec![salp_analysis::EffectiveOutput {
            path: "BP/entities/child.json".into(),
            text: entity("demo:merged").into(),
            authored: Some(Arc::clone(&child).into()),
            inputs: vec![("BP/other/base.json".into(), Arc::clone(&base).into())],
            global: false,
        }],
        &[],
    );
    let has = |analysis: &salp_analysis::Analysis, identifier: &str| {
        let mut found = false;
        analysis
            .project_index()
            .unwrap()
            .for_each_declared_identifier(|_, _, declared| found |= declared == identifier);
        found
    };
    analysis.commit_project_now();
    assert!(has(&analysis, "demo:merged"));
    assert!(analysis.apply_workspace_file_change(
        "BP/other/base.json",
        Some(&entity("demo:base_edited")),
        None
    ));
    analysis.commit_project_now();
    assert!(
        !has(&analysis, "demo:merged"),
        "a changed input makes it stale"
    );
    assert!(has(&analysis, "demo:child"));
}

/// A generated output stays as the last good result while its generator is
/// edited, and its facts go when the generator is deleted. An output with
/// coarse provenance yields to the authored facts after any edit.
#[test]
fn generated_outputs_keep_last_good_facts_and_coarse_outputs_yield() {
    let store = salp_analysis::ArtifactStore::new();
    let generator: Arc<str> = Arc::from("export default () => {}");
    let listing = entity("demo:listing_authored");
    let mut analysis = salp_analysis::Analysis::try_new().unwrap();
    analysis.share_artifacts(std::sync::Arc::clone(&store), None);
    analysis
        .install_project(salp_analysis::WorkspaceSnapshot {
            root_uri: "file:///workspace".into(),
            config_source: OUTPUT_CONFIG.into(),
            files: vec![
                salp_analysis::WorkspaceFileEntry {
                    bytes: None,
                    path: "BP/generators/demo.gen.ts".into(),
                    source: Arc::clone(&generator).into(),
                },
                salp_analysis::WorkspaceFileEntry {
                    bytes: None,
                    path: "BP/entities/listing.json".into(),
                    source: Arc::clone(&listing).into(),
                },
            ],
            revision: 0,
        })
        .unwrap();
    store.publish_outputs(
        store.begin_outputs(),
        salp_analysis::OutputProvenance::Development {
            config: OUTPUT_CONFIG.into(),
            editor: None,
        },
        vec![
            salp_analysis::EffectiveOutput {
                path: "BP/entities/generated.json".into(),
                text: entity("demo:generated").into(),
                authored: None,
                inputs: vec![(
                    "BP/generators/demo.gen.ts".into(),
                    Arc::clone(&generator).into(),
                )],
                global: false,
            },
            salp_analysis::EffectiveOutput {
                path: "BP/entities/listing.json".into(),
                text: entity("demo:listing_built").into(),
                authored: Some(Arc::clone(&listing).into()),
                inputs: Vec::new(),
                global: true,
            },
        ],
        &[],
    );
    let has = |analysis: &salp_analysis::Analysis, identifier: &str| {
        let mut found = false;
        analysis
            .project_index()
            .unwrap()
            .for_each_declared_identifier(|_, _, declared| found |= declared == identifier);
        found
    };
    analysis.commit_project_now();
    assert!(has(&analysis, "demo:generated"));
    assert!(has(&analysis, "demo:listing_built"));

    // Editing the generator: the generated facts stay (last good); the
    // coarse output yields to its authored facts.
    analysis.apply_workspace_file_change(
        "BP/generators/demo.gen.ts",
        Some("export default () => { /* edited */ }"),
        None,
    );
    analysis.commit_project_now();
    assert!(has(&analysis, "demo:generated"));
    assert!(!has(&analysis, "demo:listing_built"));
    assert!(has(&analysis, "demo:listing_authored"));

    // Deleting the generator removes what it generated.
    analysis.apply_workspace_file_change("BP/generators/demo.gen.ts", None, None);
    analysis.commit_project_now();
    assert!(!has(&analysis, "demo:generated"));
}

/// The project does not hold files only an extension's loader reads, so an
/// output made from one is not missing its source.
#[test]
fn outputs_of_sources_the_project_never_holds_are_indexed() {
    const GEMS: &str = "file:///workspace/data/gems.json";
    let store = salp_analysis::ArtifactStore::new();
    let mut analysis = salp_analysis::Analysis::try_new().unwrap();
    analysis.share_artifacts(Arc::clone(&store), None);
    analysis
        .install_project(salp_analysis::WorkspaceSnapshot {
            root_uri: "file:///workspace".into(),
            config_source: OUTPUT_CONFIG.into(),
            files: vec![salp_analysis::WorkspaceFileEntry {
                bytes: None,
                path: "salp/extensions/rocks/manifest.json".into(),
                source: r#"{"id":"rocks","name":"Rocks","version":"1.0.0","contributes":{"languages":[{"id":"rock","extensions":[".rock"],"path":"rock.wasm"}]}}"#.into(),
            }],
            revision: 0,
        })
        .unwrap();
    analysis.open_document(GEMS.into(), "json".into(), 1, "source".into(), false);
    let output = |name: &str, source: &str| salp_analysis::EffectiveOutput {
        path: format!("BP/entities/{name}.json"),
        text: entity(&format!("demo:{name}")).into(),
        authored: None,
        inputs: vec![(source.into(), "source".into())],
        global: false,
    };
    store.publish_outputs(
        store.begin_outputs(),
        salp_analysis::OutputProvenance::Development {
            config: OUTPUT_CONFIG.into(),
            editor: None,
        },
        vec![
            output("converted", "BP/entities/converted.gem"),
            output("from_data", "data/gems.json"),
            // The project holds these types, so it is missing these files.
            output("deleted", "BP/entities/deleted.gen.ts"),
            output("deleted_language", "BP/entities/deleted.rock"),
        ],
        &[],
    );
    analysis.commit_project_now();
    let declared = |analysis: &salp_analysis::Analysis| {
        let mut declared = Vec::new();
        analysis
            .project_index()
            .unwrap()
            .for_each_declared_identifier(|_, _, identifier| declared.push(identifier.to_owned()));
        declared.sort();
        declared
    };
    assert_eq!(declared(&analysis), ["demo:converted", "demo:from_data"]);
    // Closing its editor does not delete a source.
    analysis.close_document(GEMS);
    analysis.commit_project_now();
    assert_eq!(declared(&analysis), ["demo:converted", "demo:from_data"]);
}

/// A key only a transform writes stays in use while the file is edited.
#[test]
fn stale_outputs_still_use_translation_keys() {
    const CONFIG: &str =
        r#"{"name":"test","namespace":"demo","packs":{"behaviorPack":"BP","resourcePack":"RP"}}"#;
    const PATH: &str = "BP/entities/cow.json";
    let store = salp_analysis::ArtifactStore::new();
    let authored = entity("demo:cow");
    let file = |path: &str, source: Arc<str>| salp_analysis::WorkspaceFileEntry {
        bytes: None,
        path: path.into(),
        source: source.into(),
    };
    let mut analysis = salp_analysis::Analysis::try_new().unwrap();
    analysis.share_artifacts(Arc::clone(&store), None);
    analysis
        .install_project(salp_analysis::WorkspaceSnapshot {
            root_uri: "file:///workspace".into(),
            config_source: CONFIG.into(),
            files: vec![
                file(PATH, Arc::clone(&authored)),
                file("RP/texts/en_US.lang", "demo.tip.cow=Cow\n".into()),
            ],
            revision: 0,
        })
        .unwrap();
    let used = |analysis: &salp_analysis::Analysis| {
        let index = analysis.project_index().unwrap();
        !index.unreferenced_translations().contains("demo.tip.cow")
    };
    assert!(!used(&analysis));
    store.publish_outputs(
        store.begin_outputs(),
        salp_analysis::OutputProvenance::Development {
            config: CONFIG.into(),
            editor: None,
        },
        vec![salp_analysis::EffectiveOutput {
            path: PATH.into(),
            text: r#"{"minecraft:entity":{"description":{"identifier":"demo:cow"},"tip":"demo.tip.cow"}}"#.into(),
            authored: Some(authored.into()),
            inputs: Vec::new(),
            global: false,
        }],
        &[],
    );
    analysis.commit_project_now();
    assert!(used(&analysis));
    analysis.apply_workspace_file_change(PATH, Some(&entity("demo:calf")), None);
    analysis.commit_project_now();
    assert!(used(&analysis));
}

/// What a file only the project's own loader reads defines is unknown until a
/// build has read its current text, also when that defines nothing.
#[tokio::test]
async fn files_of_custom_loaders_may_define_names_until_they_are_built() {
    const CONFIG: &str = r#"{"name":"test","packs":{"behaviorPack":"BP","resourcePack":"RP"},"salp":{"build":{"loaders":[{"name":"gem","include":["BP/**/*.gem"]}]}}}"#;
    let fs = salp_fs::MemFs::with_files([
        ("config.json", CONFIG.as_bytes()),
        ("BP/items/ruby.gem", b"ruby".as_slice()),
        ("BP/items/picture.gem", b"\xff\xfe".as_slice()),
        (
            "RP/texts/en_US.lang",
            b"item.demo:opal.name=Opal\n".as_slice(),
        ),
    ]);
    let snapshot = salp_analysis::capture(
        &salp_workspace::WorkspaceSources::default(),
        &fs,
        "file:///workspace",
        salp_analysis::CapturePolicy::packs("config.json".into(), false),
        |_, _| {},
    )
    .await
    .unwrap();
    let store = salp_analysis::ArtifactStore::new();
    let mut analysis = salp_analysis::Analysis::try_new().unwrap();
    analysis.share_artifacts(Arc::clone(&store), None);
    analysis.install_project(snapshot).unwrap();
    let unused = |analysis: &salp_analysis::Analysis| {
        let index = analysis.project_index().unwrap();
        index.unreferenced_translations().iter().count()
    };
    let publish_as = |ticket: u64| {
        store.publish_outputs(
            ticket,
            salp_analysis::OutputProvenance::Development {
                config: CONFIG.into(),
                editor: None,
            },
            vec![salp_analysis::EffectiveOutput {
                path: "BP/manifest.json".into(),
                text: "{}".into(),
                authored: None,
                inputs: Vec::new(),
                global: false,
            }],
            &[],
        );
    };
    let publish = || publish_as(store.begin_outputs());
    assert_eq!(unused(&analysis), 0);
    publish();
    analysis.commit_project_now();
    assert_eq!(unused(&analysis), 1);

    // The text of a binary file stays empty, so only the report tells.
    store.note_changes(["BP/items/picture.gem".into()], false);
    analysis.commit_project_now();
    assert_eq!(unused(&analysis), 0);
    publish();
    analysis.commit_project_now();
    assert_eq!(unused(&analysis), 1);

    // A file edited while a build runs is not built, unless the next build
    // finds the same outputs.
    let running = store.begin_outputs();
    store.note_changes(["BP/items/ruby.gem".into()], false);
    analysis.apply_workspace_file_change("BP/items/ruby.gem", Some("sapphire"), None);
    publish_as(running);
    analysis.commit_project_now();
    assert_eq!(unused(&analysis), 0);
    store.confirm_outputs(store.begin_outputs(), store.outputs().generation);
    analysis.commit_project_now();
    assert_eq!(unused(&analysis), 1);

    analysis.apply_workspace_file_change("BP/items/ruby.gem", Some("opal"), None);
    analysis.commit_project_now();
    assert_eq!(unused(&analysis), 0);
    publish();
    analysis.commit_project_now();
    assert_eq!(unused(&analysis), 1);

    analysis.apply_workspace_file_change("BP/items/new.gem", Some("new"), None);
    analysis.commit_project_now();
    assert_eq!(unused(&analysis), 0);

    // A build of the saved files does not read an unsaved edit.
    publish();
    analysis.commit_project_now();
    assert_eq!(unused(&analysis), 1);
    const NEW: &str = "file:///workspace/BP/items/new.gem";
    analysis.open_document(NEW.into(), "json".into(), 1, "edited".into(), false);
    analysis.share_edits();
    publish();
    analysis.commit_project_now();
    assert_eq!(unused(&analysis), 0);
    analysis.close_document(NEW);
    analysis.commit_project_now();
    assert_eq!(unused(&analysis), 1);
}

#[test]
fn the_index_adopts_only_its_editor_lane_and_matching_configuration() {
    use salp_analysis::{Analysis, EffectiveOutput, OutputProvenance, WorkspaceSnapshot};

    let store = salp_analysis::ArtifactStore::new();
    let config = r#"{"name":"new","packs":{"behaviorPack":"BP"}}"#;
    let editor = |id: &str| {
        let mut analysis = Analysis::try_new().unwrap();
        analysis.share_artifacts(Arc::clone(&store), Some(id.into()));
        analysis
            .install_project(WorkspaceSnapshot {
                root_uri: "file:///workspace".into(),
                config_source: OUTPUT_CONFIG.into(),
                files: Vec::new(),
                revision: 0,
            })
            .unwrap();
        analysis
    };
    let publish = |config: &str, lane: &str| {
        store.publish_outputs(
            store.begin_outputs(),
            OutputProvenance::Development {
                config: config.into(),
                editor: Some(lane.into()),
            },
            vec![EffectiveOutput {
                path: "BP/entities/generated.json".into(),
                text: entity("demo:generated").into(),
                authored: None,
                inputs: Vec::new(),
                global: false,
            }],
            &[],
        );
    };
    let mut first = editor("first");
    let mut second = editor("second");
    publish(OUTPUT_CONFIG, "first");
    assert!(first.commit_project_now());
    assert!(!second.commit_project_now());

    // A later event can make a previously rejected config current.
    publish(config, "second");
    assert!(!second.commit_project_now());
    assert!(second.apply_workspace_file_change("config.json", Some(config), None));
    assert!(second.commit_project_now());

    // A captured batch cannot revive facts from an old config.
    assert!(first.apply_workspace_file_change("config.json", Some(config), None));
    publish(OUTPUT_CONFIG, "first");
    assert!(!first.commit_project_now());
    assert!(!first.commit_project_now());
    let mut generated = false;
    first
        .project_index()
        .unwrap()
        .for_each_declared_identifier(|_, _, id| generated |= id == "demo:generated");
    assert!(!generated);
}
