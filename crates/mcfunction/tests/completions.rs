use lsp_types::Position;
use salp_mcfunction::{
    completions_at, completions_at_with_documentation, CommandCatalog, EmptySchemaProvider,
};

fn labels(line: &str, col: u32) -> Vec<String> {
    completions_at(
        line,
        Position::new(0, col),
        &CommandCatalog::bundled().unwrap(),
        &EmptySchemaProvider,
    )
    .items
    .into_iter()
    .map(|i| i.label)
    .collect()
}

#[test]
fn completes_execute_subcommands() {
    let items = labels("execute ", 8);
    assert!(items.contains(&"at".to_string()), "at missing: {items:?}");
    assert!(items.contains(&"if".to_string()), "if missing: {items:?}");
}

#[test]
fn completes_after_at_subcommand() {
    let items = labels("execute at @s ", 14);
    assert!(
        items.contains(&"if".to_string()) || items.contains(&"run".to_string()),
        "{items:?}"
    );
}

#[test]
fn completes_if_block_discriminator() {
    let items = labels("execute if ", 11);
    assert!(items.contains(&"block".to_string()), "{items:?}");
}

#[test]
fn completes_partial_execute_subcommand() {
    let items = labels("execute a", 9);
    assert!(items.contains(&"at".to_string()), "{items:?}");
    assert!(items.contains(&"as".to_string()), "{items:?}");
}

#[test]
fn completes_nested_chain_before_run() {
    let items = labels("execute at @s if ", 17);
    assert!(items.contains(&"block".to_string()), "{items:?}");
}

#[test]
fn dedupe_prefers_documented_completion_items() {
    let catalog = CommandCatalog::bundled().unwrap();
    let items = completions_at_with_documentation(
        "execute ",
        Position::new(0, 8),
        &catalog,
        &EmptySchemaProvider,
    )
    .items;
    let at_items: Vec<_> = items.iter().filter(|item| item.label == "at").collect();
    assert_eq!(at_items.len(), 1, "expected single at item: {at_items:?}");
    let doc = match &at_items[0].documentation {
        Some(lsp_types::Documentation::String(text)) => text.as_str(),
        _ => at_items[0].detail.as_deref().unwrap_or(""),
    };
    assert!(
        doc.contains("execution position"),
        "unexpected at doc: {doc}"
    );
}

#[test]
fn completes_and_describes_scoreboard_wildcards() {
    let items = labels("scoreboard players reset ", 25);
    assert!(items.contains(&"*".to_string()), "{items:?}");
    assert!(items.contains(&"@a".to_string()), "{items:?}");
    let catalog = CommandCatalog::bundled().unwrap();
    let description = salp_mcfunction::hover_description_for_token(
        &["scoreboard", "players", "reset", "*"],
        3,
        &catalog,
        None,
    )
    .unwrap();
    assert!(!description.contains("player name"), "{description}");
}

#[test]
fn command_audit_execute_if_offers_all_overloads() {
    let choices = labels("execute if ", 11);
    for expected in ["block", "blocks", "entity", "score"] {
        assert!(choices.iter().any(|label| label == expected), "{choices:?}");
    }
    assert!(labels("execute if ent", 14).contains(&"entity".into()));
}

#[test]
fn command_audit_complete_modifier_offers_parent_continuations() {
    let source = "execute if block ~ ~ ~ stone ";
    let choices = labels(source, source.len() as u32);
    for expected in ["run", "as"] {
        assert!(choices.iter().any(|label| label == expected), "{choices:?}");
    }
}
