//! Nested execute subcommand validation cases.

use lsp_types::Position;
use salp_mcfunction::{
    completions_at, hover_at, validate_line, CommandCatalog, EmptySchemaProvider,
};
use salp_text::Severity;

#[test]
fn nested_execute_subcommand_variants() {
    let cases = [
        "execute at @s run execute at @s run say hi",
        "execute if block ~ ~ ~ stone run execute if block ~ ~ ~ dirt run say hi",
        "execute if blocks ~ ~ ~ ~1 ~1 ~1 ~ ~ ~ masked run say hi",
        "execute if score @s obj matches 1.. run say hi",
        "execute if score @s obj < @s obj2 run say hi",
        "execute unless entity @s run say hi",
        "execute positioned as @s if block ~ ~-1 ~ air run say hi",
    ];
    let mut failures = Vec::new();
    for line in cases {
        let catalog = CommandCatalog::bundled().expect("catalog");
        let diags = validate_line(line, &catalog, &EmptySchemaProvider);
        let errors: Vec<_> = diags
            .iter()
            .filter(|d| d.severity == Severity::Error)
            .map(|d| d.message.clone())
            .collect();
        if !errors.is_empty() {
            failures.push((line, errors));
        }
    }
    assert!(failures.is_empty(), "failures: {failures:#?}");
}

#[test]
fn execute_context_modifiers_preserve_validation_completion_and_hover() {
    let catalog = CommandCatalog::bundled().unwrap();
    for modifier in [
        "align xyz",
        "anchored eyes",
        "facing ~ ~1 ~",
        "facing entity @p eyes",
        "rotated 90 0",
        "rotated ~ ~",
        "rotated as @p",
    ] {
        let prefix = format!("execute as @s {modifier} run ");
        let source = format!("{prefix}say hello");
        let diagnostics = validate_line(&source, &catalog, &EmptySchemaProvider);
        assert!(diagnostics.is_empty(), "{source}: {diagnostics:?}");
        let items = completions_at(
            &source,
            Position::new(0, prefix.len() as u32),
            &catalog,
            &EmptySchemaProvider,
        )
        .items;
        assert!(
            items.iter().any(|item| item.label == "say"),
            "{source}: {items:?}"
        );
        assert!(
            !items.iter().any(|item| item.label == "anchored"),
            "{source}: {items:?}"
        );
        let hover = hover_at(&source, Position::new(0, prefix.len() as u32 + 1), &catalog);
        assert!(hover.is_some(), "missing nested command hover: {source}");
    }
}

#[test]
fn malformed_and_incomplete_execute_chains_are_rejected() {
    let catalog = CommandCatalog::bundled().unwrap();
    for source in [
        "execute align q run say hello",
        "execute anchored head run say hello",
        "execute if score @s points matches nope run say hello",
        "execute as @s run unknown_command",
        "execute as",
        "execute if score @s points matches",
        "execute as @s run",
    ] {
        let diagnostics = validate_line(source, &catalog, &EmptySchemaProvider);
        assert!(
            diagnostics.iter().any(|diagnostic| {
                diagnostic.severity == Severity::Error
                    && diagnostic.range.start < diagnostic.range.end
                    && diagnostic.range.end <= source.len()
            }),
            "{source}: {diagnostics:?}"
        );
    }
}
