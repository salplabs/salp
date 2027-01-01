use std::collections::BTreeMap;
use std::sync::{Arc, OnceLock};

use super::path::*;
use super::*;

/// Object-open tokens in source order and their logical path ids. Ranges
/// in one flat array replace one allocation per object. Plain key text
/// lives in the current revision, including after a scalar changed width.
struct ObjectKeys {
    owners: Vec<(u32, u32)>,
    groups: Vec<u32>,
    keys: Vec<u32>,
    escaped: Vec<(u32, Box<str>)>,
}

// A key consumes at least two tokens (string and colon), so its ordinal
// needs at most 31 bits within the existing u32 token address space.
const ESCAPED: u32 = 1 << 31;

pub struct JsonSourceIndex {
    tokens: TokenStream,
    /// Diagnostics and folding only need tokens. Build editor path metadata
    /// when a consumer first asks for it, sharing the result across clones.
    metadata: Arc<OnceLock<SourceMetadata>>,
    object_keys: Arc<OnceLock<ObjectKeys>>,
}

/// The token stream: recorded by a parse, or scanned from the source when a
/// consumer first reads it, so files nobody asks about never pay for it.
#[derive(Clone)]
struct TokenStream {
    // The source is needed only until initialization. Keep it outside
    // the shared allocation so later revisions can take the spans alone.
    tokens: Arc<OnceLock<JsonTokens>>,
    source: Option<salp_revision::Revision>,
}

impl TokenStream {
    fn get(&self) -> &JsonTokens {
        self.tokens.get_or_init(|| {
            let source = self
                .source
                .as_ref()
                .expect("unscanned tokens have a source");
            JsonTokens::new(
                crate::document::lex_revision(source, 0, source.len()).expect("complete revision"),
            )
        })
    }
}

struct SourceMetadata {
    string_value_tokens: Vec<usize>,
    key_tokens: Vec<usize>,
    path_checkpoints: Vec<PathCheckpoint>,
}

impl std::fmt::Debug for JsonSourceIndex {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("JsonSourceIndex")
            .field(
                "token_count",
                &self.tokens.tokens.get().map(JsonTokens::len),
            )
            .finish_non_exhaustive()
    }
}

impl Clone for JsonSourceIndex {
    fn clone(&self) -> Self {
        Self {
            tokens: self.tokens.clone(),
            metadata: Arc::clone(&self.metadata),
            object_keys: Arc::clone(&self.object_keys),
        }
    }
}

impl JsonSourceIndex {
    pub fn scan(source: &str) -> Self {
        Self::from_tokens_with_source(source, scan_tokens(source))
    }

    /// An index whose tokens are scanned from `source` when first read.
    pub fn lazy(source: impl Into<salp_revision::Revision>) -> Self {
        Self {
            tokens: TokenStream {
                tokens: Arc::default(),
                source: Some(source.into()),
            },
            metadata: Arc::default(),
            object_keys: Arc::default(),
        }
    }

    pub fn from_tokens(mut tokens: Vec<JsonSourceToken>) -> Self {
        // Retain the parser's buffer instead of moving every token into a new
        // Arc slice. Trim spare parser capacity before keeping it long term.
        tokens.shrink_to_fit();
        Self {
            tokens: TokenStream {
                tokens: Arc::new(OnceLock::from(JsonTokens::new(tokens))),
                source: None,
            },
            metadata: Arc::default(),
            object_keys: Arc::default(),
        }
    }

    fn metadata(&self) -> &SourceMetadata {
        self.metadata.get_or_init(|| {
            let tokens = self.tokens();
            let (string_value_tokens, key_tokens, path_checkpoints) =
                build_source_metadata(tokens.structure());
            SourceMetadata {
                string_value_tokens,
                key_tokens,
                path_checkpoints,
            }
        })
    }

    #[cfg(test)]
    pub(crate) fn path_metadata_initialized(&self) -> bool {
        self.metadata.get().is_some()
    }

    /// Same as [`Self::from_tokens`]. Checkpoints keep key token indices and
    /// decode keys from the source each query passes, so none is read here.
    pub fn from_tokens_with_source(_source: &str, tokens: Vec<JsonSourceToken>) -> Self {
        Self::from_tokens(tokens)
    }

    pub fn tokens(&self) -> &JsonTokens {
        self.tokens.get()
    }

    /// Splicing must not force a token scan on a document no editor read.
    pub(crate) fn ready_tokens(&self) -> Option<&JsonTokens> {
        self.tokens.tokens.get()
    }

    /// Only the width of one scalar changed. Keep keys, checkpoints and
    /// offsets shared without carrying the previous source into the new index.
    pub(crate) fn resized(&self, at: usize, delta: usize) -> Self {
        let tokens = if delta == 0 {
            self.tokens.tokens.clone()
        } else {
            Arc::new(OnceLock::from(self.tokens().resized(at, delta)))
        };
        Self {
            tokens: TokenStream {
                tokens,
                source: None,
            },
            metadata: self.metadata.clone(),
            object_keys: self.object_keys.clone(),
        }
    }

    /// [`Self::resized`] for new text inside token `at`, which may be a name.
    /// `plain` promises a name has no escape before or after the edit. Names
    /// are read from the source, so the grouped names stay valid unless this
    /// one leads to a container or needs decoding.
    pub(crate) fn retext(&self, at: usize, delta: usize, plain: bool) -> Self {
        let mut next = self.resized(at, delta);
        if self.is_object_key(at) && !(plain && self.names_scalar(at)) {
            next.object_keys = Arc::default();
        }
        next
    }

    /// Whether key token `at` is followed by its colon and a scalar.
    fn names_scalar(&self, at: usize) -> bool {
        use JsonSourceTokenKind::{Comment, Invalid, Keyword, Number, String};
        let mut code = self.tokens().structure()[at + 1..]
            .iter()
            .filter(|token| token.kind != Comment);
        // `is_object_key` has seen the colon.
        code.next();
        code.next()
            .is_some_and(|token| matches!(token.kind, String | Number | Keyword | Invalid))
    }

    /// Keep a cold stream cold. A clean string interior can be checked
    /// locally; escapes and token boundaries take the tolerant lexer path.
    pub fn edit_revision(
        &self,
        old: &salp_revision::Revision,
        next: &salp_revision::Revision,
        range: Range<usize>,
        inserted: &str,
    ) -> Option<Self> {
        let Some(tokens) = self.ready_tokens() else {
            return Some(Self {
                tokens: TokenStream {
                    tokens: Arc::default(),
                    source: Some(next.clone()),
                },
                metadata: Arc::default(),
                object_keys: Arc::default(),
            });
        };
        if let Some(at) = tokens
            .partition_point(|t| t.range.start < range.start)
            .checked_sub(1)
        {
            let t = tokens.at(at);
            let plain = |s: &str| !s.bytes().any(|b| b == b'"' || b == b'\\' || b < 32);
            if t.kind == JsonSourceTokenKind::String
                && range.end < t.range.end
                && plain(inserted)
                // Replacing ordinary characters cannot change where this
                // token ends unless it changes an escape at the left edge.
                // A non-boundary one byte back is part of a multibyte char.
                && old.read(range.start - 1..range.start, |s| s == "\\") != Some(true)
                && old.read(range.clone(), plain) == Some(true)
            {
                let plain_name = is_key_token(tokens, at)
                    && old.read(t.range.clone(), |name| !name.contains('\\')) == Some(true);
                let delta = inserted.len().wrapping_sub(range.len());
                return Some(self.retext(at, delta, plain_name));
            }
        }
        self.rescan(range, inserted.len(), |start, limit| {
            crate::document::lex_revision(next, start, limit)
        })
    }

    /// Update an index after an edit wholly contained in one non-key scalar or
    /// comment token. This is the dominant editor case (typing a completion
    /// prefix) and avoids rescanning and rebuilding path metadata for the
    /// entire document. Structural edits and those that change where another
    /// token starts or ends deliberately return `None` so the caller can fall
    /// back to a full tolerant scan.
    pub fn try_apply_replace(
        &self,
        new_source: &str,
        replaced: Range<usize>,
        inserted_len: usize,
    ) -> Option<Self> {
        self.rescan(replaced, inserted_len, |start, limit| {
            Some(scan_tokens_before(new_source.get(start..)?, limit))
        })
    }

    fn rescan(
        &self,
        replaced: Range<usize>,
        inserted_len: usize,
        scan: impl FnOnce(usize, usize) -> Option<Vec<JsonSourceToken>>,
    ) -> Option<Self> {
        let token_index = self
            .tokens()
            .partition_point(|token| token.range.start <= replaced.start)
            .checked_sub(1)?;
        let token = self.tokens().get(token_index)?;
        if replaced.start < token.range.start
            || replaced.end > token.range.end
            || self.is_object_key(token_index)
            || !matches!(
                token.kind,
                JsonSourceTokenKind::String
                    | JsonSourceTokenKind::Number
                    | JsonSourceTokenKind::Keyword
                    | JsonSourceTokenKind::Invalid
                    | JsonSourceTokenKind::Comment
            )
        {
            return None;
        }
        let removed_len = replaced.end.checked_sub(replaced.start)?;
        let new_token_end = (token.range.end - removed_len).checked_add(inserted_len)?;
        // Scan the edited token where it stands, so one that lost its end runs
        // on, together with the tokens that touch it from the left, which it
        // can join: `0.1.2` has three, and `1.2` one. If all end where they
        // should, the rest of the text reads as before.
        let run = (1..=token_index)
            .rev()
            .take_while(|&i| {
                let left = self.tokens().at(i - 1);
                let right = self.tokens().at(i);
                left.range.end == right.range.start && is_bare(left.kind) && is_bare(right.kind)
            })
            .count();
        let first = token_index - run;
        let start = self.tokens().at(first).range.start;
        let rescanned = scan(start, new_token_end - start)?;
        let (edited, before) = rescanned.split_last()?;
        let stays = |now: &JsonSourceToken, old: &JsonSourceToken, end: usize| {
            now.kind == old.kind && now.range == (old.range.start - start..end - start)
        };
        if !stays(edited, &token, new_token_end)
            || before.len() != run
            || !before
                .iter()
                .zip(self.tokens().iter().skip(first))
                .all(|(now, old)| stays(now, &old, old.range.end))
        {
            return None;
        }

        // What follows moves by `delta`, which wraps for a shorter text.
        let delta = inserted_len.wrapping_sub(removed_len);
        Some(self.resized(token_index, delta))
    }

    pub fn string_value_tokens(&self) -> &[usize] {
        &self.metadata().string_value_tokens
    }

    /// The string values that touch `range`, in order.
    pub fn string_values_in(&self, range: Range<usize>) -> impl Iterator<Item = Range<usize>> + '_ {
        let tokens = self.tokens();
        let first = tokens.partition_point(|token| token.range.end <= range.start);
        (first..tokens.len())
            .take_while(move |&index| tokens.at(index).range.start < range.end)
            .filter(|&index| self.is_string_value(index))
            .map(|index| tokens.at(index).range.clone())
    }

    pub(crate) fn is_string_value(&self, token_index: usize) -> bool {
        let tokens = self.tokens();
        tokens
            .get(token_index)
            .is_some_and(|token| token.kind == JsonSourceTokenKind::String)
            && !is_key_token(tokens, token_index)
    }

    pub(crate) fn is_object_key(&self, token_index: usize) -> bool {
        is_key_token(self.tokens(), token_index)
    }

    pub fn token_at_offset(&self, source: &str, offset: usize) -> Option<JsonSourceToken> {
        self.tokens().get(token_index_at_offset(
            self.tokens(),
            offset.min(source.len()),
        )?)
    }

    pub fn string_value_range_at_offset(
        &self,
        source: &str,
        offset: usize,
    ) -> Option<Range<usize>> {
        let token = self
            .tokens()
            .get(self.string_value_token_at(source.len(), offset)?)?;
        Some(token.string_contents(source).0)
    }

    /// Where the string value at `offset` ends when no quote closes it yet:
    /// where completion inserts the closing quote.
    pub fn unclosed_string_end_at(&self, source: &str, offset: usize) -> Option<usize> {
        let token = self
            .tokens()
            .get(self.string_value_token_at(source.len(), offset)?)?;
        let (contents, closed) = token.string_contents(source);
        (!closed).then_some(contents.end)
    }

    /// Return the tolerant object path at an offset using a nearby parser
    /// checkpoint instead of replaying the entire token stream.
    pub fn path_at_offset(&self, source: &str, offset: usize) -> Vec<JsonPathSegment> {
        path_state_at_offset(
            source,
            self.tokens(),
            offset,
            &self.metadata().path_checkpoints,
        )
        .object_path(source, self.tokens())
    }

    /// The index of the string value token at `offset`.
    fn string_value_token_at(&self, source_len: usize, offset: usize) -> Option<usize> {
        let at = token_index_at_offset(self.tokens(), offset.min(source_len))?;
        self.is_string_value(at).then_some(at)
    }

    /// Whether `offset` is in a string that can be a value: a string token
    /// that is not a key, including a lone or unterminated quote, unless it
    /// stands where an object's key goes (a key being typed has no colon
    /// yet). Malformed surroundings, such as a missing comma, still count.
    pub fn in_value_string_at_offset(&self, source_len: usize, offset: usize) -> bool {
        let Some(at) = self.string_value_token_at(source_len, offset) else {
            return false;
        };
        let tokens = self.tokens();
        let previous = tokens
            .iter()
            .take(at)
            .rev()
            .find(|token| token.kind != JsonSourceTokenKind::Comment)
            .map(|token| token.kind);
        match previous {
            Some(JsonSourceTokenKind::OpenObject) => false,
            Some(JsonSourceTokenKind::Comma) => self.container_before(at) != Some(b'{'),
            _ => true,
        }
    }

    /// Innermost container only. Completion never needs the full path
    /// just to tell a property from an array element.
    pub fn container_at_offset(&self, source_len: usize, offset: usize) -> Option<u8> {
        let limit = offset.min(source_len);
        self.container_before(self.tokens().partition_point(|t| t.range.start < limit))
    }

    fn container_before(&self, end: usize) -> Option<u8> {
        use JsonSourceTokenKind::{CloseArray, CloseObject, OpenArray, OpenObject};
        let tokens = self.tokens().structure();
        // Match nearby complete pairs backwards. A mismatched closer may
        // have been ignored by recovery, so fall back to the forward parser.
        let mut stack = 1u64;
        for token in tokens[..end].iter().rev().take(128) {
            match token.kind {
                OpenObject | OpenArray => {
                    let array = token.kind == OpenArray;
                    if stack == 1 {
                        return Some(if array { b'[' } else { b'{' });
                    }
                    if (stack & 1 != 0) != array {
                        break;
                    }
                    stack >>= 1;
                }
                CloseObject | CloseArray => {
                    if stack >> 63 != 0 {
                        break;
                    }
                    stack = (stack << 1) | u64::from(token.kind == CloseArray);
                }
                _ => {}
            }
        }
        path_state_at_token(tokens, end, &self.metadata().path_checkpoints)
            .containers
            .last()
            .map(|c| c.kind)
    }

    /// The editor may already have checkpoints from embedded-language
    /// classification. Do not initialize a cold path index for a single lookup.
    pub fn has_path_index(&self) -> bool {
        self.metadata.get().is_some()
    }

    pub fn container_stack_at_offset(&self, source: &str, offset: usize) -> Vec<u8> {
        path_state_at_offset(
            source,
            self.tokens(),
            offset,
            &self.metadata().path_checkpoints,
        )
        .containers
        .into_iter()
        .map(|container| container.kind)
        .collect()
    }

    pub fn object_keys_at_offset(
        &self,
        source: &str,
        offset: usize,
    ) -> std::collections::HashSet<String> {
        self.sibling_keys(source, offset)
            .map(str::to_owned)
            .collect()
    }

    pub fn object_keys_at_offset_str<'a>(
        &'a self,
        source: &'a str,
        offset: usize,
    ) -> std::collections::HashSet<&'a str> {
        self.sibling_keys(source, offset).collect()
    }

    /// Keys before the cursor across all objects at its logical path.
    pub fn sibling_keys<'a>(
        &'a self,
        source: &'a str,
        offset: usize,
    ) -> impl Iterator<Item = &'a str> {
        let limit = offset.min(source.len());
        let keys = self
            .object_keys
            .get_or_init(|| self.build_object_keys(source));
        let meta = self.metadata();
        let tokens = self.tokens();
        let state = path_state_at_offset(source, tokens, limit, &meta.path_checkpoints);
        let group = state
            .containers
            .iter()
            .rev()
            .find(|c| c.kind == b'{')
            .and_then(|c| {
                keys.owners
                    .binary_search_by_key(&c.open_token, |o| o.0)
                    .ok()
            })
            .map_or(0, |i| keys.owners[i].1 as usize);
        let start = keys.groups[group] as usize;
        let end = keys
            .groups
            .get(group + 1)
            .map_or(keys.keys.len(), |&n| n as usize);
        keys.keys[start..end].iter().map_while(move |&id| {
            if id & ESCAPED != 0 {
                let (token, name) = &keys.escaped[(id ^ ESCAPED) as usize];
                return (tokens.at(*token as usize).range.start < limit).then_some(name.as_ref());
            }
            let range = tokens.at(meta.key_tokens[id as usize]).range;
            if range.start >= limit {
                return None;
            }
            source.get(range.start + 1..range.end - 1)
        })
    }

    fn build_object_keys(&self, source: &str) -> ObjectKeys {
        let tokens = self.tokens();
        let meta = self.metadata();
        let mut owners = Vec::new();
        let mut groups = vec![0u32];
        let mut escaped = Vec::new();
        let mut rows = Vec::with_capacity(meta.key_tokens.len());
        let mut edges = BTreeMap::new();
        let mut containers = Vec::new();
        let mut stack = Vec::new();
        let mut pending = NO_TOKEN;
        let mut ordinal = 0u32;
        for (i, token) in tokens.iter().enumerate() {
            advance_path_state(tokens, i, &mut containers, &mut pending);
            stack.truncate(containers.len());
            if let Some(c) = containers.get(stack.len()) {
                let parent = stack.last().copied().unwrap_or(0u32);
                let group = c.segment(source, tokens).map_or(parent, |segment| {
                    *edges.entry((parent, segment)).or_insert_with(|| {
                        groups.push(0);
                        (groups.len() - 1) as u32
                    })
                });
                stack.push(group);
                if c.kind == b'{' {
                    owners.push((c.open_token, group));
                }
            }
            if pending != i as u32 {
                continue;
            }
            let key = ordinal;
            ordinal += 1;
            if !containers.last().is_some_and(|c| c.kind == b'{') {
                continue;
            }
            let group = *stack.last().unwrap();
            let id = match source
                .get(token.range.clone())
                .and_then(crate::decode_string_literal)
            {
                None => continue,
                Some(std::borrow::Cow::Borrowed(_)) => key,
                Some(std::borrow::Cow::Owned(text)) => {
                    escaped.push((i as u32, text.into_boxed_str()));
                    ESCAPED | (escaped.len() - 1) as u32
                }
            };
            groups[group as usize] += 1;
            rows.push((group, id));
        }
        // Prefix counts become starts when filled backwards. Within a group
        // this preserves source order for the cursor cutoff.
        let mut total = 0;
        for count in &mut groups {
            total += *count;
            *count = total;
        }
        let mut keys = vec![0; rows.len()];
        for (group, key) in rows.into_iter().rev() {
            let slot = &mut groups[group as usize];
            *slot -= 1;
            keys[*slot as usize] = key;
        }
        ObjectKeys {
            owners,
            groups,
            keys,
            escaped,
        }
    }

    #[cfg(test)]
    pub(crate) fn object_keys_initialized(&self) -> bool {
        self.object_keys.get().is_some()
    }

    pub fn value_path_at_offset(
        &self,
        source: &str,
        offset: usize,
    ) -> Option<Vec<JsonPathSegment>> {
        value_path_at_tokens(
            source,
            self.tokens(),
            offset,
            &self.metadata().path_checkpoints,
        )
    }

    pub fn in_comment_at_offset(&self, source_len: usize, offset: usize) -> bool {
        let offset = offset.min(source_len);
        let Some(index) = token_index_at_offset(self.tokens(), offset) else {
            return false;
        };
        self.tokens()
            .get(index)
            .is_some_and(|token| token.kind == JsonSourceTokenKind::Comment)
    }

    pub fn property_range_at_offset(
        &self,
        source_len: usize,
        offset: usize,
    ) -> Option<Range<usize>> {
        let offset = offset.min(source_len);
        let index = token_index_at_offset(self.tokens(), offset)?;
        if !self.is_object_key(index) {
            return None;
        }
        let token = self.tokens().get(index)?;
        Some(token.range.start..offset.min(token.range.end))
    }

    pub fn property_at_offset(
        &self,
        source: &str,
        offset: usize,
    ) -> Option<(String, Range<usize>)> {
        self.property_range_at_offset(source.len(), offset)?;
        let index = token_index_at_offset(self.tokens(), offset)?;
        let token = self.tokens().get(index)?;
        let name = crate::decode_string_literal(source.get(token.range.clone())?)
            .map(std::borrow::Cow::into_owned)?;
        Some((name, token.range.clone()))
    }
}

/// Whether a token of `kind` has no delimiter of its own, so that text which
/// touches it can become part of it.
fn is_bare(kind: JsonSourceTokenKind) -> bool {
    matches!(
        kind,
        JsonSourceTokenKind::Number | JsonSourceTokenKind::Keyword | JsonSourceTokenKind::Invalid
    )
}

#[test]
fn nested_object_key_metadata_retains_linear_space() {
    let source = r#"{"a":"#.repeat(256);
    let index = JsonSourceIndex::scan(&source);
    let keys = index.object_keys_at_offset_str(&source, source.len());
    assert_eq!(keys.into_iter().collect::<Vec<_>>(), ["a"]);
    let groups = index.object_keys.get().unwrap();
    let retained = groups.owners.len() + groups.groups.len();
    assert!(
        retained <= index.tokens().len(),
        "{retained} retained path segments"
    );
}
