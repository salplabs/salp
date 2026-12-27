//! Schema keywords as fixed words.
//!
//! An object key that names a keyword is written as a [`Tag::Keyword`] word
//! whose index is the keyword's position in [`KEYWORDS`]. The word is the
//! same in every chunk and reads no chunk, so a keyword lookup compares
//! `u32`s instead of resolving and comparing each key's text.

use super::{word, Tag, Word};

macro_rules! keywords {
    ($($text:literal),* $(,)?) => {
        /// Keys stored as [`Tag::Keyword`] words, by index.
        pub(crate) const KEYWORDS: &[&str] = &[$($text),*];

        /// The index of keyword `text` in [`KEYWORDS`].
        #[inline]
        pub(crate) fn keyword_id(text: &str) -> Option<u32> {
            match text {
                $($text => Some(const { position($text) }),)*
                _ => None,
            }
        }
    };
}

keywords![
    "$ref",
    "$schema",
    "$id",
    "$comment",
    "$defs",
    "type",
    "enum",
    "const",
    "properties",
    "patternProperties",
    "additionalProperties",
    "propertyNames",
    "required",
    "minProperties",
    "maxProperties",
    "dependencies",
    "dependentSchemas",
    "items",
    "additionalItems",
    "contains",
    "minItems",
    "maxItems",
    "uniqueItems",
    "allOf",
    "anyOf",
    "oneOf",
    "not",
    "if",
    "then",
    "else",
    "definitions",
    "title",
    "description",
    "markdownDescription",
    "deprecationMessage",
    "doNotSuggest",
    "default",
    "examples",
    "defaultSnippets",
    "enumDescriptions",
    "markdownEnumDescriptions",
    "format",
    "pattern",
    "patternErrorMessage",
    "minimum",
    "maximum",
    "exclusiveMinimum",
    "exclusiveMaximum",
    "multipleOf",
    "minLength",
    "maxLength",
    "contentMediaType",
    "x-salp-reference",
    "x-salp-reference-set",
    "x-salp-completion",
    "x-salp-completion-set",
    "x-salp-requires",
    "x-salp-version",
    "x-salp-index",
    "x-salp-embedded-language",
    "x-salp-namespace",
    "x-salp-unknown",
    "formatVersion",
    "x-salp-removed",
];

/// The index of `text` in [`KEYWORDS`], for [`keyword_id`]'s match arms.
const fn position(text: &str) -> u32 {
    let mut at = 0;
    while at < KEYWORDS.len() {
        if equal(KEYWORDS[at].as_bytes(), text.as_bytes()) {
            return at as u32;
        }
        at += 1;
    }
    panic!("not a keyword")
}

const fn equal(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut at = 0;
    while at < a.len() {
        if a[at] != b[at] {
            return false;
        }
        at += 1;
    }
    true
}

/// The word of keyword `id`.
#[inline]
pub(crate) fn keyword_word(id: u32) -> Word {
    word(Tag::Keyword, 0, id as usize)
}

/// The text of a keyword word's index, if it names one.
#[inline]
pub(crate) fn keyword_text(index: usize) -> Option<&'static str> {
    KEYWORDS.get(index).copied()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keyword_ids_index_the_table() {
        for (at, text) in KEYWORDS.iter().enumerate() {
            assert_eq!(keyword_id(text), Some(at as u32));
        }
        assert_eq!(keyword_id("minecraft:entity"), None);
    }
}
