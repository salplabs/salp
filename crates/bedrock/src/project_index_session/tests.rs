use super::*;
use crate::index_queries::{self as bridge, IndexDatabase, IndexWorkspace, SourceFile};

fn project() -> ProjectIndexSession {
    let mut session = ProjectIndexSession::new(BedrockProjectSettings {
        namespace: Some("demo".into()),
        ..Default::default()
    });
    session.set_pack_roots(PackRoots {
        behavior_pack: Some("BP".into()),
        resource_pack: Some("RP".into()),
        ..Default::default()
    });
    session
}

const BLOCK: &str = "BP/blocks/lamp.json";
const ATLAS: &str = "RP/textures/terrain_texture.json";
const POINTER: &str = "/minecraft:block/components/minecraft:material_instances/*/texture";

fn compare(session: &ProjectIndexSession) {
    // Use the independently invalidated database as an oracle, including
    // projections that BedrockProjectIndex equality deliberately skips.
    let db = IndexDatabase::new().with_editor_tokens();
    let roots = &session.roots;
    let files = session
        .files()
        .into_iter()
        .map(|file| SourceFile::new(&db, file.path, file.source, false))
        .collect();
    let workspace = IndexWorkspace::new(
        &db,
        String::new(),
        session.settings.namespace.clone(),
        None,
        Vec::new(),
        None,
        Default::default(),
        roots.behavior_pack.clone(),
        roots.resource_pack.clone(),
        None,
        None,
        files,
    );
    let expected = &bridge::index_snapshot(&db, workspace).index;
    assert_eq!(session.index(), expected.as_ref());
    assert_eq!(
        session.declarations_fingerprint(),
        expected.declarations_fingerprint()
    );
    assert_eq!(session.has_scripts(), expected.has_scripts());
    assert_eq!(
        session.entity_event_use("demo:wake"),
        expected.entity_event_use("demo:wake")
    );
    assert_eq!(
        session.pack_layer(),
        bridge::pack_layer(&db, workspace).layer
    );
    assert_eq!(
        session.feature_groups(),
        bridge::pack_feature_groups(&db, workspace).groups
    );
    assert_eq!(
        session.definition_paths_for(BLOCK, POINTER),
        bridge::definition_targets(&db, workspace, BLOCK.into(), POINTER.into()).targets
    );
}

#[test]
fn edits_and_replaced_outputs_match_the_database() {
    let mut session = project();
    let block = r#"{"minecraft:block":{"description":{"identifier":"demo:lamp"},"components":{"minecraft:material_instances":{"*":{"texture":"glow"}}}}}"#;
    let atlas = r#"{"texture_data":{"glow":{"textures":"textures/blocks/gold"}}}"#;
    let png = "RP/textures/blocks/gold.png";
    let entity = r#"{"minecraft:entity":{"description":{"identifier":"demo:bee"}}}"#;
    let lang = "RP/texts/en_US.lang";
    let script = "BP/scripts/main.ts";
    compare(&session);
    for (path, text) in [
        (BLOCK, Some(block)),
        (ATLAS, Some(atlas)),
        (png, Some("")),
        ("RP/textures/blocks/gold.texture_set.json", Some("{}")),
        ("BP/entities/bee.json", Some(entity)),
        (
            "BP/functions/spawn.mcfunction",
            Some("event entity @s demo:wake"),
        ),
        (lang, Some("demo.quest.text=Fly\ntile.demo:lamp.name=Light")),
        (
            script,
            Some("blockComponentRegistry.registerCustomComponent('demo:light', {});"),
        ),
        ("RP/texts/languages.json", Some("[\"en_US\"]")),
        (script, Some("const x = 'demo.quest.text'")),
        ("RP/texts/languages.json", Some("[\"demo.quest.text\"]")),
        (script, None),
        ("RP/texts/languages.json", Some("[\"de_DE\"]")),
        (lang, Some("demo.quest.text=Swim")),
        (BLOCK, Some("{broken")),
        (BLOCK, Some(block)),
        (ATLAS, Some("{}")),
        (ATLAS, Some(atlas)),
        (png, None),
        (png, Some("")),
        (
            "BP/entities/bee.json",
            Some("{\"@import\":\"./part.json\"}"),
        ),
        ("BP/entities/bee.json", Some(entity)),
        ("BP/entities/bee.json", None),
        ("BP/entities/renamed.json", Some(entity)),
        (lang, None),
        (ATLAS, None),
        (BLOCK, None),
    ] {
        session.apply_file_change(path, text.map(Revision::from));
        compare(&session);
    }
    session.set_pack_roots(Default::default());
    compare(&session);
    let wire = serde_json::to_string(&session).unwrap();
    let restored: ProjectIndexSession = serde_json::from_str(&wire).unwrap();
    assert_eq!(restored.files(), session.files());
    assert_eq!(restored.index(), session.index());
}

#[test]
fn held_views_are_immutable_and_deleted_sources_are_released() {
    let mut session = project();
    let path = "BP/entities/one.json";
    let first = r#"{"minecraft:entity":{"description":{"identifier":"demo:first"}}}"#;
    let original = Revision::from(first);
    session.apply_file_change(path, Some(original.clone()));
    session.apply_file_change(BLOCK, Some("{}".into()));
    let old = session.index().clone();
    let old_layer = session.pack_layer();
    let parsed = session.parsed_json(path).unwrap().0;
    assert!(parsed.revision().same(&original));
    assert!(Arc::ptr_eq(
        &parsed,
        session.files[path].document.get().unwrap()
    ));
    let released = Arc::downgrade(&parsed);
    drop(parsed);
    let block = session.parsed_json(BLOCK).unwrap().0;
    let revision = first.replace("first", "later");
    session.apply_file_change(path, Some(revision.into()));
    assert!(released.upgrade().is_none());
    assert_ne!(session.index(), &old);
    assert!(std::ptr::eq(
        old_layer.store().get(BLOCK).unwrap(),
        session.pack_layer().store().get(BLOCK).unwrap()
    ));
    assert!(Arc::ptr_eq(&block, &session.parsed_json(BLOCK).unwrap().0));
    for n in 0..96 {
        let path = format!("BP/entities/folder{n}/file.json");
        let text: Arc<str> = first.into();
        let held = Arc::downgrade(&text);
        session.apply_file_change(&path, Some(text.into()));
        session.index();
        session.apply_file_change(&path, None);
        assert!(held.upgrade().is_none());
    }
    session.apply_file_change(path, None);
    assert!(old.contains_file(path));
    assert!(!session.contains_file(path));
    assert_eq!(session.files.len(), 1);
    compare(&session);
}

#[test]
fn cancelled_reader_cannot_publish_stale_generated_rows() {
    use salsa::{Database, Setter};
    let mut db = IndexDatabase::new();
    let path = "BP/entities/generated.json";
    let authored = SourceFile::new(&db, path.into(), "{}".into(), false);
    let output = SourceFile::new(&db, path.into(),
        r#"{"minecraft:entity":{"description":{"identifier":"demo:generated","properties":{"demo:old":{"type":"bool","default":false}}}}}"#.into(), false);
    let workspace = IndexWorkspace::new(
        &db,
        String::new(),
        Some("demo".into()),
        None,
        Vec::new(),
        None,
        Default::default(),
        Some("BP".into()),
        Some("RP".into()),
        None,
        None,
        vec![output],
    );
    workspace.set_built_outputs(&mut db).to(vec![output]);
    let first = bridge::index_snapshot(&db, workspace).index.clone();
    let mut session = project();
    session.apply_file_change(path, Some(output.revision(&db).clone()));
    assert_eq!(session.index().lightning, first.lightning);
    assert_eq!(
        first.declares_entity_property("demo:old"),
        crate::Lookup::Found
    );

    workspace.set_files(&mut db).to(vec![authored]);
    let reader = db.clone();
    reader.cancellation_token().cancel();
    let result = salsa::Cancelled::catch(std::panic::AssertUnwindSafe(|| {
        bridge::index_snapshot(&reader, workspace)
    }));
    assert!(matches!(result, Err(salsa::Cancelled::Local)));
    drop(reader);
    session.apply_file_change(path, Some(authored.revision(&db).clone()));
    let stale = bridge::index_snapshot(&db, workspace).index.clone();
    assert_eq!(session.index().lightning, stale.lightning);
    assert_eq!(
        stale.declares_entity_property("demo:old"),
        crate::Lookup::Found
    );

    output
        .set_revision(&mut db)
        .to(r#"{"minecraft:entity":{"description":{"identifier":"demo:replacement"}}}"#.into());
    workspace.set_files(&mut db).to(vec![output]);
    session.apply_file_change(path, Some(output.revision(&db).clone()));
    let fresh = &bridge::index_snapshot(&db, workspace).index;
    assert_eq!(session.index().lightning, fresh.lightning);
    assert_ne!(
        fresh.declares_entity_property("demo:old"),
        crate::Lookup::Found
    );
    assert_eq!(
        first.declares_entity_property("demo:old"),
        crate::Lookup::Found
    );
}
