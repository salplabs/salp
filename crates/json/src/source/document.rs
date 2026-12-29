use super::path::*;
use super::*;

#[derive(Debug, Clone)]
pub struct JsonSource<'a> {
    pub source: &'a str,
    pub tokens: Vec<JsonSourceToken>,
}

impl<'a> JsonSource<'a> {
    pub fn new(source: &'a str) -> Self {
        Self::scan(source)
    }

    pub fn from_tokens(source: &'a str, tokens: Vec<JsonSourceToken>) -> Self {
        Self { source, tokens }
    }

    /// Return the token intersecting a byte offset. Token ranges are sorted,
    /// so editor requests use a binary search instead of walking the whole
    /// document.
    pub fn token_at_offset(&self, offset: usize) -> Option<&JsonSourceToken> {
        token_at_offset(&self.tokens, offset.min(self.source.len()))
    }

    /// Return the decoded contents range for the JSON string value at an
    /// offset. Object property names are deliberately excluded.
    pub fn string_value_range_at_offset(&self, offset: usize) -> Option<Range<usize>> {
        Self::string_value_range_at_offset_with_tokens(self.source, &self.tokens, offset)
    }

    /// As [`Self::string_value_range_at_offset`], without constructing a
    /// temporary source wrapper around an already indexed token stream.
    pub fn string_value_range_at_offset_with_tokens(
        source: &str,
        tokens: &[JsonSourceToken],
        offset: usize,
    ) -> Option<Range<usize>> {
        Self::value_path_at_offset_with_tokens(source, tokens, offset)?;
        let token = token_at_offset(tokens, offset.min(source.len()))?;
        if token.kind != JsonSourceTokenKind::String {
            return None;
        }
        Some(token.string_contents(source).0)
    }

    pub fn scan(source: &'a str) -> Self {
        Self::from_tokens(source, scan_tokens(source))
    }

    /// Path to the innermost object at `offset`, scanning only through the caret.
    pub fn path_at_offset(source: &str, offset: usize) -> Vec<JsonPathSegment> {
        path_at_tokens(
            source,
            scan_tokens_before(source, offset).as_slice(),
            offset,
        )
    }

    /// Path to the scalar/container value containing `offset`. This differs
    /// from [`Self::path_at`] by retaining the final property or array index,
    /// which is needed when resolving the schema for a value completion.
    pub fn value_path_at_offset(source: &str, offset: usize) -> Option<Vec<JsonPathSegment>> {
        let source_view = JsonSource::scan(source);
        Self::value_path_at_offset_with_tokens(source, &source_view.tokens, offset)
    }

    /// Resolve the value path using an already-tokenized source snapshot.
    /// Callers serving editor requests should prefer this over
    /// [`Self::value_path_at_offset`] so a large JSONC document is scanned only
    /// once per version.
    pub fn value_path_at_offset_with_tokens(
        source: &str,
        tokens: &[JsonSourceToken],
        offset: usize,
    ) -> Option<Vec<JsonPathSegment>> {
        value_path_at_tokens(source, tokens, offset, &[])
    }

    /// Path to the innermost object at `offset`, including incomplete JSONC.
    pub fn path_at(&self, offset: usize) -> Vec<JsonPathSegment> {
        path_at_tokens(self.source, self.tokens.as_slice(), offset)
    }

    pub fn container_stack_at_offset_with_tokens(
        source: &str,
        tokens: &[JsonSourceToken],
        offset: usize,
    ) -> Vec<u8> {
        path_state_at_offset(source, tokens, offset, &[])
            .containers
            .into_iter()
            .map(|container| container.kind)
            .collect()
    }
}

pub fn json_path_at(source: &str, offset: usize) -> Vec<JsonPathSegment> {
    JsonSource::path_at_offset(source, offset)
}
