//! `std/schema/unshared-name`: names in an animation or controller that some
//! of the entities using it have and others don't.

use crate::owner_completion_tests::{controller as state, geometry, SHARED};
use crate::{run_diagnostics, Analysis, WorkspaceSnapshot};
use std::sync::{atomic::AtomicBool, Arc};

const ROOT: &str = "file:///shared";

/// The findings about names in the last of `files`, as rule, the text each
/// marks and its message.
fn findings(files: &[(&str, &str)]) -> Vec<(String, String, String)> {
    let mut analysis = Analysis::try_new().unwrap();
    analysis
        .install_project(WorkspaceSnapshot {
            root_uri: ROOT.into(),
            config_source: r#"{"name":"test","packs":{"behaviorPack":"BP","resourcePack":"RP"},"salp":{"check":{"definedElsewhere":{"entityEvents":["other:hit"]}}}}"#
                .into(),
            files: crate::tests::test_files(files),
            revision: 0,
        })
        .unwrap();
    let (path, source) = files.last().unwrap();
    let cancelled = Arc::new(AtomicBool::new(false));
    let job = analysis.prepare_project_diagnostics(&format!("{ROOT}/{path}"), cancelled);
    run_diagnostics(job.unwrap())
        .findings
        .unwrap()
        .into_iter()
        .map(|finding| {
            (
                finding.rule.into_owned(),
                source[finding.range.clone()].to_owned(),
                finding.message,
            )
        })
        .collect()
}

/// The names reported as unshared, and nothing else, with the message.
fn unshared(files: &[(&str, &str)]) -> Vec<(String, String)> {
    findings(files)
        .into_iter()
        .map(|(rule, text, message)| {
            assert_eq!(rule, "std/schema/unshared-name", "{message}");
            (text, message)
        })
        .collect()
}

fn entity(name: &str, members: &str) -> (String, String) {
    (
        format!("BP/entities/{name}.json"),
        format!(
            r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"demo:{name}","animations":{{"control":"{SHARED}"}}}},{members}}}}}"#
        ),
    )
}

/// A client entity or attachable that runs the controller.
fn visual(root: &str, name: &str, members: &str) -> (String, String) {
    let directory = if root == "attachable" {
        "attachables"
    } else {
        "entity"
    };
    (
        format!("RP/{directory}/{name}.json"),
        format!(
            r#"{{"format_version":"1.10.0","minecraft:{root}":{{"description":{{"identifier":"demo:{name}",{members}}}}}}}"#
        ),
    )
}

fn with<'a>(users: &'a [(String, String)], file: (&'a str, &'a str)) -> Vec<(&'a str, &'a str)> {
    let users = users
        .iter()
        .map(|(path, source)| (path.as_str(), source.as_str()));
    users.chain([file]).collect()
}

#[test]
fn events_some_users_lack_are_warnings_that_name_them() {
    let hit = r#""events":{"demo:hit":{}}"#;
    let none = r#""events":{}"#;
    let source = state(r#""on_entry":["@s demo:hit"]"#);
    let controller = ("BP/animation_controllers/shared.json", source.as_str());
    let report = |users: &[(String, String)]| unshared(&with(users, controller));
    let event = r#""@s demo:hit""#.to_owned();

    assert_eq!(report(&[entity("goblin", hit), entity("ogre", hit)]), []);
    assert_eq!(
        report(&[entity("goblin", hit), entity("ogre", none)]),
        [(
            event.clone(),
            format!("`@s demo:hit` is missing from `demo:ogre`, which also uses `{SHARED}`.")
        )]
    );
    let many = [
        entity("goblin", hit),
        entity("a", none),
        entity("b", none),
        entity("c", none),
        entity("d", none),
        entity("e", none),
    ];
    assert_eq!(
        report(&many),
        [(
            event,
            format!(
                "`@s demo:hit` is missing from `demo:a`, `demo:b`, `demo:c` and 2 others, which also use `{SHARED}`."
            )
        )]
    );

    // Missing everywhere is the error, and only that.
    let found = findings(&with(
        &[entity("goblin", none), entity("ogre", none)],
        controller,
    ));
    assert_eq!(found.len(), 1, "{found:?}");
    assert_eq!(found[0].0, "std/schema/unknown-reference");

    // Not while a build may add the event, nor for one config.json declares.
    let templated = entity("ogre", r#""$import":"base.json""#);
    assert_eq!(report(&[entity("goblin", hit), templated]), []);
    let declared = state(r#""on_entry":["@s other:hit"]"#);
    assert_eq!(
        unshared(&with(
            &[
                entity("goblin", r#""events":{"other:hit":{}}"#),
                entity("ogre", none)
            ],
            (controller.0, &declared)
        )),
        []
    );
}

#[test]
fn short_names_are_looked_up_in_client_entities_and_attachables_alike() {
    let user = |root: &str, name: &str, short: &str| {
        visual(
            root,
            name,
            &format!(r#""animations":{{"{short}":"animation.move","control":"{SHARED}"}}"#),
        )
    };
    let report = |users: &[(String, String)], animations: &str| {
        let source = state(&format!(r#""animations":[{animations}]"#));
        let file = ("RP/animation_controllers/shared.json", source.as_str());
        unshared(&with(users, file))
            .into_iter()
            .map(|(text, message)| {
                let users = message.split_once("missing from ").unwrap().1;
                (text, users.split_once(", which").unwrap().0.to_owned())
            })
            .collect::<Vec<_>>()
    };
    let found = |text: &str, users: &str| [(text.to_owned(), users.to_owned())];
    let (goblin, sword) = (
        user("client_entity", "goblin", "move"),
        user("attachable", "sword", "move"),
    );
    assert_eq!(report(&[goblin.clone(), sword.clone()], r#""move""#), []);
    let still = user("client_entity", "ogre", "stay");
    let bow = user("attachable", "bow", "stay");
    for users in [
        vec![goblin.clone(), bow.clone()],
        vec![sword.clone(), bow.clone()],
    ] {
        assert_eq!(
            report(&users, r#""move""#),
            found(r#""move""#, "`demo:bow`")
        );
    }
    let all = [goblin, sword, still, bow];
    assert_eq!(
        report(&all, r#""move""#),
        found(r#""move""#, "`demo:bow` and `demo:ogre`")
    );
    // A condition's name is marked itself.
    assert_eq!(
        report(&all, r#"{"move":"query.is_moving"}"#),
        found(r#""move""#, "`demo:bow` and `demo:ogre`")
    );
    // Another file of the goblin, for older versions of the game, has fewer.
    let (_, old) = user("client_entity", "goblin", "stay");
    let old = ("RP/entity/goblin.v1.0.json".to_owned(), old);
    assert_eq!(report(&[all[0].clone(), old], r#""move""#), []);
    // A thrown entity and the attachable of its item share an identifier.
    let thrown = [
        user("client_entity", "spear", "move"),
        user("attachable", "spear", "move"),
    ];
    assert_eq!(report(&thrown, r#""move""#), []);
    // An animation's own name needs no short one.
    assert_eq!(report(&all, r#""animation.move""#), []);
}

#[test]
fn a_locator_may_be_the_entitys_or_its_geometrys() {
    let user = |name: &str, locators: &str| {
        visual(
            "client_entity",
            name,
            &format!(
                r#""animations":{{"control":"{SHARED}"}},"geometry":{{"default":"geometry.{name}"}}{locators}"#
            ),
        )
    };
    let model = |name: &str, locator: &str| {
        (
            format!("RP/models/entity/{name}.geo.json"),
            geometry(name, locator),
        )
    };
    let source = state(r#""particle_effects":[{"effect":"","locator":"hand"}]"#);
    let file = ("RP/animation_controllers/shared.json", source.as_str());
    let users = |ogre: &str| {
        [
            user("goblin", ""),
            model("goblin", "hand"),
            user("ogre", ogre),
            model("ogre", "foot"),
        ]
    };
    let own = r#","locators":{"hand":{"body":[0,0,0]}}"#;
    let locators = |ogre: &str| {
        findings(&with(&users(ogre), file))
            .into_iter()
            .filter(|(_, text, _)| text == r#""hand""#)
            .map(|(rule, _, message)| (rule, message))
            .collect::<Vec<_>>()
    };
    assert_eq!(locators(own), []);
    assert_eq!(
        locators(""),
        [(
            "std/schema/unshared-name".to_owned(),
            format!("`hand` is missing from `demo:ogre`, which also uses `{SHARED}`.")
        )]
    );
}
