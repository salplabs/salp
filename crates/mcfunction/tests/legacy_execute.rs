//! Legacy execute behavior by target version.

use lsp_types::Position;
use salp_mcfunction::{
    completions_at, hover_description_for_token, validate_line, ArgumentType, CommandCatalog,
    EmptySchemaProvider, McfunctionLanguageService,
};
use salp_project_config::RequiresContext;
use salp_text::Severity;
use std::collections::BTreeMap;

#[test]
fn legacy_execute_target_version_behavior() {
    let legacy = CommandCatalog::for_context(&RequiresContext {
        target_version: Some("1.19.0".into()),
        ..Default::default()
    })
    .unwrap();
    let modern = CommandCatalog::for_context(&RequiresContext::modern_default()).unwrap();

    let legacy_exec = legacy.command_definitions("execute");
    assert!(!legacy_exec.is_empty(), "legacy execute missing");
    assert!(legacy_exec.iter().all(|definition| {
        matches!(
            definition.arguments().get(0).map(|arg| arg.argument_type()),
            Some(ArgumentType::Selector)
        )
    }));
    assert!(legacy.subcommands_for("execute").next().is_none());

    let modern_exec = modern.command_definitions("execute");
    assert!(modern_exec.iter().all(|definition| {
        matches!(
            definition.arguments().get(0).map(|arg| arg.argument_type()),
            Some(ArgumentType::Subcommand)
        )
    }));

    let legacy_line = "execute @s ~ ~ ~ say hello";
    let modern_line = "execute at @s run say hello";

    let legacy_diags = validate_line(legacy_line, &legacy, &EmptySchemaProvider);
    let modern_on_legacy = validate_line(modern_line, &legacy, &EmptySchemaProvider);
    let legacy_on_modern = validate_line(legacy_line, &modern, &EmptySchemaProvider);

    assert!(
        legacy_diags
            .iter()
            .all(|diag| diag.severity != Severity::Error),
        "legacy line failed on legacy catalog: {legacy_diags:?}"
    );
    assert!(
        modern_on_legacy
            .iter()
            .any(|diag| diag.severity == Severity::Error),
        "modern line should fail on legacy catalog"
    );
    assert!(
        legacy_on_modern
            .iter()
            .any(|diag| diag.severity == Severity::Error),
        "legacy line should fail on modern catalog"
    );

    let legacy_completions = completions_at(
        "execute @s ~ ~ ~ ",
        Position::new(0, 17),
        &legacy,
        &EmptySchemaProvider,
    )
    .items;
    assert!(
        legacy_completions.iter().any(|item| item.label == "say"),
        "legacy completion: {legacy_completions:?}"
    );

    let modern_completions_on_legacy = completions_at(
        "execute ",
        Position::new(0, 8),
        &legacy,
        &EmptySchemaProvider,
    )
    .items;
    assert!(
        !modern_completions_on_legacy
            .iter()
            .any(|item| item.label == "at"),
        "legacy should not offer at subcommand"
    );

    let hover = hover_description_for_token(&["execute", "@s"], 1, &legacy, None);
    assert!(hover.is_some(), "legacy selector hover");
    assert!(hover.unwrap().contains("executor"));

    let service = McfunctionLanguageService::with_context(RequiresContext {
        target_version: Some("1.19.0".into()),
        ..Default::default()
    });
    assert!(service.diagnostics(legacy_line).is_empty());
}

#[test]
fn execute_catalog_requires_matching_target_and_experimental_gameplay() {
    let experimental_legacy = CommandCatalog::for_context(&RequiresContext {
        target_version: Some("1.19.0".into()),
        experimental_gameplay: BTreeMap::from([("upcomingCreatorFeatures".into(), true)]),
        ..Default::default()
    })
    .unwrap();
    assert!(!experimental_legacy
        .command_definitions("execute")
        .is_empty());
    assert!(experimental_legacy
        .subcommands_for("execute")
        .next()
        .is_none());

    let experimental_transition = CommandCatalog::for_context(&RequiresContext {
        target_version: Some("1.19.10".into()),
        experimental_gameplay: BTreeMap::from([("upcomingCreatorFeatures".into(), true)]),
        ..Default::default()
    })
    .unwrap();
    assert!(experimental_transition
        .command_definitions("execute")
        .iter()
        .all(|definition| matches!(
            definition.arguments().get(0).map(|arg| arg.argument_type()),
            Some(ArgumentType::Subcommand)
        )));
    assert!(!experimental_transition
        .subcommands_for("execute")
        .next()
        .is_none());

    let diagnostics = validate_line(
        "execute @s ~ ~ ~ say hello",
        &experimental_legacy,
        &EmptySchemaProvider,
    );
    assert!(diagnostics.is_empty(), "{diagnostics:?}");
}

#[test]
fn execute_syntax_covers_both_sides_of_the_experimental_transition() {
    for version in [
        "1.17.0", "1.19.0", "1.19.10", "1.19.40", "1.19.41", "1.19.50",
    ] {
        for experimental in [false, true] {
            let context = RequiresContext {
                target_version: Some(version.into()),
                experimental_gameplay: BTreeMap::from([(
                    "upcomingCreatorFeatures".into(),
                    experimental,
                )]),
                ..Default::default()
            };
            let modern =
                version == "1.19.50" || (experimental && !matches!(version, "1.17.0" | "1.19.0"));
            let catalog = CommandCatalog::for_context(&context).unwrap();
            assert!(
                !catalog.command_definitions("execute").is_empty(),
                "{context:?}"
            );
            for (line, valid) in [
                ("execute @s ~~~ say Hello world", !modern),
                ("execute at @s run say Hello world", modern),
            ] {
                let diagnostics = validate_line(line, &catalog, &EmptySchemaProvider);
                assert_eq!(
                    diagnostics
                        .iter()
                        .all(|diagnostic| diagnostic.severity != Severity::Error),
                    valid,
                    "{context:?}: {line}: {diagnostics:?}"
                );
            }
        }
    }
}
