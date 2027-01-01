use std::collections::BTreeMap;

use salp_mcfunction::{validate_line, CommandCatalog, EmptySchemaProvider, SchemaValueProvider};
use salp_text::Severity;
use serde_json::{json, Value};

struct Provider;

#[test]
fn selector_negation_follows_the_argument_definition() {
    let catalog = CommandCatalog::bundled().unwrap();
    let diagnostics = validate_line("testfor @e[x=!1]", &catalog, &EmptySchemaProvider);
    assert!(
        diagnostics
            .iter()
            .any(|d| d.severity == Severity::Error && d.message.contains("!1")),
        "{diagnostics:?}"
    );
    for line in ["testfor @e[x=1]", "testfor @e[tag=!hidden]"] {
        let diagnostics = validate_line(line, &catalog, &EmptySchemaProvider);
        assert!(diagnostics.is_empty(), "{line}: {diagnostics:?}");
    }
}

#[test]
fn selectors_and_gamemode_accept_every_game_mode() {
    let catalog = CommandCatalog::bundled().unwrap();
    for mode in [
        "survival",
        "s",
        "0",
        "creative",
        "c",
        "1",
        "adventure",
        "a",
        "2",
        "spectator",
        "default",
        "d",
    ] {
        let line = format!("testfor @a[m={mode}]");
        let negated = format!("testfor @a[m=!{mode},m=!creative]");
        let command = format!("gamemode {mode} @s");
        for line in [line, negated, command] {
            let diagnostics = validate_line(&line, &catalog, &EmptySchemaProvider);
            assert!(diagnostics.is_empty(), "{line}: {diagnostics:?}");
        }
    }
    for line in [
        "testfor @a[m=spectate]",
        "testfor @a[m=!spectate]",
        "gamemode spectate @s",
    ] {
        let diagnostics = validate_line(line, &catalog, &EmptySchemaProvider);
        assert_eq!(diagnostics.len(), 1, "{line}: {diagnostics:?}");
    }
}

#[test]
fn nested_selector_fields_follow_their_definitions() {
    let catalog = CommandCatalog::bundled().unwrap();
    for (filter, invalid) in [
        ("hasitem={item=stick,data=!1}", "!1"),
        ("hasitem=[{item=stick},{item=!apple}]", "!apple"),
        ("hasitem={item=stick,data=many}", "many"),
        ("hasitem={item=stick,amount=1}", "amount"),
    ] {
        let line = format!("testfor @e[{filter}]");
        let diagnostics = validate_line(&line, &catalog, &EmptySchemaProvider);
        let [diagnostic] = &diagnostics[..] else {
            panic!("{line}: {diagnostics:?}");
        };
        assert_eq!(diagnostic.severity, Severity::Error, "{line}");
        assert_eq!(&line[diagnostic.range.clone()], invalid, "{diagnostic:?}");
    }
    for filter in [
        "hasitem={item=minecraft:stick,data=-1,quantity=!1..,location=slot.hotbar,slot=!0..8}",
        "hasitem=[{item=stick, quantity=0}, {item=\"apple\"}]",
        "hasitem={}",
        "scores={mana=!0}",
        "has_property={demo:on=!true}",
        "haspermission={camera=enabled}",
    ] {
        let line = format!("testfor @e[{filter}]");
        let diagnostics = validate_line(&line, &catalog, &EmptySchemaProvider);
        assert!(diagnostics.is_empty(), "{line}: {diagnostics:?}");
    }
}

#[test]
fn hasitem_accepts_items_the_item_list_does_not_have() {
    struct Items;
    impl SchemaValueProvider for Items {
        fn schema_values(&self, _reference: &str) -> Vec<String> {
            vec!["minecraft:stick".into()]
        }
        fn schema_values_are_complete(&self, _reference: &str) -> bool {
            true
        }
    }
    let catalog = CommandCatalog::bundled().unwrap();
    let line = "testfor @e[hasitem={item=demo:goblin_spawn_egg,location=slot.hotbar}]";
    let diagnostics = validate_line(line, &catalog, &Items);
    assert!(diagnostics.is_empty(), "{diagnostics:?}");
}

#[test]
fn trailing_message_arguments_consume_every_word() {
    let catalog = CommandCatalog::bundled().unwrap();
    for line in [
        "say Hello wonderful world",
        "tell @a World Loaded",
        "msg @s Hello wonderful world",
        "w @s Hello wonderful world",
        "title @a title Hello wonderful world",
        "execute as @s run tell @a World Loaded",
    ] {
        let diagnostics = validate_line(line, &catalog, &EmptySchemaProvider);
        assert!(diagnostics.is_empty(), "{line}: {diagnostics:?}");
    }
    assert!(!validate_line("tag @s add example extra", &catalog, &EmptySchemaProvider).is_empty());
}

#[test]
fn scoreboard_wildcards_are_declared_without_allowing_tag_wildcards() {
    let catalog = CommandCatalog::bundled().unwrap();
    for line in [
        "scoreboard players reset * id",
        "scoreboard players set * id 0",
    ] {
        let diagnostics = validate_line(line, &catalog, &EmptySchemaProvider);
        assert!(diagnostics.is_empty(), "{line}: {diagnostics:?}");
    }
    assert!(
        validate_line("tag * remove example", &catalog, &EmptySchemaProvider)
            .iter()
            .any(|diagnostic| diagnostic.severity == Severity::Error)
    );
}

#[test]
fn legacy_gamerules_remain_available() {
    let catalog = CommandCatalog::bundled().unwrap();
    for line in ["gamerule spawnradius 0", "gamerule doinsomnia false"] {
        assert!(
            validate_line(line, &catalog, &EmptySchemaProvider).is_empty(),
            "{line}"
        );
    }
}

#[test]
fn relative_rotations_do_not_relax_other_numbers() {
    let catalog = CommandCatalog::bundled().unwrap();
    for line in ["tp ~ ~ ~ ~270 ~", "teleport @s ~ ~ ~ ~90 ~"] {
        let diagnostics = validate_line(line, &catalog, &EmptySchemaProvider);
        assert!(diagnostics.is_empty(), "{line}: {diagnostics:?}");
    }
    for line in [
        "tp ~ ~ ~ ^90 ~",
        "tp ~ ~ ~ ~oops ~",
        "gamerule spawnradius ~1",
    ] {
        assert!(
            !validate_line(line, &catalog, &EmptySchemaProvider).is_empty(),
            "{line}"
        );
    }
}

#[test]
fn quoted_schema_backed_strings_are_matched_as_values() {
    let catalog = CommandCatalog::bundled().unwrap();
    let provider = |reference: &str| {
        if reference.ends_with("#/definitions/structure_identifiers") {
            vec!["items/example".into()]
        } else {
            Vec::new()
        }
    };
    for value in ["items/example", "\"items/example\""] {
        let line = format!("structure load {value} ~ ~ ~");
        let diagnostics = validate_line(&line, &catalog, &provider);
        assert!(diagnostics.is_empty(), "{line}: {diagnostics:?}");
    }
    assert!(!validate_line("structure load \"missing\" ~ ~ ~", &catalog, &provider).is_empty());
}

#[test]
fn summon_and_ride_events_have_to_be_declared() {
    struct Events;
    impl SchemaValueProvider for Events {
        fn schema_values(&self, reference: &str) -> Vec<String> {
            if self.schema_values_are_complete(reference) {
                vec!["example:spawn".into()]
            } else {
                Vec::new()
            }
        }
        fn schema_values_are_complete(&self, reference: &str) -> bool {
            reference.ends_with("bedrock/schema/general/reference/entityEvent.json")
        }
    }
    for version in ["1.17.0", "1.26.50"] {
        let catalog = CommandCatalog::for_context(
            &salp_project_config::RequiresContext::with_target_version(version),
        )
        .unwrap();
        let rotation = if version == "1.17.0" { "" } else { "0 0 " };
        for line in [
            format!("summon minecraft:pig ~ ~ ~ {rotation}example:spawn"),
            "ride @s summon_rider minecraft:pig example:spawn".into(),
        ] {
            assert!(validate_line(&line, &catalog, &Events).is_empty(), "{line}");
        }
        let line = format!("summon minecraft:pig ~ ~ ~ {rotation}example:missing");
        let diagnostics = validate_line(&line, &catalog, &Events);
        assert_eq!(diagnostics.len(), 1, "{line}: {diagnostics:?}");
        assert_eq!(diagnostics[0].severity, Severity::Warning);
        assert!(diagnostics[0].message.contains("Unknown entity event"));
    }
}
impl SchemaValueProvider for Provider {
    fn schema_values(&self, reference: &str) -> Vec<String> {
        if reference.ends_with("entityTag.json") {
            vec!["marked".into()]
        } else if reference.ends_with("scoreboardObjective.json") {
            vec!["mana".into()]
        } else {
            Vec::new()
        }
    }

    fn reference_values(&self, queries: &[salp_bedrock_catalog::IndexQuery]) -> Vec<String> {
        match queries.first().map(|query| query.key.as_str()) {
            Some("entityTag") => vec!["marked".into()],
            Some("scoreboardObjective") => vec!["mana".into()],
            _ => Vec::new(),
        }
    }

    fn block_states(&self, block: &str) -> BTreeMap<String, Vec<Value>> {
        if block == "demo:lamp" {
            BTreeMap::from([
                ("demo:on".into(), vec![json!(true), json!(false)]),
                ("demo:facing".into(), vec![json!("north"), json!("east")]),
            ])
        } else {
            BTreeMap::new()
        }
    }
}

#[test]
fn malformed_score_ranges_are_errors_on_the_range() {
    let catalog = CommandCatalog::bundled().unwrap();
    for range in ["...1", "0..1..2", "1.0", "-", "1...", "!0..1..2"] {
        for prefix in ["testfor ", "execute as @s run testfor "] {
            let line = format!("  {prefix}@s[scores= {{ mana = {range} }}]");
            let diagnostics = validate_line(&line, &catalog, &Provider);
            assert_eq!(diagnostics.len(), 1, "{line}: {diagnostics:?}");
            let diagnostic = &diagnostics[0];
            assert_eq!(diagnostic.severity, Severity::Error);
            assert!(diagnostic.message.contains("Invalid score range"));
            let start = line.find(range).unwrap();
            assert_eq!(diagnostic.range.start, start);
            assert_eq!(diagnostic.range.end, start + range.len());
        }
    }
}

#[test]
fn valid_score_ranges_and_other_structured_selectors_still_pass() {
    let catalog = CommandCatalog::bundled().unwrap();
    for range in ["0", "-1", "0..", "..1", "-10..-1", "!..-1", "..", "!0..1"] {
        let line = format!("testfor @s[scores={{mana={range}}}]");
        assert!(
            validate_line(&line, &catalog, &Provider).is_empty(),
            "{line}"
        );
    }
    for line in [
        "testfor @s[scores={}]",
        "testfor @s[hasitem={item=stick,quantity=1..}]",
        "testfor @s[hasitem=[{item=stick},{item=diamond}]]",
    ] {
        assert!(
            validate_line(line, &catalog, &Provider).is_empty(),
            "{line}"
        );
    }
}

#[test]
fn unknown_tags_and_objectives_are_warnings() {
    let catalog = CommandCatalog::bundled().unwrap();
    for (line, unknown, kind) in [
        ("testfor @s[tag=typo]", "typo", "tag"),
        ("testfor @s[tag=!typo]", "typo", "tag"),
        (
            "testfor @s[scores={mana=1,typo=2}]",
            "typo",
            "scoreboard objective",
        ),
        ("tag @s remove typo", "typo", "tag"),
        (
            "scoreboard players set @s typo 1",
            "typo",
            "scoreboard objective",
        ),
        (
            "execute if score @s typo matches 1 run say hi",
            "typo",
            "scoreboard objective",
        ),
    ] {
        let diagnostics = validate_line(line, &catalog, &Provider);
        assert_eq!(diagnostics.len(), 1, "{line}: {diagnostics:?}");
        assert_eq!(
            diagnostics[0].severity,
            Severity::Warning,
            "{line}: {diagnostics:?}"
        );
        assert_eq!(
            diagnostics[0].message,
            format!("Unknown {kind} \"{unknown}\"")
        );
    }
    for line in [
        "testfor @s[tag=!marked,scores={mana=1}]",
        "testfor @s[tag=]",
        "testfor @s[tag=!]",
        "scoreboard players set @s mana 1",
        "tag @s remove marked",
    ] {
        assert!(
            validate_line(line, &catalog, &Provider).is_empty(),
            "{line}"
        );
    }
}

#[test]
fn unknown_block_state_names_and_values_are_warnings() {
    let catalog = CommandCatalog::bundled().unwrap();
    for line in [
        "setblock ~ ~ ~ demo:lamp[\"demo:typo\"=true]",
        "setblock ~ ~ ~ demo:lamp [\"demo:typo\"=true]",
        "execute if block ~ ~ ~ demo:lamp[\"demo:typo\"=true] run say hi",
        "setblock ~ ~ ~ demo:lamp[\"demo:on\"=\"true\"]",
        "setblock ~ ~ ~ demo:lamp[\"demo:facing\"=\"south\"]",
    ] {
        let diagnostics = validate_line(line, &catalog, &Provider);
        assert_eq!(diagnostics.len(), 1, "{line}: {diagnostics:?}");
        assert_eq!(diagnostics[0].severity, Severity::Warning);
        assert!(diagnostics[0].message.contains("block state"));
    }
    for line in [
        "setblock ~ ~ ~ demo:lamp[\"demo:on\"=true,\"demo:facing\"=\"east\"]",
        "setblock ~ ~ ~ demo:lamp[]",
    ] {
        assert!(
            validate_line(line, &catalog, &Provider).is_empty(),
            "{line}"
        );
    }
}

#[test]
fn unavailable_schema_data_does_not_warn() {
    let catalog = CommandCatalog::bundled().unwrap();
    for line in [
        "testfor @s[tag=typo,scores={typo=1}]",
        "setblock ~ ~ ~ demo:lamp[\"demo:typo\"=true]",
    ] {
        assert!(
            validate_line(line, &catalog, &EmptySchemaProvider).is_empty(),
            "{line}"
        );
    }
}

#[test]
fn document_diagnostics_preserve_utf16_ranges() {
    let line = "  testfor @s[tag=😀,scores={mana=...1}]";
    let source = format!("# preceding line\n{line}\n");
    let service = salp_mcfunction::McfunctionLanguageService::default();
    let diagnostics = service.diagnostics(&source);
    assert_eq!(diagnostics.len(), 1, "{diagnostics:?}");
    let diagnostic = &diagnostics[0];
    assert_eq!(
        diagnostic.severity,
        Some(lsp_types::DiagnosticSeverity::ERROR)
    );
    let start = line[..line.find("...1").unwrap()].encode_utf16().count() as u32;
    assert_eq!(diagnostic.range.start, lsp_types::Position::new(1, start));
    assert_eq!(diagnostic.range.end, lsp_types::Position::new(1, start + 4));
}

#[test]
fn unknown_objective_does_not_prevent_parsing_nested_block_states() {
    let line = "execute if score @s typo matches 1 run setblock ~ ~ ~ demo:lamp[\"demo:on\"=true]";
    let diagnostics = validate_line(line, &CommandCatalog::bundled().unwrap(), &Provider);
    assert_eq!(diagnostics.len(), 1, "{diagnostics:?}");
    assert_eq!(diagnostics[0].severity, Severity::Warning);
    assert_eq!(
        diagnostics[0].message,
        "Unknown scoreboard objective \"typo\""
    );
}

fn repeated_catalog() -> CommandCatalog {
    CommandCatalog::from_jsonc(
        r#"{"vanilla":[{"commands":[{"commandName":"pick","arguments":[
            {"argumentName":"choice","type":"string","allowMultiple":true,
             "additionalData":{"values":["a","b"]}},
            {"argumentName":"count","description":"How many to pick.","type":"number"}
        ]}]}]}"#,
        &salp_project_config::RequiresContext::modern_default(),
    )
    .unwrap()
}

#[test]
fn repeated_arguments_leave_later_words_to_the_next_argument() {
    let catalog = repeated_catalog();
    for line in ["pick a 3", "pick a b a 3", "pick \"a\" b 3"] {
        let diagnostics = validate_line(line, &catalog, &EmptySchemaProvider);
        assert!(diagnostics.is_empty(), "{line}: {diagnostics:?}");
    }
    for line in ["pick a c", "pick a 3 extra"] {
        assert!(
            !validate_line(line, &catalog, &EmptySchemaProvider).is_empty(),
            "{line}"
        );
    }
}

#[test]
fn quoted_values_bind_without_a_schema_provider() {
    let catalog = repeated_catalog();
    let description =
        salp_mcfunction::hover_description_for_token(&["pick", "\"a\"", "3"], 2, &catalog, None);
    assert_eq!(description.as_deref(), Some("How many to pick."));
}

#[test]
fn command_audit_relative_coordinates_need_numeric_offsets() {
    let catalog = CommandCatalog::bundled().unwrap();
    for line in [
        "setworldspawn ~oops ~ ~",
        "setworldspawn ^oops ^ ^",
        "setworldspawn ~NaN ~ ~",
    ] {
        assert!(
            !validate_line(line, &catalog, &EmptySchemaProvider).is_empty(),
            "{line}"
        );
    }
    for line in ["setworldspawn ~-2.5 ~ ~", "setworldspawn ^0.2 ^ ^"] {
        assert!(
            validate_line(line, &catalog, &EmptySchemaProvider).is_empty(),
            "{line}"
        );
    }
}

#[test]
fn command_audit_numbers_must_be_finite() {
    let catalog = CommandCatalog::bundled().unwrap();
    for duration in ["NaN", "inf", "-inf", "1e999"] {
        assert!(
            !validate_line(
                &format!("weather clear {duration}"),
                &catalog,
                &EmptySchemaProvider
            )
            .is_empty(),
            "{duration}"
        );
    }
    assert!(validate_line("weather clear 120", &catalog, &EmptySchemaProvider).is_empty());
}

#[test]
fn command_audit_quoted_tags_use_their_decoded_value() {
    let catalog = CommandCatalog::bundled().unwrap();
    for line in [
        r#"testfor @e[tag="marked"]"#,
        r#"testfor @e[tag=!"marked"]"#,
    ] {
        let diagnostics = validate_line(line, &catalog, &Provider);
        assert!(diagnostics.is_empty(), "{line}: {diagnostics:?}");
    }
    assert!(!validate_line(r#"testfor @e[tag="unknown"]"#, &catalog, &Provider).is_empty());
}

#[test]
fn command_audit_selector_entries_require_equals() {
    let catalog = CommandCatalog::bundled().unwrap();
    for line in ["testfor @e[x:1]", "testfor @e[x]"] {
        assert!(
            !validate_line(line, &catalog, &Provider).is_empty(),
            "{line}"
        );
    }
    assert!(validate_line("testfor @e[x=1]", &catalog, &Provider).is_empty());
}

#[test]
fn command_audit_quoted_selector_keys_match_the_catalog() {
    let catalog = CommandCatalog::bundled().unwrap();
    let line = r#"testfor @e["tag" =marked]"#;
    let diagnostics = validate_line(line, &catalog, &Provider);
    assert!(diagnostics.is_empty(), "{diagnostics:?}");
    assert!(!validate_line(r#"testfor @e["unknown"=marked]"#, &catalog, &Provider).is_empty());
}

#[test]
fn command_review_empty_selector_with_spaces_is_valid() {
    let catalog = CommandCatalog::bundled().unwrap();
    for line in ["testfor @e[]", "testfor @e[ ]", "testfor @e[  ]"] {
        let diagnostics = validate_line(line, &catalog, &Provider);
        assert!(diagnostics.is_empty(), "{line} {diagnostics:?}");
    }
}
