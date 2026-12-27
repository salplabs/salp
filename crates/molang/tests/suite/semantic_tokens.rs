use lsp_types::Position;
use salp_molang::{MolangLanguageService, MolangSource};

#[test]
fn standalone_semantic_tokens_classify_molang() {
    let service = MolangLanguageService::default();
    let legend = MolangLanguageService::semantic_tokens_legend();
    assert!(legend
        .token_types
        .contains(&lsp_types::SemanticTokenType::KEYWORD));
    assert!(legend
        .token_types
        .contains(&lsp_types::SemanticTokenType::FUNCTION));

    let tokens = service.semantic_tokens("return math.sin(1) // note");
    assert!(tokens.data.len() >= 5);
    assert_eq!(tokens.data[0].delta_line, 0);
    assert_eq!(tokens.data[0].delta_start, 0);
    assert_eq!(tokens.data[0].token_type, 0);
}

#[test]
fn embedded_jsonc_semantic_tokens_map_to_host_positions() {
    let source = "{\n  \"expression\": \"return math.sin(1)\"\n}";
    let patterns = vec!["/expression".to_owned()];
    let service = MolangLanguageService::default();
    let tokens = service.document_semantic_tokens(MolangSource::Jsonc {
        source,
        pointer_patterns: &patterns,
    });
    assert!(!tokens.data.is_empty());
    assert!(tokens.data.iter().any(|token| token.delta_line > 0));
    let _ = Position::new(1, 0);
}

#[test]
fn multiline_tokens_use_each_lines_utf16_length() {
    for newline in ["\n", "\r\n"] {
        let source = format!("v.x; /*a{newline}{newline}🐟*/");
        let tokens = MolangLanguageService::default().semantic_tokens(&source);
        let comments = tokens
            .data
            .iter()
            .filter(|t| t.token_type == salp_molang::SemanticKind::Comment as u32)
            .collect::<Vec<_>>();
        assert_eq!(comments.len(), 2);
        assert_eq!(comments[0].length, 3);
        assert_eq!(
            (
                comments[1].delta_line,
                comments[1].delta_start,
                comments[1].length
            ),
            (2, 0, 4)
        );
    }
}

#[test]
fn apostrophe_in_comment_does_not_consume_the_next_line() {
    let service = MolangLanguageService::default();
    let expected = service.semantic_tokens("// dont!\nv.x=1");
    assert!(expected.data.iter().any(|t| t.delta_line == 1));
    assert_eq!(service.semantic_tokens("// don't\nv.x=1"), expected);
}
