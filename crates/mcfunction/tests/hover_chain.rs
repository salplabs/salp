use lsp_types::Position;
use salp_mcfunction::{
    hover_at, hover_description_for_token, CommandCatalog, McfunctionLanguageService,
};

fn hover_text(line: &str, col: u32) -> Option<String> {
    let hover = hover_at(
        line,
        Position::new(0, col),
        &CommandCatalog::bundled().unwrap(),
    )?;
    match hover.contents {
        lsp_types::HoverContents::Markup(lsp_types::MarkupContent {
            kind: lsp_types::MarkupKind::Markdown,
            value: text,
        }) => Some(text),
        _ => None,
    }
}

#[test]
fn hover_chained_subcommands() {
    let line = "execute at @s if block";
    let tokens = salp_mcfunction::CommandSyntax::parse(line).tokens();

    let if_token = tokens.iter().find(|token| token.word == "if").unwrap();
    let if_text = hover_text(line, ((if_token.start + if_token.end) / 2) as u32).expect("if");
    assert!(if_text.contains("condition"), "{if_text}");

    let at_token = tokens.iter().find(|token| token.word == "at").unwrap();
    let at_text = hover_text(line, ((at_token.start + at_token.end) / 2) as u32).expect("at");
    assert!(at_text.contains("execution position"), "{at_text}");
}

#[test]
fn hover_second_subcommand_after_multi_arg_first() {
    let line = "execute positioned ~ ~ ~ if block";
    let tokens = salp_mcfunction::CommandSyntax::parse(line).tokens();
    let if_token = tokens.iter().find(|token| token.word == "if").unwrap();
    let text = hover_text(line, ((if_token.start + if_token.end) / 2) as u32).expect("if");
    assert!(text.contains("condition"), "{text}");
}

#[test]
fn hover_three_subcommand_chain() {
    let catalog = CommandCatalog::bundled().unwrap();
    let path = ["execute", "at", "@s", "as", "@s", "if", "block"];
    for (index, name, expected) in [
        (1, "at", "execution position"),
        (3, "as", "executor"),
        (5, "if", "condition"),
    ] {
        let description = hover_description_for_token(&path, index, &catalog, None)
            .unwrap_or_else(|| panic!("missing hover for {name}"));
        assert!(description.contains(expected), "{name}: {description}");
    }

    let service = McfunctionLanguageService::default();
    let line = "execute at @s as @s if block";
    let tokens = salp_mcfunction::CommandSyntax::parse(line).tokens();
    for token in &tokens {
        if ["at", "as", "if"].contains(&token.word) {
            let mid = ((token.start + token.end) / 2) as u32;
            assert!(
                service.hover(line, Position::new(0, mid)).is_some(),
                "missing hover for {}",
                token.word
            );
        }
    }
}
