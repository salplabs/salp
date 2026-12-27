//! Lexer-derived semantic token spans for Molang sources.

use lsp_types::{Position, SemanticToken, SemanticTokenType, SemanticTokens};

use crate::json_host::EmbeddedMolang;
use crate::lexer::{self, SpannedToken as Token, TokenKind};
use salp_text::LineIndex;

/// Token classes, in the order of the legend.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SemanticKind {
    Keyword,
    Namespace,
    Property,
    Function,
    Variable,
    Number,
    String,
    Operator,
    Comment,
}
/// A range of the source with its class.
pub type SemanticSpan = (salp_syntax::Span, SemanticKind);

/// Two spans, those of most expressions, stay in place.
pub(crate) type SemanticSpans = smallvec::SmallVec<[SemanticSpan; 2]>;

/// Indexed by [`SemanticKind`].
static SEMANTIC_TOKEN_TYPES: [SemanticTokenType; 9] = [
    SemanticTokenType::KEYWORD,
    SemanticTokenType::NAMESPACE,
    SemanticTokenType::PROPERTY,
    SemanticTokenType::FUNCTION,
    SemanticTokenType::VARIABLE,
    SemanticTokenType::NUMBER,
    SemanticTokenType::STRING,
    SemanticTokenType::OPERATOR,
    SemanticTokenType::COMMENT,
];

impl SemanticKind {
    /// The kind's name in the language server protocol.
    pub fn as_str(self) -> &'static str {
        SEMANTIC_TOKEN_TYPES[self as usize].as_str()
    }
}

pub(crate) fn semantic_token_types() -> Vec<SemanticTokenType> {
    SEMANTIC_TOKEN_TYPES.to_vec()
}

pub(crate) fn semantic_spans(source: &str) -> SemanticSpans {
    let mut diagnostics = Vec::new();
    let tokens = lexer::lex_spanned(
        source,
        lexer::LexerMode {
            emit_whitespace: false,
            merge_compound_operators: true,
            emit_invalid_tokens: true,
        },
        &mut diagnostics,
    );
    semantic_spans_from_tokens(source, &tokens)
}

pub(crate) fn semantic_spans_from_tokens(source: &str, tokens: &[Token]) -> SemanticSpans {
    semantic_spans_with_trivia(source, tokens, &trivia(source))
}

pub(crate) fn semantic_spans_with_trivia(
    source: &str,
    tokens: &[Token],
    trivia: &salp_syntax::Trivia,
) -> SemanticSpans {
    let comments = trivia.comments();
    // The parser sees apostrophes inside comments as string delimiters.
    // If a quote can hide later tokens, lex once with the comments blanked,
    // preserving every original byte offset.
    let repaired;
    let tokens = if comments.iter().any(|c| c.span.text(source).contains('\'')) {
        let mut bytes = source.as_bytes().to_vec();
        for comment in comments {
            bytes[comment.span.range()].fill(b' ');
        }
        let masked = std::str::from_utf8(&bytes).expect("comment boundaries are UTF-8 boundaries");
        repaired = lexer::lex_spanned(masked, lexer::PARSER_MODE, &mut Vec::new());
        &repaired
    } else {
        tokens
    };
    let mut spans = SemanticSpans::new();
    // The four tokens of `query.name` (one is the end) give two spans.
    if tokens.len() > 4 {
        spans.reserve(tokens.len() + comments.len());
    }
    // Tokens and comments are both ordered, so one pass merges them.
    let mut inside = 0;
    let mut merged = 0;
    for token in tokens {
        let span = token.span;
        while comments
            .get(inside)
            .is_some_and(|comment| comment.span.end <= span.start)
        {
            inside += 1;
        }
        if comments
            .get(inside)
            .is_some_and(|comment| span.start >= comment.span.start && span.end <= comment.span.end)
        {
            continue;
        }
        let kind = match token.kind {
            TokenKind::Number => SemanticKind::Number,
            TokenKind::String => SemanticKind::String,
            TokenKind::Ident => classify_identifier(source, span.start as usize, span.end as usize),
            TokenKind::Plus
            | TokenKind::Minus
            | TokenKind::Slash
            | TokenKind::Star
            | TokenKind::Lt
            | TokenKind::Gt
            | TokenKind::Eq
            | TokenKind::Question
            | TokenKind::Bang
            | TokenKind::And
            | TokenKind::Or
            | TokenKind::Colon
            | TokenKind::Arrow
            | TokenKind::EqEq
            | TokenKind::NotEq
            | TokenKind::Lte
            | TokenKind::Gte
            | TokenKind::Coalesce
            | TokenKind::PlusPlus
            | TokenKind::MinusMinus => SemanticKind::Operator,
            _ => continue,
        };
        while let Some(comment) = comments
            .get(merged)
            .filter(|comment| (comment.span.start, comment.span.end) < (span.start, span.end))
        {
            spans.push((comment.span, SemanticKind::Comment));
            merged += 1;
        }
        spans.push((span, kind));
    }
    spans.extend(
        comments[merged..]
            .iter()
            .map(|comment| (comment.span, SemanticKind::Comment)),
    );
    spans
}

fn classify_identifier(source: &str, start: usize, end: usize) -> SemanticKind {
    let text = &source[start..end];
    if lexer::is_keyword(text) {
        return SemanticKind::Keyword;
    }
    if lexer::is_scope(text) {
        return SemanticKind::Namespace;
    }
    let after = source[end..]
        .chars()
        .find(|character| !character.is_whitespace());
    if after == Some('(') {
        return SemanticKind::Function;
    }
    if !source[..start].ends_with('.') {
        return SemanticKind::Variable;
    }
    let scope = source[..start].trim_end_matches('.').as_bytes();
    let word = scope
        .iter()
        .rposition(|&byte| !(byte.is_ascii_alphanumeric() || byte == b'_'))
        .map_or(0, |before| before + 1);
    if matches!(&scope[word..], b"math" | b"query" | b"q") {
        SemanticKind::Function
    } else {
        SemanticKind::Property
    }
}

pub(crate) fn filter_spans_for_range(
    source: &str,
    spans: &[SemanticSpan],
    line_index: &LineIndex,
    range: Option<lsp_types::Range>,
) -> Vec<SemanticSpan> {
    let Some(range) = range else {
        return spans.to_vec();
    };
    spans
        .iter()
        .filter(|(span, _)| span_intersects_range(source, line_index, *span, range))
        .copied()
        .collect()
}

pub(crate) fn span_intersects_range(
    source: &str,
    line_index: &LineIndex,
    span: salp_syntax::Span,
    range: lsp_types::Range,
) -> bool {
    let start = line_index.position(source, span.start as usize);
    let end = line_index.position(source, span.end.saturating_sub(1).max(span.start) as usize);
    token_position_intersects_range(&start, &end, &range)
}

pub(crate) fn embedded_source_intersects_range(
    source: &str,
    line_index: &LineIndex,
    embedded: &EmbeddedMolang,
    range: Option<lsp_types::Range>,
) -> bool {
    let Some(range) = range else {
        return true;
    };
    let start = line_index.position(source, embedded.source_span.start);
    let end = line_index.position(
        source,
        embedded
            .source_span
            .end
            .saturating_sub(1)
            .max(embedded.source_span.start),
    );
    token_position_intersects_range(&start, &end, &range)
}

fn token_position_intersects_range(
    start: &Position,
    end: &Position,
    range: &lsp_types::Range,
) -> bool {
    if end.line < range.start.line {
        return false;
    }
    if start.line > range.end.line {
        return false;
    }
    if start.line == range.end.line && start.character >= range.end.character {
        return false;
    }
    if end.line == range.start.line && end.character < range.start.character {
        return false;
    }
    true
}

pub(crate) fn encode_semantic_spans(
    source: &str,
    mut spans: Vec<SemanticSpan>,
    line_index: &LineIndex,
) -> SemanticTokens {
    spans.sort_by_key(|(span, _)| (span.start, span.end));
    encode_sorted_semantic_spans(source, &spans, line_index)
}

pub(crate) fn encode_sorted_semantic_spans(
    source: &str,
    spans: &[SemanticSpan],
    line_index: &LineIndex,
) -> SemanticTokens {
    let mut previous_line = 0u32;
    let mut previous_character = 0u32;
    let single_line = line_index.line_end(0) == source.len();
    let mut data = Vec::with_capacity(spans.len() + usize::from(!single_line && !spans.is_empty()));
    let mut cursor = line_index.cursor();
    for &(span, kind) in spans {
        let end = span.end as usize;
        let (mut start, last_line) = if single_line {
            (Position::new(0, cursor.column(0, span.start as usize)), 0)
        } else {
            (
                cursor.position(source, span.start as usize),
                cursor.line(end),
            )
        };
        loop {
            let line = start.line as usize;
            let last = line == last_line;
            // column clamps to the content before the line terminator.
            let column = cursor.column(line, end);
            if column > start.character {
                let delta_line = start.line - previous_line;
                let delta_start = if delta_line == 0 {
                    start.character - previous_character
                } else {
                    start.character
                };
                data.push(SemanticToken {
                    delta_line,
                    delta_start,
                    length: column - start.character,
                    token_type: kind as u32,
                    token_modifiers_bitset: 0,
                });
                previous_line = start.line;
                previous_character = start.character;
            }
            if last {
                break;
            }
            start = Position::new(start.line + 1, 0);
        }
    }
    SemanticTokens {
        result_id: None,
        data,
    }
}

pub(crate) fn trivia(source: &str) -> salp_syntax::Trivia {
    salp_syntax::Trivia::slash_comments(source, b'\'')
}

#[cfg(test)]
mod comment_order_tests {
    use super::*;
    use crate::Span;

    fn comment_spans(source: &str) -> Vec<Span> {
        let trivia = trivia(source);
        let comments = trivia.comments().iter();
        comments.map(|comment| comment.span.range()).collect()
    }

    #[test]
    fn escaped_quote_does_not_end_a_string() {
        let source = "'a\\'/* not a comment */' // real";
        let comments = comment_spans(source);
        assert_eq!(comments.len(), 1);
        assert_eq!(&source[comments[0].clone()], "// real");
    }

    #[test]
    fn comments_mask_only_tokens_inside_their_spans() {
        let source = "variable.a = 1; // variable.bad = 99\nvariable.b = '/* literal */'; /* query.bad */ return variable.b";
        let comments = comment_spans(source);
        assert_eq!(comments.len(), 2);
        let spans = semantic_spans(source);
        for (span, kind) in &spans {
            let span = &span.range();
            if *kind == SemanticKind::Comment {
                assert!(comments.contains(span));
            } else {
                assert!(!comments
                    .iter()
                    .any(|comment| span.start >= comment.start && span.end <= comment.end));
            }
        }
        assert_eq!(
            spans
                .iter()
                .filter(|(_, kind)| *kind == SemanticKind::Comment)
                .count(),
            2
        );
        assert!(spans.iter().any(|(span, kind)| {
            *kind == SemanticKind::String && span.text(source) == "'/* literal */'"
        }));
        assert!(spans.iter().any(|(span, kind)| {
            *kind == SemanticKind::Keyword && span.text(source) == "return"
        }));
    }
}
