//! Schema-driven embedded contexts and completions through the public analysis API.
use crate::{Analysis, DocumentContentChange, WorkspaceFileEntry, WorkspaceSnapshot};
use serde_json::json;

const ROOT: &str = "file:///molang-context";

fn analysis(files: Vec<(&str, String)>) -> Analysis {
    let mut analysis = Analysis::try_new().unwrap();
    analysis
        .install_project(WorkspaceSnapshot {
            root_uri: ROOT.into(),
            config_source: r#"{"name":"Molang","packs":{"behaviorPack":"BP","resourcePack":"RP"}}"#
                .into(),
            files: files
                .into_iter()
                .map(|(path, source)| WorkspaceFileEntry {
                    bytes: None,
                    path: path.into(),
                    source: source.into(),
                })
                .collect(),
            revision: 0,
        })
        .unwrap();
    analysis
}

fn complete(
    analysis: &Analysis,
    uri: &str,
    source: &str,
    marker: &str,
) -> Vec<lsp_types::CompletionItem> {
    let offset = source.find(marker).unwrap() + marker.len();
    analysis
        .completion_items_at(
            uri,
            salp_text::LineIndex::new(source).position(source, offset),
            None,
            false,
        )
        .unwrap()
        .0
}

fn item(expression: &str) -> String {
    json!({"format_version":"1.21.130","minecraft:item":{"description":{"identifier":"demo:pickaxe"},"components":{"minecraft:digger":{"destroy_speeds":[{"block":{"tags":expression},"speed":6}]}}}}).to_string()
}

#[test]
fn molang_context_digger_uses_only_tag_queries_and_block_tags_in_item_files() {
    let block = json!({"format_version":"1.21.130","minecraft:block":{"description":{"identifier":"demo:block"},"components":{"tag:demo:block_tag":{}}}}).to_string();
    let tagged_item = json!({"format_version":"1.21.130","minecraft:item":{"description":{"identifier":"demo:item"},"components":{"minecraft:tags":{"tags":["demo:item_tag"]}}}}).to_string();
    let source = item("q.");
    let uri = format!("{ROOT}/BP/items/pickaxe.json");
    let mut analysis = analysis(vec![
        ("BP/blocks/block.json", block),
        ("BP/items/tagged.json", tagged_item),
        ("BP/items/pickaxe.json", source.clone()),
    ]);
    analysis.open_document(uri.clone(), "json".into(), 1, source.clone(), false);
    let items = complete(&analysis, &uri, &source, "q.");
    let queries = items
        .iter()
        .filter(|item| item.label.starts_with("query."))
        .map(|item| item.label.as_str())
        .collect::<Vec<_>>();
    assert_eq!(queries.len(), 2, "{queries:?}");
    assert!(queries.contains(&"query.any_tag"));
    assert!(queries.contains(&"query.all_tags"));
    let source = item("q.any_tag('first', 'demo:");
    let change = analysis
        .prepare_document_change(
            &uri,
            2,
            vec![DocumentContentChange {
                range: None,
                text: source.clone(),
            }],
        )
        .unwrap();
    assert!(analysis.apply_document_change(change, false));
    let items = complete(&analysis, &uri, &source, "'demo:");
    assert!(
        items.iter().any(|item| item.label == "demo:block_tag"),
        "{items:?}"
    );
    assert!(
        !items.iter().any(|item| item.label == "demo:item_tag"),
        "{items:?}"
    );
}

#[test]
fn molang_context_block_states_follow_unsaved_document_and_do_not_leak() {
    let source = json!({"format_version":"1.21.130","minecraft:block":{"description":{"identifier":"demo:local","states":{"demo:local_state":[0,1]}},"permutations":[{"condition":"q.block_state('demo:","components":{}}]}}).to_string();
    let other = source.replace("demo:local", "demo:other");
    let uri = format!("{ROOT}/BP/blocks/local.json");
    let mut analysis = analysis(vec![
        ("BP/blocks/local.json", source.clone()),
        ("BP/blocks/other.json", other),
    ]);
    analysis.open_document(uri.clone(), "json".into(), 1, source.clone(), false);
    let items = complete(&analysis, &uri, &source, "q.block_state('demo:");
    assert!(
        items.iter().any(|item| item.label == "demo:local_state"),
        "{items:?}"
    );
    assert!(!items.iter().any(|item| item.label == "demo:other_state"));
    let updated = source.replace("demo:local_state", "demo:edited_state");
    let change = analysis
        .prepare_document_change(
            &uri,
            2,
            vec![DocumentContentChange {
                range: None,
                text: updated.clone(),
            }],
        )
        .unwrap();
    assert!(analysis.apply_document_change(change, false));
    let items = complete(&analysis, &uri, &updated, "q.block_state('demo:");
    assert!(
        items.iter().any(|item| item.label == "demo:edited_state"),
        "{items:?}"
    );
    assert!(!items.iter().any(|item| item.label == "demo:local_state"));
}

#[test]
fn molang_context_worldgen_and_controller_queries_follow_file_environment() {
    for (path, source, marker, expected, excluded) in [
        ("BP/feature_rules/example.json", json!({"format_version":"1.13.0","minecraft:feature_rules":{"description":{"identifier":"demo:rule","places_feature":"demo:feature"},"conditions":{},"distribution":{"iterations":"q.","x":0,"y":0,"z":0}}}).to_string(), "q.", "query.heightmap", "query.is_alive"),
        ("RP/animation_controllers/example.json", json!({"format_version":"1.10.0","animation_controllers":{"controller.animation.demo":{"states":{"default":{"transitions":[{"next":"q."}]}}}}}).to_string(), "q.", "query.state_time", "query.server_memory_tier"),
        ("BP/blocks/example.json", json!({"format_version":"1.21.130","minecraft:block":{"description":{"identifier":"demo:block"},"permutations":[{"condition":"q.","components":{}}]}}).to_string(), "q.", "query.block_state", "query.is_alive"),
    ] {
        let uri = format!("{ROOT}/{path}");
        let mut analysis = analysis(vec![(path, source.clone())]);
        analysis.open_document(uri.clone(), "json".into(), 1, source.clone(), false);
        let items = complete(&analysis, &uri, &source, marker);
        assert!(items.iter().any(|item| item.label == expected), "{path}: {items:?}");
        assert!(!items.iter().any(|item| item.label == excluded), "{path}: {excluded}");
    }
}

#[test]
fn molang_context_profiles_cover_catalog_argument_roles_and_resolve_sources() {
    let catalog = salp_bedrock_catalog::BedrockCatalog::bundled().unwrap();
    let mut contexts = std::collections::BTreeSet::new();
    for definition in [
        "entity",
        "clientEntity",
        "item",
        "block",
        "animation",
        "clientAnimation",
        "animationController",
        "clientAnimationController",
        "particle",
        "feature",
        "featureRule",
        "biome",
    ] {
        let languages = catalog.embedded_languages(definition).unwrap();
        assert!(!languages.is_empty(), "{definition}");
        contexts.extend(languages.rules().into_iter().filter_map(|rule| match rule {
            salp_bedrock_catalog::EmbeddedRule::Molang { context, .. } => Some(context.clone()),
            salp_bedrock_catalog::EmbeddedRule::Mcfunction { .. } => None,
        }));
    }
    for context in contexts {
        for name in context
            .queries
            .allow
            .iter()
            .flatten()
            .chain(&context.queries.deny)
        {
            assert!(
                name == "*" || salp_molang::definitions::is_known_query(name,),
                "{name}"
            );
        }
        for reference in context.arguments.values() {
            catalog
                .resolve_schema(reference, None)
                .unwrap()
                .string_values()
                .unwrap();
        }
        for signature in salp_molang::definitions::signatures() {
            if !signature.name.starts_with("query.")
                || !salp_molang::definitions::query_allowed(signature.name, &context)
            {
                continue;
            }
            for parameter in &signature.parameters {
                if let Some(role) = parameter.source.filter(|role| *role != "literal") {
                    assert!(
                        context.arguments.contains_key(role),
                        "{}: missing {role}",
                        signature.name
                    );
                }
            }
        }
    }
}

#[test]
fn molang_context_closed_and_open_document_findings_use_the_same_policy() {
    let source = item("q.is_alive + q.any_tag('demo:tag')");
    let catalog = salp_bedrock_catalog::BedrockCatalog::bundled().unwrap();
    let service = salp_molang::MolangLanguageService::default();
    let mut closed = Vec::new();
    crate::diagnostics::append_embedded_molang_findings(
        &mut closed,
        &catalog,
        &service,
        "item",
        &source,
        &salp_json::JsonDocument::parse(source.as_str()),
        None,
    );
    let finding = closed
        .iter()
        .find(|finding| finding.code.as_deref() == Some("salp::molang::embedded::query_context"))
        .unwrap();
    assert_eq!(&source[finding.range.clone()], "q.is_alive");
    let uri = format!("{ROOT}/BP/items/pickaxe.json");
    let mut analysis = analysis(vec![("BP/items/pickaxe.json", source.clone())]);
    analysis.open_document(uri.clone(), "json".into(), 1, source.clone(), false);
    let snapshot = analysis.document(&uri).unwrap().effective_snapshot();
    let mut open = Vec::new();
    crate::diagnostics::append_embedded_molang_findings(
        &mut open,
        &catalog,
        &service,
        "item",
        &source,
        snapshot.json_document().unwrap(),
        Some(snapshot.embedded_molang()),
    );
    assert_eq!(open, closed);
}

#[test]
fn molang_context_empty_argument_results_do_not_fall_back_to_json_completions() {
    let source = item("q.any_tag('certainly_absent_prefix:");
    let uri = format!("{ROOT}/BP/items/pickaxe.json");
    let mut analysis = analysis(vec![("BP/items/pickaxe.json", source.clone())]);
    analysis.open_document(uri.clone(), "json".into(), 1, source.clone(), false);
    assert!(complete(&analysis, &uri, &source, "'certainly_absent_prefix:").is_empty());
}

fn entity_with_properties(id: &str, expression: &str) -> String {
    json!({"format_version":"1.21.130","minecraft:entity":{"description":{"identifier":id,"properties":{
        "demo:mode":{"type":"enum","values":["idle","moving"],"default":"idle","client_sync":true},
        "demo:private":{"type":"bool","default":false}
    },"scripts":{"animate":[{"test":expression}]},"animations":{"test":"animation.demo"}},"component_groups":{"demo:saved":{}}}}).to_string()
}

fn client(expression: &str) -> String {
    json!({"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:actor","animations":{"test":"animation.demo"},"geometry":{"default":"geometry.demo"},"scripts":{"pre_animation":[expression]}}}}).to_string()
}

#[test]
fn molang_context_script_arrays_are_one_script_with_independent_fields() {
    let source = json!({"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:actor","scripts":{"initialize":["v.x = 0;"],"pre_animation":["v.ready ? {","v.x = q.is_alive;","};"]}}}}).to_string();
    let uri = format!("{ROOT}/RP/entity/demo.json");
    let mut analysis = analysis(vec![("RP/entity/demo.json", source.clone())]);
    analysis.open_document(uri.clone(), "json".into(), 1, source.clone(), false);
    let snapshot = analysis.document(&uri).unwrap().effective_snapshot();
    let entries = snapshot.embedded_molang();
    let json = snapshot.json_document().unwrap();
    assert_eq!(entries.len(), 2, "{entries:?}");
    let script = entries
        .iter()
        .find(|entry| {
            entry
                .embedded
                .pointer(json)
                .unwrap()
                .contains("pre_animation")
        })
        .unwrap();
    assert_eq!(script.embedded.source_parts.len(), 3);
    assert!(
        !script.parsed.has_errors(),
        "{:?}",
        script.parsed.expression.issues()
    );
    assert!(analysis
        .project_services
        .molang
        .embedded_findings_parsed(script)
        .is_empty());
}

#[test]
fn molang_context_property_defaults_have_a_precise_phase() {
    let source = entity_with_properties("demo:actor", "q.is_");
    let source = source.replace(
        "\"default\":false",
        "\"default\":\"q.had_component_group('demo:saved')\"",
    );
    let uri = format!("{ROOT}/BP/entities/demo.json");
    let mut analysis = analysis(vec![("BP/entities/demo.json", source.clone())]);
    analysis.open_document(uri.clone(), "json".into(), 1, source.clone(), false);
    let snapshot = analysis.document(&uri).unwrap().effective_snapshot();
    let entries = snapshot.embedded_molang();
    let json = snapshot.json_document().unwrap();
    let default = entries
        .iter()
        .find(|entry| entry.embedded.pointer(json).unwrap().ends_with("/default"))
        .expect("property default script");
    let diagnostics = analysis
        .project_services
        .molang
        .embedded_findings_parsed(default);
    assert!(!diagnostics.iter().any(|finding| finding.code.as_deref() == Some("salp::molang::embedded::query_context")), "{diagnostics:?}");
    let items = complete(&analysis, &uri, &source, "q.is_");
    assert!(items.iter().any(|item| item.label == "query.is_alive"));
    assert!(!items
        .iter()
        .any(|item| item.label == "query.had_component_group"));
}

#[test]
fn molang_context_client_properties_are_synchronized_and_shared_assets_are_scoped() {
    let source = client("q.property('demo:");
    let animation = json!({"format_version":"1.8.0","animations":{"animation.demo":{"loop":true,"bones":{"root":{"rotation":["q.property('demo:",0,0]}}}}}).to_string();
    let actor = entity_with_properties("demo:actor", "q.is_alive");
    let unrelated = entity_with_properties("demo:other", "q.is_alive")
        .replace("demo:mode", "demo:unrelated")
        .replace("animation.demo", "animation.other");
    let mut analysis = analysis(vec![
        ("BP/entities/demo.json", actor),
        ("BP/entities/other.json", unrelated),
        ("RP/entity/demo.json", source.clone()),
        ("RP/animations/demo.json", animation.clone()),
    ]);
    for (path, source) in [
        ("RP/entity/demo.json", source),
        ("RP/animations/demo.json", animation),
    ] {
        let uri = format!("{ROOT}/{path}");
        analysis.open_document(uri.clone(), "json".into(), 1, source.clone(), false);
        let items = complete(&analysis, &uri, &source, "q.property('demo:");
        let labels = items
            .iter()
            .map(|item| item.label.as_str())
            .collect::<Vec<_>>();
        assert!(labels.contains(&"demo:mode"), "{path}: {labels:?}");
        assert!(!labels.contains(&"demo:private"), "{labels:?}");
        assert!(!labels.contains(&"demo:unrelated"), "{labels:?}");
    }
}

#[test]
fn molang_context_dependent_values_preserve_string_and_scalar_types() {
    let manifest = json!({"format_version":2,"header":{"name":"demo","description":"demo","uuid":"01234567-0123-4123-8123-012345678901","version":[1,0,0],"min_engine_version":[1,21,130]},"modules":[],"settings":[{"type":"dropdown","name":"quality","options":[{"name":"high"},{"name":"low"}]},{"type":"dropdown","name":"style","options":[{"name":"other"}]}]}).to_string();
    for (expression, marker, expected, excluded, insert) in [
        (
            "q.is_pack_setting_selected('quality', '",
            "'quality', '",
            "high",
            "other",
            "high'",
        ),
        (
            "q.property('demo:mode') == '",
            "== '",
            "idle",
            "demo:mode",
            "idle'",
        ),
    ] {
        let source = client(expression);
        let uri = format!("{ROOT}/RP/entity/demo.json");
        let mut analysis = analysis(vec![
            ("RP/manifest.json", manifest.clone()),
            (
                "BP/entities/demo.json",
                entity_with_properties("demo:actor", "q.is_alive"),
            ),
            ("RP/entity/demo.json", source.clone()),
        ]);
        analysis.open_document(uri.clone(), "json".into(), 1, source.clone(), false);
        let items = complete(&analysis, &uri, &source, marker);
        assert!(
            items.iter().any(|item| item.label == expected),
            "{expression}: {items:?}"
        );
        assert!(!items.iter().any(|item| item.label == excluded));
        let item = items.iter().find(|item| item.label == expected).unwrap();
        assert!(
            matches!(&item.text_edit, Some(lsp_types::CompletionTextEdit::Edit(edit)) if edit.new_text == insert)
        );
    }
    let source = json!({"format_version":"1.21.130","minecraft:block":{"description":{"identifier":"demo:block","states":{"demo:count":[0,1,2]}},"permutations":[{"condition":"q.block_state('demo:count') == ","components":{}}]}}).to_string();
    let uri = format!("{ROOT}/BP/blocks/demo.json");
    let mut analysis = analysis(vec![("BP/blocks/demo.json", source.clone())]);
    analysis.open_document(uri.clone(), "json".into(), 1, source.clone(), false);
    let items = complete(&analysis, &uri, &source, "== ");
    assert_eq!(items.len(), 3, "{items:?}");
    assert!(
        matches!(&items[0].text_edit, Some(lsp_types::CompletionTextEdit::Edit(edit)) if !edit.new_text.contains('\''))
    );
}

#[test]
fn molang_context_argument_navigation_and_rename_keep_subject_identity() {
    let source = client("q.property('demo:mode')");
    let actor = entity_with_properties("demo:actor", "q.property('demo:mode')");
    let other = entity_with_properties("demo:other", "q.property('demo:mode')")
        .replace("animation.demo", "animation.other");
    let uri = format!("{ROOT}/RP/entity/demo.json");
    let mut analysis = analysis(vec![
        ("BP/entities/demo.json", actor),
        ("BP/entities/other.json", other),
        ("RP/entity/demo.json", source.clone()),
    ]);
    analysis.open_document(uri.clone(), "json".into(), 1, source.clone(), false);
    let document = analysis.document(&uri).unwrap();
    let offset = source.find("demo:mode").unwrap() + 3;
    let Some(crate::features::Symbol::MolangArgument { symbol, .. }) =
        analysis.symbol_at(document, offset)
    else {
        panic!("argument symbol missing");
    };
    assert!(analysis.molang_argument_hover(document, offset).is_some());
    let definitions = analysis.molang_argument_definitions(&symbol);
    assert_eq!(definitions.len(), 1, "{definitions:?}");
    assert!(definitions[0]
        .uri
        .as_str()
        .ends_with("BP/entities/demo.json"));
    let references = analysis.molang_argument_references(&uri, &symbol, true);
    assert_eq!(references.len(), 3, "{references:?}");
    assert!(!references
        .iter()
        .any(|location| location.uri.as_str().ends_with("other.json")));
    let edit = analysis
        .rename_document_symbol(document, offset, "demo:newMode", false)
        .unwrap();
    assert_eq!(
        edit.changes.unwrap().values().map(Vec::len).sum::<usize>(),
        3
    );
    assert!(analysis
        .rename_document_symbol(document, offset, "demo:private", false)
        .is_none());
    let declaration_uri = format!("{ROOT}/BP/entities/demo.json");
    let source = analysis.project_source("BP/entities/demo.json").unwrap();
    analysis.open_document(
        declaration_uri.clone(),
        "json".into(),
        1,
        source.to_string(),
        false,
    );
    let document = analysis.document(&declaration_uri).unwrap();
    let offset = source.find("\"demo:mode\":").unwrap() + 3;
    let edit = analysis
        .rename_document_symbol(document, offset, "demo:renamed", false)
        .unwrap();
    assert_eq!(
        edit.changes.unwrap().values().map(Vec::len).sum::<usize>(),
        3
    );
}

#[test]
fn molang_context_arrow_does_not_inherit_the_local_entity_properties() {
    for expression in [
        "q.owner -> q.property('demo:",
        "q.owner -> (q.property('demo:",
        "q.owner -> {v.x = 1; q.property('demo:",
    ] {
        let source = client(expression);
        let uri = format!("{ROOT}/RP/entity/demo.json");
        let mut analysis = analysis(vec![
            (
                "BP/entities/demo.json",
                entity_with_properties("demo:actor", "q.is_alive"),
            ),
            ("RP/entity/demo.json", source.clone()),
        ]);
        analysis.open_document(uri.clone(), "json".into(), 1, source.clone(), false);
        let items = complete(&analysis, &uri, &source, "q.property('demo:");
        assert!(items.is_empty(), "{expression}: {items:?}");
    }
}

#[test]
fn molang_context_geometry_arguments_use_only_the_owners_geometry() {
    let geometry = json!({"format_version":"1.12.0","minecraft:geometry":[
        {"description":{"identifier":"geometry.demo"},"bones":[{"name":"root","locators":{"hand":[0,0,0]}}]},
        {"description":{"identifier":"geometry.other"},"bones":[{"name":"unrelated","locators":{"other":[0,0,0]}},{"name":"root"}]}
    ]}).to_string();
    for (expression, marker, expected, excluded) in [
        ("q.bone_origin('", "q.bone_origin('", "root", "unrelated"),
        (
            "q.get_locator_offset('",
            "q.get_locator_offset('",
            "hand",
            "other",
        ),
    ] {
        let source = client(expression);
        let uri = format!("{ROOT}/RP/entity/demo.json");
        let mut analysis = analysis(vec![
            ("RP/entity/demo.json", source.clone()),
            ("RP/models/entity/demo.geo.json", geometry.clone()),
        ]);
        analysis.open_document(uri.clone(), "json".into(), 1, source.clone(), false);
        let items = complete(&analysis, &uri, &source, marker);
        assert!(items.iter().any(|item| item.label == expected), "{items:?}");
        assert!(!items.iter().any(|item| item.label == excluded));
    }
    let source = client("q.bone_origin('root') + q.get_locator_offset('hand', 0)");
    let uri = format!("{ROOT}/RP/entity/demo.json");
    let mut analysis = analysis(vec![
        ("RP/entity/demo.json", source.clone()),
        ("RP/models/entity/demo.geo.json", geometry),
    ]);
    analysis.open_document(uri.clone(), "json".into(), 1, source.clone(), false);
    let document = analysis.document(&uri).unwrap();
    for name in ["root", "hand"] {
        let offset = source.find(name).unwrap() + 1;
        let Some(crate::features::Symbol::MolangArgument { symbol, .. }) =
            analysis.symbol_at(document, offset)
        else {
            panic!("{name}");
        };
        let definitions = analysis.molang_argument_definitions(&symbol);
        assert_eq!(definitions.len(), 1);
        assert!(definitions[0].uri.as_str().ends_with("demo.geo.json"));
        let source = analysis
            .project_source("RP/models/entity/demo.geo.json")
            .unwrap();
        let range = &definitions[0].range;
        assert_eq!(
            &source[range.start.character as usize..range.end.character as usize],
            name
        );
        let edit = analysis
            .rename_document_symbol(document, offset, "renamed", false)
            .unwrap();
        assert_eq!(
            edit.changes.unwrap().values().map(Vec::len).sum::<usize>(),
            2
        );
    }
}

#[test]
fn molang_context_shared_reference_ambiguity_blocks_rename_from_either_side() {
    let animation = json!({"format_version":"1.8.0","animations":{"animation.demo":{"bones":{"root":{"rotation":["q.property('demo:mode')",0,0]}}}}}).to_string();
    let actor = entity_with_properties("demo:actor", "q.is_alive");
    let other = entity_with_properties("demo:other", "q.is_alive");
    let uri = format!("{ROOT}/RP/animations/demo.json");
    let actor_uri = format!("{ROOT}/BP/entities/demo.json");
    let mut analysis = analysis(vec![
        ("RP/entity/demo.json", client("q.is_alive")),
        (
            "RP/entity/other.json",
            client("q.is_alive").replace("demo:actor", "demo:other"),
        ),
        ("BP/entities/demo.json", actor.clone()),
        ("BP/entities/other.json", other),
        ("RP/animations/demo.json", animation.clone()),
    ]);
    analysis.open_document(uri.clone(), "json".into(), 1, animation.clone(), false);
    let document = analysis.document(&uri).unwrap();
    assert!(analysis
        .rename_document_symbol(
            document,
            animation.find("demo:mode").unwrap() + 2,
            "demo:changed",
            false
        )
        .is_none());
    analysis.open_document(actor_uri.clone(), "json".into(), 1, actor.clone(), false);
    let document = analysis.document(&actor_uri).unwrap();
    assert!(analysis
        .rename_document_symbol(
            document,
            actor.find("demo:mode").unwrap() + 2,
            "demo:changed",
            false
        )
        .is_none());
}

#[test]
fn molang_context_property_rename_updates_json_keys_without_touching_values() {
    let mut actor: serde_json::Value = serde_json::from_str(&entity_with_properties(
        "demo:actor",
        "q.property('demo:mode')",
    ))
    .unwrap();
    actor["minecraft:entity"]["events"] =
        json!({"demo:change":{"set_property":{"demo:mode":"moving"}}});
    let source = actor.to_string();
    let uri = format!("{ROOT}/BP/entities/demo.json");
    let mut analysis = analysis(vec![("BP/entities/demo.json", source.clone())]);
    analysis.open_document(uri.clone(), "json".into(), 1, source.clone(), false);
    let document = analysis.document(&uri).unwrap();
    let edit = analysis
        .rename_document_symbol(
            document,
            source.find("q.property('demo:mode").unwrap() + 15,
            "demo:changed",
            false,
        )
        .unwrap();
    let edits = &edit.changes.unwrap()[&uri.parse::<lsp_types::Uri>().unwrap()];
    assert_eq!(edits.len(), 3, "{edits:?}");
    for edit in edits {
        assert_eq!(
            &source[edit.range.start.character as usize..edit.range.end.character as usize],
            "demo:mode"
        );
    }
}

#[test]
fn molang_context_retained_closed_references_follow_saved_edits_and_positions() {
    let source = client("q.property('demo:mode')");
    let actor = entity_with_properties("demo:actor", "q.property('demo:mode')");
    let uri = format!("{ROOT}/RP/entity/demo.json");
    let actor_uri = format!("{ROOT}/BP/entities/demo.json");
    let mut analysis = analysis(vec![
        ("BP/entities/demo.json", actor.clone()),
        ("RP/entity/demo.json", source.clone()),
    ]);
    analysis.open_document(uri.clone(), "json".into(), 1, source.clone(), false);
    let offset = source.find("demo:mode").unwrap() + 2;
    let symbol = |analysis: &Analysis| {
        let Some(crate::features::Symbol::MolangArgument { symbol, .. }) =
            analysis.symbol_at(analysis.document(&uri).unwrap(), offset)
        else {
            panic!("argument symbol");
        };
        symbol
    };
    let initial = symbol(&analysis);
    let expected = analysis.molang_argument_references(&uri, &initial, true);
    assert_eq!(expected.len(), 3);
    assert_eq!(
        analysis.molang_argument_references(&uri, &initial, true),
        expected
    );

    let updated = format!(
        "// 😀\n{}",
        actor.replace("q.property('demo:mode')", "q.property('demo:private')")
    );
    analysis.open_document(actor_uri.clone(), "json".into(), 2, updated.clone(), false);
    analysis.record_saved_document(&actor_uri);
    analysis.close_document(&actor_uri).unwrap();
    let updated_symbol = symbol(&analysis);
    assert_eq!(
        analysis
            .molang_argument_references(&uri, &updated_symbol, true)
            .len(),
        2
    );
    let definitions = analysis.molang_argument_definitions(&updated_symbol);
    assert_eq!(definitions.len(), 1);
    let start = updated.find("\"demo:mode\":").unwrap() + 1;
    assert_eq!(
        definitions[0].range.start,
        salp_text::LineIndex::new(&updated).position(&updated, start)
    );
}

#[test]
fn molang_context_borrowed_domains_preserve_escaped_strings_and_boolean_states() {
    let mut actor: serde_json::Value =
        serde_json::from_str(&entity_with_properties("demo:actor", "q.is_alive")).unwrap();
    actor["minecraft:entity"]["description"]["properties"]["demo:mode"]["values"] =
        json!(["quo'te", "path\\part", "snow☃"]);
    let source = client("q.property('demo:mode') == '");
    let uri = format!("{ROOT}/RP/entity/demo.json");
    let mut analysis = analysis(vec![
        ("BP/entities/demo.json", actor.to_string()),
        ("RP/entity/demo.json", source.clone()),
    ]);
    analysis.open_document(uri.clone(), "json".into(), 1, source.clone(), false);
    let items = complete(&analysis, &uri, &source, "== '");
    for value in ["quo'te", "path\\part", "snow☃"] {
        let item = items.iter().find(|item| item.label == value).unwrap();
        let Some(lsp_types::CompletionTextEdit::Edit(edit)) = &item.text_edit else {
            panic!();
        };
        let text: String = serde_json::from_str(&format!("\"{}\"", edit.new_text)).unwrap();
        assert_eq!(
            text,
            format!("{}'", value.replace('\\', "\\\\").replace('\'', "\\'"))
        );
    }
    let source = json!({"format_version":"1.21.130","minecraft:block":{"description":{"identifier":"demo:block","states":{"demo:enabled":[false,true]}} ,"permutations":[{"condition":"q.block_state('demo:enabled') == ","components":{}}]}}).to_string();
    let uri = format!("{ROOT}/BP/blocks/demo.json");
    analysis.open_document(uri.clone(), "json".into(), 1, source.clone(), false);
    let items = complete(&analysis, &uri, &source, "== ");
    assert_eq!(
        items
            .iter()
            .map(|item| item.label.as_str())
            .collect::<Vec<_>>(),
        ["0", "1"]
    );
    assert!(items.iter().all(|item| matches!(&item.text_edit,Some(lsp_types::CompletionTextEdit::Edit(edit)) if edit.new_text == item.label)));
}

#[test]
fn review_resource_animation_owners_do_not_include_server_animation_consumers() {
    let actor = entity_with_properties("demo:actor", "q.is_alive");
    let other =
        entity_with_properties("demo:other", "q.is_alive").replace("demo:mode", "demo:serverOnly");
    let source = json!({"format_version":"1.8.0","animations":{"animation.demo":{"bones":{"root":{"rotation":["q.property('demo:",0,0]}}}}}).to_string();
    let uri = format!("{ROOT}/RP/animations/demo.json");
    let mut analysis = analysis(vec![
        ("BP/entities/demo.json", actor),
        ("BP/entities/other.json", other),
        ("RP/entity/demo.json", client("q.is_alive")),
        ("RP/animations/demo.json", source.clone()),
    ]);
    analysis.open_document(uri.clone(), "json".into(), 1, source.clone(), false);
    let items = complete(&analysis, &uri, &source, "q.property('demo:");
    assert!(items.iter().any(|item| item.label == "demo:mode"));
    assert!(!items.iter().any(|item| item.label == "demo:serverOnly"));
}

#[test]
fn review_script_arrays_preserve_versioned_and_scalar_expression_forms() {
    let source = json!({"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:actor","scripts":{"initialize":["v.a=1;",{"expression":"v.b=2;","version":1},"v.c=3;"],"pre_animation":[0,true]}}}}).to_string();
    let catalog = salp_bedrock_catalog::BedrockCatalog::bundled().unwrap();
    let findings = catalog
        .validate_value(
            "clientEntity",
            &serde_json::from_str::<serde_json::Value>(&source).unwrap(),
        )
        .unwrap();
    assert!(findings.is_empty(), "{findings:?}");
    let uri = format!("{ROOT}/RP/entity/demo.json");
    let mut analysis = analysis(vec![("RP/entity/demo.json", source.clone())]);
    analysis.open_document(uri.clone(), "json".into(), 1, source, false);
    let snapshot = analysis.document(&uri).unwrap().effective_snapshot();
    let entries = snapshot.embedded_molang();
    let json = snapshot.json_document().unwrap();
    assert_eq!(entries.len(), 3, "{entries:?}");
    assert!(entries.iter().any(|entry| entry
        .embedded
        .pointer(json)
        .unwrap()
        .ends_with("/1/expression")));
}

#[test]
fn review_geometry_queries_support_single_object_models() {
    let geometry = json!({"format_version":"1.12.0","minecraft:geometry":{"description":{"identifier":"geometry.demo"},"bones":[{"name":"root","locators":{"hand":[0,0,0]}}]}}).to_string();
    let source = client("q.bone_origin('");
    let uri = format!("{ROOT}/RP/entity/demo.json");
    let mut analysis = analysis(vec![
        ("RP/entity/demo.json", source.clone()),
        ("RP/models/entity/demo.geo.json", geometry),
    ]);
    analysis.open_document(uri.clone(), "json".into(), 1, source.clone(), false);
    let items = complete(&analysis, &uri, &source, "q.bone_origin('");
    assert!(items.iter().any(|item| item.label == "root"), "{items:?}");
}

#[test]
fn review_bone_rename_updates_scoped_animation_keys_and_parent_links() {
    let geometry = json!({"format_version":"1.12.0","minecraft:geometry":[{"description":{"identifier":"geometry.demo"},"bones":[{"name":"root"},{"name":"child","parent":"root"}]}]}).to_string();
    let animation = json!({"format_version":"1.8.0","animations":{"animation.demo":{"bones":{"root":{"rotation":["q.bone_origin('root').x",0,0]}}},"animation.unowned":{"bones":{"root":{}}}}}).to_string();
    let source = client("q.bone_origin('root')");
    let uri = format!("{ROOT}/RP/entity/demo.json");
    let mut analysis = analysis(vec![
        ("RP/entity/demo.json", source.clone()),
        ("RP/models/entity/demo.geo.json", geometry),
        ("RP/animations/demo.json", animation),
    ]);
    analysis.open_document(uri.clone(), "json".into(), 1, source.clone(), false);
    let document = analysis.document(&uri).unwrap();
    let edit = analysis
        .rename_document_symbol(document, source.find("root").unwrap() + 1, "renamed", false)
        .unwrap();
    assert_eq!(
        edit.changes.unwrap().values().map(Vec::len).sum::<usize>(),
        5
    );
}

#[test]
fn review_component_group_rename_updates_nested_event_references() {
    let source = json!({"format_version":"1.21.130","minecraft:entity":{"description":{"identifier":"demo:actor","properties":{"demo:enabled":{"type":"bool","default":"q.had_component_group('demo:group')"}}},"component_groups":{"demo:group":{}},"events":{"demo:event":{"sequence":[{"add":{"component_groups":["demo:group"]}},{"remove":{"component_groups":["demo:group"]}}]}}}}).to_string();
    let uri = format!("{ROOT}/BP/entities/demo.json");
    let mut analysis = analysis(vec![("BP/entities/demo.json", source.clone())]);
    analysis.open_document(uri.clone(), "json".into(), 1, source.clone(), false);
    let document = analysis.document(&uri).unwrap();
    for offset in [
        source.find("q.had_component_group('").unwrap() + "q.had_component_group('".len() + 2,
        source.rfind("demo:group").unwrap() + 2,
    ] {
        let edit = analysis
            .rename_document_symbol(document, offset, "demo:renamed", false)
            .unwrap();
        assert_eq!(
            edit.changes.unwrap().values().map(Vec::len).sum::<usize>(),
            4
        );
    }
}

#[test]
fn review_json_bone_references_start_the_same_scoped_rename() {
    let geometry = json!({"format_version":"1.12.0","minecraft:geometry":[{"description":{"identifier":"geometry.demo"},"bones":[{"name":"root"},{"name":"child","parent":"root"}]}]}).to_string();
    let animation =
        json!({"format_version":"1.8.0","animations":{"animation.demo":{"bones":{"root":{}}}}})
            .to_string();
    let geometry_uri = format!("{ROOT}/RP/models/entity/demo.geo.json");
    let animation_uri = format!("{ROOT}/RP/animations/demo.json");
    let mut analysis = analysis(vec![
        ("RP/entity/demo.json", client("q.bone_origin('root')")),
        ("RP/models/entity/demo.geo.json", geometry.clone()),
        ("RP/animations/demo.json", animation.clone()),
    ]);
    for (uri, source, offset) in [
        (
            geometry_uri,
            geometry.clone(),
            geometry.rfind("root").unwrap() + 1,
        ),
        (
            animation_uri,
            animation.clone(),
            animation.find("root").unwrap() + 1,
        ),
    ] {
        analysis.open_document(uri.clone(), "json".into(), 1, source, false);
        let document = analysis.document(&uri).unwrap();
        let edit = analysis
            .rename_document_symbol(document, offset, "renamed", false)
            .unwrap();
        assert_eq!(
            edit.changes.unwrap().values().map(Vec::len).sum::<usize>(),
            4
        );
    }
}

#[test]
fn review_escaped_argument_literals_round_trip_through_navigation() {
    for name in ["quo'te", "path\\part", "path\\'quote"] {
        let geometry = json!({"format_version":"1.12.0","minecraft:geometry":[{"description":{"identifier":"geometry.demo"},"bones":[{"name":name}]}]}).to_string();
        let literal = name.replace('\\', "\\\\").replace('\'', "\\'");
        let source = client(&format!("q.bone_origin('{literal}')"));
        let uri = format!("{ROOT}/RP/entity/demo.json");
        let mut analysis = analysis(vec![
            ("RP/entity/demo.json", source.clone()),
            ("RP/models/entity/demo.geo.json", geometry),
        ]);
        analysis.open_document(uri.clone(), "json".into(), 1, source.clone(), false);
        let document = analysis.document(&uri).unwrap();
        let edit = analysis
            .rename_document_symbol(
                document,
                source.find("q.bone_origin('").unwrap() + 16,
                "renamed",
                false,
            )
            .unwrap();
        assert_eq!(
            edit.changes.unwrap().values().map(Vec::len).sum::<usize>(),
            2,
            "{name}"
        );
    }
}

#[test]
fn review_unrelated_json_names_are_not_molang_declarations() {
    let source =
        json!({"bones":[{"name":"root","locators":{"hand":[]}}],"settings":[{"name":"quality"}]})
            .to_string();
    let uri = format!("{ROOT}/misc.json");
    let mut analysis = analysis(vec![("misc.json", source.clone())]);
    analysis.open_document(uri.clone(), "json".into(), 1, source.clone(), false);
    for name in ["root", "hand", "quality"] {
        assert!(analysis
            .molang_json_symbol(
                analysis.document(&uri).unwrap(),
                source.find(name).unwrap() + 1
            )
            .is_none());
    }
}

#[test]
fn review_locator_rename_includes_animation_and_controller_effects() {
    let geometry = json!({"format_version":"1.12.0","minecraft:geometry":[{"description":{"identifier":"geometry.demo"},"bones":[{"name":"root","locators":{"hand":[0,0,0]}}]}]}).to_string();
    let animation = json!({"format_version":"1.8.0","animations":{"animation.demo":{"particle_effects":{"0.0":{"effect":"demo","locator":"hand"}}}}}).to_string();
    let controller = json!({"format_version":"1.10.0","animation_controllers":{"controller.animation.demo":{"states":{"default":{"sound_effects":[{"effect":"demo","locator":"hand"}]}}}}}).to_string();
    let mut actor: serde_json::Value =
        serde_json::from_str(&client("q.get_locator_offset('hand', 0)")).unwrap();
    actor["minecraft:client_entity"]["description"]["animations"]["controller"] =
        json!("controller.animation.demo");
    let uri = format!("{ROOT}/RP/animation_controllers/demo.json");
    let mut analysis = analysis(vec![
        ("RP/entity/demo.json", actor.to_string()),
        ("RP/models/entity/demo.geo.json", geometry),
        ("RP/animations/demo.json", animation),
        ("RP/animation_controllers/demo.json", controller.clone()),
    ]);
    analysis.open_document(uri.clone(), "json".into(), 1, controller.clone(), false);
    let edit = analysis
        .rename_document_symbol(
            analysis.document(&uri).unwrap(),
            controller.find("hand").unwrap() + 1,
            "renamed",
            false,
        )
        .unwrap();
    assert_eq!(
        edit.changes.unwrap().values().map(Vec::len).sum::<usize>(),
        4
    );
}

#[test]
fn review_shared_json_bone_references_block_partial_rename() {
    let geometry = json!({"format_version":"1.12.0","minecraft:geometry":[{"description":{"identifier":"geometry.demo"},"bones":[{"name":"root"}]}]}).to_string();
    let animation =
        json!({"format_version":"1.8.0","animations":{"animation.demo":{"bones":{"root":{}}}}})
            .to_string();
    let geometry_uri = format!("{ROOT}/RP/models/entity/demo.geo.json");
    let animation_uri = format!("{ROOT}/RP/animations/demo.json");
    let mut analysis = analysis(vec![
        ("RP/entity/demo.json", client("q.is_alive")),
        (
            "RP/entity/other.json",
            client("q.is_alive")
                .replace("demo:actor", "demo:other")
                .replace("geometry.demo", "geometry.other"),
        ),
        ("RP/models/entity/demo.geo.json", geometry.clone()),
        (
            "RP/models/entity/other.geo.json",
            geometry.replace("geometry.demo", "geometry.other"),
        ),
        ("RP/animations/demo.json", animation.clone()),
    ]);
    for (uri, source) in [(geometry_uri, geometry), (animation_uri, animation)] {
        let offset = source.find("root").unwrap() + 1;
        analysis.open_document(uri.clone(), "json".into(), 1, source, false);
        assert!(analysis
            .rename_document_symbol(analysis.document(&uri).unwrap(), offset, "renamed", false)
            .is_none());
    }
}

#[test]
fn review_escaped_setting_names_resolve_dependent_options() {
    let manifest = json!({"format_version":2,"header":{"name":"demo","description":"demo","uuid":"01234567-0123-4123-8123-012345678901","version":[1,0,0],"min_engine_version":[1,21,130]},"modules":[],"settings":[{"type":"dropdown","name":"qual'ity","options":[{"name":"high"}]}]}).to_string();
    let source = client("q.is_pack_setting_selected('qual\\'ity', '");
    let uri = format!("{ROOT}/RP/entity/demo.json");
    let mut analysis = analysis(vec![
        ("RP/manifest.json", manifest),
        ("RP/entity/demo.json", source.clone()),
    ]);
    analysis.open_document(uri.clone(), "json".into(), 1, source.clone(), false);
    let items = complete(&analysis, &uri, &source, ", '");
    assert!(items.iter().any(|item| item.label == "high"));
}

#[test]
fn review_bone_rename_rejects_collisions_at_reference_keys() {
    let geometry = json!({"format_version":"1.12.0","minecraft:geometry":[{"description":{"identifier":"geometry.demo"},"bones":[{"name":"root"}]}]}).to_string();
    let animation = json!({"format_version":"1.8.0","animations":{"animation.demo":{"bones":{"root":{},"unknown":{}}}}}).to_string();
    let source = client("q.bone_origin('root')");
    let uri = format!("{ROOT}/RP/entity/demo.json");
    let mut analysis = analysis(vec![
        ("RP/entity/demo.json", source.clone()),
        ("RP/models/entity/demo.geo.json", geometry),
        ("RP/animations/demo.json", animation),
    ]);
    analysis.open_document(uri.clone(), "json".into(), 1, source.clone(), false);
    assert!(analysis
        .rename_document_symbol(
            analysis.document(&uri).unwrap(),
            source.find("root").unwrap() + 1,
            "unknown",
            false
        )
        .is_none());
}

#[test]
fn render_controllers_complete_their_resource_namespaces_and_nothing_else_does() {
    for (path, source, marker, offered) in [
        (
            "RP/render_controllers/demo.json",
            json!({"format_version":"1.8.0","render_controllers":{"controller.render.demo":{"geometry":"Geo","textures":["Array.skins[0]"],"arrays":{"textures":{"Array.skins":["Texture.default"]}}}}}).to_string(),
            "\"Geo",
            true,
        ),
        (
            "RP/entity/demo.json",
            json!({"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:pig","scripts":{"pre_animation":["Geo"]}}}}).to_string(),
            "[\"Geo",
            false,
        ),
    ] {
        let uri = format!("{ROOT}/{path}");
        let mut analysis = analysis(vec![(path, source.clone())]);
        analysis.open_document(uri.clone(), "json".into(), 1, source.clone(), false);
        let items = complete(&analysis, &uri, &source, marker);
        assert_eq!(items.iter().any(|item| item.label == "geometry"), offered, "{path}: {items:?}");
    }
}

#[test]
fn controller_files_report_what_the_schema_cannot() {
    let controller =
        json!({"format_version":"1.10.0","animation_controllers":{"controller.animation.demo":{
            "initial_state":"default",
            "states":{
                "default":{"transitions":[{"walk":"1"},{"run":"query.is_sprinting"}]},
                "walk":{"transitions":[{"default":"query.modified_move_speed < 0.1"}]},
                "run":{},
                "orphan":{}
            }
        }}})
        .to_string();
    let render = json!({"format_version":"1.8.0","render_controllers":{"controller.render.demo":{
        "arrays":{"textures":{"Array.skins":["Texture.default"],"Array.unused":["Texture.default"],"skins2":["Texture.default"]}},
        "geometry":"Geometry.default",
        "textures":["Array.skins[query.variant]","Array.missing[0]"]
    }}}).to_string();
    let files = vec![
        ("RP/animation_controllers/demo.json", controller.clone()),
        ("RP/render_controllers/demo.json", render.clone()),
    ];
    let mut analysis = analysis(files);
    let mut codes = |path: &str, source: &String| {
        let uri = format!("{ROOT}/{path}");
        analysis.open_document(uri.clone(), "json".into(), 1, source.clone(), false);
        let (_, file) = analysis.findings_at(&uri, None).unwrap();
        let mut found: Vec<_> = file
            .findings
            .iter()
            .filter(|finding| finding.rule.starts_with("std/controller/"))
            .map(|finding| (finding.rule.to_string(), finding.message.clone()))
            .collect();
        found.sort();
        found
    };
    let rules = |found: &[(String, String)]| {
        found
            .iter()
            .map(|(rule, _)| rule.as_str())
            .collect::<Vec<_>>()
            .join(",")
    };
    let animation = codes("RP/animation_controllers/demo.json", &controller);
    assert_eq!(
        rules(&animation),
        "std/controller/shadowed-transition,std/controller/unreachable-state,std/controller/unreachable-state",
        "{animation:?}"
    );
    assert!(animation[1].1.contains("\"orphan\"") || animation[2].1.contains("\"orphan\""));
    let render = codes("RP/render_controllers/demo.json", &render);
    assert_eq!(
        rules(&render),
        "std/controller/array-name,std/controller/unknown-array,std/controller/unused-array",
        "{render:?}"
    );
}

#[test]
fn render_controllers_report_resources_an_owner_does_not_declare() {
    let render = json!({"format_version":"1.8.0","render_controllers":{"controller.render.demo":{
        "arrays":{"textures":{"Array.skins":["Texture.default","Texture.saddle"]}},
        "geometry":"Geometry.default",
        "materials":[{"*":"Material.default"}],
        "part_visibility":[{"Head":"1"},{"wing*":"0"}],
        "textures":["Array.skins[query.is_saddled]"]
    }}})
    .to_string();
    let entity = |identifier: &str, textures: serde_json::Value| {
        json!({"format_version":"1.10.0","minecraft:client_entity":{"description":{
            "identifier":identifier,
            "geometry":{"default":"geometry.demo"},
            "materials":{"default":"entity_alphatest"},
            "textures":textures,
            "render_controllers":[{"controller.render.demo":"1"}]
        }}})
        .to_string()
    };
    let files = [
        ("RP/render_controllers/demo.json", render.clone()),
        (
            "RP/entity/pig.json",
            entity(
                "demo:pig",
                json!({"default":"textures/pig","saddle":"textures/saddle"}),
            ),
        ),
        (
            "RP/entity/cow.json",
            entity("demo:cow", json!({"default":"textures/cow"})),
        ),
        (
            "RP/models/entity/demo.geo.json",
            json!({"format_version":"1.12.0","minecraft:geometry":[{"description":{"identifier":"geometry.demo"},"bones":[{"name":"head"},{"name":"body"}]}]}).to_string(),
        ),
    ];
    let found = |more: Vec<(&'static str, String)>| {
        let files = files.iter().cloned().chain(more).collect();
        let mut analysis = analysis(files);
        let uri = format!("{ROOT}/RP/render_controllers/demo.json");
        analysis.open_document(uri.clone(), "json".into(), 1, render.clone(), false);
        let (_, file) = analysis.findings_at(&uri, None).unwrap();
        let mut found: Vec<_> = file
            .findings
            .iter()
            .filter(|finding| {
                finding.rule == "std/controller/undeclared-resource"
                    || finding.rule == "std/controller/unmatched-bone"
            })
            .map(|finding| finding.message.clone())
            .collect();
        found.sort();
        found
    };
    assert_eq!(
        found(Vec::new()),
        [
            "\"wing*\" matches no bone of the geometries this controller draws.",
            "Texture.saddle is not declared by demo:cow, so it draws nothing there."
        ]
    );

    // A generator may add an entity that has the bone, and may be what wrote
    // the cow.
    assert!(found(vec![("RP/entity/more.gen.ts", String::new())]).is_empty());
    // A transform may declare the texture.
    let cow = entity("demo:cow", json!({"default":"textures/cow"}));
    let extended = format!("/* @import(./base.json) */ {cow}");
    assert!(found(vec![("RP/entity/cow.json", extended)]).is_empty());
}

#[test]
fn a_texture_rename_ignores_molang_strings() {
    check_texture_rename(
        "RP/entity/pig.json",
        "\"base\"",
        "q.is_name_any('Texture.base') ? Texture.base : Texture.other",
        "q.is_name_any('Texture.base') ? Texture.skin : Texture.other",
    );
}

#[test]
fn a_texture_rename_preserves_json_escapes_in_the_expression() {
    check_texture_rename(
        "RP/entity/pig.json",
        "\"base\"",
        r"q.is_baby ? Texture.base\u0020: Texture.other",
        r"q.is_baby ? Texture.skin\u0020: Texture.other",
    );
}

#[test]
fn a_texture_rename_from_an_escaped_expression_targets_the_live_use() {
    check_texture_rename(
        "RP/render_controllers/both.json",
        "? Texture.base",
        r"q.is_name_any('Texture.base') ? Texture.base : Texture.\u006fther",
        r"q.is_name_any('Texture.base') ? Texture.skin : Texture.\u006fther",
    );
}

#[test]
fn a_texture_rename_finds_the_declaration_regardless_of_case() {
    check_texture_rename(
        "RP/render_controllers/both.json",
        "Texture.BASE",
        "Texture.BASE",
        "Texture.skin",
    );
}

#[test]
fn a_texture_rename_rejects_ambiguous_case_variants() {
    let path = "RP/entity/pig.json";
    let source = json!({"format_version":"1.10.0","minecraft:client_entity":{"description":{
        "identifier":"demo:pig","textures":{"base":"textures/pig","BASE":"textures/other"}
    }}})
    .to_string();
    let uri = format!("{ROOT}/{path}");
    let mut analysis = analysis(vec![(path, source.clone())]);
    let offset = source.find("\"base\"").unwrap() as u32 + 2;
    analysis.open_document(uri.clone(), "json".into(), 1, source, false);
    assert!(analysis
        .semantic_rename_plan(&uri, (0, offset), "skin")
        .is_err());
}

#[test]
fn a_texture_rename_after_a_surrogate_pair_maps_the_whole_name() {
    check_texture_rename(
        "RP/entity/pig.json",
        "\"base\"",
        r"q.is_name_any('\uD83D\uDE00') ? Texture.base : Texture.other",
        r"q.is_name_any('\uD83D\uDE00') ? Texture.skin : Texture.other",
    );
}

#[test]
fn a_texture_rename_stays_with_its_controller() {
    check_texture_rename(
        "RP/render_controllers/both.json",
        "Texture.base",
        "Texture.base",
        "Texture.skin",
    );
}

fn check_texture_rename(from: &str, needle: &str, before: &str, after: &str) {
    let owner = |id: &str| {
        json!({"format_version":"1.10.0","minecraft:client_entity":{"description":{
            "identifier":format!("demo:{id}"),"textures":{"base":format!("textures/{id}")},
            "render_controllers":[format!("controller.render.{id}")]
        }}})
        .to_string()
    };
    let render = |texture: &str| {
        json!({"format_version":"1.8.0","render_controllers":{
            "controller.render.pig":{"textures":[texture]},
            "controller.render.cow":{"textures":["Texture.base"]}
        }})
        .to_string()
        .replace(r"\\u", r"\u")
    };
    let pig = owner("pig");
    let path = "RP/render_controllers/both.json";
    let original = render(before);
    let mut analysis = analysis(vec![
        ("RP/entity/pig.json", pig.clone()),
        ("RP/entity/cow.json", owner("cow")),
        (path, original.clone()),
    ]);
    let uri = format!("{ROOT}/{from}");
    let source = if from == path {
        original.clone()
    } else {
        pig.clone()
    };
    let offset = if from == path {
        source.find("controller.render.pig").unwrap()
    } else {
        0
    };
    let offset = offset + source[offset..].find(needle).unwrap() + 2;
    analysis.open_document(uri.clone(), "json".into(), 1, source, false);
    let controller = format!("{ROOT}/{path}");
    let start = original.find("controller.render.pig").unwrap();
    let at = start
        + original[start..]
            .find(if from == path { needle } else { "Texture.base" })
            .unwrap()
        + 2;
    let in_literal = original[..at - 2].ends_with('\'');
    for defer in [true, false] {
        analysis.open_document(
            controller.clone(),
            "json".into(),
            if defer { 2 } else { 3 },
            original.clone(),
            defer,
        );
        let edit = analysis.rename(lsp_types::RenameParams {
            text_document_position: lsp_types::TextDocumentPositionParams::new(
                lsp_types::TextDocumentIdentifier::new(controller.parse().unwrap()),
                lsp_types::Position::new(0, at as u32),
            ),
            new_name: "skin".into(),
            work_done_progress_params: Default::default(),
        });
        if in_literal {
            assert!(edit.is_none(), "{edit:?}");
        } else {
            let edit = edit.unwrap();
            assert_eq!(edit.changes.as_ref().unwrap().len(), 2, "{edit:?}");
            assert_eq!(
                edit.changes.unwrap()[&controller.parse::<lsp_types::Uri>().unwrap()].len(),
                1
            );
        }
    }
    let plan = analysis
        .semantic_rename_plan(&uri, (0, offset as u32), "skin")
        .unwrap();
    let changed = plan.changes.iter().find(|c| c.path == path).unwrap();
    assert_eq!(changed.source, render(after));
    assert_eq!(plan.changes.len(), 2);
    assert!(
        plan.changes
            .iter()
            .any(|c| c.path == "RP/entity/pig.json"
                && c.source == pig.replace("\"base\"", "\"skin\""))
    );
}

#[test]
fn animation_renames_reach_nested_controllers_named_by_full_id() {
    let path = "RP/entity/pig.json";
    let owner = json!({"format_version":"1.10.0","minecraft:client_entity":{"description":{
        "identifier":"demo:pig","animations":{"walk":"animation.pig.walk","move":"controller.animation.move"},
        "scripts":{"animate":["move"]}
    }}}).to_string();
    let controllers = |name: &str| {
        json!({"format_version":"1.10.0","animation_controllers":{
            "controller.animation.move":{"states":{"default":{"animations":[
                "controller.animation.idle", {"controller.animation.run":"q.is_moving"}
            ]}}},
            "controller.animation.idle":{"states":{"default":{"animations":[name]}}},
            "controller.animation.run":{"states":{"default":{"animations":[name]}}},
            "controller.animation.cow":{"states":{"default":{"animations":["walk"]}}}
        }})
        .to_string()
    };
    let file = "RP/animation_controllers/shared.json";
    let mut analysis = analysis(vec![(path, owner.clone()), (file, controllers("walk"))]);
    let uri = format!("{ROOT}/{path}");
    let offset = owner.find("\"walk\"").unwrap() as u32 + 2;
    analysis.open_document(uri.clone(), "json".into(), 1, owner.clone(), false);
    let plan = analysis
        .semantic_rename_plan(&uri, (0, offset), "stroll")
        .unwrap();
    let changed = |path: &str| {
        plan.changes
            .iter()
            .find(|change| change.path == path)
            .map(|change| &change.source)
    };
    assert_eq!(
        changed(path),
        Some(&owner.replace("\"walk\"", "\"stroll\""))
    );
    assert_eq!(changed(file), Some(&controllers("stroll")));
}

#[test]
fn short_names_reach_every_owner_in_a_long_chain() {
    let paths = (0..18)
        .map(|id| format!("RP/entity/entity{id}.json"))
        .collect::<Vec<_>>();
    let mut files = Vec::new();
    let mut controllers = serde_json::Map::new();
    for (id, path) in paths.iter().enumerate() {
        let mut animations = json!({"walk":format!("animation.entity{id}.walk")});
        if id > 0 {
            animations["previous"] = json!(format!("controller.animation.step{}", id - 1));
        }
        if id < 17 {
            let name = format!("controller.animation.step{id}");
            animations["next"] = json!(name);
            controllers.insert(name, json!({"states":{"default":{"animations":["walk"]}}}));
        }
        files.push((
            path.as_str(),
            json!({"format_version":"1.10.0","minecraft:client_entity":{"description":{
                "identifier":format!("demo:entity{id}"),"animations":animations
            }}})
            .to_string(),
        ));
    }
    files.push((
        "RP/animation_controllers/chain.json",
        json!({"format_version":"1.10.0","animation_controllers":controllers}).to_string(),
    ));
    let source = files[0].1.clone();
    let mut analysis = analysis(files);
    let uri = format!("{ROOT}/{}", paths[0]);
    let offset = source.find("\"walk\"").unwrap() + 2;
    analysis.open_document(uri.clone(), "json".into(), 1, source, false);
    let plan = analysis
        .semantic_rename_plan(&uri, (0, offset as u32), "stroll")
        .unwrap();
    assert_eq!(plan.changes.len(), 19);
    assert_eq!(
        plan.changes
            .iter()
            .map(|change| change.source.matches("\"stroll\"").count())
            .sum::<usize>(),
        35
    );
}

#[test]
fn short_name_definitions_and_references_distinguish_animate_entries() {
    let path = "RP/entity/cow.json";
    let source = json!({"format_version":"1.10.0","minecraft:client_entity":{"description":{
        "identifier":"demo:cow","animations":{"walk":"animation.cow.walk"},
        "scripts":{"animate":["walk"]}
    }}})
    .to_string();
    let uri = format!("{ROOT}/{path}");
    let mut analysis = analysis(vec![(path, source.clone())]);
    let declaration = source.find("\"walk\"").unwrap() as u32 + 1;
    let usage = source.rfind("\"walk\"").unwrap() as u32 + 1;
    analysis.open_document(uri.clone(), "json".into(), 1, source, false);
    let params = json!({"textDocument":{"uri":uri}, "position":{"line":0,"character":usage + 1}});
    let Some(lsp_types::GotoDefinitionResponse::Array(defs)) =
        analysis.definition(serde_json::from_value(params.clone()).unwrap())
    else {
        panic!("expected definitions")
    };
    assert_eq!(
        defs.iter()
            .map(|loc| loc.range.start.character)
            .collect::<Vec<_>>(),
        [declaration]
    );
    let mut params = params;
    params["context"] = json!({"includeDeclaration":false});
    let refs = analysis.references(serde_json::from_value(params).unwrap());
    assert_eq!(
        refs.iter()
            .map(|loc| loc.range.start.character)
            .collect::<Vec<_>>(),
        [usage]
    );
}

#[test]
fn short_names_rename_across_the_entities_sharing_their_controllers() {
    let entity = |identifier: &str, extra: &str| {
        json!({"format_version":"1.10.0","minecraft:client_entity":{"description":{
            "identifier":identifier,
            "textures":{"default":"textures/pig", extra:"textures/extra"},
            "animations":{"walk":"animation.pig.walk","move":"controller.animation.pig.move"},
            "scripts":{"animate":["move",{"walk":"q.is_moving"}]},
            "render_controllers":["controller.render.pig"]
        }}})
        .to_string()
    };
    let pig = entity("demo:pig", "saddle");
    let piglet = entity("demo:piglet", "spots");
    let lonely = json!({"format_version":"1.10.0","minecraft:client_entity":{"description":{
        "identifier":"demo:cow",
        "animations":{"walk":"animation.cow.walk"},
        "scripts":{"animate":["walk"]}
    }}})
    .to_string();
    let controller =
        json!({"format_version":"1.10.0","animation_controllers":{"controller.animation.pig.move":{
            "states":{"default":{"animations":["walk", {"walk":"1"}]}}
        }}})
        .to_string();
    let render = json!({"format_version":"1.8.0","render_controllers":{"controller.render.pig":{
        "textures":["q.is_saddled ? Texture.default : texture.default"],
        "materials":[{"*":"Material.default"}]
    }}})
    .to_string();
    let mut analysis = analysis(vec![
        ("RP/entity/pig.json", pig.clone()),
        ("RP/entity/piglet.json", piglet.clone()),
        ("RP/entity/cow.json", lonely.clone()),
        ("RP/animation_controllers/pig.json", controller.clone()),
        ("RP/render_controllers/pig.json", render.clone()),
    ]);
    // The cursor sits two bytes into the needle: inside a key after its quote.
    let renamed = |analysis: &Analysis, path: &str, source: &str, needle: &str, to: &str| {
        let uri = format!("{ROOT}/{path}");
        let offset = source.find(needle).unwrap() + 2;
        let plan = analysis
            .semantic_rename_plan(&uri, (0, offset as u32), to)
            .unwrap_or_else(|error| panic!("{needle}: {error}"));
        let mut changes: Vec<_> = plan
            .changes
            .iter()
            .map(|change| (change.path.clone(), change.source.matches(to).count()))
            .collect();
        changes.sort();
        changes
    };
    for (path, source) in [
        ("RP/entity/pig.json", &pig),
        ("RP/render_controllers/pig.json", &render),
    ] {
        analysis.open_document(
            format!("{ROOT}/{path}"),
            "json".into(),
            1,
            source.clone(),
            false,
        );
    }
    // The animation: both pigs (they share the controller) and the controller; not the cow.
    assert_eq!(
        renamed(
            &analysis,
            "RP/entity/pig.json",
            &pig,
            "\"walk\":\"anim",
            "stroll"
        ),
        [
            ("RP/animation_controllers/pig.json".to_owned(), 2),
            ("RP/entity/pig.json".to_owned(), 2),
            ("RP/entity/piglet.json".to_owned(), 2),
        ]
    );
    // A texture, from its use in a render controller: every Texture.default and both declarations.
    assert_eq!(
        renamed(
            &analysis,
            "RP/render_controllers/pig.json",
            &render,
            "Texture.d",
            "base"
        ),
        [
            ("RP/entity/pig.json".to_owned(), 1),
            ("RP/entity/piglet.json".to_owned(), 1),
            ("RP/render_controllers/pig.json".to_owned(), 2),
        ]
    );
    // A name the entity already declares is refused.
    let uri = format!("{ROOT}/RP/entity/pig.json");
    let offset = pig.find("\"walk\":\"anim").unwrap() + 2;
    assert!(analysis
        .semantic_rename_plan(&uri, (0, offset as u32), "move")
        .is_err());
}

#[test]
fn geometry_files_report_uv_problems() {
    let geometry = json!({"format_version":"1.12.0","minecraft:geometry":[{
        "description":{"identifier":"geometry.crate","texture_width":16,"texture_height":16},
        "bones":[{"name":"body","cubes":[
            {"origin":[-8,0,-8],"size":[16,16,16],"uv":[4,0]},
            {"origin":[0,0,0],"size":[4,4,4],"uv":{
                "north":{"uv":[0,0],"uv_size":[4,4],"uv_rotation":90},
                "south":{"uv":[0,0],"uv_size":[4,4],"uv_rotation":45},
                "east":{"uv":[14,0],"uv_size":[4,4]},
                "west":{"uv":[0,0],"uv_size":[0,4]},
                "up":{"uv":[0,0],"uv_size":[4,4],"material_instance":"glow"},
                "down":{"uv":[0,0],"uv_size":[4,4],"material_instance":"side"}
            }},
            // A null face is not drawn, so it reads no texels.
            {"origin":[0,0,0],"size":[32,32,32],"uv":{"north":null}}
        ]}]
    }]})
    .to_string();
    let block = json!({"format_version":"1.26.0","minecraft:block":{
        "description":{"identifier":"demo:crate"},
        "components":{"minecraft:geometry":"geometry.crate","minecraft:material_instances":{"*":{"texture":"crate"}}},
        "permutations":[{"condition":"1","components":{"minecraft:material_instances":{"side":{"texture":"crate"}}}}]
    }})
    .to_string();
    let files = [
        ("RP/models/blocks/crate.geo.json", geometry.clone()),
        ("BP/blocks/crate.json", block),
    ];
    let found = |more: Vec<(&'static str, String)>| {
        let files = files.iter().cloned().chain(more).collect();
        let mut analysis = analysis(files);
        let uri = format!("{ROOT}/RP/models/blocks/crate.geo.json");
        analysis.open_document(uri.clone(), "json".into(), 1, geometry.clone(), false);
        let (_, file) = analysis.findings_at(&uri, None).unwrap();
        let mut found: Vec<_> = file
            .findings
            .iter()
            .filter(|finding| finding.rule.starts_with("std/geometry/"))
            .map(|finding| format!("{}: {}", finding.rule, finding.message))
            .collect();
        found.sort();
        found
    };
    assert_eq!(
        found(Vec::new()),
        [
            "std/geometry/empty-face: A face with a zero uv_size shows no texture.",
            "std/geometry/unknown-material-instance: No block drawing geometry.crate declares the material instance \"glow\" in minecraft:material_instances.",
            "std/geometry/uv-outside-texture: The east face reads texels outside the 16×16 texture.",
            "std/geometry/uv-outside-texture: This cube's box UV unwrap (64×32) runs outside the 16×16 texture.",
            "std/geometry/uv-rotation: uv_rotation is read from format_version 1.21.0; this file is 1.12.0.",
            "std/geometry/uv-rotation: uv_rotation turns a face in steps of 90 degrees.",
        ]
    );
    let unknown = |found: Vec<String>| {
        let rule = "std/geometry/unknown-material-instance";
        found.iter().any(|finding| finding.starts_with(rule))
    };
    assert!(unknown(found(Vec::new())));
    // A build may add a block that declares it.
    assert!(!unknown(found(vec![(
        "BP/blocks/more.gen.ts",
        String::new()
    )])));
}

#[test]
fn an_old_geometry_with_a_turned_face_offers_the_format_that_reads_it() {
    check_geometry_version_fix(":");
    check_geometry_version_fix(" /* old */ :");
}

fn check_geometry_version_fix(separator: &str) {
    let geometry = json!({"format_version":"1.12.0","minecraft:geometry":[{
        "description":{"identifier":"geometry.turned","texture_width":16,"texture_height":16},
        "bones":[{"name":"body","cubes":[{"origin":[0,0,0],"size":[1,1,1],"uv":{
            "north":{"uv":[0,0],"uv_size":[1,1],"uv_rotation":180}
        }}]}]
    }]})
    .to_string()
    .replace(
        r#""format_version":"#,
        &format!(r#""format_version"{separator}"#),
    );
    let mut analysis = analysis(vec![("RP/models/entity/turned.geo.json", geometry.clone())]);
    let uri = format!("{ROOT}/RP/models/entity/turned.geo.json");
    analysis.open_document(uri.clone(), "json".into(), 1, geometry.clone(), false);
    let (_, file) = analysis.findings_at(&uri, None).unwrap();
    let diagnostic = crate::findings_to_lsp(&file.source, &file.findings)
        .into_iter()
        .find(|diagnostic| {
            diagnostic.code
                == Some(lsp_types::NumberOrString::String(
                    "std/geometry/uv-rotation".into(),
                ))
        })
        .expect("a rotation finding");
    let actions = analysis.code_actions(lsp_types::CodeActionParams {
        text_document: lsp_types::TextDocumentIdentifier {
            uri: uri.parse().unwrap(),
        },
        range: Default::default(),
        context: lsp_types::CodeActionContext {
            diagnostics: vec![diagnostic],
            ..Default::default()
        },
        work_done_progress_params: Default::default(),
        partial_result_params: Default::default(),
    });
    let fix = actions
        .iter()
        .find_map(|action| match action {
            lsp_types::CodeActionOrCommand::CodeAction(action)
                if action.title == "Raise format_version to 1.21.0" =>
            {
                Some(action)
            }
            _ => None,
        })
        .expect("a format fix");
    let edits: Vec<_> = fix
        .edit
        .as_ref()
        .and_then(|edit| edit.changes.as_ref())
        .into_iter()
        .flat_map(|changes| changes.values().flatten())
        .map(|edit| {
            let lines = salp_text::LineIndex::new(&geometry);
            let start = lines.offset(geometry.len(), edit.range.start);
            let end = lines.offset(geometry.len(), edit.range.end);
            (&geometry[start..end], edit.new_text.as_str())
        })
        .collect();
    assert_eq!(edits, [(r#""1.12.0""#, r#""1.21.0""#)]);
}

#[test]
fn render_controllers_report_resources_of_the_wrong_kind() {
    let render = json!({"format_version":"1.8.0","render_controllers":{"controller.render.demo":{
        "arrays":{
            "textures":{"Array.skins":["Texture.default","Geometry.default"]},
            "geometries":{"Array.geos":["Geometry.default"]}
        },
        "geometry":"Texture.default",
        "textures":["Array.geos[0]","Array.skins[0]","Material.default"],
        "materials":[{"*":"Material.default"}],
        "light_color_multiplier":"Array.missing[0]"
    }}})
    .to_string();
    let mut analysis = analysis(vec![("RP/render_controllers/demo.json", render.clone())]);
    let uri = format!("{ROOT}/RP/render_controllers/demo.json");
    analysis.open_document(uri.clone(), "json".into(), 1, render, false);
    let (_, file) = analysis.findings_at(&uri, None).unwrap();
    let mut found: Vec<_> = file
        .findings
        .iter()
        .filter(|finding| {
            finding.rule == "std/controller/wrong-resource"
                || finding.rule == "std/controller/unknown-array"
        })
        .map(|finding| finding.message.clone())
        .collect();
    found.sort();
    assert_eq!(
        found,
        [
            "Array.geos lists geometries, but \"textures\" picks a texture.",
            "Array.missing is not declared under this controller's \"arrays\".",
            "Geometry.default is a geometry, but Array.skins lists textures.",
            "Material.default is a material, but \"textures\" picks a texture.",
            "Texture.default is a texture, but \"geometry\" picks a geometry.",
        ],
        "{:?}",
        file.findings
    );
}

#[test]
fn render_controllers_complete_the_names_their_owners_declare_of_the_picked_kind() {
    let render = json!({"format_version":"1.8.0","render_controllers":{"controller.render.demo":{
        "arrays":{
            "textures":{"Array.skins":["Texture.default"]},
            "geometries":{"Array.Shapes":["Geometry.default"]}
        },
        "geometry":"Arr",
        "textures":["Tex","Mat","Texture.sa"],
        "materials":[{"*":"Material.default"}]
    }}})
    .to_string();
    let entity = json!({"format_version":"1.10.0","minecraft:client_entity":{"description":{
        "identifier":"demo:pig",
        "geometry":{"default":"geometry.demo"},
        "materials":{"default":"entity_alphatest"},
        "textures":{"default":"textures/pig","saddle":"textures/saddle"},
        "render_controllers":["controller.render.demo"]
    }}})
    .to_string();
    let mut analysis = analysis(vec![
        ("RP/render_controllers/demo.json", render.clone()),
        ("RP/entity/pig.json", entity),
    ]);
    let uri = format!("{ROOT}/RP/render_controllers/demo.json");
    analysis.open_document(uri.clone(), "json".into(), 1, render.clone(), false);
    let labels = |marker: &str| {
        let mut labels: Vec<String> = complete(&analysis, &uri, &render, marker)
            .into_iter()
            .map(|item| item.label)
            .filter(|label| {
                let lower = label.to_ascii_lowercase();
                ["array.", "texture.", "geometry.", "material."]
                    .iter()
                    .any(|namespace| lower.starts_with(namespace))
            })
            .collect();
        labels.sort();
        labels
    };
    // A layer: the textures the pig declares, including one no file reads yet.
    assert_eq!(
        labels("\"textures\":[\"Tex"),
        ["Texture.default", "Texture.saddle"]
    );
    // Never another kind's names, even ones the file reads.
    assert!(labels("\"Mat").is_empty(), "{:?}", labels("\"Mat"));
    // The geometry: geometry arrays as declared, not texture arrays.
    assert_eq!(labels("\"geometry\":\"Arr"), ["Array.Shapes"]);
    // Past the dot, only the name after it is inserted.
    let saddle = complete(&analysis, &uri, &render, "\"Texture.sa")
        .into_iter()
        .find(|item| item.label == "Texture.saddle")
        .expect("Texture.saddle is offered");
    assert_eq!(saddle.insert_text.as_deref(), Some("saddle"));
}

#[test]
fn short_name_rename_replaces_whole_escaped_animation_tokens() {
    let owner = r#"{"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:cow","animations":{"walk":"animation.cow.walk","move":"controller.animation.cow"},"scripts":{"animate":["w\u0061lk",{"w\u0061lk":"q.is_moving"}]}}}}"#;
    let controller = r#"{"format_version":"1.10.0","animation_controllers":{"controller.animation.cow":{"states":{"default":{"animations":["w\u0061lk",{"w\u0061lk":"1"}]}}}}}"#;
    let files = [
        ("RP/entity/cow.json", owner),
        ("RP/animation_controllers/cow.json", controller),
    ];
    let mut analysis = analysis(
        files
            .map(|(path, source)| (path, source.to_owned()))
            .to_vec(),
    );
    for (path, source) in files {
        let uri = format!("{ROOT}/{path}");
        analysis.open_document(uri.clone(), "json".into(), 1, source.to_owned(), false);
        for needle in [r#""walk""#, r#""w\u0061lk""#, r#"{"w\u0061lk""#] {
            let Some(offset) = source.find(needle) else {
                continue;
            };
            let plan = analysis
                .semantic_rename_plan(&uri, (0, offset as u32 + 4), "stroll")
                .unwrap();
            assert_eq!(plan.changes.len(), files.len());
            for (file, original) in files {
                let change = plan.changes.iter().find(|c| c.path == file).unwrap();
                assert_eq!(
                    change.source,
                    original
                        .replace(r#"w\u0061lk"#, "stroll")
                        .replace(r#""walk""#, r#""stroll""#)
                );
            }
        }
    }
}

#[test]
fn short_name_rename_from_a_nested_controller_finds_its_owners() {
    let owner = |id: &str| {
        json!({"format_version":"1.10.0","minecraft:client_entity":{"description":{
        "identifier":format!("demo:{id}"),"animations":{"walk":"animation.pig.walk","move":format!("controller.animation.{id}")}
    }}}).to_string()
    };
    let parents = json!({"format_version":"1.10.0","animation_controllers":{
        "controller.animation.pig":{"states":{"default":{"animations":[{"controller.animation.child":"1"}]}}},
        "controller.animation.cow":{"states":{"default":{"animations":["controller.animation.child"]}}},
        "controller.animation.other":{"states":{"default":{"animations":["walk"]}}}
    }}).to_string();
    let child = json!({"format_version":"1.10.0","animation_controllers":{
        "controller.animation.child":{"states":{"default":{"animations":["walk"]}}}
    }})
    .to_string();
    let file = "RP/animation_controllers/child.json";
    let analysis = analysis(vec![
        ("RP/entity/pig.json", owner("pig")),
        ("RP/entity/cow.json", owner("cow")),
        ("RP/entity/other.json", owner("other")),
        ("RP/animation_controllers/parents.json", parents),
        (file, child.clone()),
    ]);
    let offset = child.find("walk").unwrap() as u32 + 1;
    let plan = analysis
        .semantic_rename_plan(&format!("{ROOT}/{file}"), (0, offset), "stroll")
        .unwrap();
    let mut paths = plan
        .changes
        .iter()
        .map(|change| change.path.as_str())
        .collect::<Vec<_>>();
    paths.sort_unstable();
    assert_eq!(paths, [file, "RP/entity/cow.json", "RP/entity/pig.json"]);
}

#[test]
fn short_name_rename_respects_aliases_that_shadow_controller_ids() {
    let pig = json!({"format_version":"1.10.0","minecraft:client_entity":{"description":{
        "identifier":"demo:pig","animations":{"walk":"animation.pig.walk","move":"controller.animation.parent","controller.animation.child":"animation.pig.clip"}
    }}}).to_string();
    let cow = json!({"format_version":"1.10.0","minecraft:client_entity":{"description":{
        "identifier":"demo:cow","animations":{"walk":"animation.cow.walk","move":"controller.animation.child"}
    }}}).to_string();
    let controllers = json!({"format_version":"1.10.0","animation_controllers":{
        "controller.animation.parent":{"states":{"default":{"animations":["controller.animation.child"]}}},
        "controller.animation.child":{"states":{"default":{"animations":["walk"]}}}
    }}).to_string();
    let file = "RP/animation_controllers/demo.json";
    let analysis = analysis(vec![
        ("RP/entity/pig.json", pig.clone()),
        ("RP/entity/cow.json", cow),
        (file, controllers.clone()),
    ]);
    for (path, text, expected) in [
        ("RP/entity/pig.json", pig, vec!["RP/entity/pig.json"]),
        (file, controllers, vec![file, "RP/entity/cow.json"]),
    ] {
        let offset = text.find("walk").unwrap() as u32 + 1;
        let plan = analysis
            .semantic_rename_plan(&format!("{ROOT}/{path}"), (0, offset), "stroll")
            .unwrap();
        let mut paths = plan
            .changes
            .iter()
            .map(|change| change.path.as_str())
            .collect::<Vec<_>>();
        paths.sort_unstable();
        assert_eq!(paths, expected);
    }
}

#[test]
fn short_name_rename_reaches_legacy_controller_roots_and_cycles() {
    let owner = json!({"format_version":"1.8.0","minecraft:client_entity":{"description":{
        "identifier":"demo:cat","animations":{"walk":"animation.cat.walk"},
        "animation_controllers":[{"move":"controller.animation.cat"}]
    }}})
    .to_string();
    let controllers = json!({"format_version":"1.10.0","animation_controllers":{
        "controller.animation.cat":{"states":{"default":{"animations":["walk","controller.animation.child"]}}},
        "controller.animation.child":{"states":{"default":{"animations":["walk","controller.animation.child"]}}}
    }}).to_string();
    let file = "RP/animation_controllers/cat.json";
    let analysis = analysis(vec![
        ("RP/entity/cat.json", owner.clone()),
        (file, controllers.clone()),
    ]);
    let offset = controllers.rfind("walk").unwrap() as u32 + 1;
    let plan = analysis
        .semantic_rename_plan(&format!("{ROOT}/{file}"), (0, offset), "stroll")
        .unwrap();
    assert_eq!(plan.changes.len(), 2);
    assert_eq!(
        plan.changes.iter().find(|c| c.path == file).unwrap().source,
        controllers.replace("walk", "stroll")
    );
}

#[test]
fn short_name_rename_rejects_mixed_alias_and_full_id_bindings() {
    let pig = json!({"format_version":"1.10.0","minecraft:client_entity":{"description":{
        "identifier":"demo:pig","animations":{"move":"controller.animation.shared","controller.animation.child":"animation.pig.clip"}
    }}}).to_string();
    let cow = json!({"format_version":"1.10.0","minecraft:client_entity":{"description":{
        "identifier":"demo:cow","animations":{"move":"controller.animation.parent"}
    }}})
    .to_string();
    let controllers = json!({"format_version":"1.10.0","animation_controllers":{
        "controller.animation.shared":{"states":{"default":{}}},
        "controller.animation.parent":{"states":{"default":{"animations":["controller.animation.shared","controller.animation.child"]}}},
        "controller.animation.child":{"states":{"default":{}}}
    }}).to_string();
    let analysis = analysis(vec![
        ("RP/entity/pig.json", pig.clone()),
        ("RP/entity/cow.json", cow),
        ("RP/animation_controllers/demo.json", controllers),
    ]);
    let offset = pig.find("controller.animation.child").unwrap() as u32 + 2;
    let plan =
        analysis.semantic_rename_plan(&format!("{ROOT}/RP/entity/pig.json"), (0, offset), "stroll");
    assert!(plan.is_err(), "{plan:?}");
}

#[test]
fn short_name_rename_rejects_an_unowned_escaped_controller_id() {
    let path = "RP/animation_controllers/demo.json";
    let source = r#"{"format_version":"1.10.0","animation_controllers":{"controller.animation.parent":{"states":{"default":{"animations":[{"controller.animation.ch\u0069ld":"1"}]}}},"controller.animation.child":{"states":{"default":{}}}}}"#;
    let analysis = analysis(vec![(path, source.into())]);
    let offset = source.find(r"ch\u0069ld").unwrap() as u32 + 1;
    assert!(analysis
        .semantic_rename_plan(&format!("{ROOT}/{path}"), (0, offset), "stroll")
        .is_err());
}

#[test]
fn bone_rename_updates_exact_material_and_visibility_patterns() {
    let path = "RP/models/entity/demo.geo.json";
    let geometry = json!({"format_version":"1.12.0","minecraft:geometry":[{"description":{"identifier":"geometry.demo"},"bones":[{"name":"head"}]}]}).to_string();
    let mut actor: serde_json::Value = serde_json::from_str(&client("q.is_alive")).unwrap();
    actor["minecraft:client_entity"]["description"]["render_controllers"] =
        json!(["controller.render.demo"]);
    let render = json!({"format_version":"1.8.0","render_controllers":{"controller.render.demo":{
        "materials":[{"head":"Material.default"},{"head*":"Material.other"}],"part_visibility":[{"Head":"1"}]
    }}}).to_string();
    let controller = "RP/render_controllers/demo.json";
    for render in [render.clone(), render.replace("head", "HEAD")] {
        let analysis = analysis(vec![
            (path, geometry.clone()),
            ("RP/entity/demo.json", actor.to_string()),
            (controller, render.clone()),
        ]);
        for (from, source, needle) in [(path, &geometry, "head"), (controller, &render, "Head")] {
            let plan = analysis
                .semantic_rename_plan(
                    &format!("{ROOT}/{from}"),
                    (0, source.find(needle).unwrap() as u32 + 1),
                    "skull",
                )
                .unwrap();
            let changed = |path| {
                plan.changes
                    .iter()
                    .find(|c| c.path == path)
                    .unwrap()
                    .source
                    .as_str()
            };
            assert_eq!(changed(path), geometry.replace("head", "skull"));
            assert_eq!(
                changed(controller),
                render
                    .replace("\"head\"", "\"skull\"")
                    .replace("\"HEAD\"", "\"skull\"")
                    .replace("\"Head\"", "\"skull\"")
            );
        }
    }
}

#[test]
fn locator_rename_rejects_an_existing_name_on_another_bone() {
    let geometry = json!({"format_version":"1.12.0","minecraft:geometry":[{"description":{"identifier":"geometry.demo"},"bones":[{"name":"arm","locators":{"hand":[0,0,0]}},{"name":"leg","locators":{"foot":[0,0,0]}}]}]}).to_string();
    let path = "RP/entity/demo.json";
    let actor = client("q.get_locator_offset('hand', 0)");
    let analysis = analysis(vec![
        (path, actor.clone()),
        ("RP/models/entity/demo.geo.json", geometry),
    ]);
    let rename = |to| {
        analysis.semantic_rename_plan(
            &format!("{ROOT}/{path}"),
            (0, actor.find("hand").unwrap() as u32 + 1),
            to,
        )
    };
    assert!(rename("palm").is_ok());
    assert!(rename("foot").is_err());
}

#[test]
fn component_group_rename_visits_events_named_like_actions() {
    let path = "BP/entities/demo.json";
    let source = json!({"format_version":"1.21.130","minecraft:entity":{"description":{"identifier":"demo:actor"},"component_groups":{"demo:g":{}},"events":{
        "add":{"add":{"component_groups":["demo:g"]}},
        "remove":{"remove":{"component_groups":["demo:g"]}}
    }}}).to_string();
    let analysis = analysis(vec![(path, source.clone())]);
    let plan = analysis
        .semantic_rename_plan(
            &format!("{ROOT}/{path}"),
            (0, source.find("demo:g").unwrap() as u32 + 2),
            "demo:new",
        )
        .unwrap();
    assert_eq!(plan.changes[0].source, source.replace("demo:g", "demo:new"));
}

#[test]
fn property_rename_rejects_a_collision_on_another_shared_owner() {
    let animation = json!({"format_version":"1.8.0","animations":{"animation.demo":{"bones":{"root":{"rotation":["q.property('demo:mode')",0,0]}}}}}).to_string();
    let actor = entity_with_properties("demo:actor", "q.is_alive");
    let other =
        entity_with_properties("demo:other", "q.is_alive").replace("demo:mode", "demo:changed");
    let analysis = analysis(vec![
        ("RP/entity/demo.json", client("q.is_alive")),
        (
            "RP/entity/other.json",
            client("q.is_alive").replace("demo:actor", "demo:other"),
        ),
        ("BP/entities/demo.json", actor.clone()),
        ("BP/entities/other.json", other),
        ("RP/animations/demo.json", animation),
    ]);
    let rename = |to| {
        analysis.semantic_rename_plan(
            &format!("{ROOT}/BP/entities/demo.json"),
            (0, actor.find("demo:mode").unwrap() as u32 + 2),
            to,
        )
    };
    assert!(rename("demo:fresh").is_ok());
    assert!(rename("demo:changed").is_err());
}

#[test]
fn translation_rename_keeps_the_last_byte_of_an_unfinished_json_string_in_range() {
    let lang = "RP/texts/en_US.lang";
    let file = "RP/ui/demo.json";
    let analysis = analysis(vec![
        (lang, "demo.key=Name\n".into()),
        (file, r#"{"label":"demo.key"#.into()),
    ]);
    let plan = analysis
        .semantic_rename_plan(&format!("{ROOT}/{lang}"), (0, 3), "demo.new")
        .unwrap();
    assert_eq!(
        plan.changes
            .iter()
            .find(|c| c.path == file)
            .map(|c| c.source.as_str()),
        Some(r#"{"label":"demo.new"#)
    );
}

#[test]
fn bone_rename_rejects_merging_render_selectors_or_creating_patterns() {
    let path = "RP/models/entity/demo.geo.json";
    let geometry = json!({"format_version":"1.12.0","minecraft:geometry":[{"description":{"identifier":"geometry.demo"},"bones":[{"name":"head"}]}]}).to_string();
    let mut actor: serde_json::Value = serde_json::from_str(&client("q.is_alive")).unwrap();
    actor["minecraft:client_entity"]["description"]["render_controllers"] =
        json!(["controller.render.demo"]);
    for (parts, target) in [
        (json!({"head":"1","Head":"0"}), "head"),
        (json!({"head":"1","Head":"0"}), "skull"),
        (json!({"head":"1","SKULL":"0"}), "skull"),
        (json!({"head":"1"}), "skull*"),
    ] {
        let render =
            json!({"format_version":"1.8.0","render_controllers":{"controller.render.demo":{
                "part_visibility":[parts]
            }}})
            .to_string();
        let controller = "RP/render_controllers/demo.json";
        let offset = render
            .find("Head")
            .unwrap_or_else(|| render.find("head").unwrap());
        let analysis = analysis(vec![
            (path, geometry.clone()),
            ("RP/entity/demo.json", actor.to_string()),
            (controller, render),
        ]);
        assert!(analysis
            .semantic_rename_plan(
                &format!("{ROOT}/{controller}"),
                (0, offset as u32 + 1),
                target
            )
            .is_err());
    }
}

#[test]
fn local_temporary_names_map_back_into_the_script() {
    let source = client("t.speed=1;v.speed=temp.speed;");
    let uri = format!("{ROOT}/RP/entity/demo.json");
    let mut a = analysis(vec![("RP/entity/demo.json", source.clone())]);
    a.open_document(uri.clone(), "json".into(), 1, source.clone(), false);
    let offset = source.find("t.speed").unwrap() + 2;
    let found = a
        .linked_ranges(lsp_types::TextDocumentPositionParams::new(
            lsp_types::TextDocumentIdentifier::new(uri.parse().unwrap()),
            lsp_types::Position::new(0, offset as u32),
        ))
        .unwrap();
    assert_eq!(found.ranges.len(), 2);
    assert_eq!(
        found.ranges[1].start.character as usize,
        source.rfind("speed").unwrap()
    );
}

mod molang_version_gating_tests {
    use super::*;
    use salp_molang::{execute, MapHost, MolangVersion};

    fn block_with_condition(format_version: &str, condition: serde_json::Value) -> String {
        json!({
            "format_version": format_version,
            "minecraft:block": {
                "description": {
                    "identifier": "demo:lamp",
                    "states": { "demo:lit": [false, true] }
                },
                "permutations": [{
                    "condition": condition,
                    "components": {}
                }]
            }
        })
        .to_string()
    }

    fn entity_with_molang(format_version: &str, expr: serde_json::Value) -> String {
        json!({
            "format_version": format_version,
            "minecraft:client_entity": {
                "description": {
                    "identifier": "demo:actor",
                    "scripts": {
                        "pre_animation": [expr]
                    }
                }
            }
        })
        .to_string()
    }

    fn first_embedded_eval(path: &str, source: String) -> (MolangVersion, f64) {
        let uri = format!("{ROOT}/{path}");
        let mut a = analysis(vec![(path, source.clone())]);
        a.open_document(uri.clone(), "json".into(), 1, source, false);
        let snapshot = a.document(&uri).unwrap().effective_snapshot();
        let entry = &snapshot.embedded_molang()[0];
        let mut host = MapHost::default();
        (
            entry.parsed.expression.version(),
            execute(&entry.parsed.expression, &mut host).number(),
        )
    }

    fn molang_finding_codes(path: &str, source: String) -> Vec<String> {
        let uri = format!("{ROOT}/{path}");
        let mut a = analysis(vec![(path, source.clone())]);
        a.open_document(uri.clone(), "json".into(), 1, source, false);
        let (_, file) = a.findings_at(&uri, None).unwrap();
        file.findings
            .into_iter()
            .filter_map(|f| f.code.map(|c| c.into_owned()))
            .filter(|code| code.starts_with("salp::molang::"))
            .collect()
    }

    #[test]
    fn format_version_controls_ternary_associativity_and_reparse_on_edit() {
        let expr = json!("1 ? 2 : 3 ? 4 : 5");
        let v4_source = block_with_condition("1.18.0", expr.clone());
        let v5_source = block_with_condition("1.18.10", expr);

        assert_eq!(
            first_embedded_eval("BP/blocks/demo.json", v4_source.clone()),
            (MolangVersion::V4, 4.0)
        );
        assert_eq!(
            first_embedded_eval("BP/blocks/demo.json", v5_source.clone()),
            (MolangVersion::V5, 2.0)
        );

        // Editing only `format_version` must invalidate EmbeddedParses and reparse.
        let uri = format!("{ROOT}/BP/blocks/demo.json");
        let mut a = analysis(vec![("BP/blocks/demo.json", v4_source.clone())]);
        a.open_document(uri.clone(), "json".into(), 1, v4_source, false);
        let first_doc = a
            .document(&uri)
            .unwrap()
            .effective_snapshot()
            .embedded_molang()[0]
            .parsed
            .expression
            .clone();
        assert_eq!(first_doc.version(), MolangVersion::V4);
        assert_eq!(execute(&first_doc, &mut MapHost::default()).number(), 4.0);

        a.open_document(uri.clone(), "json".into(), 2, v5_source, false);
        let second_doc = a
            .document(&uri)
            .unwrap()
            .effective_snapshot()
            .embedded_molang()[0]
            .parsed
            .expression
            .clone();
        assert_eq!(second_doc.version(), MolangVersion::V5);
        assert_eq!(execute(&second_doc, &mut MapHost::default()).number(), 2.0);
    }

    #[test]
    fn format_version_controls_logic_and_comparison_precedence() {
        let logic = json!("0 && 1 || 1");
        assert_eq!(
            first_embedded_eval(
                "BP/blocks/demo.json",
                block_with_condition("1.18.10", logic.clone())
            ),
            (MolangVersion::V5, 0.0)
        );
        assert_eq!(
            first_embedded_eval(
                "BP/blocks/demo.json",
                block_with_condition("1.18.20", logic)
            ),
            (MolangVersion::V6, 1.0)
        );

        let comparison = json!("1 < 2 == 1");
        assert_eq!(
            first_embedded_eval(
                "BP/blocks/demo.json",
                block_with_condition("1.18.10", comparison.clone())
            ),
            (MolangVersion::V5, 0.0)
        );
        assert_eq!(
            first_embedded_eval(
                "BP/blocks/demo.json",
                block_with_condition("1.18.20", comparison)
            ),
            (MolangVersion::V6, 1.0)
        );
    }

    #[test]
    fn format_version_controls_negative_division() {
        let expr = json!("5 / -1");
        assert_eq!(
            first_embedded_eval(
                "BP/blocks/demo.json",
                block_with_condition("1.19.50", expr.clone())
            ),
            (MolangVersion::V6, 5.0)
        );
        assert_eq!(
            first_embedded_eval("BP/blocks/demo.json", block_with_condition("1.19.60", expr)),
            (MolangVersion::V7, -5.0)
        );
    }

    #[test]
    fn format_version_gates_block_property_and_block_state_queries() {
        let v9_prop = molang_finding_codes(
            "BP/blocks/demo.json",
            block_with_condition("1.20.10", json!("q.block_property('demo:lit')")),
        );
        assert!(
            !v9_prop.contains(&"salp::molang::embedded::query_unavailable".to_owned()),
            "1.20.10 block_property: {v9_prop:?}"
        );
        let v9_state = molang_finding_codes(
            "BP/blocks/demo.json",
            block_with_condition("1.20.10", json!("q.block_state('demo:lit')")),
        );
        assert!(
            !v9_state.contains(&"salp::molang::embedded::query_unavailable".to_owned()),
            "1.20.10 block_state: {v9_state:?}"
        );

        let v10_prop = molang_finding_codes(
            "BP/blocks/demo.json",
            block_with_condition("1.20.40", json!("q.block_property('demo:lit')")),
        );
        assert!(
            v10_prop.contains(&"salp::molang::embedded::query_unavailable".to_owned()),
            "1.20.40 block_property: {v10_prop:?}"
        );
        let v10_state = molang_finding_codes(
            "BP/blocks/demo.json",
            block_with_condition("1.20.40", json!("q.block_state('demo:lit')")),
        );
        assert!(
            !v10_state.contains(&"salp::molang::embedded::query_unavailable".to_owned()),
            "1.20.40 block_state: {v10_state:?}"
        );
    }

    #[test]
    fn format_version_gates_removed_1_20_50_actor_queries() {
        for query in ["q.is_scenting", "q.dash_cooldown_progress"] {
            let v10 = molang_finding_codes(
                "RP/entity/demo.json",
                entity_with_molang("1.20.40", json!(query)),
            );
            assert!(
                !v10.contains(&"salp::molang::embedded::query_unavailable".to_owned()),
                "1.20.40 {query}: {v10:?}"
            );

            let v11 = molang_finding_codes(
                "RP/entity/demo.json",
                entity_with_molang("1.20.50", json!(query)),
            );
            assert!(
                v11.contains(&"salp::molang::embedded::query_unavailable".to_owned()),
                "1.20.50 {query}: {v11:?}"
            );
        }
    }

    #[test]
    fn versioned_expression_object_overrides_document_format_version() {
        let v4_override = entity_with_molang(
            "1.21.100",
            json!({"expression": "1 ? 2 : 3 ? 4 : 5", "version": 4}),
        );
        let v5_override = entity_with_molang(
            "1.21.100",
            json!({"expression": "1 ? 2 : 3 ? 4 : 5", "version": 5}),
        );

        let uri = format!("{ROOT}/RP/entity/demo.json");
        let mut a = analysis(vec![("RP/entity/demo.json", v4_override.clone())]);
        a.open_document(uri.clone(), "json".into(), 1, v4_override, false);
        let first_entry = &a
            .document(&uri)
            .unwrap()
            .effective_snapshot()
            .embedded_molang()[0];
        assert_eq!(first_entry.embedded.version, Some(4));
        assert_eq!(first_entry.parsed.expression.version(), MolangVersion::V4);
        assert_eq!(
            execute(&first_entry.parsed.expression, &mut MapHost::default()).number(),
            4.0
        );

        // Editing `"version": 4` to `"version": 5` reparses the same expression text.
        a.open_document(uri.clone(), "json".into(), 2, v5_override, false);
        let second_entry = &a
            .document(&uri)
            .unwrap()
            .effective_snapshot()
            .embedded_molang()[0];
        assert_eq!(second_entry.embedded.version, Some(5));
        assert_eq!(second_entry.parsed.expression.version(), MolangVersion::V5);
        assert_eq!(
            execute(&second_entry.parsed.expression, &mut MapHost::default()).number(),
            2.0
        );

        // Versioned object also overrides query availability against a 1.21.100 document.
        let v10_query = molang_finding_codes(
            "RP/entity/demo.json",
            entity_with_molang(
                "1.21.100",
                json!({"expression": "q.is_scenting", "version": 10}),
            ),
        );
        assert!(
            !v10_query.contains(&"salp::molang::embedded::query_unavailable".to_owned()),
            "{v10_query:?}"
        );
    }

    #[test]
    fn project_target_version_applies_when_format_version_is_missing_or_invalid() {
        let missing_fv = json!({
            "minecraft:client_entity": {
                "description": {
                    "identifier": "demo:actor",
                    "scripts": { "pre_animation": ["1 ? 2 : 3 ? 4 : 5"] }
                }
            }
        })
        .to_string();
        let invalid_fv = json!({
            "format_version": "not-a-version",
            "minecraft:client_entity": {
                "description": {
                    "identifier": "demo:actor",
                    "scripts": { "pre_animation": ["1 ? 2 : 3 ? 4 : 5"] }
                }
            }
        })
        .to_string();

        for (name, source) in [("missing", missing_fv), ("invalid", invalid_fv)] {
            let mut a = Analysis::try_new().unwrap();
            a.install_project(WorkspaceSnapshot {
                root_uri: ROOT.into(),
                config_source:
                    r#"{"name":"Molang","targetVersion":"1.18.0","packs":{"behaviorPack":"BP","resourcePack":"RP"}}"#
                        .into(),
                files: vec![WorkspaceFileEntry {
                    bytes: None,
                    path: "RP/entity/demo.json".into(),
                    source: source.clone().into(),
                }],
                revision: 0,
            })
            .unwrap();
            let uri = format!("{ROOT}/RP/entity/demo.json");
            a.open_document(uri.clone(), "json".into(), 1, source, false);
            let entry = &a
                .document(&uri)
                .unwrap()
                .effective_snapshot()
                .embedded_molang()[0];
            assert_eq!(
                entry.parsed.expression.version(),
                MolangVersion::V4,
                "{name}"
            );
            assert_eq!(
                execute(&entry.parsed.expression, &mut MapHost::default()).number(),
                4.0,
                "{name}"
            );
        }
    }

    #[test]
    fn legacy_frozen_resource_format_versions_do_not_downgrade_modern_molang() {
        // Modern client entities (`1.10.0`), particles (`1.10.0`), and client
        // animations (`1.8.0`) keep frozen schema format_versions while Molang
        // follows project targetVersion (or LATEST when unconstrained).
        let client_entity = entity_with_molang("1.10.0", json!("math.ease_in_quad(0, 1, 0.5)"));
        assert!(
            molang_finding_codes("RP/entity/demo.json", client_entity).is_empty(),
            "1.10.0 client entity should allow modern math functions"
        );
        assert_eq!(
            first_embedded_eval(
                "RP/entity/demo.json",
                entity_with_molang("1.10.0", json!("1 ? 2 : 3 ? 4 : 5"))
            ),
            (MolangVersion::LATEST, 2.0)
        );

        let particle = json!({
            "format_version": "1.10.0",
            "particle_effect": {
                "description": {
                    "identifier": "demo:spark",
                    "basic_render_parameters": {
                        "material": "particles_alpha",
                        "texture": "textures/particle/particles"
                    }
                },
                "components": {
                    "minecraft:emitter_lifetime_once": {
                        "active_time": "math.ease_in_quad(0, 1, 0.5)"
                    }
                }
            }
        })
        .to_string();
        assert!(
            molang_finding_codes("RP/particles/spark.json", particle).is_empty(),
            "1.10.0 particle should allow modern math functions"
        );

        // An explicit versioned object still forces V0 on a 1.10.0 client entity.
        assert_eq!(
            first_embedded_eval(
                "RP/entity/demo.json",
                entity_with_molang(
                    "1.10.0",
                    json!({"expression": "1 ? 2 : 3 ? 4 : 5", "version": 0})
                )
            ),
            (MolangVersion::V0, 4.0)
        );

        // A 1.16.100 behavior-pack block still respects its document format_version.
        assert_eq!(
            first_embedded_eval(
                "BP/blocks/demo.json",
                block_with_condition("1.16.100", json!("1 ? 2 : 3 ? 4 : 5"))
            ),
            (MolangVersion::V0, 4.0)
        );
    }
}
