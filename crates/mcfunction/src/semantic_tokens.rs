//! Semantic tokens projected from the command syntax AST and catalog bindings.
use crate::{ArgumentType, CommandCatalog, CommandDocument, EmptySchemaProvider, SyntaxKind};
use lsp_types::{Position, SemanticToken, SemanticTokens};

const KEYWORD: u32 = 0;
const NAMESPACE: u32 = 1;
const PROPERTY: u32 = 2;
const FUNCTION: u32 = 3;
const VARIABLE: u32 = 4;
const NUMBER: u32 = 5;
const STRING: u32 = 6;
const COMMENT: u32 = 8;

#[derive(Debug, Clone, Copy)]
struct LineToken {
    line: u32,
    start: u32,
    length: u32,
    token_type: u32,
}

/// Commands cannot cross physical lines. Parse only the requested window,
/// retaining its line terminators so CRLF and final comments behave as usual.
pub(crate) fn for_window(
    source: &str,
    catalog: &CommandCatalog,
    first: u32,
    last: u32,
) -> SemanticTokens {
    if last < first {
        return SemanticTokens::default();
    }
    let mut breaks = source.match_indices('\n');
    let start = if first == 0 {
        0
    } else if let Some((at, _)) = breaks.nth(first as usize - 1) {
        at + 1
    } else {
        return SemanticTokens::default();
    };
    let end = breaks
        .nth((last - first) as usize)
        .map_or(source.len(), |(at, _)| at + 1);
    let slice = &source[start..end];
    let mut tokens = semantic_tokens_for_index(slice, &CommandDocument::new(slice), catalog, None);
    // LSP encodes every later line relative to the preceding token.
    if let Some(token) = tokens.data.first_mut() {
        token.delta_line += first;
    }
    tokens
}

pub(crate) fn semantic_tokens_for_index(
    source: &str,
    document: &CommandDocument,
    catalog: &CommandCatalog,
    line_range: Option<(u32, u32)>,
) -> SemanticTokens {
    let (window, base, first) = match line_range {
        Some((first, last)) if source == document.source() => {
            let Some(line) = document.lines().get(first as usize) else {
                return SemanticTokens::default();
            };
            if last < first {
                return SemanticTokens::default();
            }
            let start = line.byte_range.start;
            let end = document
                .lines()
                .get((last as usize).saturating_add(1))
                .map_or(source.len(), |next| next.byte_range.start);
            (&source[start..end], start, first)
        }
        _ => (source, 0, 0),
    };
    let positions = salp_text::LineIndex::new(window);
    let mut cursor = positions.cursor();
    semantic_tokens_for_index_with_positions(source, document, catalog, line_range, |offset| {
        let mut position = cursor.position(window, offset - base);
        position.line += first;
        position
    })
}

pub(crate) fn semantic_tokens_for_index_with_positions<F>(
    source: &str,
    document: &CommandDocument,
    catalog: &CommandCatalog,
    line_range: Option<(u32, u32)>,
    position: F,
) -> SemanticTokens
where
    F: FnMut(usize) -> Position,
{
    with_json_ranges(source, document, catalog, line_range, position, |_| {})
}

pub(crate) fn with_json_ranges<F>(
    source: &str,
    document: &CommandDocument,
    catalog: &CommandCatalog,
    line_range: Option<(u32, u32)>,
    position: F,
    json: impl FnMut(std::ops::Range<usize>),
) -> SemanticTokens
where
    F: FnMut(usize) -> Position,
{
    let mut batch = TokenBatch::default();
    batch.append(source, document, catalog, line_range, position, json);
    encode_line_tokens(batch.spans)
}

pub(crate) fn for_entries(
    source: &str,
    lines: &salp_text::LineIndex,
    entries: &[crate::ParsedEmbeddedMcfunction],
    range: Option<lsp_types::Range>,
    catalog: &CommandCatalog,
) -> SemanticTokens {
    let mut batch = TokenBatch::default();
    let mut cursor = lines.cursor();
    for entry in entries {
        let embedded = &entry.embedded;
        if !embedded.is_active()
            || range.is_some_and(|range| {
                let span = lines.byte_range_to_lsp(source, embedded.source_span());
                span.end < range.start || span.start > range.end
            })
        {
            continue;
        }
        batch.append(
            embedded.command(),
            &entry.index,
            catalog,
            None,
            |offset| cursor.position(source, embedded.host_offset_for_command_byte(offset)),
            |_| {},
        );
    }
    encode_line_tokens(batch.spans)
}

// Collect absolute spans across documents, then sort and delta-encode once.
#[derive(Default)]
struct TokenBatch<'doc, 'catalog> {
    spans: Vec<LineToken>,
    lexical: Vec<crate::Token<'doc>>,
    trace: crate::resolve::ArgumentTrace<'catalog>,
}

impl<'doc, 'catalog> TokenBatch<'doc, 'catalog> {
    fn append(
        &mut self,
        source: &str,
        document: &'doc CommandDocument,
        catalog: &'catalog CommandCatalog,
        line_range: Option<(u32, u32)>,
        mut position: impl FnMut(usize) -> Position,
        mut json: impl FnMut(std::ops::Range<usize>),
    ) {
        let Self {
            spans,
            lexical,
            trace,
        } = self;
        let lines = document.lines();
        let (start, end) = line_range.map_or((0, lines.len()), |(start, end)| {
            (
                start as usize,
                (end as usize).saturating_add(1).min(lines.len()),
            )
        });
        for line in lines.get(start..end).unwrap_or_default() {
            if source.get(line.byte_range.clone()).is_none() {
                continue;
            }
            let line_start = spans.len();
            document.tokens_into(line, lexical);
            let tokens = crate::tokenize::split_attached_block_states(
                lexical,
                catalog,
                &EmptySchemaProvider,
            );
            let slots = trace.trace(&tokens, catalog, &EmptySchemaProvider);
            let base = line.byte_range.start + line.trimmed_start;
            let mut emit = |range: std::ops::Range<usize>, token_type| {
                let start = position(range.start);
                let end = position(range.end);
                if end.line == start.line && end.character > start.character {
                    spans.push(LineToken {
                        line: start.line,
                        start: start.character,
                        length: end.character - start.character,
                        token_type,
                    });
                }
            };
            for (index, token) in tokens.iter().enumerate() {
                let word = token.word;
                let arguments = &slots[index];
                if arguments
                    .iter()
                    .any(|arg| arg.argument_type() == ArgumentType::JsonData)
                {
                    json(base + token.start..base + token.end);
                }
                // A finished modifier can also accept numeric block data.
                // Its continuation suggestions do not make a number a keyword.
                let token_type = if arguments
                    .iter()
                    .any(|arg| arg.argument_type() == ArgumentType::Number)
                    && word.parse::<f64>().is_ok()
                {
                    NUMBER
                } else if index == 0
                    || arguments.iter().any(|arg| {
                        matches!(
                            arg.argument_type(),
                            ArgumentType::Command | ArgumentType::Subcommand
                        )
                    })
                {
                    KEYWORD
                } else if word.starts_with('@') {
                    NAMESPACE
                } else if index > 0
                    && tokens[index - 1].word == "function"
                    && (index == 1 || tokens[index - 2].word == "run")
                {
                    // The name a `function` command runs, alone or after `run`.
                    FUNCTION
                } else if word.starts_with('"') || word.starts_with('\'') {
                    STRING
                } else if matches!(word, "true" | "false") {
                    KEYWORD
                } else if word.starts_with(['~', '^'])
                    || arguments.iter().any(|arg| {
                        matches!(
                            arg.argument_type(),
                            ArgumentType::Coordinate
                                | ArgumentType::IntegerRange
                                | ArgumentType::Number
                        )
                    })
                    || word.parse::<f64>().is_ok()
                {
                    NUMBER
                } else {
                    VARIABLE
                };
                emit(base + token.start..base + token.end, token_type);
            }
            // The only interior spans we highlight are selector properties.
            // Plain commands already have their comment boundary in the line index.
            let raw = &document.source()[line.command_range.clone()];
            if !raw.contains('[') || !raw.contains('@') {
                if line.command_range.end < line.byte_range.end {
                    emit(line.command_range.end..line.byte_range.end, COMMENT);
                }
                continue;
            }
            let ast = document.ast();
            for (id, node) in ast.subtree(line.syntax) {
                if node.kind == SyntaxKind::Comment {
                    emit(node.range().clone(), COMMENT);
                    continue;
                }
                if node.kind != SyntaxKind::Key {
                    continue;
                }
                let mut ancestor = node.parent;
                let mut selector = false;
                while let Some(parent) = ancestor {
                    if ast.node(parent).kind == SyntaxKind::Selector {
                        selector = true;
                        break;
                    }
                    ancestor = ast.node(parent).parent;
                }
                if !selector {
                    continue;
                }
                emit(node.range().clone(), PROPERTY);
                let Some(entry) = node.parent else {
                    continue;
                };
                if let Some(value) = ast.children(entry).find(|&child| child != id) {
                    let node = ast.node(value);
                    let kind = match node.kind {
                        SyntaxKind::String => STRING,
                        SyntaxKind::Number | SyntaxKind::IntegerRange => NUMBER,
                        _ => VARIABLE,
                    };
                    emit(node.range().clone(), kind);
                }
            }
            // Interleave properties with lexical tokens while this line is small.
            spans[line_start..].sort_by_key(|token| (token.line, token.start));
        }
    }
}

fn encode_line_tokens(mut spans: Vec<LineToken>) -> SemanticTokens {
    // A caller-supplied host mapping can still reorder lines.
    if !spans.is_sorted_by_key(|token| (token.line, token.start)) {
        spans.sort_by_key(|token| (token.line, token.start));
    }
    let mut previous_line = 0u32;
    let mut previous_character = 0u32;
    let data = spans
        .into_iter()
        .map(|token| {
            let delta_line = token.line - previous_line;
            let delta_start = if delta_line == 0 {
                token.start - previous_character
            } else {
                token.start
            };
            previous_line = token.line;
            previous_character = token.start;
            SemanticToken {
                delta_line,
                delta_start,
                length: token.length,
                token_type: token.token_type,
                token_modifiers_bitset: 0,
            }
        })
        .collect();
    SemanticTokens {
        result_id: None,
        data,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::CommandCatalog;

    fn semantic_tokens(source: &str, catalog: &CommandCatalog) -> SemanticTokens {
        semantic_tokens_for_index(source, &CommandDocument::new(source), catalog, None)
    }

    #[test]
    fn windows_match_full_index_positions() {
        let service = crate::McfunctionLanguageService::default();
        let catalog = CommandCatalog::bundled().unwrap();
        for source in [
            "",
            "say a\nsay b\nsay c",
            "\r\n# header\r\n\r\n  execute as @a[tag=🌳] run say hé # tail\r\n",
            "say hi\n\n\n# last\r",
            "say hi\ntellraw @a {\"rawtext\":[{\"text\":\"未完\n  say \"a#b\" # note",
        ] {
            let index = CommandDocument::new(source);
            let positions = salp_text::LineIndex::new(source);
            for start in 0..=6 {
                for end in [0, start, start + 1, 6, u32::MAX] {
                    let range = Some((start, end));
                    let expected = semantic_tokens_for_index_with_positions(
                        source,
                        &index,
                        &catalog,
                        range,
                        |offset| positions.position(source, offset),
                    );
                    assert_eq!(
                        service.semantic_tokens_for_range(source, range),
                        expected,
                        "{source:?} {range:?}"
                    );
                    assert_eq!(
                        service.semantic_tokens_with_index(source, &index, range),
                        expected,
                        "{source:?} {range:?}"
                    );
                }
            }
        }
    }

    #[test]
    fn reused_trace_and_position_cursor_match_independent_lines() {
        let catalog = CommandCatalog::bundled().unwrap();
        let lines = [
            "execute as @a[tag=😀,scores={mana=10..}] run function demo/tick",
            "",
            "say hi",
            "  # comment",
            "setblock ~ ~ ~ stone[\"open_bit\"=true]",
            "execute as @e[tag=é] run say 🌳 # note",
        ];
        let source = lines.join("\r\n");
        let document = CommandDocument::new(&source);
        let positions = salp_text::LineIndex::new(&source);
        let actual = semantic_tokens_for_index(&source, &document, &catalog, None);
        let mut spans = Vec::new();
        for line in 0..lines.len() as u32 {
            let single = semantic_tokens_for_index_with_positions(
                &source,
                &document,
                &catalog,
                Some((line, line)),
                |offset| positions.position(&source, offset),
            );
            let mut start = 0;
            for token in single.data {
                start += token.delta_start;
                spans.push(LineToken {
                    line,
                    start,
                    length: token.length,
                    token_type: token.token_type,
                });
            }
        }
        assert_eq!(actual, encode_line_tokens(spans));
    }

    #[test]
    fn command_review_numeric_block_data_is_not_a_keyword() {
        let catalog = CommandCatalog::bundled().unwrap();
        let source = "execute if block ~ ~ ~ stone 0 run say yes";
        let tokens = semantic_tokens(source, &catalog);
        assert_eq!(tokens.data[7].token_type, NUMBER);
        assert_eq!(tokens.data[8].token_type, KEYWORD);
    }

    #[test]
    fn classifies_command_and_string_argument() {
        let catalog = CommandCatalog::bundled().expect("bundled catalog");
        let tokens = semantic_tokens(r#"tellraw @a {"rawtext":[{"text":"hi"}]}"#, &catalog);
        assert!(!tokens.data.is_empty());
        assert!(tokens.data.iter().any(|token| token.token_type == KEYWORD));
        assert!(tokens
            .data
            .iter()
            .any(|token| token.token_type == NAMESPACE));
    }

    #[test]
    fn classifies_comment_suffix() {
        let catalog = CommandCatalog::bundled().expect("bundled catalog");
        let tokens = semantic_tokens("say hi # greeting", &catalog);
        assert!(tokens.data.iter().any(|token| token.token_type == COMMENT));
    }
}
