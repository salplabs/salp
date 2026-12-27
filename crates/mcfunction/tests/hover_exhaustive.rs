use lsp_types::Position;
use salp_mcfunction::{hover_at, hover_description_for_token, CommandCatalog, EmptySchemaProvider};

#[test]
fn hover_subcommands_before_run_stop() {
    let line = "execute at @s if block ~ ~-1 ~ air run tag @s add in_air";
    let catalog = CommandCatalog::bundled().unwrap();
    let tokens = salp_mcfunction::CommandSyntax::parse(line).tokens();
    let path: Vec<&str> = tokens.iter().map(|token| token.word).collect();
    let schema = EmptySchemaProvider;

    for name in ["at", "if", "block", "run", "tag", "add"] {
        let index = path.iter().position(|token| *token == name).expect(name);
        let description = hover_description_for_token(&path, index, &catalog, Some(&schema))
            .unwrap_or_else(|| panic!("missing hover for {name}"));
        assert!(!description.is_empty(), "{name}: {description}");
    }

    for name in ["~", "air", "@s"] {
        let index = path.iter().position(|token| *token == name).expect(name);
        assert!(
            hover_description_for_token(&path, index, &catalog, Some(&schema)).is_some(),
            "missing hover for {name}"
        );
    }

    for name in ["at", "if", "run"] {
        let token = tokens.iter().find(|token| token.word == name).unwrap();
        let mid = ((token.start + token.end) / 2) as u32;
        assert!(
            hover_at(line, Position::new(0, mid), &catalog).is_some(),
            "missing hover_at for {name}"
        );
    }
}
