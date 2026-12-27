//! Borrowed lexical views over the command syntax grammar.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Token<'a> {
    pub start: usize,
    pub end: usize,
    pub word: &'a str,
}

/// Strip the command comment suffix while respecting quoted strings.
///
/// Bedrock comments begin with `#`, but a literal `#` is valid inside a quoted
/// command argument (for example a tellraw text component). Keeping this in
/// the tokenizer module makes validation, highlighting, and completion agree
/// on the same comment boundary.
pub fn strip_command_comment(line: &str) -> &str {
    let mut in_quotes = false;
    let mut escaped = false;
    for (index, ch) in line.char_indices() {
        if ch == '"' && !escaped {
            in_quotes = !in_quotes;
        }
        if ch == '#' && !in_quotes {
            return &line[..index];
        }
        escaped = ch == '\\' && !escaped;
        if ch != '\\' {
            escaped = false;
        }
    }
    line
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SelectorFilterArg<'a> {
    pub name: &'a str,
    pub value: &'a str,
    pub negated: bool,
    pub name_start: usize,
    pub name_end: usize,
    pub value_start: usize,
    pub value_end: usize,
}

/// Parse selector filter arguments inside `[...]`, respecting `{...}` blocks.
pub fn parse_selector_filter_args(inner: &str, base_offset: usize) -> Vec<SelectorFilterArg<'_>> {
    use crate::command::{CommandSyntax, SyntaxKind};
    let syntax = CommandSyntax::fields(inner);
    syntax
        .nodes()
        .filter(|(_, node)| {
            node.kind == SyntaxKind::Entry
                && node
                    .parent
                    .is_some_and(|parent| syntax.node(parent).kind == SyntaxKind::Document)
        })
        .filter_map(|(entry, _)| {
            let mut children = syntax.children(entry);
            let key = children.next()?;
            if syntax.node(key).kind != SyntaxKind::Key {
                return None;
            }
            let value = children.next()?;
            let name = syntax.text(key);
            let text = syntax.text(value);
            Some(SelectorFilterArg {
                name,
                value: text,
                negated: text.starts_with('!'),
                name_start: base_offset + syntax.node(key).range().start,
                name_end: base_offset + syntax.node(key).range().end,
                value_start: base_offset + syntax.node(value).range().start,
                value_end: base_offset + syntax.node(value).range().end,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::CommandSyntax;

    #[test]
    fn ast_views_preserve_json_source_slices() {
        let source = r#"tellraw @a {"rawtext":[{"text":"stone[]"}]}"#;
        let tokens = CommandSyntax::parse(source).tokens();
        assert_eq!(
            tokens.last().unwrap().word,
            r#"{"rawtext":[{"text":"stone[]"}]}"#
        );
        for token in &tokens {
            assert_eq!(&source[token.start..token.end], token.word);
        }
    }

    #[test]
    fn tokenizes_simple_command() {
        let result = CommandSyntax::parse("say hello world");
        assert_eq!(result.tokens().len(), 3);
        assert_eq!(result.tokens()[0].word, "say");
        assert_eq!(result.tokens()[1].word, "hello");
        assert_eq!(result.tokens()[2].word, "world");
    }

    #[test]
    fn attached_block_states_preserve_source_ranges() {
        for block in ["salp_tests:test", "stone", "minecraft:oak_log"] {
            for states in ["[]", "[", r#"["salp_tests:my_state"=1]"#] {
                let source = format!("setblock 0 0 0 {block}{states}");
                let tokens = CommandSyntax::parse(&source).tokens();
                assert_eq!(tokens.len(), 5, "{source}: {tokens:?}");
                assert_eq!(tokens[4].word, format!("{block}{states}"));
                for token in tokens {
                    assert_eq!(&source[token.start..token.end], token.word);
                }
            }
        }
    }

    #[test]
    fn brackets_inside_selectors_and_quotes_stay_in_their_argument() {
        for (source, expected) in [
            (r#"testfor @e[tag=marked]"#, r#"@e[tag=marked]"#),
            (r#"say "stone[]""#, r#""stone[]""#),
        ] {
            let tokens = CommandSyntax::parse(source).tokens();
            assert_eq!(tokens.last().unwrap().word, expected);
        }
    }

    #[test]
    fn tokenizes_quoted_json() {
        let result = CommandSyntax::parse(r#"tellraw @a {"text":"hi"}"#);
        let lexical = result.tokens();
        let words: Vec<_> = lexical.iter().map(|t| t.word).collect();
        assert_eq!(words, ["tellraw", "@a", r#"{"text":"hi"}"#]);
    }

    #[test]
    fn tokenizes_tellraw_json_with_escaped_quotes_and_braces() {
        let source = r#"tellraw @a {"rawtext":[{"text":"quoted \"} value"}]}"#;
        let result = CommandSyntax::parse(source);
        let lexical = result.tokens();
        let json = lexical
            .iter()
            .find(|token| token.word.contains("rawtext"))
            .expect("JSON argument token");
        assert_eq!(
            &source[json.start..json.end],
            r#"{"rawtext":[{"text":"quoted \"} value"}]}"#
        );
    }

    #[test]
    fn parses_scores_inside_selector_brackets() {
        let args = parse_selector_filter_args("scores={mana=12..}", 0);
        assert_eq!(args.len(), 1);
        assert_eq!(args[0].name, "scores");
        assert_eq!(args[0].value, "{mana=12..}");
    }

    #[test]
    fn comment_marker_inside_quotes_is_not_a_comment() {
        assert_eq!(
            strip_command_comment(r##"tellraw @s {"text":"#"} # comment"##),
            r##"tellraw @s {"text":"#"} "##
        );
    }

    #[test]
    fn multi_byte_whitespace_never_splits_a_character() {
        // The owned tokenizer stepped one byte past leading multi-byte
        // whitespace, starting a selector name inside a character.
        let inner = "tag=a,\u{3000}name=b";
        let args = parse_selector_filter_args(inner, 0);
        let name = args
            .iter()
            .find(|arg| arg.name == "name")
            .expect("name filter");
        assert_eq!(&inner[name.name_start..name.name_end], "name");
        let command = "say \u{3000}hi \u{3000}";
        for token in CommandSyntax::parse(command).tokens() {
            assert_eq!(&command[token.start..token.end], token.word);
        }
    }
}
