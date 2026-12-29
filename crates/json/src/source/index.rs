use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, OnceLock};

use super::path::*;
use super::*;

struct ObjectKeys {
    /// Opening object token to logical path group. Duplicate property paths
    /// share a group, including those reached through arrays.
    owners: HashMap<u32, usize>,
    /// Each key with its token, whose place only changes with an edit that
    /// adds or removes tokens.
    groups: Vec<Vec<(u32, String)>>,
}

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
    tokens: Arc<OnceLock<Vec<JsonSourceToken>>>,
    source: Option<Arc<str>>,
}

impl TokenStream {
    fn get(&self) -> &[JsonSourceToken] {
        self.tokens
            .get_or_init(|| scan_tokens(self.source.as_deref().unwrap_or_default()))
    }
}

struct SourceMetadata {
    string_value_tokens: Vec<usize>,
    key_tokens: Vec<usize>,
    /// Open-token owner for each entry in `key_tokens` (parallel array).
    key_owners: Vec<u32>,
    path_checkpoints: Vec<PathCheckpoint>,
}

impl std::fmt::Debug for JsonSourceIndex {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("JsonSourceIndex")
            .field("token_count", &self.tokens.tokens.get().map(Vec::len))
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
    pub fn lazy(source: Arc<str>) -> Self {
        Self {
            tokens: TokenStream {
                tokens: Arc::default(),
                source: Some(source),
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
                tokens: Arc::new(OnceLock::from(tokens)),
                source: None,
            },
            metadata: Arc::default(),
            object_keys: Arc::default(),
        }
    }

    fn metadata(&self) -> &SourceMetadata {
        self.metadata.get_or_init(|| {
            let tokens = self.tokens();
            let (string_value_tokens, key_tokens, key_owners, path_checkpoints) =
                build_source_metadata(tokens);
            debug_assert_eq!(key_tokens.len(), key_owners.len());
            SourceMetadata {
                string_value_tokens,
                key_tokens,
                key_owners,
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

    pub fn tokens(&self) -> &[JsonSourceToken] {
        self.tokens.get()
    }

    /// Splicing must not force a token scan on a document no editor read.
    pub(crate) fn ready_tokens(&self) -> Option<&[JsonSourceToken]> {
        self.tokens.tokens.get().map(Vec::as_slice)
    }

    /// The parser proved that only the contents of a string value changed.
    /// Key ids, path checkpoints and token kinds are still valid. A change
    /// in width supplies shifted ranges, otherwise the spans are shared.
    pub(crate) fn after_string_edit(&self, shifted: Option<Vec<JsonSourceToken>>) -> Self {
        debug_assert!(self.ready_tokens().is_some());
        Self {
            tokens: TokenStream {
                tokens: shifted.map_or_else(
                    || self.tokens.tokens.clone(),
                    |v| Arc::new(OnceLock::from(v)),
                ),
                source: None,
            },
            metadata: self.metadata.clone(),
            object_keys: self.object_keys.clone(),
        }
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
        let run = self.tokens()[..=token_index]
            .windows(2)
            .rev()
            .take_while(|pair| pair[0].range.end == pair[1].range.start)
            .take_while(|pair| pair.iter().all(|token| is_bare(token.kind)))
            .count();
        let first = token_index - run;
        let start = self.tokens()[first].range.start;
        let rescanned = scan_tokens_before(new_source.get(start..)?, new_token_end - start);
        let (edited, before) = rescanned.split_last()?;
        let stays = |now: &JsonSourceToken, old: &JsonSourceToken, end: usize| {
            now.kind == old.kind && now.range == (old.range.start - start..end - start)
        };
        if !stays(edited, token, new_token_end)
            || before.len() != run
            || !before
                .iter()
                .zip(&self.tokens()[first..])
                .all(|(now, old)| stays(now, old, old.range.end))
        {
            return None;
        }

        // What follows moves by `delta`, which wraps for a shorter text.
        let delta = inserted_len.wrapping_sub(removed_len);
        let mut tokens = self.tokens().to_vec();
        tokens[token_index].range.end = new_token_end;
        for token in &mut tokens[token_index + 1..] {
            token.range.start = token.range.start.wrapping_add(delta);
            token.range.end = token.range.end.wrapping_add(delta);
        }
        Some(Self {
            tokens: TokenStream {
                tokens: Arc::new(OnceLock::from(tokens)),
                source: None,
            },
            metadata: Arc::clone(&self.metadata),
            object_keys: Arc::clone(&self.object_keys),
        })
    }

    pub fn string_value_tokens(&self) -> &[usize] {
        &self.metadata().string_value_tokens
    }

    /// The string values that touch `range`, in order.
    pub fn string_values_in(&self, range: Range<usize>) -> impl Iterator<Item = Range<usize>> + '_ {
        let tokens = self.tokens();
        let first = tokens.partition_point(|token| token.range.end <= range.start);
        (first..tokens.len())
            .take_while(move |&index| tokens[index].range.start < range.end)
            .filter(|&index| self.is_string_value(index))
            .map(|index| tokens[index].range.clone())
    }

    pub fn is_string_value(&self, token_index: usize) -> bool {
        let tokens = self.tokens();
        tokens
            .get(token_index)
            .is_some_and(|token| token.kind == JsonSourceTokenKind::String)
            && !is_key_token(tokens, token_index)
    }

    pub fn is_object_key(&self, token_index: usize) -> bool {
        is_key_token(self.tokens(), token_index)
    }

    pub fn token_at_offset(&self, source: &str, offset: usize) -> Option<&JsonSourceToken> {
        token_at_offset(self.tokens(), offset.min(source.len()))
    }

    pub fn string_value_range_at_offset(
        &self,
        source: &str,
        offset: usize,
    ) -> Option<Range<usize>> {
        let token = self
            .tokens()
            .get(self.string_value_token_at(source, offset)?)?;
        Some(token.string_contents(source).0)
    }

    /// Where the string value at `offset` ends when no quote closes it yet:
    /// where completion inserts the closing quote.
    pub fn unclosed_string_end_at(&self, source: &str, offset: usize) -> Option<usize> {
        let token = self
            .tokens()
            .get(self.string_value_token_at(source, offset)?)?;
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
    fn string_value_token_at(&self, source: &str, offset: usize) -> Option<usize> {
        let at = token_index_at_offset(self.tokens(), offset.min(source.len()))?;
        self.is_string_value(at).then_some(at)
    }

    /// Whether `offset` is in a string that can be a value: a string token
    /// that is not a key, including a lone or unterminated quote, unless it
    /// stands where an object's key goes (a key being typed has no colon
    /// yet). Malformed surroundings, such as a missing comma, still count.
    pub fn in_value_string_at_offset(&self, source: &str, offset: usize) -> bool {
        let Some(at) = self.string_value_token_at(source, offset) else {
            return false;
        };
        let tokens = self.tokens();
        let previous = tokens[..at]
            .iter()
            .rev()
            .find(|token| token.kind != JsonSourceTokenKind::Comment)
            .map(|token| token.kind);
        match previous {
            Some(JsonSourceTokenKind::OpenObject) => false,
            Some(JsonSourceTokenKind::Comma) => path_state_at_offset(
                source,
                tokens,
                tokens[at].range.start,
                &self.metadata().path_checkpoints,
            )
            .containers
            .last()
            .is_none_or(|container| container.kind != b'{'),
            _ => true,
        }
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
        self.object_key_entries(source, offset)
            .map(|(_, key)| key.clone())
            .collect()
    }

    /// Sibling object keys at `offset` as borrowed `&str` slices into the
    /// cached key metadata (no per-call `String` clones).
    pub fn object_keys_at_offset_str<'a>(
        &'a self,
        source: &str,
        offset: usize,
    ) -> std::collections::HashSet<&'a str> {
        self.object_key_entries(source, offset)
            .map(|(_, key)| key.as_str())
            .collect()
    }

    /// Keys written before `offset` in every object at the logical path of
    /// the object containing `offset`, so duplicate properties merge.
    fn object_key_entries<'a>(
        &'a self,
        source: &str,
        offset: usize,
    ) -> impl Iterator<Item = &'a (u32, String)> {
        let limit = offset.min(source.len());
        let keys = self
            .object_keys
            .get_or_init(|| self.build_object_keys(source));
        let state = path_state_at_offset(
            source,
            self.tokens(),
            limit,
            &self.metadata().path_checkpoints,
        );
        let group = state
            .containers
            .iter()
            .rev()
            .find(|container| container.kind == b'{')
            .and_then(|container| keys.owners.get(&container.open_token))
            .copied()
            .unwrap_or(0);
        keys.groups[group]
            .iter()
            .take_while(move |(token, _)| self.tokens()[*token as usize].range.start < limit)
    }

    /// Intern one edge per logical path while traversing the tokens. Only
    /// group numbers, not paths or the interning table, survive this pass.
    fn build_object_keys(&self, source: &str) -> ObjectKeys {
        let tokens = self.tokens();
        let metadata = self.metadata();
        let mut keys = ObjectKeys {
            owners: HashMap::new(),
            groups: vec![Vec::new()],
        };
        let mut edges = BTreeMap::new();
        let mut containers = Vec::new();
        let mut pending = NO_TOKEN;
        for (index, token) in tokens.iter().enumerate() {
            advance_path_state(tokens, index, &mut containers, &mut pending, None);
            if !matches!(
                token.kind,
                JsonSourceTokenKind::OpenObject | JsonSourceTokenKind::OpenArray
            ) {
                continue;
            }
            let (current, parents) = containers.split_last().expect("opened a container");
            let parent = parents.last().map_or(0, |p| keys.owners[&p.open_token]);
            let group = current.segment(source, tokens).map_or(parent, |segment| {
                *edges.entry((parent, segment)).or_insert_with(|| {
                    keys.groups.push(Vec::new());
                    keys.groups.len() - 1
                })
            });
            keys.owners.insert(current.open_token, group);
        }
        for (&index, &owner) in metadata.key_tokens.iter().zip(&metadata.key_owners) {
            let Some(&group) = keys.owners.get(&owner) else {
                continue;
            };
            let token = &tokens[index];
            if let Some(key) = source
                .get(token.range.clone())
                .and_then(crate::decode_string_literal)
            {
                keys.groups[group].push((index as u32, key.into_owned()));
            }
        }
        keys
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

    pub fn in_comment_at_offset(&self, source: &str, offset: usize) -> bool {
        let offset = offset.min(source.len());
        let Some(index) = token_index_at_offset(self.tokens(), offset) else {
            return false;
        };
        self.tokens()
            .get(index)
            .is_some_and(|token| token.kind == JsonSourceTokenKind::Comment)
    }

    pub fn property_range_at_offset(&self, source: &str, offset: usize) -> Option<Range<usize>> {
        let offset = offset.min(source.len());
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
        self.property_range_at_offset(source, offset)?;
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
