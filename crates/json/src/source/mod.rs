//! Lightweight source-level JSONC analysis used by editor integrations.
//!
//! Unlike [`JsonDocument`](crate::JsonDocument)'s tree, this token stream keeps
//! comments and source ranges. It is tolerant of incomplete documents so an
//! editor can still offer outline, folding, highlighting, and formatting while
//! a document is being typed.
//!
//! Recovery contract: the token stream is the one the document parser's
//! lexer produces (see [`JsonDocument::parse_with_tokens`](crate::JsonDocument::parse_with_tokens)),
//! for valid and malformed input alike. Tokens are sorted, do not overlap,
//! and cover every byte that is not whitespace; an unterminated string ends
//! at its line break, as the parser reads it.

use std::ops::Range;

mod document;
mod format;
mod index;
mod table;
pub use table::JsonTokens;
mod path;

#[cfg(test)]
mod tests;

pub use crate::document::for_each_token;
pub use document::JsonSource;
pub use format::{
    format_jsonc, format_jsonc_with_strings, format_jsonc_with_tokens, minify_json, Indent,
};
pub use index::JsonSourceIndex;
#[cfg(test)]
pub(crate) use path::json_pointer_at;
pub use path::{json_pointer_at_with_tokens, JsonPathSegment};

/// The byte length of `prefix` as `raw`, a string literal's content, encodes
/// it: escapes and surrogate pairs keep it from being the decoded length.
pub fn encoded_length(raw: &str, prefix: &str) -> Option<usize> {
    let mut end = 0;
    let mut units = 0;
    let wanted = prefix.encode_utf16().count();
    while units < wanted {
        if raw.as_bytes().get(end) == Some(&b'\\') {
            end += if raw.as_bytes().get(end + 1) == Some(&b'u') {
                6
            } else {
                2
            };
            units += 1;
        } else {
            let ch = raw.get(end..)?.chars().next()?;
            end += ch.len_utf8();
            units += ch.len_utf16();
        }
    }
    let encoded = raw.get(..end)?;
    (crate::decode_string_literal(&format!("\"{encoded}\""))?.as_ref() == prefix).then_some(end)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JsonSourceTokenKind {
    String,
    Number,
    Keyword,
    Comment,
    OpenObject,
    CloseObject,
    OpenArray,
    CloseArray,
    Colon,
    Comma,
    /// Content that is not JSON: a bare word, a stray character, a lone
    /// `-`. Adjacent invalid content is one token.
    Invalid,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JsonSourceToken {
    pub kind: JsonSourceTokenKind,
    pub range: Range<usize>,
}

impl JsonSourceToken {
    /// Whether this is a string with a closing quote. Doesn't join an edited
    /// `source`.
    pub fn is_closed_string(&self, source: &salp_revision::Revision) -> bool {
        self.kind == JsonSourceTokenKind::String
            && self.range.len() >= 2
            && source.with_chunks_in(self.range.clone(), |chunks| {
                ends_string(chunks.flat_map(str::bytes).rev())
            }) == Some(true)
    }

    /// For a string token of `source`: the range between its quotes, and
    /// whether a closing quote ends it. A string still being typed (a lone
    /// `"`, or one the line ends) has no closing quote; its contents run to
    /// the token's end.
    pub fn string_contents(&self, source: &str) -> (Range<usize>, bool) {
        let Range { start, end } = self.range.clone();
        let closed = end >= start + 2
            && source
                .as_bytes()
                .get(start..end)
                .is_some_and(|bytes| ends_string(bytes.iter().rev().copied()));
        let contents_end = if closed { end - 1 } else { end };
        ((start + 1).min(contents_end)..contents_end, closed)
    }
}

/// Whether a string token ends with a closing quote, given its bytes in
/// reverse. A quote after an odd number of backslashes is escaped.
fn ends_string(mut backwards: impl Iterator<Item = u8>) -> bool {
    backwards.next() == Some(b'"') && backwards.take_while(|&b| b == b'\\').count() % 2 == 0
}

/// Every token of `source`. The parser's lexer defines the token stream for
/// all input, so editor views and the document agree on where strings,
/// numbers and delimiters are, also in malformed input.
pub(crate) fn scan_tokens(source: &str) -> Vec<JsonSourceToken> {
    scan_tokens_before(source, source.len())
}

/// The tokens that start before `offset`.
pub(crate) fn scan_tokens_before(source: &str, offset: usize) -> Vec<JsonSourceToken> {
    crate::document::lex_tokens(source, offset)
}
