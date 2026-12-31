//! Integration tests for mcfunction language service.

use lsp_types::Position;
use salp_mcfunction::{
    completions_at, signature_help_at, validate_line, CommandCatalog, EmptySchemaProvider,
    McfunctionLanguageService, SchemaValueProvider,
};
use salp_text::Severity;

struct TestSchemaProvider;

impl SchemaValueProvider for TestSchemaProvider {
    fn schema_values(&self, reference: &str) -> Vec<String> {
        if reference.contains("effectName") {
            return vec!["speed".into(), "slowness".into()];
        }
        Vec::new()
    }
}

#[test]
fn validates_known_good_say_command() {
    let catalog = CommandCatalog::bundled().expect("catalog");
    let diagnostics = validate_line("say hello", &catalog, &EmptySchemaProvider);
    assert!(diagnostics.is_empty(), "{diagnostics:?}");
}

#[test]
fn reports_unknown_command() {
    let catalog = CommandCatalog::bundled().expect("catalog");
    let diagnostics = validate_line("not_a_real_command foo", &catalog, &EmptySchemaProvider);
    assert_eq!(diagnostics.len(), 1);
    assert!(diagnostics[0].message.contains("Unknown command"));
    assert_eq!(diagnostics[0].severity, Severity::Error);
}

#[test]
fn completes_command_names() {
    let catalog = CommandCatalog::bundled().expect("catalog");
    let items = completions_at("sa", Position::new(0, 2), &catalog, &EmptySchemaProvider).items;
    assert!(items.iter().any(|item| item.label == "say"));
}

#[test]
fn signature_help_uses_catalog_arguments_and_documentation() {
    let catalog = CommandCatalog::bundled().expect("catalog");
    let help = signature_help_at(
        "tp @s ",
        Position::new(0, 6),
        &catalog,
        &EmptySchemaProvider,
    )
    .expect("signature help");
    assert!(help.signatures[0].label.starts_with("tp"));
    assert!(help.signatures[0]
        .parameters
        .as_ref()
        .is_some_and(|parameters| !parameters.is_empty()));
    assert_eq!(help.active_parameter, Some(1));
}

#[test]
fn brackets_in_plain_string_arguments_remain_part_of_the_argument() {
    let service = McfunctionLanguageService::default();
    for source in [
        "scoreboard objectives add stage[0] dummy",
        "tag @s add stage[0]",
    ] {
        let diagnostics = service.diagnostics(source);
        assert!(diagnostics.is_empty(), "{source}: {diagnostics:?}");
        let index = salp_mcfunction::CommandDocument::new(source);
        assert_eq!(index.arguments()[0].value.as_ref(), "stage[0]");
    }
}

#[test]
fn nested_execute_signature_help_tracks_the_inner_command_and_parameter() {
    let service = McfunctionLanguageService::default();
    for prefix in [
        "",
        "execute as @s run ",
        "execute as @s run execute positioned ~ ~1 ~ run ",
    ] {
        let source = format!("{prefix}setblock ~ ~ ~ stone");
        let cursor = source.find("stone").unwrap() as u32;
        let help = service
            .signature_help(&source, Position::new(0, cursor))
            .unwrap();
        let active = &help.signatures[help.active_signature.unwrap_or(0) as usize];
        assert!(active.label.starts_with("setblock "), "{source}: {help:?}");
        assert_eq!(help.active_parameter, Some(3), "{source}: {help:?}");
    }
    let source = "execute as @s run say execute run hello";
    let help = service
        .signature_help(source, Position::new(0, source.len() as u32))
        .unwrap();
    assert!(help.signatures[0].label.starts_with("say "), "{help:?}");
    assert_eq!(help.active_parameter, Some(0));
}

#[test]
fn primitive_completion_candidates_come_from_catalog_metadata() {
    let catalog = CommandCatalog::bundled().expect("catalog");
    let boolean = completions_at(
        "gamerule commandblocksenabled ",
        Position::new(0, 33),
        &catalog,
        &EmptySchemaProvider,
    )
    .items;
    assert!(boolean.iter().any(|item| item.label == "true"));
    assert!(boolean.iter().any(|item| item.label == "false"));

    let coordinate =
        completions_at("tp ", Position::new(0, 3), &catalog, &EmptySchemaProvider).items;
    assert!(coordinate.iter().any(|item| item.label == "~"));
    assert!(coordinate.iter().any(|item| item.label == "^"));
    assert!(catalog
        .completion_for_type(salp_mcfunction::ArgumentType::Boolean)
        .is_some());
}

#[test]
fn structured_completion_snippets_come_from_catalog_metadata() {
    let catalog = CommandCatalog::bundled().expect("catalog");
    let items = completions_at(
        "tellraw @s ",
        Position::new(0, 11),
        &catalog,
        &EmptySchemaProvider,
    )
    .items;
    let json = items
        .iter()
        .find(|item| item.label == "{}")
        .expect("json data completion");
    assert_eq!(json.insert_text.as_deref(), Some("{${1:json data}}"));
    assert_eq!(
        json.insert_text_format,
        Some(lsp_types::InsertTextFormat::SNIPPET)
    );
}

#[test]
fn selector_bases_and_properties_are_catalog_driven() {
    let catalog = CommandCatalog::bundled().expect("catalog");
    let bases = completions_at(
        "execute at @",
        Position::new(0, 13),
        &catalog,
        &EmptySchemaProvider,
    )
    .items;
    assert!(bases.iter().any(|item| item.label == "@a"), "{bases:?}");

    let properties = completions_at(
        "execute at @a[",
        Position::new(0, 15),
        &catalog,
        &EmptySchemaProvider,
    )
    .items;
    assert!(
        properties.iter().any(|item| item.label == "type"),
        "{properties:?}"
    );
}

#[test]
fn quoted_hash_is_not_stripped_from_validation_or_highlighting() {
    let service = McfunctionLanguageService::default();
    assert!(service
        .diagnostics(r##"tellraw @s {"text":"#"}"##)
        .is_empty());
    let tokens = service.semantic_tokens(r##"tellraw @s {"text":"#"} # comment"##);
    assert!(tokens.data.iter().any(|token| token.token_type == 8));
}

#[test]
fn service_diagnostics_and_completions() {
    let service = McfunctionLanguageService::default();
    let source = "say hello\nunknown_cmd\n";
    let diagnostics = service.diagnostics(source);
    assert_eq!(diagnostics.len(), 1);
    let completions = service.completions(source, Position::new(0, 0)).items;
    assert!(completions.iter().any(|item| item.label == "say"));
}

#[test]
fn schema_provider_values_are_used_for_completion() {
    let catalog = CommandCatalog::bundled().expect("catalog");
    let provider = TestSchemaProvider;
    let items = completions_at("effect @s ", Position::new(0, 10), &catalog, &provider).items;
    assert!(items.iter().any(|item| item.label == "speed"));
}

#[test]
fn setblock_uses_schema_block_identifiers_for_completion_and_validation() {
    let catalog = CommandCatalog::bundled().expect("catalog");
    let provider = |reference: &str| {
        if reference.contains("block_identifiers") {
            vec!["minecraft:stone".into(), "demo:ore".into()]
        } else {
            Vec::new()
        }
    };
    let items = completions_at("setblock ~ ~ ~ ", Position::new(0, 15), &catalog, &provider).items;
    assert!(
        items.iter().any(|item| item.label == "minecraft:stone"),
        "{items:?}"
    );
    assert!(
        items.iter().any(|item| item.label == "demo:ore"),
        "{items:?}"
    );
    assert!(validate_line("setblock ~ ~ ~ minecraft:stone", &catalog, &provider,).is_empty());
}

#[test]
fn ignores_comment_lines() {
    let catalog = CommandCatalog::bundled().expect("catalog");
    let diagnostics = validate_line("# say hello", &catalog, &EmptySchemaProvider);
    assert!(diagnostics.is_empty());
}

#[test]
fn hover_shows_subcommand_description() {
    let service = McfunctionLanguageService::default();
    let hover = service.hover("execute at @s", Position::new(0, 9));
    let contents = hover.unwrap().contents;
    let text = match contents {
        lsp_types::HoverContents::Markup(lsp_types::MarkupContent {
            kind: lsp_types::MarkupKind::Markdown,
            value: text,
        }) => text,
        other => panic!("unexpected hover contents: {other:?}"),
    };
    assert!(text.contains("execution position"), "{text}");
}

#[test]
fn hover_shows_command_description() {
    let service = McfunctionLanguageService::default();
    let hover = service.hover("say hello", Position::new(0, 1));
    let contents = hover.unwrap().contents;
    let text = match contents {
        lsp_types::HoverContents::Markup(lsp_types::MarkupContent {
            kind: lsp_types::MarkupKind::Markdown,
            value: text,
        }) => text,
        other => panic!("unexpected hover contents: {other:?}"),
    };
    assert!(!text.is_empty());
}

#[test]
fn hover_shows_selector_and_discriminator_descriptions() {
    let service = McfunctionLanguageService::default();

    let selector = service.hover("execute at @s", Position::new(0, 11));
    assert!(selector.is_some(), "expected selector hover");

    let block = service.hover("execute if block", Position::new(0, 14));
    let block_text = match block.unwrap().contents {
        lsp_types::HoverContents::Markup(lsp_types::MarkupContent {
            kind: lsp_types::MarkupKind::Markdown,
            value: text,
        }) => text,
        other => panic!("unexpected hover contents: {other:?}"),
    };
    assert!(block_text.contains("block"), "{block_text}");
}

#[test]
fn hover_shows_nested_command_after_run() {
    let service = McfunctionLanguageService::default();
    let hover = service.hover("execute at @s run say", Position::new(0, 21));
    assert!(hover.is_some(), "expected nested command hover");
}

#[test]
fn hover_shows_if_subcommand_description() {
    let service = McfunctionLanguageService::default();
    let hover = service.hover("execute if block", Position::new(0, 8));
    let text = match hover.unwrap().contents {
        lsp_types::HoverContents::Markup(lsp_types::MarkupContent {
            kind: lsp_types::MarkupKind::Markdown,
            value: text,
        }) => text,
        other => panic!("unexpected hover contents: {other:?}"),
    };
    assert!(text.contains("condition"), "{text}");
}

#[test]
fn hover_if_subcommand_with_leading_indent() {
    let service = McfunctionLanguageService::default();
    let hover = service.hover("  execute if block", Position::new(0, 10));
    let text = match hover.unwrap().contents {
        lsp_types::HoverContents::Markup(lsp_types::MarkupContent {
            kind: lsp_types::MarkupKind::Markdown,
            value: text,
        }) => text,
        other => panic!("unexpected hover contents: {other:?}"),
    };
    assert!(text.contains("condition"), "{text}");
}

#[test]
fn retained_diagnostics_reuse_storage_across_recovery_and_normalized_arguments() {
    let service = McfunctionLanguageService::default();
    let source = concat!(
        "execute as @s run execute at @s run say hello\r\n",
        "\u{2003}unknown argument\r\n",
        "\r\n",
        "setblock ~ ~ ~ stone[\"stone_type\"=\"granite\"]\r\n",
        "execute at @e[name=\"unfinished] run say hi\r\n",
        "function\r\n",
        "say recovered\r\n",
    );
    let document = salp_mcfunction::CommandDocument::new(source);
    let mut expected = Vec::new();
    for line in document.lines() {
        let mut findings = validate_line(
            &source[line.byte_range.clone()],
            service.catalog(),
            &EmptySchemaProvider,
        );
        for finding in &mut findings {
            finding.range.start += line.byte_range.start;
            finding.range.end += line.byte_range.start;
        }
        expected.extend(findings);
    }
    assert!(!expected.is_empty());
    assert_eq!(
        service.findings_with_index(&document, &EmptySchemaProvider),
        expected
    );
}

#[test]
fn command_audit_signature_matches_the_bound_teleport() {
    let line = "tp @s ~ ~ ~";
    let help = signature_help_at(
        line,
        Position::new(0, line.len() as u32),
        &CommandCatalog::bundled().unwrap(),
        &EmptySchemaProvider,
    )
    .unwrap();
    let selected = &help.signatures[help.active_signature.unwrap() as usize];
    assert!(
        selected.label.starts_with("tp victim "),
        "{}",
        selected.label
    );
    assert_eq!(help.active_parameter, Some(3));
    let active = &selected.parameters.as_ref().unwrap()[3];
    assert_ne!(
        active.label,
        lsp_types::ParameterLabel::Simple("[checkForBlocks]".into())
    );
}
