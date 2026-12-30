//! Semantic tokens of `.lang` documents (protocol delta/range adapt in salp_lsp).

use salp_text::LineIndex;

/// Molang legend indices (shared by the LSP semanticTokens legend).
const TOKEN_PROPERTY: u32 = 2;
const TOKEN_STRING: u32 = 6;
const TOKEN_OPERATOR: u32 = 7;
const TOKEN_COMMENT: u32 = 8;

pub(crate) fn lang_tokens(source: &str, document: &salp_bedrock::LangDocument) -> Vec<u32> {
    let line_index = LineIndex::new(source);
    let mut absolute = Vec::new();
    for comment in document.trivia().comments() {
        let range = comment.span.range();
        push_span(
            &mut absolute,
            &line_index,
            source,
            range.clone(),
            TOKEN_COMMENT,
        );
    }
    for entry in document.entries() {
        push_span(
            &mut absolute,
            &line_index,
            source,
            entry.key_range(),
            TOKEN_PROPERTY,
        );
        if let Some(eq) = source[entry.line_range()].find('=') {
            let offset = entry.line_range().start + eq;
            push_span(
                &mut absolute,
                &line_index,
                source,
                offset..offset + 1,
                TOKEN_OPERATOR,
            );
        }
        push_span(
            &mut absolute,
            &line_index,
            source,
            entry.value_range(),
            TOKEN_STRING,
        );
    }
    encode_absolute(&mut absolute)
}

fn push_span(
    absolute: &mut Vec<AbsoluteToken>,
    line_index: &LineIndex,
    source: &str,
    range: std::ops::Range<usize>,
    token_type: u32,
) {
    if range.start >= range.end || range.start >= source.len() {
        return;
    }
    let start = line_index.position(source, range.start);
    let end = line_index.position(source, range.end.min(source.len()));
    if start.line == end.line {
        absolute.push(AbsoluteToken {
            line: start.line,
            start: start.character,
            length: end.character.saturating_sub(start.character).max(1),
            token_type,
            modifiers: 0,
        });
    } else {
        push_line_spans(absolute, line_index, source, &range, token_type);
    }
}

fn push_line_spans(
    absolute: &mut Vec<AbsoluteToken>,
    line_index: &LineIndex,
    source: &str,
    token_range: &std::ops::Range<usize>,
    token_type: u32,
) {
    let start = token_range.start.min(source.len());
    let end = token_range.end.min(source.len());
    if start >= end {
        return;
    }
    let mut offset = start;
    while offset < end {
        let pos = line_index.position(source, offset);
        let line_end = source[offset..]
            .find('\n')
            .map(|rel| offset + rel)
            .unwrap_or(end)
            .min(end);
        let end_pos = line_index.position(source, line_end);
        let length = if pos.line == end_pos.line {
            end_pos.character.saturating_sub(pos.character)
        } else {
            // Rest of line until newline.
            let newline = source[offset..].find('\n').unwrap_or(source.len() - offset);
            u32::try_from(newline).unwrap_or(0)
        };
        if length > 0 {
            absolute.push(AbsoluteToken {
                line: pos.line,
                start: pos.character,
                length,
                token_type,
                modifiers: 0,
            });
        }
        offset = if line_end < end { line_end + 1 } else { end };
    }
}

struct AbsoluteToken {
    line: u32,
    start: u32,
    length: u32,
    token_type: u32,
    modifiers: u32,
}

fn encode_absolute(tokens: &mut [AbsoluteToken]) -> Vec<u32> {
    tokens.sort_by_key(|token| (token.line, token.start, token.length, token.token_type));
    let mut data = Vec::with_capacity(tokens.len() * 5);
    let mut prev_line = 0u32;
    let mut prev_start = 0u32;
    for token in tokens.iter() {
        let delta_line = token.line.saturating_sub(prev_line);
        let delta_start = if delta_line == 0 {
            token.start.saturating_sub(prev_start)
        } else {
            token.start
        };
        data.extend_from_slice(&[
            delta_line,
            delta_start,
            token.length,
            token.token_type,
            token.modifiers,
        ]);
        prev_line = token.line;
        prev_start = token.start;
    }
    data
}
