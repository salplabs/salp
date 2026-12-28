use super::{scan_tokens, JsonSourceToken, JsonSourceTokenKind};

/// One level of indentation in the JSON files Salp formats or creates.
/// Tabs by default, so everyone sees them as wide as they need.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
pub enum Indent {
    #[default]
    Tab,
    /// This many spaces.
    Spaces(u8),
}

impl Indent {
    /// Most spaces per level.
    pub const MAX_SPACES: u8 = 16;

    /// Columns per level. Lines are measured with tabs four columns wide,
    /// whatever an editor shows, so a file formats the same everywhere.
    pub fn tab_size(self) -> usize {
        match self {
            Self::Tab => 4,
            Self::Spaces(width) => width.into(),
        }
    }

    pub fn insert_spaces(self) -> bool {
        self != Self::Tab
    }
}

/// Format JSONC while retaining comments. Strings and comments are copied
/// byte-for-byte; only structural whitespace is changed.
pub fn format_jsonc(source: &str, tab_size: usize, insert_spaces: bool) -> String {
    format_jsonc_with_tokens(source, &scan_tokens(source), tab_size, insert_spaces)
}

/// `source` without comments or whitespace between tokens. Strings and
/// numbers are copied byte-for-byte, so the value is unchanged; a trailing
/// comma stays, as tolerant parsers accept it.
pub fn minify_json(source: &str) -> String {
    let mut out = String::with_capacity(source.len());
    // Tokens with nothing between them are copied at once.
    let mut run = 0..0;
    let _ = crate::document::for_each_token(source, |token| {
        if token.kind != JsonSourceTokenKind::Comment {
            if token.range.start != run.end {
                out.push_str(&source[run.clone()]);
                run.start = token.range.start;
            }
            run.end = token.range.end;
        }
        std::ops::ControlFlow::Continue(())
    });
    out.push_str(&source[run]);
    out
}

/// Format JSONC using a precomputed token stream.
pub fn format_jsonc_with_tokens(
    source: &str,
    tokens: &[JsonSourceToken],
    tab_size: usize,
    insert_spaces: bool,
) -> String {
    format_tokens(source, tokens, tab_size, insert_spaces, false, |_| None)
}

/// Like [`format_jsonc_with_tokens`], with already quoted replacements for
/// string values by opening-quote offset. Measure the same bytes we emit,
/// even when a containing object has moved.
pub fn format_jsonc_with_strings<'a>(
    document: &'a crate::JsonDocument,
    tokens: &[JsonSourceToken],
    tab_size: usize,
    insert_spaces: bool,
    replacement: impl Fn(usize) -> Option<&'a str>,
) -> String {
    format_tokens(
        document.source(),
        tokens,
        tab_size,
        insert_spaces,
        document.is_tolerant(),
        replacement,
    )
}

fn format_tokens<'a>(
    source: &'a str,
    tokens: &[JsonSourceToken],
    tab_size: usize,
    insert_spaces: bool,
    validated: bool,
    replacement: impl Fn(usize) -> Option<&'a str>,
) -> String {
    let indent = if insert_spaces {
        " ".repeat(tab_size.max(1))
    } else {
        "\t".to_owned()
    };
    JsonFormatter {
        replacement,
        source,
        tokens,
        validated,
        indent,
        tab_size: tab_size.max(1),
        out: String::with_capacity(source.len()),
        depth: 0,
        line_start: true,
    }
    .format()
}

/// Columns a leaf object or array may reach and still stay on one line. Long
/// strings and comments can exceed it because they are never split.
const FORMAT_LINE_WIDTH: usize = 80;

// A leaf ends at the first closing delimiter. Stop at a child or
// comment instead of allocating a close-index table for every token.
// Each scan ends before the next opening delimiter, even in deep input.
fn leaf_close(tokens: &[JsonSourceToken], open: usize) -> Option<usize> {
    use JsonSourceTokenKind::*;
    let close = if tokens[open].kind == OpenObject {
        CloseObject
    } else {
        CloseArray
    };
    for (i, token) in tokens.iter().enumerate().skip(open + 1) {
        match token.kind {
            CloseObject | CloseArray => return (token.kind == close).then_some(i),
            OpenObject | OpenArray | Comment => return None,
            _ => {}
        }
    }
    None
}

struct JsonFormatter<'a, 's, F> {
    replacement: F,
    source: &'s str,
    tokens: &'a [JsonSourceToken],
    validated: bool,
    indent: String,
    tab_size: usize,
    out: String,
    depth: usize,
    line_start: bool,
}

impl<'s, F: Fn(usize) -> Option<&'s str>> JsonFormatter<'_, 's, F> {
    fn format(mut self) -> String {
        let mut compact = String::new();
        let mut index = 0;
        while index < self.tokens.len() {
            let token = &self.tokens[index];
            match token.kind {
                JsonSourceTokenKind::OpenObject | JsonSourceTokenKind::OpenArray => {
                    if let Some(close) = leaf_close(self.tokens, index) {
                        if compact_container(
                            self.source,
                            self.tokens,
                            index,
                            close,
                            self.validated,
                            &mut compact,
                            |index| self.token_text(index),
                        )
                        .is_some()
                        {
                            // Splitting an empty container would not shorten its line.
                            let empty = index + 1 == close;
                            if empty || self.fits_on_current_line(&compact, close) {
                                self.append_inline(&compact);
                                index = close + 1;
                                continue;
                            }
                        }
                    }
                    self.open_container(index);
                }
                JsonSourceTokenKind::CloseObject | JsonSourceTokenKind::CloseArray => {
                    self.close_container(index);
                }
                JsonSourceTokenKind::Comma => {
                    self.out.push(',');
                    self.out.push('\n');
                    self.line_start = true;
                }
                JsonSourceTokenKind::Colon => {
                    self.out.push_str(": ");
                    self.line_start = false;
                }
                JsonSourceTokenKind::Comment => {
                    if self.line_start {
                        self.write_indent();
                    }
                    let text = self.token_text(index).trim();
                    self.out.push_str(text);
                    self.out.push('\n');
                    self.line_start = true;
                }
                _ if self.glued(index) => {
                    // Content that is not JSON keeps the text it touches.
                    let text = self.token_text(index);
                    self.out.push_str(text);
                }
                _ => {
                    let text = self.token_text(index);
                    self.append_inline(text);
                }
            }
            index += 1;
        }

        while self.out.ends_with([' ', '\n']) {
            self.out.pop();
        }
        self.out.push('\n');
        self.out
    }

    /// Whether the token at `index` touches the previous one and either is
    /// invalid content, so no space belongs between them.
    fn glued(&self, index: usize) -> bool {
        let token = &self.tokens[index];
        index.checked_sub(1).is_some_and(|previous| {
            let previous = &self.tokens[previous];
            previous.range.end == token.range.start
                && (previous.kind == JsonSourceTokenKind::Invalid
                    || token.kind == JsonSourceTokenKind::Invalid)
                && !self.line_start
        })
    }

    fn token_text(&self, index: usize) -> &'s str {
        let token = &self.tokens[index];
        if token.kind == JsonSourceTokenKind::String {
            if let Some(text) = (self.replacement)(token.range.start) {
                return text;
            }
        }
        &self.source[token.range.clone()]
    }

    fn write_indent(&mut self) {
        let width = self.indent.len() * self.depth;
        if width > 0 {
            self.out.extend(std::iter::repeat_n(
                self.indent.as_bytes()[0] as char,
                width,
            ));
        }
    }

    fn open_container(&mut self, index: usize) {
        if self.line_start {
            self.write_indent();
        } else if !self.out.ends_with([' ', '\n']) {
            self.out.push(' ');
        }
        let text = self.token_text(index);
        self.out.push_str(text);
        self.depth += 1;
        self.out.push('\n');
        self.line_start = true;
    }

    fn close_container(&mut self, index: usize) {
        if !self.out.ends_with('\n') {
            self.out.push('\n');
        }
        self.depth = self.depth.saturating_sub(1);
        self.write_indent();
        let text = self.token_text(index);
        self.out.push_str(text);
        self.line_start = false;
    }

    fn append_inline(&mut self, text: &str) {
        if self.line_start {
            self.write_indent();
            self.line_start = false;
        } else if !self.out.ends_with([' ', '\n']) {
            self.out.push(' ');
        }
        self.out.push_str(text);
    }

    /// Whether `text`, the inline form of the container closing at `close`,
    /// fits on the current line together with the comma that follows it.
    fn fits_on_current_line(&self, text: &str, close: usize) -> bool {
        let line = self.out.rsplit('\n').next().unwrap_or_default();
        let mut width = self.columns(line);
        if self.line_start {
            width += self.columns(&self.indent) * self.depth;
        } else if !self.out.ends_with([' ', '\n']) {
            width += 1;
        }
        let comma = self
            .tokens
            .get(close + 1)
            .is_some_and(|token| token.kind == JsonSourceTokenKind::Comma);
        width + self.columns(text) + usize::from(comma) <= FORMAT_LINE_WIDTH
    }

    /// Characters in `text`, with each tab counted as `tab_size`. Wide
    /// characters such as CJK count as one.
    fn columns(&self, text: &str) -> usize {
        text.chars()
            .map(|c| if c == '\t' { self.tab_size } else { 1 })
            .sum()
    }
}

fn compact_container<'s>(
    source: &str,
    tokens: &[JsonSourceToken],
    open: usize,
    close: usize,
    validated: bool,
    output: &mut String,
    token_text: impl Fn(usize) -> &'s str,
) -> Option<()> {
    output.clear();
    output.push_str(&source[tokens[open].range.clone()]);
    if open + 1 == close {
        output.push_str(&source[tokens[close].range.clone()]);
        return Some(());
    }

    let spaced = tokens[open].kind == JsonSourceTokenKind::OpenObject;
    if spaced {
        output.push(' ');
    }
    let mut expect = match tokens[open].kind {
        JsonSourceTokenKind::OpenObject => CompactExpectation::ObjectKey,
        JsonSourceTokenKind::OpenArray => CompactExpectation::Value,
        _ => return None,
    };

    for (index, token) in tokens.iter().enumerate().take(close).skip(open + 1) {
        let text = token_text(index);
        match (tokens[open].kind, expect, token.kind) {
            (
                JsonSourceTokenKind::OpenObject,
                CompactExpectation::ObjectKey,
                JsonSourceTokenKind::String,
            ) if validated || is_valid_json_string(text) => {
                output.push_str(text);
                expect = CompactExpectation::Colon;
            }
            (
                JsonSourceTokenKind::OpenObject,
                CompactExpectation::Colon,
                JsonSourceTokenKind::Colon,
            ) => {
                output.push_str(": ");
                expect = CompactExpectation::Value;
            }
            (_, CompactExpectation::Value, kind)
                if is_primitive_token(source, token, kind, validated) =>
            {
                output.push_str(text);
                expect = CompactExpectation::Comma;
            }
            (_, CompactExpectation::Comma, JsonSourceTokenKind::Comma) => {
                output.push(',');
                if index + 1 < close {
                    output.push(' ');
                    expect = if tokens[open].kind == JsonSourceTokenKind::OpenObject {
                        CompactExpectation::ObjectKey
                    } else {
                        CompactExpectation::Value
                    };
                } else {
                    expect = CompactExpectation::TrailingComma;
                }
            }
            _ => return None,
        }
    }

    if !matches!(
        expect,
        CompactExpectation::Comma | CompactExpectation::TrailingComma
    ) {
        return None;
    }
    if spaced && !matches!(expect, CompactExpectation::TrailingComma) {
        output.push(' ');
    }
    output.push_str(&source[tokens[close].range.clone()]);
    Some(())
}

#[derive(Clone, Copy)]
enum CompactExpectation {
    ObjectKey,
    Colon,
    Value,
    Comma,
    TrailingComma,
}

fn is_valid_json_string(text: &str) -> bool {
    crate::decode_string_literal(text).is_some()
}

fn is_primitive_token(
    source: &str,
    token: &JsonSourceToken,
    kind: JsonSourceTokenKind,
    validated: bool,
) -> bool {
    if !matches!(
        kind,
        JsonSourceTokenKind::String | JsonSourceTokenKind::Number | JsonSourceTokenKind::Keyword
    ) {
        return false;
    }
    validated || crate::JsonDocument::scalar_literal(&source[token.range.clone()]).is_some()
}
