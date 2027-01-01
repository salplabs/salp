pub use salp_language_analysis::tokenize::*;

use std::borrow::Cow;

use crate::{next_completion_arguments, ArgumentType, CommandCatalog, SchemaValueProvider};

/// A bracket adjacent to an identifier is a separate argument only where the
/// command grammar expects block states. Plain strings such as tags/objective
/// names must retain their brackets in the shared source index.
pub(crate) fn split_attached_block_states<'a>(
    tokens: &'a [Token<'a>],
    catalog: &CommandCatalog,
    schema: &dyn SchemaValueProvider,
) -> Cow<'a, [Token<'a>]> {
    if !tokens.iter().any(|token| {
        matches!(
            token.word.as_bytes().first(),
            Some(b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'_' | b':' | b'.' | b'-')
        ) && token.word.contains('[')
    }) {
        return Cow::Borrowed(tokens);
    }
    let mut normalized: Vec<Token> = Vec::with_capacity(tokens.len());
    for token in tokens {
        let split = token.word.find('[').filter(|&open| {
            let identifier = &token.word[..open];
            if identifier.is_empty()
                || !identifier
                    .chars()
                    .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | ':' | '.' | '-'))
            {
                return false;
            }
            let mut path: Vec<_> = normalized.iter().map(|token| token.word).collect();
            path.extend([identifier, ""]);
            next_completion_arguments(&path, catalog, schema)
                .iter()
                .any(|argument| argument.argument_type() == ArgumentType::BlockState)
        });
        if let Some(open) = split {
            normalized.push(Token {
                start: token.start,
                end: token.start + open,
                word: &token.word[..open],
            });
            normalized.push(Token {
                start: token.start + open,
                end: token.end,
                word: &token.word[open..],
            });
        } else {
            normalized.push(*token);
        }
    }
    Cow::Owned(normalized)
}
