//! Names of other files that editor models and key completion offer. Every
//! project in the process shares the catalog that keeps these properties, so
//! each test uses names of its own.

use lsp_types::{CompletionContext, CompletionTriggerKind, Position};

use crate::{join_workspace_uri, Analysis, WorkspaceFileEntry, WorkspaceSnapshot};

const ROOT: &str = "file:///project";
const CONFIG: &str =
    r#"{"name":"demo","namespace":"demo","packs":{"behaviorPack":"BP","resourcePack":"RP"}}"#;
const CATEGORIES: &str = "BP/aim_assist/categories/c.json";
const PRESET: &str = "BP/aim_assist/presets/p.json";
const PRESET_POINTER: &str = "/minecraft:aim_assist_preset";
const WITH_IDENTIFIER: &str =
    r#"{"format_version":"1.21.50","minecraft:aim_assist_preset":{"identifier":"demo:p"}}"#;

fn categories(name: &str) -> String {
    format!(
        r#"{{"format_version":"1.21.50","minecraft:aim_assist_categories":{{"identifier":"{name}","categories":[]}}}}"#
    )
}

/// A project with these files, of which the first is shown in an editor.
fn open(files: &[(&str, &str)]) -> Analysis {
    let mut analysis = Analysis::try_new().unwrap();
    analysis
        .install_project(WorkspaceSnapshot {
            root_uri: ROOT.into(),
            config_source: CONFIG.into(),
            files: files
                .iter()
                .map(|(path, source)| WorkspaceFileEntry {
                    path: (*path).into(),
                    source: (*source).into(),
                    bytes: None,
                })
                .collect(),
            revision: 1,
        })
        .unwrap();
    let (path, source) = files[0];
    let uri = join_workspace_uri(ROOT, path);
    analysis.open_document(uri, String::new(), 1, source.to_owned(), false);
    analysis.commit_project_now();
    analysis
}

fn change(analysis: &mut Analysis, path: &str, source: Option<&str>) {
    analysis.apply_workspace_file_change(path, source, None);
    analysis.commit_project_now();
}

/// The values the model of the object at `pointer` offers for `name`, with
/// what says where each comes from.
fn described(
    analysis: &Analysis,
    path: &str,
    pointer: &str,
    name: &str,
    recursive: bool,
) -> Vec<(String, String)> {
    let uri = join_workspace_uri(ROOT, path);
    let mut job = analysis
        .prepare_json_editor_models(&uri, vec![pointer.to_owned()], recursive, false)
        .unwrap();
    assert!(job.run_next().unwrap());
    let model = job.models().last().unwrap().as_ref().unwrap();
    let mut properties = model.properties.iter();
    let property = properties.find(|property| property.name == name).unwrap();
    property
        .value_options
        .iter()
        .map(|option| {
            let value = option.value.as_str().unwrap().to_owned();
            (value, option.description.clone().unwrap_or_default())
        })
        .collect()
}

fn offered(
    analysis: &Analysis,
    path: &str,
    pointer: &str,
    name: &str,
    recursive: bool,
) -> Vec<String> {
    described(analysis, path, pointer, name, recursive)
        .into_iter()
        .map(|(value, _)| value)
        .collect()
}

fn offered_categories(analysis: &Analysis, recursive: bool) -> Vec<String> {
    offered(analysis, PRESET, PRESET_POINTER, "categories", recursive)
}

#[test]
fn a_model_offers_the_names_after_an_edit() {
    let mut analysis = open(&[
        (PRESET, WITH_IDENTIFIER),
        (CATEGORIES, &categories("demo:old")),
    ]);
    assert_eq!(offered_categories(&analysis, false), ["demo:old"]);
    change(&mut analysis, CATEGORIES, Some(&categories("demo:new")));
    assert_eq!(offered_categories(&analysis, true), ["demo:new"]);
    assert_eq!(offered_categories(&analysis, false), ["demo:new"]);
    change(&mut analysis, CATEGORIES, None);
    assert!(offered_categories(&analysis, false).is_empty());
}

#[test]
fn a_model_offers_the_names_of_its_own_project() {
    let project = |name| {
        open(&[
            (PRESET, WITH_IDENTIFIER),
            (CATEGORIES, &categories(name) as &str),
        ])
    };
    let (one, two) = (project("demo:one"), project("demo:two"));
    for _ in 0..2 {
        assert_eq!(offered_categories(&one, false), ["demo:one"]);
        assert_eq!(offered_categories(&two, false), ["demo:two"]);
    }
}

#[test]
fn completing_a_key_inserts_a_name_that_exists() {
    let source = r#"{"format_version":"1.21.50","minecraft:aim_assist_preset":{"ca"}}"#;
    let inserted = |analysis: &Analysis| {
        let position = Position::new(0, source.find("ca\"").unwrap() as u32 + 2);
        let context = CompletionContext {
            trigger_kind: CompletionTriggerKind::INVOKED,
            trigger_character: None,
        };
        let uri = join_workspace_uri(ROOT, PRESET);
        let (items, _) = analysis
            .shared_completion_items_at(&uri, position, Some(&context), false)
            .unwrap();
        let item = items.iter().find(|item| item.label == "categories");
        serde_json::to_string(item.unwrap()).unwrap()
    };
    let mut analysis = open(&[(PRESET, source), (CATEGORIES, &categories("demo:before"))]);
    assert!(inserted(&analysis).contains("demo:before"));
    change(&mut analysis, CATEGORIES, Some(&categories("demo:after")));
    let after = inserted(&analysis);
    assert!(after.contains("demo:after"), "{after}");
}

#[test]
fn a_model_shows_where_a_name_is_after_its_file_moved() {
    let source = categories("demo:moved");
    let mut analysis = open(&[(PRESET, WITH_IDENTIFIER), (CATEGORIES, &source)]);
    let shown =
        |analysis: &Analysis| described(analysis, PRESET, PRESET_POINTER, "categories", false);
    let [(name, from)] = &shown(&analysis)[..] else {
        panic!("one category");
    };
    assert_eq!(name, "demo:moved");
    assert!(from.ends_with(CATEGORIES), "{from}");
    let moved = "BP/aim_assist/categories/d.json";
    analysis.apply_workspace_file_change(CATEGORIES, None, None);
    change(&mut analysis, moved, Some(&source));
    let [(name, from)] = &shown(&analysis)[..] else {
        panic!("one category");
    };
    assert_eq!(name, "demo:moved");
    assert!(from.ends_with(moved), "{from}");
}

/// What a list for a few letters leaves out does not match more letters either,
/// so clients can filter it while someone types on.
#[test]
fn typing_on_never_finds_what_fewer_letters_did_not() {
    const ENTITY: &str = "BP/entities/e.json";
    let labels = |components: &str| {
        let source = format!(
            r#"{{"format_version":"1.21.50","minecraft:entity":{{"description":{{"identifier":"demo:e"}},"components":{{{components}}},"events":{{"demo:seal_wound":{{}}}}}}}}"#
        );
        let at = source.find('|').unwrap();
        let source = source.replace('|', "");
        let analysis = open(&[(ENTITY, &source)]);
        let uri = join_workspace_uri(ROOT, ENTITY);
        let position = Position::new(0, at as u32);
        let (items, is_incomplete) = analysis
            .shared_completion_items_at(&uri, position, None, false)
            .unwrap();
        assert!(!is_incomplete, "{components}");
        let labels = items.iter().map(|item| item.label.clone());
        labels.collect::<Vec<_>>()
    };
    let event = |typed: &str| labels(&format!(r#""minecraft:on_death":{{"event":"{typed}|"}}"#));
    let member = |typed: &str| {
        labels(&format!(
            r#""minecraft:interact":{{"interactions":[{{{typed}|}}]}}"#
        ))
    };
    let all = event("");
    for typed in ["s", "se", "wo", "sw", "seal"] {
        let found = event(typed);
        assert!(found.contains(&"demo:seal_wound".to_owned()), "{typed}");
        assert!(found.iter().all(|name| all.contains(name)), "{typed}");
    }
    let found = member("c");
    assert_eq!(found[..2], ["cooldown", "cooldown_after_being_attacked"]);
    for name in ["interact_text", "on_interact", "particle_on_start"] {
        assert!(found.iter().any(|label| label == name), "{name}: {found:?}");
    }
    for name in member("ct") {
        assert!(found.contains(&name), "{name}");
    }
}

/// `result_item` is bounded by format versions, and leads to a union of
/// vanilla's items and the project's.
#[test]
fn a_member_its_version_bounds_offers_the_names_after_an_edit() {
    const ENTITY: &str = "BP/entities/e.json";
    const ITEM: &str = "BP/items/i.json";
    let entity = r#"{"format_version":"1.21.130","minecraft:entity":{"description":{"identifier":"demo:e"},"components":{"minecraft:healable":{"items":[{"item":"apple"}]}}}}"#;
    let item = |name: &str| {
        format!(
            r#"{{"format_version":"1.21.50","minecraft:item":{{"description":{{"identifier":"{name}"}},"components":{{}}}}}}"#
        )
    };
    let pointer = "/minecraft:entity/components/minecraft:healable/items/0";
    let items = |analysis: &Analysis| {
        let mut items = offered(analysis, ENTITY, pointer, "result_item", false);
        items.retain(|name| name.starts_with("demo:"));
        items
    };
    let mut analysis = open(&[(ENTITY, entity), (ITEM, &item("demo:old_item"))]);
    assert_eq!(items(&analysis), ["demo:old_item"]);
    change(&mut analysis, ITEM, Some(&item("demo:new_item")));
    assert_eq!(items(&analysis), ["demo:new_item"]);
}

/// A reference can list files instead of names in them.
#[test]
fn a_model_offers_the_files_there_are() {
    const FLIPBOOKS: &str = "RP/textures/flipbook_textures.json";
    let shown = |analysis: &Analysis| {
        let mut shown = described(analysis, FLIPBOOKS, "/0", "flipbook_texture", false);
        // Beside vanilla's textures.
        shown.retain(|(name, _)| name.contains("reference_names"));
        shown
    };
    let texture = |name: &str| format!("RP/textures/reference_names/{name}.png");
    let assert_shown = |analysis: &Analysis, path: &str| {
        let shown = shown(analysis);
        let [(name, from)] = &shown[..] else {
            panic!("one texture, not {shown:?}");
        };
        assert_eq!(Some(name.as_str()), path[3..].split('.').next());
        assert!(from.ends_with(path), "{from}");
    };
    let old = texture("old");
    let mut analysis = open(&[(FLIPBOOKS, r#"[{"atlas_tile":"water"}]"#), (&old, "")]);
    assert_shown(&analysis, &old);
    analysis.apply_workspace_file_change(&old, None, None);
    change(&mut analysis, &texture("new"), Some(""));
    assert_shown(&analysis, &texture("new"));
    // The same name, from a file of another type.
    let other = texture("new").replace(".png", ".tga");
    analysis.apply_workspace_file_change(&texture("new"), None, None);
    change(&mut analysis, &other, Some(""));
    assert_shown(&analysis, &other);
}

/// The model of an event that sets a property shows the range the entity
/// gives it.
#[test]
fn a_model_shows_the_limits_of_its_own_file() {
    const ENTITY: &str = "BP/entities/limits.json";
    let entity = |maximum: u32| {
        format!(
            r#"{{"format_version":"1.21.50","minecraft:entity":{{"description":{{"identifier":"demo:limits","properties":{{"demo:limits_size":{{"type":"int","range":[0,{maximum}],"default":0}}}}}},"events":{{"demo:e":{{"set_property":{{"demo:limits_size":1}}}}}}}}}}"#
        )
    };
    let maximum = |analysis: &Analysis| {
        let uri = join_workspace_uri(ROOT, ENTITY);
        let pointer = "/minecraft:entity/events/demo:e/set_property".to_owned();
        let mut job = analysis
            .prepare_json_editor_models(&uri, vec![pointer], false, false)
            .unwrap();
        assert!(job.run_next().unwrap());
        let model = job.models().last().unwrap().as_ref().unwrap();
        let mut properties = model.properties.iter();
        let size = properties.find(|property| property.name == "demo:limits_size");
        size.unwrap().constraints.maximum.clone().unwrap().as_u64()
    };
    let mut analysis = open(&[(ENTITY, &entity(5))]);
    assert_eq!(maximum(&analysis), Some(5));
    let uri = join_workspace_uri(ROOT, ENTITY);
    analysis.open_document(uri, String::new(), 2, entity(99), false);
    analysis.commit_project_now();
    assert_eq!(maximum(&analysis), Some(99));
    let other = open(&[(ENTITY, &entity(7))]);
    assert_eq!(maximum(&other), Some(7));
}
