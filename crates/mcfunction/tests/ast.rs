use std::sync::Arc;

use salp_mcfunction::{
    next_completion_arguments, resolve_command, validate_line, ArgumentType, CommandCatalog,
    CommandDocument, CommandSyntax, EmptySchemaProvider, SyntaxKind,
};
use salp_project_config::RequiresContext;

#[test]
fn retained_ast_shares_source_and_lazy_queries_do_not_change_equality() {
    fn send_sync<T: Send + Sync>() {}
    send_sync::<CommandDocument>();
    let source =
        salp_revision::Revision::from("execute positioned 1 2 3 run function demo:tick\r\n");
    let document = CommandDocument::parse(source.clone());
    let other = CommandDocument::parse(source.clone());
    assert!(std::ptr::eq(source.as_ref(), document.ast().source()));
    assert_eq!(document.function_references()[0].name.as_ref(), "demo/tick");
    assert_eq!(document.symbol_spans().len(), 1);
    assert_eq!(document, other);
    assert_eq!(
        document
            .ast()
            .nodes()
            .filter(|(_, node)| node.kind == SyntaxKind::Command)
            .count(),
        2
    );
}

#[test]
fn complete_short_overloads_remain_valid_while_longer_overloads_offer_completion() {
    let catalog = CommandCatalog::from_jsonc(r#"{"vanilla":[{"commands":[
        {"commandName":"custom","arguments":[{"argumentName":"first","type":"number"}]},
        {"commandName":"custom","arguments":[{"argumentName":"first","type":"number"},{"argumentName":"second","type":"number"}]},
        {"commandName":"empty","arguments":[]}
    ]}]}"#, &RequiresContext::modern_default()).unwrap();
    for source in ["custom 1", "custom 1 2", "empty"] {
        assert!(
            validate_line(source, &catalog, &EmptySchemaProvider).is_empty(),
            "{source}"
        );
    }
    assert!(!validate_line("custom", &catalog, &EmptySchemaProvider).is_empty());
    assert!(
        next_completion_arguments(&["custom", "1", ""], &catalog, &EmptySchemaProvider)
            .iter()
            .any(|argument| argument.name() == "second")
    );
}

#[test]
fn semantic_tree_borrows_catalog_nodes_and_nests_command_arguments() {
    let catalog = CommandCatalog::bundled().unwrap();
    let syntax =
        CommandSyntax::parse("execute as @s run execute at @s run tellraw @s {\"rawtext\":[]}");
    let tokens = syntax.tokens();
    let bound = resolve_command(&tokens, &catalog, &EmptySchemaProvider);
    assert!(bound.is_complete(), "{bound:?}");
    for (index, node) in bound.nodes.iter().enumerate() {
        assert!(node.parent.is_none_or(|parent| parent < index));
        assert!(node
            .binding
            .command
            .arguments()
            .iter()
            .any(|argument| argument == node.binding.argument));
    }
    let json = bound
        .nodes
        .iter()
        .find(|node| node.binding.argument.argument_type() == ArgumentType::JsonData)
        .unwrap();
    let parent = &bound.nodes[json.parent.unwrap()];
    assert_eq!(
        parent.binding.argument.argument_type(),
        ArgumentType::Command
    );
    assert_eq!(tokens[parent.token].word, "tellraw");
}

#[test]
fn syntax_is_reusable_across_replacement_catalogs() {
    let document = CommandDocument::new("custom 12");
    let tokens = document.tokens(&document.lines()[0]);
    let catalog = |kind| {
        CommandCatalog::from_jsonc(&format!(r#"{{"vanilla":[{{"commands":[{{"commandName":"custom","arguments":[{{"type":"{kind}"}}]}}]}}]}}"#), &RequiresContext::modern_default()).unwrap()
    };
    assert!(resolve_command(&tokens, &catalog("number"), &EmptySchemaProvider).is_complete());
    assert!(!resolve_command(&tokens, &catalog("boolean"), &EmptySchemaProvider).is_complete());
}

#[test]
fn unicode_indentation_and_structured_recovery_keep_source_offsets() {
    let source = "\u{2003}testfor @e[name=\"unfinished]";
    let document = CommandDocument::new(source);
    let tokens = document.tokens(&document.lines()[0]);
    assert_eq!(tokens[0].word, "testfor");
    assert_eq!(tokens[0].start, 0);
    let catalog = CommandCatalog::bundled().unwrap();
    let findings = validate_line(source, &catalog, &EmptySchemaProvider);
    assert!(findings
        .iter()
        .any(|finding| finding.code.as_deref() == Some("salp::mcfunction::syntax")));
    for finding in findings {
        assert!(source.is_char_boundary(finding.range.start));
        assert!(source.is_char_boundary(finding.range.end));
    }
    // The catalog's free-form string type can contain literal delimiters.
    assert!(validate_line("say {literal", &catalog, &EmptySchemaProvider).is_empty());
}

#[test]
fn winning_overload_keeps_only_its_nodes_and_rebases_nested_parents() {
    let catalog = CommandCatalog::from_jsonc(
        r#"{"vanilla":[{"commands":[
        {"commandName":"outer","arguments":[{"argumentName":"nested","type":"command"}]},
        {"commandName":"inner","arguments":[{"argumentName":"rejected","type":"boolean"}]},
        {"commandName":"inner","arguments":[{"argumentName":"chosen","type":"number"}]}
    ]}]}"#,
        &RequiresContext::modern_default(),
    )
    .unwrap();
    let syntax = CommandSyntax::parse("outer inner 12");
    let bound = resolve_command(&syntax.tokens(), &catalog, &EmptySchemaProvider);
    assert!(bound.is_complete());
    assert_eq!(bound.nodes.len(), 2);
    assert_eq!(bound.nodes[0].parent, None);
    assert_eq!(bound.nodes[1].parent, Some(0));
    assert_eq!(bound.nodes[1].binding.argument.name(), "chosen");
}

#[test]
fn ast_views_checkpoint_nested_commands_and_skip_structured_children() {
    let source = "# heading\r\n\u{2003}/execute as @e[tag=first] run execute at @s run tellraw @s {\"rawtext\":[]} # tail\r\nfunction demo:last";
    let document = CommandDocument::new(source);
    assert_eq!(document.token_views(&document.lines()[0]).count(), 0);
    let line = &document.lines()[1];
    let mut views = document.token_views(line);
    assert_eq!(views.next().unwrap().word, "/execute");
    let checkpoint = views.clone();
    let expected = [
        "as",
        "@e[tag=first]",
        "run",
        "execute",
        "at",
        "@s",
        "run",
        "tellraw",
        "@s",
        "{\"rawtext\":[]}",
    ];
    assert_eq!(views.map(|token| token.word).collect::<Vec<_>>(), expected);
    let base = line.byte_range.start + line.trimmed_start;
    for token in checkpoint {
        assert_eq!(&source[base + token.start..base + token.end], token.word);
    }
    assert_eq!(document.token_views(&document.lines()[2]).count(), 2);
}

#[test]
fn reference_names_share_operand_storage_and_survive_document_drop() {
    let reference = {
        let document = CommandDocument::new("function demo:tick");
        let reference = document.function_references()[0].clone();
        assert!(Arc::ptr_eq(&reference.name, &document.arguments()[0].value));
        reference
    };
    assert_eq!(reference.name.as_ref(), "demo/tick");
}
