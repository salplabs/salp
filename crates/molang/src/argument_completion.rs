//! Argument discovery from retained tokens, including incomplete calls and strings.
use std::borrow::Cow;

use lsp_types::{CompletionItem, CompletionItemKind, CompletionTextEdit, Range, TextEdit};
use salp_text::LineIndex;

use crate::definitions;
use crate::lexer::TokenKind;
use crate::{MolangLanguageService, ParsedEmbeddedMolang, Span};

/// Decode only the escapes emitted by semantic argument completion. Runtime
/// string evaluation deliberately keeps its existing language semantics.
pub fn decode_argument_literal(value: &str) -> Cow<'_, str> {
    if !value.contains('\\') {
        return Cow::Borrowed(value);
    }
    let mut decoded = String::with_capacity(value.len());
    let mut chars = value.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\\' && chars.peek().is_some_and(|ch| matches!(ch, '\\' | '\'')) {
            decoded.push(chars.next().unwrap());
        } else {
            decoded.push(ch);
        }
    }
    Cow::Owned(decoded)
}

/// A semantic argument source and a replacement in decoded Molang coordinates.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MolangArgumentCompletion {
    pub source: String,
    pub range: Span,
    pub prefix: String,
    /// Literal arguments before this parameter; expressions remain unknown.
    pub arguments: Vec<Option<String>>,
    /// Arrow targets are a different subject from the hosting entity.
    pub redirected: bool,
    /// A value compared with a property/state query rather than its name.
    pub comparison: bool,
    host_offset: usize,
    quoted: bool,
    closed_quote: bool,
}

impl MolangLanguageService {
    /// Identify the semantic argument at the cursor without reparsing the host.
    pub fn embedded_argument_at_offset(
        &self,
        entry: &ParsedEmbeddedMolang,
        host_offset: usize,
    ) -> Option<MolangArgumentCompletion> {
        if !entry.embedded.contains_host_offset(host_offset) {
            return None;
        }
        let offset = entry
            .embedded
            .decoded_byte_spans
            .partition_point(|span| span.end <= host_offset);
        let source = entry.embedded.decoded.as_str();
        // Start at the cursor and stop at its enclosing call. Earlier statements
        // and the outer callers never need to be replayed or copied into scratch.
        let end = entry
            .parsed
            .tokens
            .partition_point(|token| (token.span.start as usize) < offset);
        let mut tokens = entry.parsed.tokens[..end]
            .iter()
            .rev()
            .filter(|token| token.kind != TokenKind::Whitespace)
            .peekable();
        let mut literal = None;
        if let Some(token) = tokens
            .peek()
            .filter(|token| token.kind == TokenKind::String && offset <= token.span.end as usize)
        {
            let span = token.span.range();
            let end = span.start + 1 + token.text(source).len();
            if offset > end {
                return None;
            }
            literal = Some((span.start + 1..end, end < span.end));
            tokens.next();
        }
        let scalar = tokens
            .peek()
            .filter(|token| token.kind == TokenKind::Number && offset <= token.span.end as usize)
            .map(|token| token.span.range());
        let scalar = scalar.map(|mut range| {
            tokens.next();
            if tokens.peek().is_some_and(|token| {
                token.kind == TokenKind::Minus && token.span.end as usize == range.start
            }) {
                range.start = tokens.next().unwrap().span.start as usize;
            }
            range
        });
        if literal.is_none()
            && scalar.is_none()
            && entry.parsed.tokens[end..]
                .iter()
                .find(|token| token.kind != TokenKind::Whitespace)
                .is_some_and(|token| {
                    !matches!(
                        token.kind,
                        TokenKind::Comma
                            | TokenKind::RParen
                            | TokenKind::Eof
                            | TokenKind::Semi
                            | TokenKind::RBrace
                            | TokenKind::RBracket
                    )
                })
        {
            return None;
        }
        // A comparison can inherit its expected values from a literal property
        // name. Keep this local to the cursor instead of traversing the script.
        let mut comparison = false;
        let mut compared_key = None;
        if tokens
            .peek()
            .is_some_and(|token| matches!(token.kind, TokenKind::EqEq | TokenKind::NotEq))
        {
            tokens.next();
            if tokens.next()?.kind != TokenKind::RParen {
                return None;
            }
            let key = tokens.next()?;
            if key.kind != TokenKind::String {
                return None;
            }
            compared_key = Some(decode_argument_literal(key.text(source)).into_owned());
            comparison = true;
        }
        if scalar.is_some() && !comparison {
            return None;
        }
        let mut argument = 0;
        let argument_start;
        let mut nesting = smallvec::SmallVec::<[TokenKind; 8]>::new();
        let (namespace, member) = loop {
            let token = tokens.next()?;
            match token.kind {
                TokenKind::LParen | TokenKind::LBracket | TokenKind::LBrace => {
                    if let Some(expected) = nesting.pop() {
                        if token.kind != expected {
                            return None;
                        }
                    } else {
                        if token.kind != TokenKind::LParen {
                            return None;
                        }
                        argument_start = token.span.end as usize;
                        let member = tokens.next()?;
                        let dot = tokens.next()?;
                        let namespace = tokens.next()?;
                        if member.kind != TokenKind::Ident
                            || dot.kind != TokenKind::Dot
                            || namespace.kind != TokenKind::Ident
                        {
                            return None;
                        }
                        if tokens
                            .peek()
                            .is_some_and(|token| token.kind == TokenKind::Dot)
                        {
                            return None;
                        }
                        break (namespace.text(source), member.text(source));
                    }
                }
                TokenKind::Comma if nesting.is_empty() => argument += 1,
                // Only an empty argument or the literal under the cursor can
                // receive values. Do not suggest strings inside an expression.
                _ if argument == 0 && nesting.is_empty() => return None,
                TokenKind::RParen => nesting.push(TokenKind::LParen),
                TokenKind::RBracket => nesting.push(TokenKind::LBracket),
                TokenKind::RBrace => nesting.push(TokenKind::LBrace),
                TokenKind::Semi | TokenKind::Eof if nesting.is_empty() => return None,
                _ => {}
            }
        };
        let namespace = if namespace.eq_ignore_ascii_case("q") {
            "query"
        } else {
            namespace
        };
        let mut name = format!("{namespace}.{member}");
        name.make_ascii_lowercase();
        if !definitions::query_allowed(&name, &entry.context) {
            return None;
        }
        let signature = definitions::signature_for(&name, self.schema.target_version.as_deref())?;
        // The comparison value can be outside the query's redirect scope.
        let redirected = entry.parsed.is_redirected_at(argument_start);
        let parameter = signature.parameters.get(argument).or_else(|| {
            signature
                .variadic
                .then(|| signature.parameters.last())
                .flatten()
        })?;
        let role = parameter.source.as_ref()?;
        if role == "literal"
            || (comparison && !matches!(role.as_str(), "entityProperty" | "blockState"))
        {
            return None;
        }
        let (range, prefix, quoted, closed_quote) = literal.map_or(
            (offset..offset, String::new(), false, false),
            |(range, closed)| {
                let prefix = source[range.start..offset].to_owned();
                (range, prefix, true, closed)
            },
        );
        let (range, prefix) = scalar.map_or((range, prefix), |range| {
            let prefix = source[range.start..offset].to_owned();
            (range, prefix)
        });
        let arguments = if let Some(key) = compared_key {
            vec![Some(key)]
        } else if argument == 0 {
            Vec::new()
        } else {
            let start = entry
                .parsed
                .tokens
                .partition_point(|token| (token.span.start as usize) < argument_start);
            let mut values = Vec::with_capacity(argument);
            let mut value = None;
            let mut count = 0;
            let mut depth = 0usize;
            for token in &entry.parsed.tokens[start..end] {
                match token.kind {
                    TokenKind::Whitespace => continue,
                    TokenKind::Comma if depth == 0 => {
                        values.push((count == 1).then_some(value).flatten());
                        if values.len() == argument {
                            break;
                        }
                        value = None;
                        count = 0;
                    }
                    TokenKind::LParen | TokenKind::LBracket | TokenKind::LBrace => {
                        depth += 1;
                        count += 1;
                    }
                    TokenKind::RParen | TokenKind::RBracket | TokenKind::RBrace => {
                        depth = depth.saturating_sub(1);
                        count += 1;
                    }
                    TokenKind::String if depth == 0 => {
                        value = Some(decode_argument_literal(token.text(source)).into_owned());
                        count += 1;
                    }
                    _ => count += 1,
                }
            }
            values
        };
        Some(MolangArgumentCompletion {
            source: role.clone(),
            arguments,
            redirected,
            comparison,
            host_offset,
            range,
            prefix,
            quoted,
            closed_quote,
        })
    }
}

impl MolangArgumentCompletion {
    /// Format values with Molang escaping, JSON escaping and original host ranges.
    /// Reuse the current host snapshot's line index so edits do not rescan the host.
    pub fn embedded_items(
        &self,
        values: impl IntoIterator<Item = String>,
        entry: &ParsedEmbeddedMolang,
        host_source: &str,
        lines: &LineIndex,
    ) -> Vec<CompletionItem> {
        self.embedded_items_with_kind(values, true, entry, host_source, lines)
    }

    pub fn embedded_items_with_kind(
        &self,
        values: impl IntoIterator<Item = String>,
        quote: bool,
        entry: &ParsedEmbeddedMolang,
        host_source: &str,
        lines: &LineIndex,
    ) -> Vec<CompletionItem> {
        let range = if self.range.is_empty() && (quote || !self.quoted) {
            self.host_offset..self.host_offset
        } else {
            let decoded = if !quote && self.quoted {
                self.range.start - 1..self.range.end + usize::from(self.closed_quote)
            } else {
                self.range.clone()
            };
            let Some(range) = entry.embedded.edit_span_for(decoded) else {
                return Vec::new();
            };
            range
        };
        let range = Range::new(
            lines.position(host_source, range.start),
            lines.position(host_source, range.end),
        );
        let prefix = decode_argument_literal(&self.prefix);
        let query = salp_json::FuzzyQuery::new(&prefix);
        let mut values = values
            .into_iter()
            .filter_map(|value| query.score(&value).map(|score| (score, value)))
            .collect::<Vec<_>>();
        values.sort_unstable_by(|(a, x), (b, y)| b.cmp(a).then_with(|| x.cmp(y)));
        values.dedup_by(|(_, a), (_, b)| a == b);
        values
            .into_iter()
            .map(|(_, value)| {
                let escaped = value.replace('\\', "\\\\").replace('\'', "\\'");
                let text = if !quote {
                    escaped
                } else if !self.quoted {
                    format!("'{escaped}'")
                } else if self.closed_quote {
                    escaped
                } else {
                    format!("{escaped}'")
                };
                let json = serde_json::to_string(&text).expect("string serialization");
                CompletionItem {
                    label: value,
                    kind: Some(CompletionItemKind::VALUE),
                    text_edit: Some(CompletionTextEdit::Edit(TextEdit {
                        range,
                        new_text: json[1..json.len() - 1].to_owned(),
                    })),
                    ..Default::default()
                }
            })
            .collect()
    }
}
