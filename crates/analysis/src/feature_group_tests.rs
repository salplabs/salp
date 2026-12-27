use crate::{Analysis, WorkspaceFileEntry, WorkspaceSnapshot};

const ENTITY: &str = r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:first"},"components":{"minecraft:health":{"value":20}}}}"#;

#[test]
fn all_feature_groups_use_retained_inputs_and_follow_incremental_add_edit_delete() {
    let mut analysis = Analysis::try_new().unwrap();
    assert!(analysis.pack_feature_groups().is_empty());
    analysis
        .install_project(WorkspaceSnapshot {
            root_uri: "file:///salp/features".into(),
            config_source:
                r#"{"name":"Features","targetVersion":"1.21.0","packs":{"behaviorPack":"BP"}}"#
                    .into(),
            files: vec![WorkspaceFileEntry {
                bytes: None,
                path: "BP/entities/first.json".into(),
                source: ENTITY.into(),
            }],
            revision: 0,
        })
        .unwrap();
    let input = analysis.project.as_ref().unwrap().input;
    let file = analysis
        .project
        .as_ref()
        .unwrap()
        .file("BP/entities/first.json")
        .unwrap();
    let groups = analysis.pack_feature_groups();
    let group = groups
        .iter()
        .find(|group| group.seed_identifier.as_deref() == Some("demo:first"))
        .unwrap();
    let mut single_group = analysis
        .pack_feature_group("BP/entities/first.json")
        .unwrap();
    let seed = single_group
        .members
        .iter_mut()
        .find(|member| member.path == "BP/entities/first.json" && member.role == "seed")
        .unwrap();
    // Only single-group queries include duplication ownership and connections.
    assert_eq!(seed.owned.take(), Some(true));
    assert_eq!(single_group.connections.take(), Some(vec![]));
    assert_eq!(*group, single_group);

    assert!(analysis.apply_workspace_file_change(
        "BP/entities/first.json",
        Some(&ENTITY.replace("demo:first", "demo:renamed")),
        None
    ));
    assert_eq!(analysis.project.as_ref().unwrap().input, input);
    assert_eq!(
        analysis
            .project
            .as_ref()
            .unwrap()
            .file("BP/entities/first.json")
            .unwrap(),
        file
    );
    assert!(analysis
        .pack_feature_groups()
        .iter()
        .any(|group| group.seed_identifier.as_deref() == Some("demo:renamed")));
    assert!(!analysis
        .pack_feature_groups()
        .iter()
        .any(|group| group.seed_identifier.as_deref() == Some("demo:first")));

    assert!(analysis.apply_workspace_file_change(
        "BP/entities/second.json",
        Some(&ENTITY.replace("demo:first", "demo:second")),
        None
    ));
    assert!(analysis
        .pack_feature_groups()
        .iter()
        .any(|group| group.seed_identifier.as_deref() == Some("demo:second")));
    assert!(analysis.apply_workspace_file_change("BP/entities/second.json", None, None));
    assert!(!analysis
        .pack_feature_groups()
        .iter()
        .any(|group| group.seed_identifier.as_deref() == Some("demo:second")));
    assert_eq!(analysis.project.as_ref().unwrap().input, input);
}

/// Little-endian NBT of a `.mcstructure` whose one jigsaw block targets `pool`.
fn jigsaw_template(pool: &str) -> std::sync::Arc<[u8]> {
    fn name(out: &mut Vec<u8>, tag: u8, name: &str) {
        out.push(tag);
        out.extend((name.len() as u16).to_le_bytes());
        out.extend(name.as_bytes());
    }
    let mut out = Vec::new();
    name(&mut out, 10, "");
    for key in [
        "structure",
        "palette",
        "default",
        "block_position_data",
        "0",
        "block_entity_data",
    ] {
        name(&mut out, 10, key);
    }
    name(&mut out, 8, "target_pool");
    out.extend((pool.len() as u16).to_le_bytes());
    out.extend(pool.as_bytes());
    // Close the seven compounds.
    out.extend([0u8; 7]);
    out.into()
}

#[test]
fn jigsaw_features_follow_structure_bytes_through_install_and_changes() {
    let pool = |identifier: &str, location: &str| {
        format!(
            r#"{{"format_version":"1.21.20","minecraft:template_pool":{{"description":{{"identifier":"{identifier}"}},"elements":[{{"element":{{"element_type":"minecraft:single_pool_element","location":"{location}"}},"weight":1}}]}}}}"#
        )
    };
    let text = |path: &str, source: String| WorkspaceFileEntry {
        bytes: None,
        path: path.into(),
        source: source.into(),
    };
    let house = "BP/structures/demo/house.mcstructure";
    let snapshot = |bytes: Option<std::sync::Arc<[u8]>>| {
        WorkspaceSnapshot {
        root_uri: "file:///salp/jigsaw".into(),
        config_source: r#"{"name":"Jigsaw","targetVersion":"1.21.20","packs":{"behaviorPack":"BP"}}"#
            .into(),
        files: vec![
            text(
                "BP/worldgen/structures/town.json",
                r#"{"format_version":"1.21.20","minecraft:jigsaw":{"description":{"identifier":"demo:town"},"start_pool":"demo:start"}}"#.into(),
            ),
            text("BP/worldgen/template_pools/start.json", pool("demo:start", "demo:house")),
            text("BP/worldgen/template_pools/street.json", pool("demo:street", "demo:road")),
            WorkspaceFileEntry {
                bytes,
                path: house.into(),
                source: "".into(),
            },
        ],
        revision: 0,
    }
    };
    let reaches_street = |analysis: &Analysis| {
        let groups = analysis.pack_feature_groups();
        let group = groups
            .iter()
            .find(|group| group.seed_identifier.as_deref() == Some("demo:town"))
            .unwrap();
        group
            .members
            .iter()
            .any(|member| member.path == "BP/worldgen/template_pools/street.json")
    };

    let mut analysis = Analysis::try_new().unwrap();
    analysis
        .install_project(snapshot(Some(jigsaw_template("demo:street"))))
        .unwrap();
    assert!(reaches_street(&analysis));

    // A host change retargets the connector.
    assert!(analysis.apply_workspace_binary_change(
        house,
        Some(jigsaw_template("minecraft:empty")),
        None
    ));
    assert!(!reaches_street(&analysis));
    assert!(analysis.apply_workspace_binary_change(
        house,
        Some(jigsaw_template("demo:street")),
        None
    ));
    assert!(reaches_street(&analysis));

    // A reinstall without bytes for the path drops them.
    analysis.install_project(snapshot(None)).unwrap();
    assert!(!reaches_street(&analysis));
    analysis
        .install_project(snapshot(Some(jigsaw_template("demo:street"))))
        .unwrap();
    assert!(reaches_street(&analysis));

    // Deleting the structure removes its pools from the feature.
    assert!(analysis.apply_workspace_binary_change(house, None, None));
    assert!(!reaches_street(&analysis));
}
