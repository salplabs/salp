//! Byte-level JSONC lexer and iterative, recovering parser.
//!
//! The lexer dispatches on the first byte and scans string bodies with a
//! lookup table, so ordinary keys and values cost one pass and no allocation.
//! The parser keeps an explicit container stack instead of recursing: nesting
//! depth cannot overflow the (small, fixed) WASM stack. Error codes and spans
//! of the first issue follow the previous LL(1) parser, so diagnostics stay
//! stable; recovery then continues to report later issues as well.

use std::ops::ControlFlow;
use std::sync::Arc;

use salp_syntax::{Comment, CommentKind, Span, Trivia};

use super::{
    node_text, Arena, JsonDocument, JsonIssue, JsonIssueKind, JsonKind, Node, Notes, DUPLICATES,
    ESCAPED, FLOAT, INCOMPLETE, INLINE, MAX_NESTING, SHADOWED,
};
use crate::source::{JsonSourceToken, JsonSourceTokenKind};
use salp_syntax::decode_escaped;

/// How recovery reads a closing delimiter that does not fit its container.
#[derive(Clone, Copy)]
enum Closer {
    Stray,
    ClosesCurrent,
    ClosesParent,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TokKind {
    Eof,
    LBrace,
    RBrace,
    LBracket,
    RBracket,
    Colon,
    Comma,
    String,
    Number,
    True,
    False,
    Null,
    Invalid,
}

impl TokKind {
    #[inline]
    fn starts_value(self) -> bool {
        matches!(
            self,
            Self::LBrace
                | Self::LBracket
                | Self::String
                | Self::Number
                | Self::True
                | Self::False
                | Self::Null
        )
    }
}

/// The token is malformed (bad escape, control character, number syntax).
const BAD: u8 = 0x10;

#[derive(Debug, Clone, Copy)]
struct Tok {
    kind: TokKind,
    /// Node flags plus [`BAD`].
    flags: u8,
    start: u32,
    end: u32,
}

impl Tok {
    #[inline]
    fn span(self) -> Span {
        Span::new(self.start, self.end)
    }
}

/// Bytes that end the fast scan of a string body: the closing quote, an
/// escape, or a control character (invalid in JSON strings).
static STRING_STOP: [bool; 256] = {
    let mut table = [false; 256];
    let mut byte = 0;
    while byte < 0x20 {
        table[byte] = true;
        byte += 1;
    }
    table[b'"' as usize] = true;
    table[b'\\' as usize] = true;
    table
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum State {
    ObjKeyOrClose,
    /// After a comma: a closing brace here is a trailing comma.
    ObjKey,
    ObjColon,
    ObjValue,
    ObjCommaOrClose,
    ArrValueOrClose,
    /// After a comma: a closing bracket here is a trailing comma.
    ArrValue,
    ArrCommaOrClose,
}

impl State {
    #[inline]
    fn is_object(self) -> bool {
        matches!(
            self,
            Self::ObjKeyOrClose
                | Self::ObjKey
                | Self::ObjColon
                | Self::ObjValue
                | Self::ObjCommaOrClose
        )
    }
}

#[cfg(debug_assertions)]
pub(super) static PARSES: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// How a well-formed step ended: done, at a token its caller's frame must
/// take, or suspended with frames pushed for the state machine.
enum Step {
    Done,
    Here,
    Nested,
}

#[derive(Debug, Clone, Copy)]
struct Frame {
    node: u32,
    state: State,
    /// Visible children so far (object members with a present value).
    count: u32,
    /// The latest separating comma, reported for a trailing comma.
    comma: Span,
    /// One bit per member name's fingerprint; a bit set twice means the
    /// object may repeat a name and closing checks it.
    names: u64,
    repeats: bool,
}

pub(super) struct Parser<'s, 't> {
    source: &'s str,
    bytes: &'s [u8],
    pos: usize,
    nodes: Vec<Node>,
    strings: String,
    escapes: Vec<Span>,
    comments: Vec<Comment>,
    issues: Vec<JsonIssue>,
    tokens: Option<&'t mut Vec<JsonSourceToken>>,
    stack: Vec<Frame>,
    pending: Option<Tok>,
    /// Direct key node ids, reused at each object close.
    slots: Vec<u32>,
    /// The latest string pushed as an object member's value, with the depth
    /// of its object, for the recovery that renames it into a member name.
    last_string: Option<(usize, u32)>,
}

#[cfg(test)]
thread_local! {
    /// Tests compare the well-formed path with the tolerant parser alone.
    pub(super) static TOLERANT_ONLY: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

#[inline(always)]
fn tolerant_only() -> bool {
    #[cfg(test)]
    return TOLERANT_ONLY.get();
    #[cfg(not(test))]
    false
}

impl<'s, 't> Parser<'s, 't> {
    fn new(source: &'s str, tokens: Option<&'t mut Vec<JsonSourceToken>>) -> Self {
        Parser {
            source,
            bytes: source.as_bytes(),
            pos: 0,
            nodes: Vec::new(),
            strings: String::new(),
            escapes: Vec::new(),
            comments: Vec::new(),
            issues: Vec::new(),
            tokens,
            stack: Vec::new(),
            pending: None,
            slots: Vec::new(),
            last_string: None,
        }
    }

    pub(super) fn parse(
        source: salp_revision::Revision,
        tokens: Option<&'t mut Vec<JsonSourceToken>>,
    ) -> JsonDocument {
        if u32::try_from(source.len()).is_err() {
            return JsonDocument {
                projected: false,
                shift: Default::default(),
                source,
                arena: Arc::default(),
                notes: Notes::shared(
                    Trivia::default(),
                    vec![JsonIssue::new(JsonIssueKind::TooLarge, Span::empty(0))],
                ),
            }
            .noted();
        }
        #[cfg(debug_assertions)]
        PARSES.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let (arena, notes) = Self::parse_arena(&source, tokens);
        JsonDocument {
            projected: false,
            shift: Default::default(),
            source,
            arena: Arc::new(arena),
            notes: Notes::shared(notes.trivia, notes.issues),
        }
        .noted()
    }

    /// The caller checks the source fits byte offsets. For a subtree
    /// splice this borrows directly from the new revision.
    pub(super) fn parse_arena(
        source: &str,
        tokens: Option<&mut Vec<JsonSourceToken>>,
    ) -> (Arena, Notes) {
        // Typical Bedrock files average one node per ~12 source bytes.
        // Cap the estimate so one huge string cannot over-reserve.
        let mut parser = Parser::new(source, tokens);
        parser.nodes = Vec::with_capacity(node_capacity(source.as_bytes()));
        if let Some(tokens) = parser.tokens.as_deref_mut() {
            tokens.reserve((source.len() / 6).min(1 << 16));
        }
        // Many vanilla files start with a UTF-8 byte order mark, which
        // the game accepts. Spans stay offsets into the full source.
        if source.starts_with('\u{feff}') {
            parser.pos = '\u{feff}'.len_utf8();
        }
        if tolerant_only() {
            parser.document();
        } else {
            parser.well_formed_document();
        }
        if parser.tokens.is_some() {
            // The token stream covers the whole source, also where the
            // parse stopped early. The document stays the one a parse
            // without tokens builds.
            let (issues, comments) = (parser.issues.len(), parser.comments.len());
            while parser.next().kind != TokKind::Eof {}
            parser.issues.truncate(issues);
            parser.comments.truncate(comments);
        }
        parser.nodes.shrink_to_fit();
        parser.finish()
    }

    /// Parse just the edited token, without wrapping it in a temporary
    /// array or object. Use the same scalar decoder as a complete parse.
    pub(super) fn parse_scalar(source: &str, kind: JsonKind) -> Option<Arena> {
        let mut parser = Parser::new(source, None);
        let token = parser.next();
        if token.start != 0
            || token.end as usize != source.len()
            || !matches!(token.kind, TokKind::String | TokKind::Number)
            || !matches!(parser.well_formed_value(token, 0), Step::Done)
            || !parser.issues.is_empty()
        {
            return None;
        }
        let node = &mut parser.nodes[0];
        if kind == JsonKind::Key && node.kind() == JsonKind::String {
            node.info = JsonKind::Key as u32 | (node.flags() as u32) << 4;
        } else if node.kind() != kind {
            return None;
        }
        Some(parser.finish().0)
    }

    fn finish(self) -> (Arena, Notes) {
        (
            Arena {
                nodes: self.nodes,
                strings: self.strings,
                escapes: self.escapes,
            },
            Notes {
                trivia: Trivia::from_comments(self.comments),
                issues: self.issues,
            },
        )
    }

    /// The tokens of `source` that start before `limit`, as a parse with
    /// tokens records them, without building a document.
    pub(crate) fn lex_tokens(source: &str, limit: usize) -> Vec<JsonSourceToken> {
        let mut tokens = token_buffer(limit.min(source.len()));
        push_tokens(&mut tokens, source, limit, true);
        tokens
    }

    // ---------------------------------------------------------------- lexer

    #[inline]
    fn next(&mut self) -> Tok {
        if let Some(tok) = self.pending.take() {
            return tok;
        }
        let tok = self.lex();
        if let Some(tokens) = self.tokens.as_deref_mut() {
            record(tokens, tok, self.pos);
        }
        tok
    }

    /// [`Self::next`] for the well-formed path, inlined at each call site so
    /// each one predicts its own branches: after a name, a colon; after a
    /// value, a comma or closer. Comments and anything unusual are lexed.
    #[inline(always)]
    fn next_inline(&mut self) -> Tok {
        // Only the recovery parser can reprocess a token.
        debug_assert!(self.pending.is_none());
        let bytes = self.bytes;
        let mut start = self.pos;
        if bytes.get(start) == Some(&b'\n') {
            start += 1;
            while bytes.get(start..start + 8) == Some(b"        ") {
                start += 8;
            }
        }
        while start < bytes.len() && matches!(bytes[start], b' ' | b'\n' | b'\r' | b'\t') {
            start += 1;
        }
        self.pos = start;
        use JsonSourceTokenKind as Source;
        let (tok, kind) = match bytes.get(start) {
            Some(b'"') => (self.lex_string(start), Source::String),
            Some(b't' | b'f' | b'n') => {
                let (kind, len) = match &bytes[start..] {
                    [b't', b'r', b'u', b'e', ..] => (TokKind::True, 4),
                    [b'f', b'a', b'l', b's', b'e', ..] => (TokKind::False, 5),
                    [b'n', b'u', b'l', b'l', ..] => (TokKind::Null, 4),
                    _ => return self.next(),
                };
                if bytes
                    .get(start + len)
                    .is_some_and(|b| b.is_ascii_alphanumeric() || *b == b'_')
                {
                    return self.next();
                }
                self.pos = start + len;
                (self.tok(kind, 0, start), Source::Keyword)
            }
            Some(b'-' | b'0'..=b'9') => (self.lex_number(start), Source::Number),
            Some(&byte @ (b'{' | b'}' | b'[' | b']' | b':' | b',')) => {
                let (tok, kind) = match byte {
                    b'{' => (TokKind::LBrace, Source::OpenObject),
                    b'}' => (TokKind::RBrace, Source::CloseObject),
                    b'[' => (TokKind::LBracket, Source::OpenArray),
                    b']' => (TokKind::RBracket, Source::CloseArray),
                    b':' => (TokKind::Colon, Source::Colon),
                    _ => (TokKind::Comma, Source::Comma),
                };
                self.pos = start + 1;
                (self.tok(tok, 0, start), kind)
            }
            _ => return self.next(),
        };
        // The kind is known here; a suffixed number's token covers the
        // suffix. A lone `-` is invalid content, which `record` joins.
        if let Some(tokens) = self.tokens.as_deref_mut() {
            if tok.kind == TokKind::Invalid {
                record(tokens, tok, self.pos);
            } else {
                tokens.push(JsonSourceToken {
                    kind,
                    range: start..self.pos,
                });
            }
        }
        tok
    }

    #[inline]
    fn reprocess(&mut self, tok: Tok) {
        debug_assert!(self.pending.is_none());
        self.pending = Some(tok);
    }

    fn lex(&mut self) -> Tok {
        let bytes = self.bytes;
        loop {
            let mut start = self.pos;
            while start < bytes.len() && matches!(bytes[start], b' ' | b'\n' | b'\r' | b'\t') {
                start += 1;
            }
            self.pos = start;
            let Some(&byte) = bytes.get(start) else {
                return self.tok(TokKind::Eof, 0, start);
            };
            let kind = match byte {
                b'{' => TokKind::LBrace,
                b'}' => TokKind::RBrace,
                b'[' => TokKind::LBracket,
                b']' => TokKind::RBracket,
                b':' => TokKind::Colon,
                b',' => TokKind::Comma,
                b'"' => return self.lex_string(start),
                b'-' | b'0'..=b'9' => return self.lex_number(start),
                b'a'..=b'z' | b'A'..=b'Z' | b'_' => return self.lex_word(start),
                b'/' if bytes.get(start + 1) == Some(&b'/') => {
                    let end = memchr_newline(&bytes[start..]).map_or(bytes.len(), |i| start + i);
                    self.comment(CommentKind::Line, start, end);
                    continue;
                }
                b'/' if bytes.get(start + 1) == Some(&b'*') => {
                    let body = &bytes[start + 2..];
                    let end = find_block_end(body).map(|i| start + 2 + i + 2);
                    let end = end.unwrap_or_else(|| {
                        self.issue(
                            JsonIssueKind::Unexpected,
                            Span::from_usize(start, bytes.len()),
                        );
                        bytes.len()
                    });
                    self.comment(CommentKind::Block, start, end);
                    continue;
                }
                _ => {
                    self.pos = start + utf8_width(byte);
                    return self.tok(TokKind::Invalid, 0, start);
                }
            };
            self.pos = start + 1;
            return self.tok(kind, 0, start);
        }
    }

    /// A token ending at `end` rather than at the current position.
    #[inline]
    fn tok_until(&self, kind: TokKind, flags: u8, start: usize, end: usize) -> Tok {
        Tok {
            kind,
            flags,
            start: start as u32,
            end: end as u32,
        }
    }

    #[inline]
    fn tok(&self, kind: TokKind, flags: u8, start: usize) -> Tok {
        Tok {
            kind,
            flags,
            start: start as u32,
            end: self.pos as u32,
        }
    }

    fn comment(&mut self, kind: CommentKind, start: usize, end: usize) {
        self.pos = end;
        let span = Span::from_usize(start, end);
        self.comments.push(Comment { span, kind });
        if let Some(tokens) = self.tokens.as_deref_mut() {
            tokens.push(JsonSourceToken {
                kind: JsonSourceTokenKind::Comment,
                range: span.range(),
            });
        }
    }

    #[inline(always)]
    fn lex_string(&mut self, start: usize) -> Tok {
        let end = skip_string_body(self.bytes, start + 1);
        if self.bytes.get(end) == Some(&b'"') {
            self.pos = end + 1;
            return self.tok(TokKind::String, 0, start);
        }
        self.string_tail(start, end)
    }

    /// Resume at the first escape, control byte or missing closing quote.
    #[inline(never)]
    fn string_tail(&mut self, start: usize, mut i: usize) -> Tok {
        let bytes = self.bytes;
        let mut flags = 0;
        loop {
            match bytes.get(i) {
                None => {
                    flags |= INCOMPLETE;
                    break;
                }
                Some(b'"') => {
                    i += 1;
                    break;
                }
                Some(b'\\') => {
                    flags |= ESCAPED;
                    i = (i + 2).min(bytes.len());
                    // An escaped multi-byte character is invalid; keep `i`
                    // on a character boundary for slicing.
                    while i < bytes.len() && !self.source.is_char_boundary(i) {
                        i += 1;
                    }
                }
                Some(b'\n') => {
                    // A raw line break almost always means a missing quote.
                    // Ending here keeps the following lines parseable.
                    flags |= INCOMPLETE | BAD;
                    break;
                }
                Some(_) => {
                    flags |= BAD;
                    i += 1;
                }
            }
            i = skip_string_body(bytes, i);
        }
        self.pos = i;
        self.tok(TokKind::String, flags, start)
    }

    #[inline]
    fn lex_number(&mut self, start: usize) -> Tok {
        let bytes = self.bytes;
        let digits = |mut i: usize| {
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
            i
        };
        let mut flags = 0;
        let int_start = start + usize::from(bytes[start] == b'-');
        let mut i = digits(int_start);
        if i == int_start {
            // A lone `-`.
            self.pos = i;
            return self.tok(TokKind::Invalid, 0, start);
        }
        if i - int_start > 1 && bytes[int_start] == b'0' {
            flags |= BAD;
        }
        // Most numbers are short integers: nothing can follow that extends
        // or invalidates them.
        if !matches!(
            bytes.get(i),
            Some(b'.' | b'e' | b'E' | b'f' | b'F' | b'd' | b'D' | b'l' | b'L')
        ) && i - start <= 308
        {
            self.pos = i;
            return self.tok(TokKind::Number, flags, start);
        }
        if bytes.get(i) == Some(&b'.') && bytes.get(i + 1).is_some_and(u8::is_ascii_digit) {
            i = digits(i + 2);
            flags |= FLOAT;
        }
        let mut exponent = false;
        if bytes.get(i).is_some_and(|byte| byte | 0x20 == b'e') {
            let mut j = i + 1;
            if matches!(bytes.get(j), Some(b'+' | b'-')) {
                j += 1;
            }
            if bytes.get(j).is_some_and(u8::is_ascii_digit) {
                i = digits(j + 1);
                flags |= FLOAT;
                exponent = true;
            }
        }
        // Java-style type suffixes (`0.5f`, `1d`, `2L`) are a common slip.
        if matches!(bytes.get(i), Some(b'f' | b'F' | b'd' | b'D' | b'l' | b'L'))
            && !bytes
                .get(i + 1)
                .is_some_and(|byte| byte.is_ascii_alphanumeric() || *byte == b'_')
        {
            self.issue(JsonIssueKind::NumberSuffix, Span::from_usize(i, i + 1));
            let tok = self.tok_until(TokKind::Number, flags, start, i);
            self.pos = i + 1;
            return tok;
        }
        // Only an exponent or more than 308 digits can overflow an `f64`;
        // like serde_json, reject non-finite numbers.
        if (exponent || i - start > 308)
            && !self.source[start..i]
                .parse::<f64>()
                .is_ok_and(f64::is_finite)
        {
            flags |= BAD;
        }
        self.pos = i;
        self.tok(TokKind::Number, flags, start)
    }

    #[inline]
    fn lex_word(&mut self, start: usize) -> Tok {
        let bytes = self.bytes;
        let mut i = start + 1;
        while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
            i += 1;
        }
        self.pos = i;
        let kind = match &bytes[start..i] {
            b"true" => TokKind::True,
            b"false" => TokKind::False,
            b"null" => TokKind::Null,
            _ => TokKind::Invalid,
        };
        self.tok(kind, 0, start)
    }

    /// The kind of `text` if it is exactly one valid JSON scalar literal.
    pub(super) fn scalar_literal(text: &str) -> Option<JsonKind> {
        let tok = Parser::new(text, None).lex();
        // Whitespace, a comment, a type suffix or another token beside the
        // literal is outside its span.
        if tok.start != 0 || tok.end as usize != text.len() || tok.flags & (BAD | INCOMPLETE) != 0 {
            return None;
        }
        let kind = match tok.kind {
            TokKind::String => JsonKind::String,
            TokKind::Number => JsonKind::Number,
            TokKind::True => JsonKind::True,
            TokKind::False => JsonKind::False,
            TokKind::Null => JsonKind::Null,
            _ => return None,
        };
        // Escapes are validated by decoding.
        if tok.flags & ESCAPED != 0 {
            let mut decoded = String::new();
            if !decode_escaped(&text[1..text.len() - 1], &mut decoded) {
                return None;
            }
        }
        Some(kind)
    }

    // --------------------------------------------------------------- parser

    #[inline]
    fn issue(&mut self, kind: JsonIssueKind, span: Span) {
        self.issues.push(JsonIssue::new(kind, span));
    }

    /// Parse input that needs no recovery by recursive descent, keeping each
    /// container's bookkeeping in a local frame. At the first token the state
    /// machine must recover from, the open containers become its frames and
    /// it continues from that token, so either way the document is the same.
    fn well_formed_document(&mut self) {
        let tok = self.next();
        if !matches!(tok.kind, TokKind::LBrace | TokKind::LBracket) {
            self.reprocess(tok);
            return self.document();
        }
        if let Step::Done = self.well_formed_container(tok, 1) {
            let tok = self.next();
            self.reprocess(tok);
        } else {
            // Containers pushed their frames innermost first.
            self.stack.reverse();
        }
        self.containers();
    }

    fn well_formed_container(&mut self, open: Tok, depth: usize) -> Step {
        let object = open.kind == TokKind::LBrace;
        let id = self.nodes.len() as u32;
        let kind = if object {
            JsonKind::Object
        } else {
            JsonKind::Array
        };
        self.nodes
            .push(Node::new(kind, open.flags & !BAD, open.span()));
        let (closer, after_value, after_comma) = if object {
            (TokKind::RBrace, State::ObjCommaOrClose, State::ObjKey)
        } else {
            (TokKind::RBracket, State::ArrCommaOrClose, State::ArrValue)
        };
        let (mut count, mut comma, mut names, mut repeats) = (0, Span::default(), 0u64, false);
        // The frame the state machine would hold here, built only to suspend.
        macro_rules! suspend {
            ($state:expr, $tok:expr) => {{
                let frame = Frame {
                    node: id,
                    state: $state,
                    count,
                    comma,
                    names,
                    repeats,
                };
                return self.suspend(frame, $tok);
            }};
        }
        let mut before_item = if object {
            State::ObjKeyOrClose
        } else {
            State::ArrValueOrClose
        };
        let mut tok = self.next_inline();
        if tok.kind != closer {
            loop {
                let mut before_value = before_item;
                if object {
                    if tok.kind != TokKind::String || tok.flags & (BAD | INCOMPLETE) != 0 {
                        suspend!(before_item, tok);
                    }
                    let mut key = Node::new(JsonKind::Key, tok.flags & ESCAPED, tok.span());
                    if tok.flags & ESCAPED != 0 {
                        self.string_data(&mut key, tok);
                    }
                    // After a collision, closing will check every key anyway.
                    if !repeats {
                        let name = node_text(self.source, &self.strings, &self.escapes, key);
                        let bit = 1 << (fingerprint(name.as_bytes()) >> 58);
                        repeats = names & bit != 0;
                        names |= bit;
                    }
                    self.nodes.push(key);
                    if self.bytes.get(self.pos) == Some(&b':') {
                        if let Some(tokens) = self.tokens.as_deref_mut() {
                            tokens.push(JsonSourceToken {
                                kind: JsonSourceTokenKind::Colon,
                                range: self.pos..self.pos + 1,
                            });
                        }
                        self.pos += 1;
                    } else {
                        tok = self.next();
                        if tok.kind != TokKind::Colon {
                            suspend!(State::ObjColon, tok);
                        }
                    }
                    before_value = State::ObjValue;
                    tok = self.next_inline();
                }
                match self.well_formed_value(tok, depth) {
                    Step::Done if object && tok.kind == TokKind::String => {
                        // As the state machine records it, to rename a value to a key.
                        self.last_string = Some((depth, self.nodes.len() as u32 - 1));
                    }
                    Step::Done => {}
                    Step::Here => suspend!(before_value, tok),
                    Step::Nested => {
                        // The open child counts, as the state machine counts it.
                        count += 1;
                        let frame = Frame {
                            node: id,
                            state: after_value,
                            count,
                            comma,
                            names,
                            repeats,
                        };
                        self.stack.push(frame);
                        return Step::Nested;
                    }
                }
                count += 1;
                if self.bytes.get(self.pos) == Some(&b',') {
                    comma = Span::from_usize(self.pos, self.pos + 1);
                    if let Some(tokens) = self.tokens.as_deref_mut() {
                        tokens.push(JsonSourceToken {
                            kind: JsonSourceTokenKind::Comma,
                            range: comma.range(),
                        });
                    }
                    self.pos += 1;
                } else {
                    tok = self.next_inline();
                    if tok.kind == closer {
                        break;
                    }
                    if tok.kind != TokKind::Comma {
                        suspend!(after_value, tok);
                    }
                    comma = tok.span();
                }
                before_item = after_comma;
                if !object && self.bytes.get(self.pos).is_some_and(u8::is_ascii_digit) {
                    self.integer_run(&mut count, &mut comma);
                }
                tok = self.next_inline();
                // A trailing comma is reported by the state machine.
                if tok.kind == closer {
                    suspend!(after_comma, tok);
                }
            }
        }
        let next = self.nodes.len() as u32;
        if repeats && count > 1 {
            count -= self.shadow_duplicates(id, next, count);
        }
        let node = &mut self.nodes[id as usize];
        node.end = tok.end;
        node.data = next;
        node.set_count(count);
        Step::Done
    }

    /// Consume compact array entries ending in a comma. Commit only after
    /// the delimiter proves the entire number fits the inline representation.
    /// The caller handles the final value and any recovery as usual.
    fn integer_run(&mut self, count: &mut u32, comma: &mut Span) {
        let bytes = self.bytes;
        let before = self.nodes.len();
        let mut start = self.pos;
        'run: while let Some(&first @ b'0'..=b'9') = bytes.get(start) {
            let mut end = start + 1;
            let mut value = u32::from(first - b'0');
            if first != b'0' {
                while let Some(&digit @ b'0'..=b'9') = bytes.get(end) {
                    if end - start == 9 {
                        break 'run;
                    }
                    value = value * 10 + u32::from(digit - b'0');
                    end += 1;
                }
            }
            if bytes.get(end) != Some(&b',') {
                break;
            }
            let mut node = Node::new(JsonKind::Number, INLINE, Span::from_usize(start, end));
            node.data = value;
            self.nodes.push(node);
            if let Some(tokens) = self.tokens.as_deref_mut() {
                tokens.push(JsonSourceToken {
                    kind: JsonSourceTokenKind::Number,
                    range: start..end,
                });
                tokens.push(JsonSourceToken {
                    kind: JsonSourceTokenKind::Comma,
                    range: end..end + 1,
                });
            }
            start = end + 1;
        }
        if start != self.pos {
            *count += (self.nodes.len() - before) as u32;
            *comma = Span::from_usize(start - 1, start);
            self.pos = start;
        }
    }

    /// Push a scalar or descend into a container; [`Step::Here`] leaves `tok`
    /// to the caller's frame.
    fn well_formed_value(&mut self, tok: Tok, depth: usize) -> Step {
        let kind = match tok.kind {
            TokKind::LBrace | TokKind::LBracket if depth < MAX_NESTING => {
                return self.well_formed_container(tok, depth + 1);
            }
            TokKind::String => JsonKind::String,
            TokKind::Number => JsonKind::Number,
            TokKind::True => JsonKind::True,
            TokKind::False => JsonKind::False,
            TokKind::Null => JsonKind::Null,
            _ => return Step::Here,
        };
        if tok.flags & (BAD | INCOMPLETE) != 0 {
            return Step::Here;
        }
        let mut node = Node::new(kind, tok.flags, tok.span());
        if kind == JsonKind::String && tok.flags & ESCAPED != 0 {
            self.string_data(&mut node, tok);
        } else if kind == JsonKind::Number && tok.flags & FLOAT == 0 {
            self.inline_integer(&mut node);
        }
        self.nodes.push(node);
        Step::Done
    }

    /// Hand `frame` and the token it cannot take to the state machine.
    #[cold]
    fn suspend(&mut self, frame: Frame, tok: Tok) -> Step {
        self.stack.push(frame);
        self.reprocess(tok);
        Step::Nested
    }

    fn document(&mut self) {
        let tok = self.next();
        match tok.kind {
            TokKind::Eof => return self.eof(),
            TokKind::LBrace | TokKind::LBracket => self.value(tok),
            kind if kind.starts_value() => {
                // Strict consumers reject a scalar root; tolerant editors
                // still see its value.
                self.issue(JsonIssueKind::ExpectedObjOrArr, tok.span());
                self.value(tok);
            }
            TokKind::Invalid => return self.issue(JsonIssueKind::Unexpected, tok.span()),
            _ => return self.issue(JsonIssueKind::ExpectedObjOrArr, tok.span()),
        }
        self.containers();
    }

    /// The state machine over the open containers, then what follows the root.
    fn containers(&mut self) {
        while let Some(&frame) = self.stack.last() {
            let state = frame.state;
            let tok = self.next();
            if tok.kind == TokKind::Eof {
                return self.eof();
            }
            if tok.kind == TokKind::Invalid {
                // Skip stray content in place; the surrounding structure is
                // usually intact.
                self.issue(JsonIssueKind::Unexpected, tok.span());
                continue;
            }
            match state {
                State::ObjKeyOrClose | State::ObjKey => match tok.kind {
                    TokKind::String => self.key(tok),
                    TokKind::RBrace => {
                        if state == State::ObjKey {
                            let comma = frame.comma;
                            self.issue(JsonIssueKind::TrailingComma, comma);
                        }
                        self.close(tok.end, true);
                    }
                    _ => self.misplaced(tok, JsonIssueKind::ExpectedPropName),
                },
                State::ObjColon => match tok.kind {
                    TokKind::Colon => self.set_state(State::ObjValue),
                    kind => {
                        self.issue(JsonIssueKind::ExpectedColon, tok.span());
                        if kind.starts_value() {
                            self.set_state(State::ObjValue);
                        } else {
                            self.missing(tok.start);
                        }
                        self.reprocess(tok);
                    }
                },
                State::ObjValue => {
                    if tok.kind.starts_value() {
                        self.value(tok);
                    } else {
                        self.issue(JsonIssueKind::ExpectedPropItem, tok.span());
                        self.missing(tok.start);
                        self.reprocess(tok);
                    }
                }
                State::ObjCommaOrClose => match tok.kind {
                    TokKind::Comma => self.comma(tok, State::ObjKey),
                    TokKind::RBrace => self.close(tok.end, true),
                    TokKind::Colon if self.renames_last_string() => {
                        // As before, the colon is where a comma was expected.
                        self.issue(JsonIssueKind::ExpectedComma, tok.span());
                    }
                    TokKind::String => {
                        // A missing comma before the next member.
                        self.issue(JsonIssueKind::ExpectedComma, tok.span());
                        self.key(tok);
                    }
                    _ => self.misplaced(tok, JsonIssueKind::ExpectedComma),
                },
                State::ArrValueOrClose | State::ArrValue => match tok.kind {
                    TokKind::RBracket => {
                        if state == State::ArrValue {
                            let comma = frame.comma;
                            self.issue(JsonIssueKind::TrailingComma, comma);
                        }
                        self.close(tok.end, true);
                    }
                    kind if kind.starts_value() => self.value(tok),
                    TokKind::Comma => {
                        self.issue(JsonIssueKind::ExpectedArrItem, tok.span());
                        self.comma(tok, State::ArrValue);
                    }
                    _ => self.misplaced(tok, JsonIssueKind::ExpectedArrItem),
                },
                State::ArrCommaOrClose => match tok.kind {
                    TokKind::Comma => self.comma(tok, State::ArrValue),
                    TokKind::RBracket => self.close(tok.end, true),
                    kind if kind.starts_value() => {
                        self.issue(JsonIssueKind::ExpectedComma, tok.span());
                        self.value(tok);
                    }
                    _ => self.misplaced(tok, JsonIssueKind::ExpectedComma),
                },
            }
        }
        let tok = self.next();
        match tok.kind {
            TokKind::Eof => {}
            TokKind::Comma if self.nodes[0].kind() == JsonKind::Object => {
                self.issue(JsonIssueKind::TrailingComma, tok.span());
                let after = self.next();
                if after.kind != TokKind::Eof {
                    self.issue(JsonIssueKind::Unexpected, after.span());
                }
            }
            _ => self.issue(JsonIssueKind::Unexpected, tok.span()),
        }
    }

    #[inline]
    fn set_state(&mut self, state: State) {
        self.stack.last_mut().expect("open container").state = state;
    }

    #[inline]
    fn comma(&mut self, tok: Tok, state: State) {
        let frame = self.stack.last_mut().expect("open container");
        frame.state = state;
        frame.comma = tok.span();
    }

    /// A token that does not fit the current position. A closing delimiter
    /// of the enclosing container closes this one, which resynchronizes the
    /// common case of a forgotten `}` or `]`; anything else is skipped.
    fn misplaced(&mut self, tok: Tok, kind: JsonIssueKind) {
        self.issue(kind, tok.span());
        let closes_parent = match tok.kind {
            TokKind::RBrace => Some(true),
            TokKind::RBracket => Some(false),
            _ => None,
        };
        if let Some(object) = closes_parent {
            let parent = self.stack.len().checked_sub(2).map(|i| self.stack[i].state);
            if parent.is_some_and(|state| state.is_object() == object) {
                match self.misplaced_closer() {
                    Closer::Stray => {}
                    Closer::ClosesCurrent => self.close(tok.end, false),
                    Closer::ClosesParent => {
                        self.close(tok.start, false);
                        self.reprocess(tok);
                    }
                }
            }
        }
    }

    /// What a closing delimiter that fits the parent rather than the current
    /// container stands for, judged by the up to three tokens after it
    /// (lexed without consuming them). Stray when what follows continues
    /// this container (`[1, }, 2]`); an object's closer in the wrong kind
    /// when array items follow (`[{"a": 1], {"b": 2}]`); otherwise the
    /// parent's closer after a forgotten one (`{"a": [1}`). Each choice was
    /// kept where it made more mutated corpus documents keep their structure.
    #[cold]
    fn misplaced_closer(&mut self) -> Closer {
        let object = self
            .stack
            .last()
            .is_some_and(|frame| frame.state.is_object());
        let (pos, issues, comments) = (self.pos, self.issues.len(), self.comments.len());
        let tokens = self.tokens.take();
        let ahead = [self.lex().kind, self.lex().kind, self.lex().kind];
        self.tokens = tokens;
        self.pos = pos;
        self.issues.truncate(issues);
        self.comments.truncate(comments);
        let member = |at: usize| ahead[at] == TokKind::String && ahead[at + 1] == TokKind::Colon;
        let item = |at: usize| ahead[at].starts_value() && !member(at);
        let object_follows = ahead[0] == TokKind::RBrace || member(0);
        let array_follows =
            ahead[0] == TokKind::RBracket || item(0) || (ahead[0] == TokKind::Comma && item(1));
        match (object, object_follows, array_follows) {
            (true, true, _) | (false, _, true) => Closer::Stray,
            (true, _, true) => Closer::ClosesCurrent,
            // `, "name":` after an object continues it and the object around
            // the array alike (`{"list": [{"a": 1], "after": true}`): the
            // forgotten closer keeps the outer members.
            _ => Closer::ClosesParent,
        }
    }

    fn key(&mut self, tok: Tok) {
        let mut node = Node::new(
            JsonKind::Key,
            tok.flags & (ESCAPED | INCOMPLETE),
            tok.span(),
        );
        self.string_data(&mut node, tok);
        self.note_name(node);
        self.nodes.push(node);
        self.set_state(State::ObjColon);
    }

    /// Record a member name in its object's fingerprint mask.
    #[inline]
    fn note_name(&mut self, key: Node) {
        let frame = self.stack.last_mut().expect("open container");
        if frame.repeats {
            return;
        }
        let name = node_text(self.source, &self.strings, &self.escapes, key);
        let bit = 1 << (fingerprint(name.as_bytes()) >> 58);
        frame.repeats = frame.names & bit != 0;
        frame.names |= bit;
    }

    fn missing(&mut self, at: u32) {
        self.nodes
            .push(Node::new(JsonKind::Missing, 0, Span::empty(at)));
        self.set_state(State::ObjCommaOrClose);
    }

    /// Push a value node; containers also open a frame. The parent moves to
    /// its comma-or-close state first, so closing a child needs no fix-up.
    fn value(&mut self, tok: Tok) {
        if let Some(frame) = self.stack.last_mut() {
            frame.count += 1;
            frame.state = if frame.state.is_object() {
                State::ObjCommaOrClose
            } else {
                State::ArrCommaOrClose
            };
        }
        let span = tok.span();
        let (kind, state) = match tok.kind {
            TokKind::LBrace => (JsonKind::Object, Some(State::ObjKeyOrClose)),
            TokKind::LBracket => (JsonKind::Array, Some(State::ArrValueOrClose)),
            TokKind::String => (JsonKind::String, None),
            TokKind::Number => (JsonKind::Number, None),
            TokKind::True => (JsonKind::True, None),
            TokKind::False => (JsonKind::False, None),
            TokKind::Null => (JsonKind::Null, None),
            _ => unreachable!("not a value token"),
        };
        let mut node = Node::new(kind, tok.flags & !BAD, span);
        if kind == JsonKind::String {
            self.string_data(&mut node, tok);
        } else if tok.flags & BAD != 0 {
            self.issue(JsonIssueKind::Unexpected, span);
        } else if kind == JsonKind::Number && tok.flags & FLOAT == 0 {
            self.inline_integer(&mut node);
        }
        let id = self.nodes.len() as u32;
        self.nodes.push(node);
        if kind == JsonKind::String
            && self
                .stack
                .last()
                .is_some_and(|frame| frame.state.is_object())
        {
            self.last_string = Some((self.stack.len(), id));
        }
        if state.is_some() && self.stack.len() == MAX_NESTING {
            return self.skip_nested(id);
        }
        if let Some(state) = state {
            self.stack.push(Frame {
                node: id,
                state,
                count: 0,
                comma: Span::default(),
                names: 0,
                repeats: false,
            });
        }
    }

    /// Store a short integer's value in its node. `-0` stays a literal:
    /// `serde_json` reads it as a float.
    #[inline]
    fn inline_integer(&mut self, node: &mut Node) {
        let text = &self.bytes[node.start as usize..node.end as usize];
        let (negative, digits) = match text {
            [b'-', b'0', ..] => return,
            [b'-', digits @ ..] => (true, digits),
            digits => (false, digits),
        };
        if digits.len() > 9 {
            return;
        }
        let value = digits
            .iter()
            .fold(0i32, |value, digit| value * 10 + i32::from(digit - b'0'));
        node.data = if negative { -value } else { value } as u32;
        node.set(INLINE);
    }

    /// Skip a container opened beyond [`MAX_NESTING`] through its matching
    /// delimiter, keeping it as an empty, incomplete node. Delimiters are
    /// only counted inside it, so mismatched ones cannot unbalance the rest.
    #[cold]
    fn skip_nested(&mut self, id: u32) {
        let end = self.skip_balanced();
        let node = &mut self.nodes[id as usize];
        self.issues.push(JsonIssue::new(
            JsonIssueKind::TooDeep,
            Span::new(node.start, node.start + 1),
        ));
        node.end = end;
        node.data = id + 1;
        node.set_count(0);
        node.set(INCOMPLETE);
    }

    /// Skip tokens through the delimiter closing a container just opened;
    /// returns where it ends (the end of the source when it never closes).
    /// Delimiters are only counted, so mismatched ones cannot unbalance the
    /// structure around it.
    fn skip_balanced(&mut self) -> u32 {
        let mut depth = 1u32;
        loop {
            let tok = self.next();
            match tok.kind {
                TokKind::LBrace | TokKind::LBracket => depth += 1,
                TokKind::RBrace | TokKind::RBracket => {
                    depth -= 1;
                    if depth == 0 {
                        return tok.end;
                    }
                }
                TokKind::Eof => {
                    self.reprocess(tok);
                    return self.source.len() as u32;
                }
                _ => {}
            }
        }
    }

    /// A `:` right after a member's string value means that string names the
    /// next member (a missing value or comma before it, as in `"a": "b": 1`
    /// or after a stray quote). Turn it into that member's name and give the
    /// previous member no value; `false` when the colon follows anything
    /// else.
    #[cold]
    fn renames_last_string(&mut self) -> bool {
        let id = self.nodes.len() as u32 - 1;
        if self.last_string != Some((self.stack.len(), id)) {
            return false;
        }
        let value = self.nodes[id as usize];
        let mut key = Node::new(
            JsonKind::Key,
            value.flags() & (ESCAPED | INCOMPLETE),
            value.span(),
        );
        key.data = value.data;
        self.nodes[id as usize] = Node::new(JsonKind::Missing, 0, Span::empty(value.start));
        self.note_name(key);
        self.nodes.push(key);
        self.last_string = None;
        let frame = self.stack.last_mut().expect("open container");
        frame.count -= 1;
        frame.state = State::ObjValue;
        true
    }

    /// Decode an escaped string into the side buffer and report a malformed
    /// one. Unterminated strings are reported by the structure around them.
    fn string_data(&mut self, node: &mut Node, tok: Tok) {
        let mut valid = tok.flags & BAD == 0;
        if tok.flags & ESCAPED != 0 {
            let end = if tok.flags & INCOMPLETE != 0 {
                tok.end
            } else {
                tok.end - 1
            };
            let raw =
                &self.source[tok.start as usize + 1..(end as usize).max(tok.start as usize + 1)];
            let start = self.strings.len();
            valid &= decode_escaped(raw, &mut self.strings);
            node.data = self.escapes.len() as u32;
            self.escapes
                .push(Span::from_usize(start, self.strings.len()));
        }
        if tok.flags & INCOMPLETE != 0 && self.bytes.get(tok.end as usize) == Some(&b'\n') {
            self.issue(JsonIssueKind::LineBreakInString, tok.span());
        } else if !valid {
            self.issue(JsonIssueKind::Unexpected, tok.span());
        }
    }

    fn close(&mut self, end: u32, complete: bool) {
        let frame = self.stack.pop().expect("open container");
        if matches!(frame.state, State::ObjColon | State::ObjValue) {
            // A member name without a value: keep it paired.
            self.nodes
                .push(Node::new(JsonKind::Missing, 0, Span::empty(end)));
        }
        let id = frame.node as usize;
        let next = self.nodes.len() as u32;
        let mut count = frame.count;
        if frame.repeats && count > 1 {
            count -= self.shadow_duplicates(frame.node, next, count);
        }
        let node = &mut self.nodes[id];
        node.end = end;
        node.data = next;
        node.set_count(count);
        if !complete {
            node.set(INCOMPLETE);
        }
    }

    /// Mark all but the last member of each duplicate key as shadowed, so
    /// views agree with serde_json's last-wins insertion. Returns how many
    /// members were shadowed.
    fn shadow_duplicates(&mut self, object: u32, end: u32, members: u32) -> u32 {
        let nodes = &self.nodes;
        let text = |id: u32| {
            node_text(
                self.source,
                &self.strings,
                &self.escapes,
                nodes[id as usize],
            )
        };
        // Equality excludes missing values and all nonempty subtrees.
        let flat = end - object - 1 == members * 2;
        let keys = || {
            let mut key = object + 1;
            std::iter::from_fn(move || {
                while key < end {
                    let id = key;
                    if flat {
                        key += 2;
                        return Some(id);
                    }
                    let value = nodes[id as usize + 1];
                    key = if value.is_container() {
                        value.data
                    } else {
                        id + 2
                    };
                    if value.kind() != JsonKind::Missing {
                        return Some(id);
                    }
                }
                None
            })
        };
        let mut shadowed = Vec::new();
        if members <= 8 {
            // Each earlier occurrence only needs reporting once.
            let mut seen = [0; 8];
            let mut used = 0;
            for key in keys() {
                let name = text(key);
                if let Some(slot) = seen[..used].iter_mut().find(|id| text(**id) == name) {
                    shadowed.push(*slot);
                    *slot = key;
                } else {
                    seen[used] = key;
                    used += 1;
                }
            }
        } else {
            // Zero cannot be a key (it is the root). Index the arena
            // directly, without staging a second array of hashes and ids.
            let size = (members as usize * 2).next_power_of_two();
            let (mask, shift) = (size - 1, 64 - size.trailing_zeros());
            let slots = &mut self.slots;
            slots.clear();
            slots.resize(size, 0);
            let mut remaining = members;
            'insert: for key in keys() {
                let name = text(key).as_bytes();
                let mut hash = fingerprint(name);
                if name.len() > 16 {
                    hash ^= fingerprint(&name[8..name.len() - 8]);
                }
                let mut slot = (hash >> shift) as usize;
                loop {
                    let held = slots[slot];
                    if held == 0 {
                        break;
                    }
                    if text(held).as_bytes() == name {
                        shadowed.push(held);
                        break;
                    }
                    // Bound probes even when all sampled bytes agree.
                    if remaining == 0 {
                        shadowed.clear();
                        let mut latest = std::collections::HashMap::with_capacity(members as usize);
                        for id in keys() {
                            if let Some(previous) = latest.insert(text(id), id) {
                                shadowed.push(previous);
                            }
                        }
                        break 'insert;
                    }
                    remaining -= 1;
                    slot = (slot + 1) & mask;
                }
                slots[slot] = key;
            }
        }
        let mut count = 0;
        if !shadowed.is_empty() {
            self.nodes[object as usize].set(DUPLICATES);
        }
        for key in shadowed {
            let node = &mut self.nodes[key as usize];
            if !node.has(SHADOWED) {
                node.set(SHADOWED);
                count += 1;
                let span = node.span();
                self.issues
                    .push(JsonIssue::new(JsonIssueKind::DuplicateKey, span));
            }
        }
        count
    }

    fn eof(&mut self) {
        let end = self.source.len() as u32;
        self.issue(JsonIssueKind::Eof, Span::empty(end));
        while !self.stack.is_empty() {
            self.close(end, false);
        }
    }
}

/// Append `tok`, lexed up to `pos`, to a token stream.
#[inline(always)]
fn record(tokens: &mut Vec<JsonSourceToken>, tok: Tok, pos: usize) {
    let Some(token) = source_token(tok, pos) else {
        return;
    };
    if token.kind == JsonSourceTokenKind::Invalid {
        // Adjacent content that is not JSON is one token.
        if let Some(last) = tokens.last_mut().filter(|last| {
            last.kind == JsonSourceTokenKind::Invalid && last.range.end == token.range.start
        }) {
            last.range.end = token.range.end;
            return;
        }
    }
    tokens.push(token);
}

/// The source token of `tok`, lexed up to `pos`; `None` at the end.
#[inline(always)]
fn source_token(tok: Tok, pos: usize) -> Option<JsonSourceToken> {
    let kind = match tok.kind {
        TokKind::String => JsonSourceTokenKind::String,
        TokKind::Number => JsonSourceTokenKind::Number,
        TokKind::True | TokKind::False | TokKind::Null => JsonSourceTokenKind::Keyword,
        TokKind::LBrace => JsonSourceTokenKind::OpenObject,
        TokKind::RBrace => JsonSourceTokenKind::CloseObject,
        TokKind::LBracket => JsonSourceTokenKind::OpenArray,
        TokKind::RBracket => JsonSourceTokenKind::CloseArray,
        TokKind::Colon => JsonSourceTokenKind::Colon,
        TokKind::Comma => JsonSourceTokenKind::Comma,
        TokKind::Invalid => JsonSourceTokenKind::Invalid,
        TokKind::Eof => return None,
    };
    let start = tok.start as usize;
    // A suffixed number's token covers the suffix (`0.5f`).
    let end = if tok.kind == TokKind::Number {
        pos.max(tok.end as usize)
    } else {
        tok.end as usize
    };
    Some(JsonSourceToken {
        kind,
        range: start..end,
    })
}

/// Resume a string across pieces with the parser's escape and newline
/// rules. Only a dangling backslash affects the next piece.
fn string_end(source: &salp_revision::Revision, mut at: usize, mut escaped: bool) -> usize {
    while at < source.len() {
        let (end, more, slash) = source
            .read_from(at, |part, _| {
                let mut lexer = Parser::new(part, None);
                let start = if escaped {
                    part.ceil_char_boundary(1)
                } else {
                    0
                };
                let tok = lexer.string_tail(0, skip_string_body(part.as_bytes(), start));
                let more = tok.flags & INCOMPLETE != 0 && lexer.pos == part.len();
                Some((lexer.pos, more, more && dangling_escape(&part[start..])))
            })
            .expect("the lexer ends on a character boundary");
        at += end;
        if !more {
            break;
        }
        escaped = slash;
    }
    at
}

fn dangling_escape(text: &str) -> bool {
    text.bytes().rev().take_while(|&b| b == b'\\').count() % 2 == 1
}

/// An empty buffer for the tokens of `len` bytes. Bedrock JSON averages about
/// one token per 6 bytes.
fn token_buffer(len: usize) -> Vec<JsonSourceToken> {
    Vec::with_capacity((len / 6).min(1 << 18))
}

fn push_tokens(tokens: &mut Vec<JsonSourceToken>, source: &str, limit: usize, skip_bom: bool) {
    let _ = for_each_token_before(source, limit, skip_bom, |token| {
        tokens.push(token);
        ControlFlow::Continue(())
    });
}

/// Scan the same tokens as a contiguous parse. Commit only complete runs:
/// a number needs up to three bytes of lookahead (`e+1`), and a word or
/// a comment ending at the boundary can still grow. Retry such a token
/// from its own start. Strings can instead stream across any number of
/// pieces without copying their contents.
pub(crate) fn lex_revision(
    source: &salp_revision::Revision,
    start: usize,
    limit: usize,
) -> Option<Vec<JsonSourceToken>> {
    if let Some(flat) = source.contiguous() {
        return Some(Parser::lex_tokens(flat.get(start..)?, limit));
    }
    let len = source.len().checked_sub(start)?;
    if u32::try_from(len).is_err() {
        return Some(Vec::new());
    }
    let limit = limit.min(len);
    let mut tokens = token_buffer(limit);
    let mut at = 0;
    while at < limit {
        at += source.read_from(start + at, |part, eof| {
            let first = tokens.len();
            push_tokens(&mut tokens, part, limit - at, at == 0);
            let mut read = part.len();
            if !eof {
                let near_end = tokens[first..]
                    .iter()
                    .rev()
                    .take_while(|token| read - token.range.end < 3)
                    .count();
                for index in tokens.len() - near_end..tokens.len() {
                    let token = &mut tokens[index];
                    match token.kind {
                        JsonSourceTokenKind::String
                            if token.range.end == read && !token.string_contents(part).1 =>
                        {
                            let escaped = dangling_escape(&part[token.range.clone()]);
                            read = string_end(source, start + at + read, escaped) - start - at;
                            token.range.end = read;
                        }
                        JsonSourceTokenKind::Invalid
                        | JsonSourceTokenKind::Keyword
                        | JsonSourceTokenKind::Number
                        | JsonSourceTokenKind::Comment => {
                            read = token.range.start;
                            tokens.truncate(index);
                            break;
                        }
                        _ => {}
                    }
                }
            }
            if at > 0 {
                // Doing this while lexing would slow the lexer down.
                for token in &mut tokens[first..] {
                    token.range.start += at;
                    token.range.end += at;
                }
                join_invalid(&mut tokens, first);
            }
            (read > 0).then_some(read)
        })?;
    }
    Some(tokens)
}

/// Join invalid content that continues at `index`, where another piece starts.
fn join_invalid(tokens: &mut Vec<JsonSourceToken>, index: usize) {
    let Some([left, right]) = index
        .checked_sub(1)
        .and_then(|before| tokens.get_mut(before..=index))
    else {
        return;
    };
    let invalid = JsonSourceTokenKind::Invalid;
    if left.kind == invalid && right.kind == invalid && left.range.end == right.range.start {
        left.range.end = right.range.end;
        tokens.remove(index);
    }
}

/// Feed the parser's token stream for `source` to `visit`, the tokens
/// [`JsonDocument::parse_with_tokens`] records, without building a document
/// or holding them. `visit` can stop the scan early.
pub fn for_each_token(
    source: &str,
    visit: impl FnMut(JsonSourceToken) -> ControlFlow<()>,
) -> ControlFlow<()> {
    for_each_token_before(source, source.len(), true, visit)
}

/// [`for_each_token`] for the tokens that start before `limit`. Lexing
/// stops there, so invalid content is not joined across it.
pub(crate) fn for_each_token_before(
    source: &str,
    limit: usize,
    skip_bom: bool,
    visit: impl FnMut(JsonSourceToken) -> ControlFlow<()>,
) -> ControlFlow<()> {
    // Spans are `u32`: a larger source has no token stream.
    if u32::try_from(source.len()).is_err() {
        return ControlFlow::Continue(());
    }
    let limit = limit.min(source.len());
    let mut sink = TokenSink {
        limit,
        invalid: None,
        visit,
    };
    let bytes = source.as_bytes();
    let mut lexer = Parser::new(source, None);
    let mut pos = if skip_bom && source.starts_with('\u{feff}') {
        '\u{feff}'.len_utf8()
    } else {
        0
    };
    // The parser's lexing rules, driven by a loop that keeps its state in
    // registers: delimiters inline, strings and numbers by their rules,
    // the rest (words, comments, invalid content) through `lex`.
    while pos < limit {
        let kind = match bytes[pos] {
            b' ' | b'\n' | b'\r' | b'\t' => {
                pos += 1;
                continue;
            }
            b'{' => JsonSourceTokenKind::OpenObject,
            b'}' => JsonSourceTokenKind::CloseObject,
            b'[' => JsonSourceTokenKind::OpenArray,
            b']' => JsonSourceTokenKind::CloseArray,
            b':' => JsonSourceTokenKind::Colon,
            b',' => JsonSourceTokenKind::Comma,
            byte @ (b'"' | b'-' | b'0'..=b'9') => {
                let tok = if byte == b'"' {
                    lexer.lex_string(pos)
                } else {
                    lexer.lex_number(pos)
                };
                pos = lexer.pos;
                if let Some(token) = source_token(tok, pos) {
                    sink.push(token)?;
                }
                continue;
            }
            _ => {
                lexer.pos = pos;
                let tok = lexer.lex();
                for comment in lexer.comments.drain(..) {
                    sink.push(JsonSourceToken {
                        kind: JsonSourceTokenKind::Comment,
                        range: comment.span.range(),
                    })?;
                }
                let Some(token) = source_token(tok, lexer.pos) else {
                    break;
                };
                pos = lexer.pos;
                sink.push(token)?;
                continue;
            }
        };
        sink.push(JsonSourceToken {
            kind,
            range: pos..pos + 1,
        })?;
        pos += 1;
    }
    sink.finish()
}

/// Hands tokens to a visitor, joining adjacent invalid content into one
/// token and dropping those that start at or after the limit (comments the
/// lexer passed on its way to a later token).
struct TokenSink<F> {
    limit: usize,
    /// A run of invalid content, handed on once a token does not extend it.
    invalid: Option<JsonSourceToken>,
    visit: F,
}

impl<F: FnMut(JsonSourceToken) -> ControlFlow<()>> TokenSink<F> {
    #[inline(always)]
    fn push(&mut self, token: JsonSourceToken) -> ControlFlow<()> {
        if token.range.start >= self.limit {
            return ControlFlow::Continue(());
        }
        if token.kind == JsonSourceTokenKind::Invalid {
            match &mut self.invalid {
                Some(run) if run.range.end == token.range.start => {
                    run.range.end = token.range.end;
                    return ControlFlow::Continue(());
                }
                run => {
                    if let Some(previous) = run.replace(token) {
                        return (self.visit)(previous);
                    }
                    return ControlFlow::Continue(());
                }
            }
        }
        if let Some(run) = self.invalid.take() {
            (self.visit)(run)?;
        }
        (self.visit)(token)
    }

    #[inline(always)]
    fn finish(mut self) -> ControlFlow<()> {
        match self.invalid.take() {
            Some(run) => (self.visit)(run),
            None => ControlFlow::Continue(()),
        }
    }
}

#[inline]
fn node_capacity(bytes: &[u8]) -> usize {
    // Compact numeric arrays (geometry and index data) have far more
    // nodes per byte than objects. A bounded sample avoids a series of
    // large reallocations without pre-counting the entire document.
    if bytes.len() > 64 * 1024 && bytes[0] == b'[' {
        let sample = &bytes[1..513];
        // Past the nesting limit the parser skips the rest of the run.
        if sample[..MAX_NESTING].iter().all(|&b| b == b'[') {
            return MAX_NESTING + 1;
        }
        if sample[0] == b'"' && skip_string_body(sample, 1) == sample.len() {
            return 4;
        }
        if sample.iter().all(|b| b.is_ascii_digit() || *b == b',') {
            let commas = sample.iter().filter(|&&b| b == b',').count();
            let estimate = (bytes.len() / sample.len() + 1).saturating_mul(commas);
            return estimate.clamp(4, 1 << 20);
        }
    }
    (bytes.len() / 12).clamp(4, 1 << 16)
}

#[inline]
fn memchr_newline(bytes: &[u8]) -> Option<usize> {
    bytes.iter().position(|&byte| byte == b'\n')
}

#[inline]
fn find_block_end(bytes: &[u8]) -> Option<usize> {
    let mut i = 0;
    while let Some(offset) = bytes[i..].iter().position(|&byte| byte == b'*') {
        i += offset;
        if bytes.get(i + 1) == Some(&b'/') {
            return Some(i);
        }
        i += 1;
    }
    None
}

#[inline]
fn utf8_width(byte: u8) -> usize {
    match byte {
        0xC0..=0xDF => 2,
        0xE0..=0xEF => 3,
        0xF0..=0xF7 => 4,
        _ => 1,
    }
}

/// The first byte at or after `i` in [`STRING_STOP`], eight bytes at a time.
/// Subtraction borrows only flag bytes above a real stop, so the lowest flag
/// is exact.
#[inline(always)]
pub(super) fn skip_string_body(bytes: &[u8], mut i: usize) -> usize {
    const LO: u64 = 0x0101_0101_0101_0101;
    const HI: u64 = 0x8080_8080_8080_8080;
    while let Some(chunk) = bytes.get(i..i + 8) {
        let word = u64::from_le_bytes(chunk.try_into().unwrap());
        let quote = word ^ (LO * b'"' as u64);
        let slash = word ^ (LO * b'\\' as u64);
        // XOR with ASCII preserves each high bit, so a single mask
        // excludes non-ASCII bytes for all three comparisons.
        let stop = (quote.wrapping_sub(LO) | slash.wrapping_sub(LO) | word.wrapping_sub(LO * 0x20))
            & !word
            & HI;
        if stop != 0 {
            return i + (stop.trailing_zeros() / 8) as usize;
        }
        i += 8;
    }
    while i < bytes.len() && !STRING_STOP[bytes[i] as usize] {
        i += 1;
    }
    i
}

/// A cheap hash of a member name from its length and outer bytes, read as
/// two possibly overlapping words so no copy is needed.
#[inline]
pub(super) fn fingerprint(name: &[u8]) -> u64 {
    let len = name.len();
    let (head, tail) = if len >= 8 {
        (
            u64::from_le_bytes(name[..8].try_into().unwrap()),
            u64::from_le_bytes(name[len - 8..].try_into().unwrap()),
        )
    } else if len >= 4 {
        (
            u32::from_le_bytes(name[..4].try_into().unwrap()).into(),
            u32::from_le_bytes(name[len - 4..].try_into().unwrap()).into(),
        )
    } else {
        let byte = |at: usize| name.get(at).copied().map_or(0, u64::from);
        (byte(0) | byte(1) << 8 | byte(2) << 16, 0)
    };
    (head ^ tail.rotate_left(29) ^ len as u64).wrapping_mul(0x51_7c_c1_b7_27_22_0a_95)
}

#[test]
fn string_scan_matches_bytewise_stops() {
    for offset in 0..24 {
        for byte in 0..=u8::MAX {
            let mut bytes = [b'a'; 32];
            bytes[offset] = byte;
            bytes[24] = b'"';
            let expected = if byte < 0x20 || matches!(byte, b'"' | b'\\') {
                offset
            } else {
                24
            };
            assert_eq!(skip_string_body(&bytes, 0), expected, "{offset} {byte}");
        }
    }
}
