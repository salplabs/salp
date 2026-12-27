//! Unified Molang lexer used by both parsing and editor/tooling.

use std::ops::Range;

/// A byte range in a Molang source document.
pub type Span = Range<usize>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenKind {
    Whitespace,
    Invalid,
    Number,
    String,
    Ident,
    Plus,
    Minus,
    Star,
    Slash,
    Dot,
    Arrow,
    Comma,
    Colon,
    Semi,
    LParen,
    RParen,
    LBrace,
    RBrace,
    LBracket,
    RBracket,
    Question,
    Bang,
    Eq,
    EqEq,
    NotEq,
    Lt,
    Lte,
    Gt,
    Gte,
    And,
    Or,
    Coalesce,
    PlusPlus,
    MinusMinus,
    Eof,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TokenDiagnostic {
    pub message: String,
    pub start: usize,
    pub end: usize,
}

#[derive(Debug, Clone)]
pub struct Token {
    pub kind: TokenKind,
    pub text: String,
    pub span: Span,
}

#[derive(Debug, Clone, Copy)]
pub struct LexerMode {
    /// Emit whitespace tokens into the token stream.
    pub emit_whitespace: bool,
    /// Merge compound operators like `->`, `==`, `&&`, `??`, postfix `++/--`.
    pub merge_compound_operators: bool,
    /// Emit an `Invalid` token on unknown characters.
    pub emit_invalid_tokens: bool,
}

// First-byte classes keep the common identifier/number/whitespace paths
// separate from operator lookahead. Non-ASCII bytes enter UTF-8 recovery.
const FIRST_BYTE: [TokenKind; 256] = {
    let mut table = [TokenKind::Invalid; 256];
    let mut index = 0;
    while index < 256 {
        let byte = index as u8;
        table[index] = if byte.is_ascii_alphabetic() || byte == b'_' {
            TokenKind::Ident
        } else if byte.is_ascii_digit() {
            TokenKind::Number
        } else if byte.is_ascii_whitespace() {
            TokenKind::Whitespace
        } else {
            match byte {
                b'+' => TokenKind::Plus,
                b'-' => TokenKind::Minus,
                b'*' => TokenKind::Star,
                b'/' => TokenKind::Slash,
                b'.' => TokenKind::Dot,
                b',' => TokenKind::Comma,
                b':' => TokenKind::Colon,
                b';' => TokenKind::Semi,
                b'(' => TokenKind::LParen,
                b')' => TokenKind::RParen,
                b'{' => TokenKind::LBrace,
                b'}' => TokenKind::RBrace,
                b'[' => TokenKind::LBracket,
                b']' => TokenKind::RBracket,
                b'?' => TokenKind::Question,
                b'!' => TokenKind::Bang,
                b'=' => TokenKind::Eq,
                b'<' => TokenKind::Lt,
                b'>' => TokenKind::Gt,
                b'\'' => TokenKind::String,
                _ => TokenKind::Invalid,
            }
        };
        index += 1;
    }
    table
};

fn postfix_pair(bytes: &[u8], start: usize) -> bool {
    if start == 0 {
        return false;
    }
    let previous = bytes[start - 1];
    if !previous.is_ascii_alphanumeric() && !matches!(previous, b'_' | b')' | b']') {
        return false;
    }
    // A following operand makes the two signs binary subtraction and
    // unary negation. A comparison such as x--!=0 still follows a postfix.
    let rest = bytes[start + 2..].trim_ascii_start();
    let Some(&next) = rest.first() else {
        return true;
    };
    if next.is_ascii_digit() {
        return false;
    }
    if bytes[start] == b'+' || rest.starts_with(b"!=") {
        return true;
    }
    !matches!(
        FIRST_BYTE[next as usize],
        TokenKind::Ident
            | TokenKind::LParen
            | TokenKind::LBracket
            | TokenKind::LBrace
            | TokenKind::Bang
            | TokenKind::String
    ) && !(next == b'.' && rest.get(1).is_some_and(u8::is_ascii_digit))
}

/// Allocation-free internal tokens; text is borrowed from the original source.
#[derive(Debug, Clone, Copy)]
#[repr(C)]
pub(crate) struct SpannedToken {
    pub kind: TokenKind,
    pub span: salp_syntax::Span,
}
const _: () = assert!(std::mem::size_of::<SpannedToken>() == 12);
impl SpannedToken {
    pub fn text<'a>(&self, source: &'a str) -> &'a str {
        let text = &source[self.span.range()];
        match self.kind {
            TokenKind::String => {
                let content = text.strip_prefix('\'').unwrap_or(text);
                // An escaped trailing quote is content in an unterminated literal.
                let slashes = content
                    .as_bytes()
                    .iter()
                    .rev()
                    .skip(1)
                    .take_while(|&&c| c == b'\\')
                    .count();
                if content.ends_with('\'') && slashes % 2 == 0 {
                    &content[..content.len() - 1]
                } else {
                    content
                }
            }
            TokenKind::Number => text.trim_end_matches(['f', 'F']),
            _ => text,
        }
    }
    fn owned(self, source: &str) -> Token {
        let text = match self.kind {
            TokenKind::Ident => self.text(source).to_ascii_lowercase(),
            TokenKind::Whitespace | TokenKind::Invalid | TokenKind::Eof => String::new(),
            _ => self.text(source).to_owned(),
        };
        Token {
            kind: self.kind,
            text,
            span: self.span.range(),
        }
    }
}

#[inline]
fn identifier_end(bytes: &[u8], start: usize) -> usize {
    let mut end = start + 1;
    while end < bytes.len()
        && matches!(
            FIRST_BYTE[bytes[end] as usize],
            TokenKind::Ident | TokenKind::Number
        )
    {
        end += 1;
    }
    end
}

pub(crate) fn member_end(source: &str, start: usize) -> Option<usize> {
    let bytes = source.as_bytes();
    (FIRST_BYTE[*bytes.get(start)? as usize] == TokenKind::Ident)
        .then(|| identifier_end(bytes, start))
}

pub(crate) fn path_pair(source: &str) -> Option<(usize, bool)> {
    const CLASS: [u8; 256] = {
        let mut table = [0; 256];
        let mut index = 0;
        while index < 256 {
            if matches!(FIRST_BYTE[index], TokenKind::Ident | TokenKind::Number) {
                table[index] = if (index as u8).is_ascii_uppercase() {
                    2
                } else {
                    1
                };
            }
            index += 1;
        }
        table
    };
    let bytes = source.as_bytes();
    if bytes.len() > u32::MAX as usize || FIRST_BYTE[*bytes.first()? as usize] != TokenKind::Ident {
        return None;
    }
    let mut flags = 0;
    let mut offset = 0;
    while offset < bytes.len() {
        let class = CLASS[bytes[offset] as usize];
        if class == 0 {
            break;
        }
        flags |= class;
        offset += 1;
    }
    let dot = offset;
    if bytes.get(dot) != Some(&b'.')
        || FIRST_BYTE[*bytes.get(dot + 1)? as usize] != TokenKind::Ident
    {
        return None;
    }
    for &byte in &bytes[dot + 1..] {
        let class = CLASS[byte as usize];
        if class == 0 {
            return None;
        }
        flags |= class;
    }
    Some((dot, flags & 2 != 0))
}

/// A word that is no name, in any case.
pub(crate) fn is_keyword(word: &str) -> bool {
    // Its length and first letter leave one keyword it could be.
    let Some(first) = word.as_bytes().first() else {
        return false;
    };
    let keyword = match (word.len(), first.to_ascii_lowercase()) {
        (4, b't') => "true",
        (4, b'n') => "null",
        (4, b'l') => "loop",
        (5, b'f') => "false",
        (5, b'b') => "break",
        (6, b'r') => "return",
        (8, b'c') => "continue",
        (8, b'f') => "for_each",
        _ => return false,
    };
    word.eq_ignore_ascii_case(keyword)
}

/// The long or short name of a scope, in any case.
pub(crate) fn is_scope(word: &str) -> bool {
    let Some(first) = word.as_bytes().first() else {
        return false;
    };
    let scope = match (word.len(), first.to_ascii_lowercase()) {
        (1, b'v' | b'q' | b't' | b'c') => return true,
        (4, b'm') => "math",
        (4, b't') => "temp",
        (5, b'q') => "query",
        (7, b'c') => "context",
        (8, b'v') => "variable",
        _ => return false,
    };
    word.eq_ignore_ascii_case(scope)
}

pub(crate) fn path_pair_tokens(dot: usize, end: usize) -> [SpannedToken; 4] {
    let token = |kind, start, end| SpannedToken {
        kind,
        span: salp_syntax::Span::from_usize(start, end),
    };
    [
        token(TokenKind::Ident, 0, dot),
        token(TokenKind::Dot, dot, dot + 1),
        token(TokenKind::Ident, dot + 1, end),
        token(TokenKind::Eof, end, end),
    ]
}

pub(crate) const PARSER_MODE: LexerMode = LexerMode {
    emit_whitespace: false,
    merge_compound_operators: true,
    emit_invalid_tokens: false,
};

#[inline]
pub(crate) fn next_runtime(
    source: &str,
    mut offset: usize,
    diagnostics: &mut Vec<crate::ParseDiagnostic>,
) -> SpannedToken {
    while offset < source.len() {
        let (token, next) = lex_one(source.as_bytes(), source, PARSER_MODE, offset, diagnostics);
        if let Some(token) = token {
            return token;
        }
        offset = next;
    }
    SpannedToken {
        kind: TokenKind::Eof,
        span: salp_syntax::Span::empty(offset as u32),
    }
}

#[inline(always)]
fn lex_one(
    bytes: &[u8],
    source: &str,
    mode: LexerMode,
    mut i: usize,
    diagnostics: &mut Vec<crate::ParseDiagnostic>,
) -> (Option<SpannedToken>, usize) {
    let start = i;
    let b = bytes[i];
    let kind = FIRST_BYTE[b as usize];

    if kind == TokenKind::Whitespace {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if mode.emit_whitespace {
            return (
                Some(SpannedToken {
                    kind: TokenKind::Whitespace,

                    span: salp_syntax::Span::from_usize(start, i),
                }),
                i,
            );
        }
        return (None, i);
    }

    if mode.merge_compound_operators
        && matches!(
            b,
            b'=' | b'!' | b'<' | b'>' | b'&' | b'|' | b'?' | b'+' | b'-'
        )
    {
        let next = bytes.get(i + 1).copied();
        let pair = match (b, next) {
            (b'=', Some(b'=')) => Some(TokenKind::EqEq),
            (b'!', Some(b'=')) => Some(TokenKind::NotEq),
            (b'<', Some(b'=')) => Some(TokenKind::Lte),
            (b'>', Some(b'=')) => Some(TokenKind::Gte),
            (b'&', Some(b'&')) => Some(TokenKind::And),
            (b'|', Some(b'|')) => Some(TokenKind::Or),
            (b'?', Some(b'?')) => Some(TokenKind::Coalesce),
            (b'+', Some(b'+')) => postfix_pair(bytes, start).then_some(TokenKind::PlusPlus),
            (b'-', Some(b'-')) => postfix_pair(bytes, start).then_some(TokenKind::MinusMinus),
            (b'-', Some(b'>')) => Some(TokenKind::Arrow),
            _ => None,
        };
        if let Some(kind) = pair {
            i += 2;
            return (
                Some(SpannedToken {
                    kind,
                    span: salp_syntax::Span::from_usize(start, i),
                }),
                i,
            );
        }
    }

    match kind {
        TokenKind::String => {
            i += 1;
            let mut escaped = false;
            while i < bytes.len() && (bytes[i] != b'\'' || escaped) {
                escaped = bytes[i] == b'\\' && !escaped;
                if bytes[i] != b'\\' {
                    escaped = false;
                }
                i += 1;
            }
            let closed = i < bytes.len();
            if closed {
                i += 1;
            }
            if !closed {
                diagnostics.push(salp_syntax::Issue::new(
                    crate::parser::MolangIssueKind::UnterminatedString,
                    salp_syntax::Span::from_usize(start, i),
                ));
            }
            return (
                Some(SpannedToken {
                    kind: TokenKind::String,

                    span: salp_syntax::Span::from_usize(start, i),
                }),
                i,
            );
        }
        TokenKind::Number => {
            i += 1;
            while i < bytes.len() && (bytes[i].is_ascii_digit() || bytes[i] == b'.') {
                i += 1;
            }
            if matches!(bytes.get(i), Some(b'f' | b'F')) {
                i += 1;
            }
            return (
                Some(SpannedToken {
                    kind: TokenKind::Number,

                    span: salp_syntax::Span::from_usize(start, i),
                }),
                i,
            );
        }
        TokenKind::Ident => {
            i = identifier_end(bytes, start);
            return (
                Some(SpannedToken {
                    kind: TokenKind::Ident,

                    span: salp_syntax::Span::from_usize(start, i),
                }),
                i,
            );
        }
        TokenKind::Invalid => {
            let character = source[start..].chars().next().unwrap_or('\u{FFFD}');
            i += character.len_utf8();
            diagnostics.push(salp_syntax::Issue::new(
                crate::parser::MolangIssueKind::InvalidCharacter,
                salp_syntax::Span::from_usize(start, i),
            ));
            if mode.emit_invalid_tokens {
                return (
                    Some(SpannedToken {
                        kind: TokenKind::Invalid,

                        span: salp_syntax::Span::from_usize(start, i),
                    }),
                    i,
                );
            }
            return (None, i);
        }
        _ => {}
    }

    i += 1;
    (
        Some(SpannedToken {
            kind,

            span: salp_syntax::Span::from_usize(start, i),
        }),
        i,
    )
}

/// Tokenize `source` according to `mode`.
///
/// The returned stream always ends with an `Eof` token.
pub fn lex(source: &str, mode: LexerMode, diagnostics: &mut Vec<TokenDiagnostic>) -> Vec<Token> {
    let mut issues = Vec::new();
    let tokens = lex_with(source, mode, &mut issues, |token| token.owned(source));
    diagnostics.extend(issues.iter().map(|issue| TokenDiagnostic {
        message: crate::parser::diagnostic_message(source, issue),
        start: issue.span.start as usize,
        end: issue.span.end as usize,
    }));
    tokens
}

#[inline]
pub(crate) fn lex_spanned(
    source: &str,
    mode: LexerMode,
    diagnostics: &mut Vec<crate::ParseDiagnostic>,
) -> Vec<SpannedToken> {
    lex_with(source, mode, diagnostics, |token| token)
}

#[inline]
pub(crate) fn lex_with<T>(
    source: &str,
    mode: LexerMode,
    diagnostics: &mut Vec<crate::ParseDiagnostic>,
    emit: impl FnMut(SpannedToken) -> T,
) -> Vec<T> {
    let mut out = Vec::with_capacity((source.len() / 3 + 1).min(256));
    lex_into(source, mode, diagnostics, &mut out, emit);
    out
}

/// Append tokens to caller-owned storage, including the final Eof.
#[inline]
pub(crate) fn lex_into<T>(
    source: &str,
    mode: LexerMode,
    diagnostics: &mut Vec<crate::ParseDiagnostic>,
    out: &mut Vec<T>,
    mut emit: impl FnMut(SpannedToken) -> T,
) {
    let bytes = source.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let (token, next_i) = lex_one(bytes, source, mode, i, diagnostics);
        i = next_i;
        if let Some(token) = token {
            out.push(emit(token));
            if token.kind == TokenKind::Ident && bytes.get(i) == Some(&b'.') {
                if let Some(end) = member_end(source, i + 1) {
                    out.push(emit(SpannedToken {
                        kind: TokenKind::Dot,
                        span: salp_syntax::Span::from_usize(i, i + 1),
                    }));
                    out.push(emit(SpannedToken {
                        kind: TokenKind::Ident,
                        span: salp_syntax::Span::from_usize(i + 1, end),
                    }));
                    i = end;
                }
            }
        }
    }
    out.push(emit(SpannedToken {
        kind: TokenKind::Eof,
        span: salp_syntax::Span::empty(bytes.len() as u32),
    }));
}

/// Public iterator-style lexer for IDE tooling.
#[derive(Debug, Clone, Default)]
pub struct Lexer {
    source: String,
    tokens: Vec<SpannedToken>,
    normalized_text: std::sync::OnceLock<String>,
    cursor: usize,
    current: Option<usize>,
    pub diagnostics: Vec<TokenDiagnostic>,
}

impl Lexer {
    pub fn init(&mut self, source: impl Into<String>) {
        let source = source.into();
        self.diagnostics.clear();
        let mut issues = Vec::new();
        self.tokens = lex_spanned(
            &source,
            LexerMode {
                emit_whitespace: true,
                merge_compound_operators: true,
                emit_invalid_tokens: true,
            },
            &mut issues,
        );
        self.diagnostics
            .extend(issues.iter().map(|issue| TokenDiagnostic {
                message: crate::parser::diagnostic_message(&source, issue),
                start: issue.span.start as usize,
                end: issue.span.end as usize,
            }));
        self.source = source;
        self.normalized_text.take();
        self.cursor = 0;
        self.current = None;
    }

    fn current_token(&self) -> Option<&SpannedToken> {
        self.current.and_then(|idx| self.tokens.get(idx))
    }

    pub fn token_start(&self) -> isize {
        self.current_token()
            .map(|t| t.span.start as isize)
            .unwrap_or(-1)
    }

    pub fn token_end(&self) -> isize {
        self.current_token()
            .map(|t| t.span.end as isize)
            .unwrap_or(-1)
    }

    pub fn token_text(&self) -> Option<&str> {
        let token = self.current_token()?;
        match token.kind {
            TokenKind::Ident => {
                let text = token.text(&self.source);
                Some(if text.bytes().any(|b| b.is_ascii_uppercase()) {
                    self.normalized_text
                        .get_or_init(|| text.to_ascii_lowercase())
                } else {
                    text
                })
            }
            TokenKind::String => Some(token.text(&self.source)),
            TokenKind::Number => None,
            _ => None,
        }
    }

    pub fn token_number(&self) -> Option<f64> {
        let token = self.current_token()?;
        match token.kind {
            TokenKind::Number => token.text(&self.source).parse().ok(),
            _ => None,
        }
    }

    pub fn next_token(&mut self, skip_whitespace: bool) -> TokenKind {
        if let Some(idx) = self.current {
            if !skip_whitespace || self.tokens[idx].kind != TokenKind::Whitespace {
                return self.tokens[idx].kind;
            }
        }

        while self.cursor < self.tokens.len() {
            let idx = self.cursor;
            self.cursor += 1;
            let kind = self.tokens[idx].kind;
            if skip_whitespace && kind == TokenKind::Whitespace {
                continue;
            }
            self.normalized_text.take();
            self.current = Some(idx);
            return kind;
        }

        self.current = None;
        TokenKind::Eof
    }

    pub fn consume(&mut self) -> TokenKind {
        let kind = if let Some(token) = self.current_token() {
            token.kind
        } else {
            self.next_token(true)
        };
        self.current = None;
        kind
    }

    pub fn peek_ahead(&mut self) -> TokenKind {
        let saved_cursor = self.cursor;
        let saved_current = self.current;
        let saved_text = self.normalized_text.take();
        self.consume();
        let kind = self.next_token(true);
        self.cursor = saved_cursor;
        self.current = saved_current;
        self.normalized_text.take();
        if let Some(text) = saved_text {
            let _ = self.normalized_text.set(text);
        }
        kind
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kinds(source: &str, mode: LexerMode) -> Vec<TokenKind> {
        let mut diagnostics = Vec::new();
        lex(source, mode, &mut diagnostics)
            .into_iter()
            .map(|t| t.kind)
            .collect()
    }

    #[test]
    fn merged_arrow_operator() {
        let mode = LexerMode {
            emit_whitespace: false,
            merge_compound_operators: true,
            emit_invalid_tokens: false,
        };
        assert_eq!(
            kinds("a -> b", mode),
            vec![
                TokenKind::Ident,
                TokenKind::Arrow,
                TokenKind::Ident,
                TokenKind::Eof
            ]
        );
    }

    #[test]
    fn split_arrow_operator() {
        let mode = LexerMode {
            emit_whitespace: false,
            merge_compound_operators: false,
            emit_invalid_tokens: false,
        };
        assert_eq!(
            kinds("a -> b", mode),
            vec![
                TokenKind::Ident,
                TokenKind::Minus,
                TokenKind::Gt,
                TokenKind::Ident,
                TokenKind::Eof
            ]
        );
    }

    #[test]
    fn whitespace_emission() {
        let with = LexerMode {
            emit_whitespace: true,
            merge_compound_operators: true,
            emit_invalid_tokens: true,
        };
        let without = LexerMode {
            emit_whitespace: false,
            merge_compound_operators: true,
            emit_invalid_tokens: false,
        };
        assert!(kinds(" a", with).contains(&TokenKind::Whitespace));
        assert!(!kinds(" a", without).contains(&TokenKind::Whitespace));
    }
}
