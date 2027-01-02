use std::collections::BTreeMap;

use lsp_types::{CompletionItem, CompletionTextEdit, Position};
use salp_bedrock_catalog::{BedrockSchemaValue, ValuePage};
use salp_mcfunction::{completions_at, CommandCatalog, SchemaValueProvider};
use serde_json::{json, Value};

struct Provider;
impl SchemaValueProvider for Provider {
    fn schema_values(&self, reference: &str) -> Vec<String> {
        if reference.contains("scoreboardObjective") {
            vec!["mana".into(), "health".into()]
        } else if reference.contains("item_identifiers") {
            vec!["minecraft:diamond".into()]
        } else if reference.contains("entityTag") {
            vec!["marked".into()]
        } else {
            Vec::new()
        }
    }
    fn reference_values(&self, queries: &[salp_bedrock_catalog::IndexQuery]) -> Vec<String> {
        match queries.first().map(|query| query.key.as_str()) {
            Some("scoreboardObjective") => vec!["mana".into(), "health".into()],
            Some("entityTag") => vec!["marked".into()],
            _ => Vec::new(),
        }
    }
    fn block_states(&self, block: &str) -> BTreeMap<String, Vec<Value>> {
        assert_eq!(block, "demo:lamp");
        BTreeMap::from([
            ("demo:on".into(), vec![json!(true), json!(false)]),
            ("demo:facing".into(), vec![json!("north"), json!("east")]),
            ("demo:level".into(), vec![json!(0), json!(1), json!(2)]),
        ])
    }
}

fn complete(marked: &str) -> (String, Vec<CompletionItem>) {
    let cursor = marked.find('|').unwrap();
    let source = marked.replace('|', "");
    let position = Position::new(0, source[..cursor].encode_utf16().count() as u32);
    let items = completions_at(
        &source,
        position,
        &CommandCatalog::bundled().unwrap(),
        &Provider,
    )
    .items;
    (source, items)
}

fn accepted(marked: &str, label: &str) -> String {
    let (mut source, items) = complete(marked);
    let item = items
        .iter()
        .find(|item| item.label == label)
        .unwrap_or_else(|| panic!("missing {label}: {items:?}"));
    let Some(CompletionTextEdit::Edit(edit)) = &item.text_edit else {
        panic!("missing edit: {item:?}")
    };
    let byte = |col| salp_mcfunction::lsp_character_to_byte_offset(&source, col);
    let range = byte(edit.range.start.character)..byte(edit.range.end.character);
    source.replace_range(range, &edit.new_text);
    source
}

#[test]
fn selector_edits_preserve_negation_delimiters_and_suffix() {
    assert_eq!(
        accepted("testfor @e[ta|,type=pig]", "tag"),
        "testfor @e[tag=,type=pig]"
    );
    assert_eq!(
        accepted("testfor @e[tag=!mar|ked,type=pig]", "marked"),
        "testfor @e[tag=!marked,type=pig]"
    );
    assert_eq!(
        accepted("testfor @e[ta|g=marked]", "tag"),
        "testfor @e[tag=marked]"
    );
}

#[test]
fn nested_selector_maps_and_arrays_use_catalog_fields() {
    assert_eq!(
        accepted("testfor @e[hasitem={it|}]", "item"),
        "testfor @e[hasitem={item=}]"
    );
    assert_eq!(
        accepted(
            "testfor @e[hasitem=[{item=stick},{item=dia|}]]",
            "minecraft:diamond"
        ),
        "testfor @e[hasitem=[{item=stick},{item=minecraft:diamond}]]"
    );
    assert_eq!(
        accepted("testfor @e[scores={health=1, ma|}]", "mana"),
        "testfor @e[scores={health=1, mana=}]"
    );
    assert_eq!(
        accepted("testfor @e[scores={mana=!0|}]", "0"),
        "testfor @e[scores={mana=!0}]"
    );
}

#[test]
fn complete_whitespace_quoted_commas_and_closed_nested_filters() {
    assert_eq!(
        accepted(
            "testfor @e[name=\"a,b]😀\", hasitem=[{item=stick}], ta|]",
            "tag"
        ),
        "testfor @e[name=\"a,b]😀\", hasitem=[{item=stick}], tag=]"
    );
    assert_eq!(
        accepted(
            "execute as @e[hasitem={item=stick, |}] run say hello",
            "quantity"
        ),
        "execute as @e[hasitem={item=stick, quantity=}] run say hello"
    );
    let (_, items) = complete("testfor @e[x=0, |]");
    assert!(!items.iter().any(|item| item.label == "x"));
    assert!(items.iter().any(|item| item.label == "tag"));
    let (_, items) = complete("say @e[|]");
    assert!(
        items.is_empty(),
        "selector suggestions must require a selector argument: {items:?}"
    );
}

#[test]
fn block_state_names_and_typed_values_use_the_preceding_block() {
    assert_eq!(
        accepted("setblock ~ ~ ~ demo:lamp [\"demo:o|\"]", "demo:on"),
        "setblock ~ ~ ~ demo:lamp [\"demo:on\"=]"
    );
    assert_eq!(
        accepted("setblock ~ ~ ~ demo:lamp [\"demo:on\"=t|]", "true"),
        "setblock ~ ~ ~ demo:lamp [\"demo:on\"=true]"
    );
    assert_eq!(
        accepted(
            "execute if block ~ ~ ~ demo:lamp [\"demo:facing\"=\"n|\"] run say yes",
            "\"north\""
        ),
        "execute if block ~ ~ ~ demo:lamp [\"demo:facing\"=\"north\"] run say yes"
    );
    let (_, items) = complete("setblock ~ ~ ~ demo:lamp [\"demo:on\"=true, |]");
    assert!(!items.iter().any(|item| item.label == "demo:on"));
    assert!(items.iter().any(|item| item.label == "demo:facing"));
}

#[test]
fn resolving_block_states_does_not_read_the_domain_again() {
    struct Resolve;
    impl SchemaValueProvider for Resolve {
        fn completion_label(&self) -> Option<&str> {
            Some("true")
        }
        fn schema_values(&self, _: &str) -> Vec<String> {
            Vec::new()
        }
        fn block_states(&self, _: &str) -> BTreeMap<String, Vec<Value>> {
            panic!("the state menu already supplied the whole item")
        }
    }
    let source = r#"setblock ~ ~ ~ demo:lamp ["demo:on"=t"#;
    let position = Position::new(0, source.len() as u32);
    let list = completions_at(
        source,
        position,
        &CommandCatalog::bundled().unwrap(),
        &Resolve,
    );
    assert!(list.items.is_empty());
}

#[test]
fn attached_block_states_complete_names_and_typed_values() {
    for (marked, label, expected) in [
        (
            "setblock 0 0 0 demo:lamp[|]",
            "demo:level",
            "setblock 0 0 0 demo:lamp[\"demo:level\"=]",
        ),
        (
            "setblock 0 0 0 demo:lamp[\"demo:l|evel\"=0] replace",
            "demo:level",
            "setblock 0 0 0 demo:lamp[\"demo:level\"=0] replace",
        ),
        (
            "setblock 0 0 0 demo:lamp[\"demo:level\"=|]",
            "2",
            "setblock 0 0 0 demo:lamp[\"demo:level\"=2]",
        ),
        (
            "setblock 0 0 0 demo:lamp[\"demo:on\"=t|]",
            "true",
            "setblock 0 0 0 demo:lamp[\"demo:on\"=true]",
        ),
        (
            "  execute if block ~ ~ ~ demo:lamp[\"demo:facing\"=\"n|\"] run say yes",
            "\"north\"",
            "  execute if block ~ ~ ~ demo:lamp[\"demo:facing\"=\"north\"] run say yes",
        ),
        (
            "execute as @e[name=\"😀\"] run setblock ~ ~ ~ demo:lamp[\"demo:on\"=true, |]",
            "demo:level",
            "execute as @e[name=\"😀\"] run setblock ~ ~ ~ demo:lamp[\"demo:on\"=true, \"demo:level\"=]",
        ),
    ] {
        assert_eq!(accepted(marked, label), expected, "{marked}");
    }
    let (_, items) = complete("setblock 0 0 0 demo:lamp[\"demo:on\"=true, |]");
    assert!(!items.iter().any(|item| item.label == "demo:on"));
}

#[test]
fn embedded_json_is_resolved_from_argument_types_and_not_message_words() {
    let service = salp_mcfunction::McfunctionLanguageService::default();
    for source in [
        r#"titleraw @s title {"rawtext":[{"text":"hi"}]}"#,
        r#"execute as @s run titleraw @a actionbar {"rawtext": [ { "text": "hi" } ]}"#,
        r#"give @s stone 1 0 {"minecraft:keep_on_death":{}}"#,
        r#"tellraw @a {"rawtext":[{"text":"unfinished"#,
    ] {
        let index = salp_mcfunction::CommandDocument::new(source);
        let arguments = service.embedded_json_arguments(source, &index);
        assert_eq!(arguments.len(), 1, "{source}: {arguments:?}");
        assert!(source[arguments[0].range.clone()].starts_with('{'));
    }
    let source = r#"say tellraw @a {"rawtext":[]}"#;
    let index = salp_mcfunction::CommandDocument::new(source);
    assert!(service.embedded_json_arguments(source, &index).is_empty());
}

#[test]
fn replacement_catalog_controls_nested_fields_without_builtin_names() {
    let catalog = CommandCatalog::from_jsonc(r#"{
        "$completion":{"types":{"boolean":{"values":["true","false"]}}},
        "vanilla":[{
            "commands":[{"commandName":"custom","arguments":[{"type":"selector"}]}],
            "selectorArguments":[{"argumentName":"custom_filter","type":"scoreData","additionalData":{
                "fields":[{"argumentName":"enabled","type":"boolean"}]
            }}]
        }]
    }"#, &salp_project_config::RequiresContext::modern_default()).unwrap();
    let source = "custom @s[custom_filter={enabled=t";
    let items = completions_at(
        source,
        Position::new(0, source.len() as u32),
        &catalog,
        &Provider,
    )
    .items;
    assert_eq!(
        items
            .iter()
            .map(|item| item.label.as_str())
            .collect::<Vec<_>>(),
        ["true"]
    );
}

#[test]
fn custom_json_argument_discovery_obeys_its_schema_reference() {
    use salp_mcfunction::{CommandDocument, McfunctionLanguageService};
    let catalog = CommandCatalog::from_jsonc(
        r#"{"vanilla":[{"commands":[
            {"commandName":"run","arguments":[{"type":"command"}]},
            {"commandName":"custom","arguments":[
                {"argumentName":"payload","type":"jsonData","additionalData":{"schemaReference":"bedrock/schema/general/tellraw.json"}}
            ]}]}]}"#,
        &salp_project_config::RequiresContext::modern_default(),
    )
    .unwrap();
    let service = McfunctionLanguageService::default().with_catalog(catalog);
    let source = r#"run custom {"rawtext": []}"#;
    let arguments = service.embedded_json_arguments(source, &CommandDocument::new(source));
    assert_eq!(arguments.len(), 1);
    assert_eq!(
        arguments[0].schema_reference,
        "bedrock/schema/general/tellraw.json"
    );
}

#[test]
fn completed_inventory_arrays_and_quoted_selector_delimiters_validate() {
    let service = salp_mcfunction::McfunctionLanguageService::default();
    for source in [
        r#"testfor @e[hasitem=[{item=stone},{item=diamond,quantity=1..}],tag=marked]"#,
        r#"testfor @e[name="a,b]",tag=marked]"#,
    ] {
        let diagnostics = service.diagnostics(source);
        assert!(diagnostics.is_empty(), "{source}: {diagnostics:?}");
    }
}

#[test]
fn selector_quote_suffix_and_repeated_negated_fields_remain_valid() {
    assert_eq!(
        accepted(r#"testfor @e[tag="mar|ked,other"]"#, "marked"),
        r#"testfor @e[tag="marked"]"#
    );
    assert_eq!(
        accepted("testfor @e[type=pig,ty|]", "type"),
        "testfor @e[type=pig,type=!]"
    );
    assert_eq!(
        accepted("testfor @e[type=pig,ty|pe=!cow]", "type"),
        "testfor @e[type=pig,type=!cow]"
    );
}

#[test]
fn property_edits_preserve_whitespace_before_existing_equals() {
    for (marked, label, expected) in [
        ("testfor @e[ta|g =marked]", "tag", "testfor @e[tag =marked]"),
        (
            "testfor @e[ta|g\t=marked]",
            "tag",
            "testfor @e[tag\t=marked]",
        ),
        (
            r#"testfor @e["ta|g" =marked]"#,
            "tag",
            r#"testfor @e["tag" =marked]"#,
        ),
        (
            "testfor @e[scores={ma|na =1}]",
            "mana",
            "testfor @e[scores={mana =1}]",
        ),
        (
            r#"setblock ~ ~ ~ demo:lamp ["demo:o|n" =true]"#,
            "demo:on",
            r#"setblock ~ ~ ~ demo:lamp ["demo:on" =true]"#,
        ),
        (
            r#"setblock ~ ~ ~ demo:lamp ["demo:o|n"	=true]"#,
            "demo:on",
            r#"setblock ~ ~ ~ demo:lamp ["demo:on"	=true]"#,
        ),
    ] {
        assert_eq!(accepted(marked, label), expected, "{marked}");
    }
}

#[test]
fn shared_regions_keep_document_and_cursor_offsets() {
    let source = concat!(
        "# 😀 before command regions\r\n",
        "  execute as @e[name=\"😀\"] run titleraw @a title {\"rawtext\": []}\r\n",
        "  give @s stone 1 0 {\"minecraft:keep_on_death\":{}}\n",
    );
    let service = salp_mcfunction::McfunctionLanguageService::default();
    let index = salp_mcfunction::CommandDocument::new(source);
    let arguments = service.embedded_json_arguments(source, &index);
    assert_eq!(arguments.len(), 2);
    assert_eq!(&source[arguments[0].range.clone()], r#"{"rawtext": []}"#);
    assert_eq!(
        &source[arguments[1].range.clone()],
        r#"{"minecraft:keep_on_death":{}}"#
    );
    assert_eq!(
        accepted(
            r#"  execute as @e[name="😀", ta|g =marked] run say hello"#,
            "tag"
        ),
        r#"  execute as @e[name="😀", tag =marked] run say hello"#,
    );
}

struct ReferenceProvider;

impl SchemaValueProvider for ReferenceProvider {
    fn schema_values(&self, _reference: &str) -> Vec<String> {
        Vec::new()
    }

    fn name_page(
        &self,
        reference: Option<&str>,
        queries: &[salp_bedrock_catalog::IndexQuery],
        typed: &str,
        _limit: usize,
    ) -> Option<ValuePage> {
        assert_eq!((reference, queries.len(), typed), (None, 1, "demo:r"));
        assert_eq!(
            (queries[0].kind.as_str(), queries[0].key.as_str()),
            ("item", "identifier")
        );
        Some(ValuePage {
            options: vec![BedrockSchemaValue {
                value: "demo:ruby".into(),
                description: Some("Item · BP/items/ruby.json".into()),
            }],
            has_more: false,
        })
    }

    fn reference_hover(
        &self,
        _schema_reference: Option<&str>,
        queries: &[salp_bedrock_catalog::IndexQuery],
        value: &str,
    ) -> Option<String> {
        (!queries.is_empty() && value == "demo:ruby").then(|| "**Item** `demo:ruby`".into())
    }
}

#[test]
fn salp_reference_on_an_argument_drives_completion_detail_and_hover() {
    let catalog = CommandCatalog::from_jsonc(
        r#"{
        "vanilla":[{"commands":[{"commandName":"gift","arguments":[{
            "argumentName":"item","type":"string",
            "additionalData":{"salpReference":{"kind":"item","key":"identifier"}}
        }]}]}]
    }"#,
        &salp_project_config::RequiresContext::modern_default(),
    )
    .unwrap();
    let source = "gift demo:r";
    let items = completions_at(
        source,
        Position::new(0, source.len() as u32),
        &catalog,
        &ReferenceProvider,
    )
    .items;
    assert_eq!(items.len(), 1, "{items:?}");
    assert_eq!(
        items[0].detail.as_deref(),
        Some("Item · BP/items/ruby.json")
    );

    let hover = salp_mcfunction::hover_at_with_provider(
        "gift demo:ruby",
        Position::new(0, 8),
        &catalog,
        &ReferenceProvider,
    )
    .expect("hover");
    assert_eq!(
        hover.contents,
        lsp_types::HoverContents::Markup(lsp_types::MarkupContent {
            kind: lsp_types::MarkupKind::Markdown,
            value: "**Item** `demo:ruby`".into(),
        })
    );
}

#[test]
fn retained_structure_matches_prefix_parsing_at_unicode_cursor_boundaries() {
    use salp_mcfunction::{CommandDocument, McfunctionLanguageService};
    let service = McfunctionLanguageService::default();
    for line in [
        "  testfor @e[name=\"😀,]=\",tag=!marked,scores={health=1,mana=!0}]",
        "execute as @e[hasitem=[{item=stick},{item=stone,quantity=1}]] run say done",
        "  setblock ~ ~ ~ demo:lamp[\"demo:on\"=true,\"demo:facing\"=\"north\"] replace",
        "testfor @e[hasitem=[{item=stone}, { ",
        "testfor @e[tag=marked, ",
        "testfor @e[scores={health=1, ma ",
    ] {
        let source = format!("# preceding 😀 line\r\n{line}\r\nsay tail\n");
        let index = CommandDocument::new(&source);
        for cursor in (0..=line.len()).filter(|&cursor| line.is_char_boundary(cursor)) {
            let character = line[..cursor].encode_utf16().count() as u32;
            let actual = service
                .completions_with_index(&source, &index, Position::new(1, character), &Provider)
                .items;
            let expected = completions_at(
                &line[..cursor],
                Position::new(0, character),
                service.catalog(),
                &Provider,
            )
            .items;
            let proposals = |items: Vec<CompletionItem>| {
                items
                    .into_iter()
                    .map(|item| (item.label, item.kind, item.insert_text))
                    .collect::<Vec<_>>()
            };
            assert_eq!(
                proposals(actual),
                proposals(expected),
                "{line:?} at byte {cursor}"
            );
        }
    }
}

#[test]
fn retained_selector_validation_preserves_multiline_byte_ranges() {
    use salp_mcfunction::{validate_line, CommandDocument, McfunctionLanguageService};
    let service = McfunctionLanguageService::default();
    for line in [
        "  testfor @e[name=\"😀,]\",scores={mana=bad,health=!1..},unknown=1]",
        "execute as @e[tag=marked,tag=other,scores={=1,mana=}] run say hi",
        "setblock ~ ~ ~ demo:lamp[\"demo:on\"=42,\"unknown\"=true]",
        "testfor @e[scores={mana=bad}, ",
    ] {
        let preamble = "# previous 😀\r\n";
        let source = format!("{preamble}{line}\r\n");
        let actual = service.findings_with_index(&CommandDocument::new(&source), &Provider);
        let mut expected = validate_line(line, service.catalog(), &Provider);
        for finding in &mut expected {
            finding.range.start += preamble.len();
            finding.range.end += preamble.len();
        }
        assert_eq!(actual, expected, "{line}");
    }
}

/// The unfinished map of the second item takes in the text behind its `]`.
#[test]
fn edits_in_an_unfinished_map_only_replace_the_typed_name() {
    assert_eq!(
        accepted(
            "testfor @e[hasitem=[{item=stick},{]haspermission={it|",
            "item"
        ),
        "testfor @e[hasitem=[{item=stick},{]haspermission={item="
    );
    assert_eq!(
        accepted(
            "testfor @e[hasitem=[{item=stick},{]haspermission={\"it|",
            "item"
        ),
        "testfor @e[hasitem=[{item=stick},{]haspermission={\"item\"="
    );
}

#[test]
fn command_audit_quoted_state_prefix_keeps_literal_types() {
    for (key, prefix, value) in [("demo:on", "t", "true"), ("demo:level", "1", "1")] {
        assert_eq!(
            accepted(
                &format!(r#"setblock ~ ~ ~ demo:lamp["{key}"="{prefix}|"]"#),
                value
            ),
            format!(r#"setblock ~ ~ ~ demo:lamp["{key}"={value}]"#)
        );
    }
}

#[test]
fn command_review_quoted_filter_matches_the_replaced_prefix() {
    for (key, prefix, value) in [("demo:on", "t", "true"), ("demo:level", "1", "1")] {
        let marked = format!(r#"setblock ~ ~ ~ demo:lamp["{key}"="{prefix}|"]"#);
        let (source, items) = complete(&marked);
        let item = items.iter().find(|item| item.label == value).unwrap();
        let Some(CompletionTextEdit::Edit(edit)) = &item.text_edit else {
            panic!("{item:?}")
        };
        let typed = &source[edit.range.start.character as usize..marked.find('|').unwrap()];
        assert!(
            item.filter_text
                .as_deref()
                .unwrap_or(&item.label)
                .starts_with(typed),
            "{item:?}"
        );
        assert_eq!(edit.new_text, value);
    }
}
