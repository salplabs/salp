//! Models that inherit from another one, `geometry.king:geometry.knight`: the
//! parent's bones and locators are the model's too, wherever its file is.

use crate::{run_diagnostics, Analysis};

const ROOT: &str = "file:///inherited";
const KING: &str = "RP/models/entity/king.json";
const KNIGHT: &str = "RP/models/entity/knight.json";
const ENTITY: &str = "RP/entity/king.json";
const ANIMATION: &str = "RP/animations/king.json";
const RENDER: &str = "RP/render_controllers/king.json";
const BLOCK: &str = "BP/blocks/king.json";

const KING_MODEL: &str = r#"{"format_version":"1.8.0","geometry.king:geometry.knight":{"bones":[{"name":"crown","parent":"head"}]}}"#;
const KNIGHT_MODEL: &str = r#"{"format_version":"1.8.0","geometry.knight":{"bones":[{"name":"head","locators":{"hand":[0,0,0]}}]}}"#;

/// What uses `geometry.king`, and `models`.
fn analysis(models: &[(&str, &str)]) -> Analysis {
    let users = [
        (
            ENTITY,
            r#"{"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:king","geometry":{"default":"geometry.king"},"animations":{"wave":"animation.king.wave"},"render_controllers":["controller.render.king"],"scripts":{"pre_animation":["v.x = q.bone_origin('head').x;"]}}}}"#,
        ),
        (
            ANIMATION,
            r#"{"format_version":"1.8.0","animations":{"animation.king.wave":{"bones":{"head":{"rotation":[0,0,0]}},"particle_effects":{"0.0":{"effect":"minecraft:basic_flame_particle","locator":"hand"}}}}}"#,
        ),
        (
            RENDER,
            r#"{"format_version":"1.8.0","render_controllers":{"controller.render.king":{"geometry":"Geometry.default","part_visibility":[{"head":true}]}}}"#,
        ),
        (
            BLOCK,
            r#"{"format_version":"1.20.0","minecraft:block":{"description":{"identifier":"demo:king"},"components":{"minecraft:geometry":{"identifier":"geometry.king","bone_visibility":{"head":false}}}}}"#,
        ),
    ];
    let files: Vec<_> = users.iter().chain(models).copied().collect();
    let mut analysis = Analysis::try_new().unwrap();
    analysis
        .install_project(crate::tests::test_snapshot(ROOT, &files))
        .unwrap();
    analysis
}

/// The names in `path` that are reported as no bone or locator.
fn missing(analysis: &Analysis, path: &str) -> Vec<&'static str> {
    let job = analysis.prepare_project_diagnostics(&format!("{ROOT}/{path}"));
    let findings = run_diagnostics(job.unwrap()).findings.unwrap();
    let named = |name: &&str| {
        findings
            .iter()
            .any(|finding| finding.message.contains(name))
    };
    ["head", "hand"].into_iter().filter(named).collect()
}

#[test]
fn a_model_has_the_bones_and_locators_of_its_parent() {
    let analysis = analysis(&[(KING, KING_MODEL), (KNIGHT, KNIGHT_MODEL)]);
    for path in [ANIMATION, RENDER, BLOCK] {
        assert!(missing(&analysis, path).is_empty(), "{path}");
    }
}

#[test]
fn names_neither_the_model_nor_its_parent_has_are_reported() {
    let knight = r#"{"format_version":"1.8.0","geometry.knight":{"bones":[{"name":"body"}]}}"#;
    let analysis = analysis(&[(KING, KING_MODEL), (KNIGHT, knight)]);
    assert_eq!(missing(&analysis, ANIMATION), ["hand"]);
    assert_eq!(missing(&analysis, RENDER), ["head"]);
    assert_eq!(missing(&analysis, BLOCK), ["head"]);
}

#[test]
fn nothing_is_missing_from_a_model_with_an_unknown_parent() {
    // A locator that no file of the project has is reported for any model.
    let other = KNIGHT_MODEL.replace("geometry.knight", "geometry.other");
    let analysis = analysis(&[(KING, KING_MODEL), (KNIGHT, &other)]);
    for path in [ANIMATION, RENDER, BLOCK] {
        assert!(missing(&analysis, path).is_empty(), "{path}");
    }
}

#[test]
fn models_that_inherit_from_each_other_have_the_names_of_both() {
    let knight = KNIGHT_MODEL.replace("geometry.knight", "geometry.knight:geometry.king");
    let circle = analysis(&[(KING, KING_MODEL), (KNIGHT, &knight)]);
    let bare = knight.replace("head", "body").replace("hand", "foot");
    let bare = analysis(&[(KING, KING_MODEL), (KNIGHT, &bare)]);
    for path in [ANIMATION, RENDER, BLOCK] {
        assert!(missing(&circle, path).is_empty(), "{path}");
        assert_eq!(missing(&bare, path).len(), 1, "{path}");
    }
}

#[test]
fn another_parent_changes_what_a_model_has() {
    let squire = KNIGHT_MODEL
        .replace("geometry.knight", "geometry.squire")
        .replace("head", "body")
        .replace("hand", "foot");
    let mut analysis = analysis(&[
        (KING, KING_MODEL),
        (KNIGHT, KNIGHT_MODEL),
        ("RP/models/entity/squire.json", &squire),
    ]);
    assert!(missing(&analysis, ANIMATION).is_empty());
    let king = KING_MODEL.replace(":geometry.knight", ":geometry.squire");
    analysis.apply_workspace_file_change(KING, Some(&king), Some(1));
    assert_eq!(missing(&analysis, ANIMATION), ["hand"]);
    assert_eq!(missing(&analysis, RENDER), ["head"]);
}

#[test]
fn molang_and_renaming_reach_inherited_bones() {
    let mut analysis = analysis(&[(KING, KING_MODEL), (KNIGHT, KNIGHT_MODEL)]);
    // The bone's name, and each use: Molang, an animation, a render
    // controller, and the bone that sits on it.
    let everywhere =
        [ANIMATION, ENTITY, KING, KNIGHT, RENDER].map(|path| (format!("{ROOT}/{path}"), 1));
    for path in [ENTITY, ANIMATION, RENDER, KING] {
        let uri = format!("{ROOT}/{path}");
        let source = analysis.project_source(path).unwrap().to_string();
        let offset = source.find("head").unwrap() + 1;
        analysis.open_document(uri.clone(), "json".into(), 1, source, false);
        let document = analysis.document(&uri).unwrap();
        let edit = analysis.rename_document_symbol(document, offset, "skull", false);
        let changes = edit.and_then(|edit| edit.changes).into_iter().flatten();
        let mut changed: Vec<_> = changes
            .map(|(uri, edits)| (uri.as_str().to_owned(), edits.len()))
            .collect();
        changed.sort();
        assert_eq!(changed, everywhere, "{path}");
    }
}

/// The king's own `head` replaces the knight's. Under another name it would be
/// a second one, and a bone that gets a name of the other model replaces that
/// one. Only the models are in the project: a file that uses them refuses many
/// of these names already.
#[test]
fn a_bone_is_not_renamed_when_that_changes_what_a_model_inherits() {
    let redefines = KING_MODEL.replace(r#"[{"#, r#"[{"name":"head"},{"#);
    let apart = KING_MODEL.replace(r#","parent":"head""#, "");
    let mut wrong = Vec::new();
    for (king, path, name, new_name, renamed) in [
        (KING_MODEL, KNIGHT, "head", "skull", true),
        (KING_MODEL, KING, "crown", "skull", true),
        (KING_MODEL, KING, "crown", "head", false),
        (KING_MODEL, KNIGHT, "head", "crown", false),
        (&apart, KNIGHT, "head", "skull", true),
        (&apart, KNIGHT, "head", "crown", false),
        (&redefines, KNIGHT, "head", "skull", false),
        (&redefines, KING, "head", "skull", false),
        (&redefines, KING, "crown", "skull", true),
    ] {
        let models = [(KING, king), (KNIGHT, KNIGHT_MODEL)];
        let mut analysis = Analysis::try_new().unwrap();
        analysis
            .install_project(crate::tests::test_snapshot(ROOT, &models))
            .unwrap();
        let uri = format!("{ROOT}/{path}");
        let source = analysis.project_source(path).unwrap().to_string();
        let offset = source.find(name).unwrap() + 1;
        analysis.open_document(uri.clone(), "json".into(), 1, source, false);
        let document = analysis.document(&uri).unwrap();
        let edit = analysis.rename_document_symbol(document, offset, new_name, false);
        if edit.is_some() != renamed {
            wrong.push((king, path, name, new_name));
        }
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
}

/// `geometry.king` in one file with a model that inherits nothing, one that
/// inherits from elsewhere, or both.
fn files_with_neighbors() -> Vec<String> {
    let king = r#""geometry.king":{"bones":[{"name":"head"}]}"#;
    let heir = r#""geometry.heir:geometry.knight":{"bones":[{"name":"crown"}]}"#;
    let stray = r#""geometry.stray:geometry.nobody":{"bones":[{"name":"tail"}]}"#;
    let orders = [
        vec![king, heir],
        vec![heir, king],
        vec![king, stray],
        vec![stray, king],
        vec![heir, king, stray],
    ];
    orders
        .map(|models| format!(r#"{{"format_version":"1.8.0",{}}}"#, models.join(",")))
        .to_vec()
}

#[test]
fn a_model_inherits_nothing_from_the_parents_of_others_in_its_file() {
    for models in files_with_neighbors() {
        let mut analysis = analysis(&[(KING, &models), (KNIGHT, KNIGHT_MODEL)]);
        // `hand` is a locator of the knight, `geometry.nobody` is unknown.
        assert_eq!(missing(&analysis, ANIMATION), ["hand"], "{models}");
        assert!(missing(&analysis, RENDER).is_empty(), "{models}");

        // The knight has a `head` too, which stays as it is.
        let uri = format!("{ROOT}/{ENTITY}");
        let source = analysis.project_source(ENTITY).unwrap().to_string();
        let offset = source.find("head").unwrap() + 1;
        analysis.open_document(uri.clone(), "json".into(), 1, source, false);
        let document = analysis.document(&uri).unwrap();
        let edit = analysis.rename_document_symbol(document, offset, "skull", false);
        let changes = edit.and_then(|edit| edit.changes).into_iter().flatten();
        let mut changed: Vec<_> = changes.map(|(uri, _)| uri.as_str().to_owned()).collect();
        changed.sort();
        let used = [ANIMATION, ENTITY, KING, RENDER].map(|path| format!("{ROOT}/{path}"));
        assert_eq!(changed, used, "{models}");
    }
}

/// The file names the same models and the same parents before and after.
#[test]
fn a_model_can_take_the_parent_of_another_one_in_its_file() {
    let squire = KNIGHT_MODEL
        .replace("geometry.knight", "geometry.squire")
        .replace("head", "body")
        .replace("hand", "foot");
    let models = |king: &str| {
        format!(
            r#"{{"format_version":"1.8.0","geometry.king:geometry.{king}":{{}},"geometry.duke:geometry.knight":{{}},"geometry.heir:geometry.squire":{{}}}}"#
        )
    };
    let mut analysis = analysis(&[
        (KING, &models("knight")),
        (KNIGHT, KNIGHT_MODEL),
        ("RP/models/entity/squire.json", &squire),
    ]);
    for (revision, king, hand, head) in [
        (1, "knight", vec![], vec![]),
        (2, "squire", vec!["hand"], vec!["head"]),
        (3, "knight", vec![], vec![]),
    ] {
        analysis.apply_workspace_file_change(KING, Some(&models(king)), Some(revision));
        assert_eq!(missing(&analysis, ANIMATION), hand, "{king}");
        assert_eq!(missing(&analysis, RENDER), head, "{king}");
        assert_eq!(missing(&analysis, BLOCK), head, "{king}");
    }
}

#[test]
fn models_in_one_file_each_have_their_own_parent() {
    let squire = KNIGHT_MODEL
        .replace("geometry.knight", "geometry.squire")
        .replace("head", "body")
        .replace("hand", "foot");
    for (king, heir, expected) in [
        ("knight", "squire", vec![]),
        ("squire", "knight", vec!["hand"]),
    ] {
        let models = format!(
            r#"{{"format_version":"1.8.0","geometry.king:geometry.{king}":{{"bones":[]}},"geometry.heir:geometry.{heir}":{{"bones":[]}}}}"#
        );
        let analysis = analysis(&[
            (KING, &models),
            (KNIGHT, KNIGHT_MODEL),
            ("RP/models/entity/squire.json", &squire),
        ]);
        assert_eq!(missing(&analysis, ANIMATION), expected);
    }
}
