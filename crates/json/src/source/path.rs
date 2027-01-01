use crate::escape_pointer_segment;

use super::{JsonSourceToken, JsonSourceTokenKind};

/// A decoded JSON Pointer-style path segment for a source location.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub enum JsonPathSegment {
    Property(String),
    ArrayIndex(usize),
}

pub(crate) const NO_TOKEN: u32 = u32::MAX;

/// Container frame stored in path checkpoints. Edges reference token indices
/// instead of owned path strings, so cloning a checkpoint is cheap.
#[derive(Debug, Clone, Copy)]
pub(crate) struct CompactContainer {
    pub(crate) kind: u8,
    /// Token index of the `{` or `[` that opened this container.
    pub(crate) open_token: u32,
    /// Property key token that entered this container from its parent object.
    pub(crate) via_key_token: u32,
    /// Array index that entered this container from its parent array.
    pub(crate) via_array_index: u32,
    pub(crate) next_index: u32,
}

#[derive(Debug, Clone)]
pub(crate) struct PathCheckpoint {
    pub(crate) token_index: usize,
    pub(crate) containers: Vec<CompactContainer>,
    /// Pending object key token after a key string, before its value starts.
    pub(crate) pending_key_token: u32,
}

pub(crate) fn consume_array_value(containers: &mut [CompactContainer]) {
    if let Some(container) = containers
        .last_mut()
        .filter(|container| container.kind == b'[')
    {
        container.next_index = container.next_index.saturating_add(1);
    }
}

// The same traversal handles standalone scans and shifted editor revisions.
pub(crate) trait ReadTokens {
    fn len(&self) -> usize;
    fn at(&self, index: usize) -> JsonSourceToken;
    fn partition_point(&self, pred: impl FnMut(&JsonSourceToken) -> bool) -> usize;
}
impl ReadTokens for [JsonSourceToken] {
    fn len(&self) -> usize {
        self.len()
    }
    fn at(&self, index: usize) -> JsonSourceToken {
        self[index].clone()
    }
    fn partition_point(&self, pred: impl FnMut(&JsonSourceToken) -> bool) -> usize {
        self.partition_point(pred)
    }
}
impl ReadTokens for super::JsonTokens {
    fn len(&self) -> usize {
        self.len()
    }
    fn at(&self, index: usize) -> JsonSourceToken {
        self.at(index)
    }
    fn partition_point(&self, pred: impl FnMut(&JsonSourceToken) -> bool) -> usize {
        self.partition_point(pred)
    }
}

pub(crate) fn token_at_offset(
    tokens: &[JsonSourceToken],
    offset: usize,
) -> Option<&JsonSourceToken> {
    tokens.get(token_index_at_offset(tokens, offset)?)
}

pub(crate) fn token_index_at_offset(
    tokens: &(impl ReadTokens + ?Sized),
    offset: usize,
) -> Option<usize> {
    let index = tokens.partition_point(|token| token.range.start <= offset);
    let index = index.checked_sub(1)?;
    (offset <= tokens.at(index).range.end).then_some(index)
}

pub(crate) fn is_key_token(tokens: &(impl ReadTokens + ?Sized), index: usize) -> bool {
    index < tokens.len()
        && tokens.at(index).kind == JsonSourceTokenKind::String
        && (index + 1..tokens.len())
            .map(|i| tokens.at(i))
            .find(|token| token.kind != JsonSourceTokenKind::Comment)
            .is_some_and(|token| token.kind == JsonSourceTokenKind::Colon)
}

/// Build string-value indices, key indices and stride
/// path checkpoints in one pass over `tokens`.
pub(crate) fn build_source_metadata(
    tokens: &(impl ReadTokens + ?Sized),
) -> (Vec<usize>, Vec<usize>, Vec<PathCheckpoint>) {
    const CHECKPOINT_STRIDE: usize = 128;
    let mut checkpoints = Vec::with_capacity(tokens.len() / CHECKPOINT_STRIDE + 2);
    checkpoints.push(PathCheckpoint {
        token_index: 0,
        containers: Vec::new(),
        pending_key_token: NO_TOKEN,
    });
    let mut containers = Vec::new();
    let mut pending_key_token = NO_TOKEN;
    let mut string_value_tokens = Vec::new();
    let mut key_tokens = Vec::new();

    for index in 0..tokens.len() {
        let token = tokens.at(index);
        advance_path_state(tokens, index, &mut containers, &mut pending_key_token);
        if token.kind == JsonSourceTokenKind::String {
            if pending_key_token == index as u32 {
                key_tokens.push(index);
            } else {
                string_value_tokens.push(index);
            }
        }
        // Charge each copied frame to a token since the previous checkpoint.
        // Deep, unclosed input would otherwise retain quadratically many frames.
        if (index + 1) % CHECKPOINT_STRIDE == 0
            && index + 1 - checkpoints.last().unwrap().token_index >= containers.len()
        {
            checkpoints.push(PathCheckpoint {
                token_index: index + 1,
                containers: containers.clone(),
                pending_key_token,
            });
        }
    }
    if checkpoints
        .last()
        .is_none_or(|checkpoint| checkpoint.token_index != tokens.len())
    {
        checkpoints.push(PathCheckpoint {
            token_index: tokens.len(),
            containers,
            pending_key_token,
        });
    }
    (string_value_tokens, key_tokens, checkpoints)
}

pub(crate) fn advance_path_state(
    tokens: &(impl ReadTokens + ?Sized),
    index: usize,
    containers: &mut Vec<CompactContainer>,
    pending_key_token: &mut u32,
) {
    let token = tokens.at(index);
    match token.kind {
        JsonSourceTokenKind::Comment => {}
        JsonSourceTokenKind::String => {
            if is_key_token(tokens, index) {
                *pending_key_token = index as u32;
            } else {
                consume_array_value(containers);
                *pending_key_token = NO_TOKEN;
            }
        }
        JsonSourceTokenKind::OpenObject | JsonSourceTokenKind::OpenArray => {
            let via_key_token = *pending_key_token;
            let mut via_array_index = NO_TOKEN;
            if via_key_token == NO_TOKEN {
                if let Some(container) = containers
                    .last_mut()
                    .filter(|container| container.kind == b'[')
                {
                    via_array_index = container.next_index;
                    container.next_index = container.next_index.saturating_add(1);
                }
            }
            *pending_key_token = NO_TOKEN;
            containers.push(CompactContainer {
                kind: if token.kind == JsonSourceTokenKind::OpenObject {
                    b'{'
                } else {
                    b'['
                },
                open_token: index as u32,
                via_key_token,
                via_array_index,
                next_index: 0,
            });
        }
        JsonSourceTokenKind::CloseObject
            if containers
                .last()
                .is_some_and(|container| container.kind == b'{') =>
        {
            containers.pop();
            *pending_key_token = NO_TOKEN;
        }
        JsonSourceTokenKind::CloseArray
            if containers
                .last()
                .is_some_and(|container| container.kind == b'[') =>
        {
            containers.pop();
            *pending_key_token = NO_TOKEN;
        }
        JsonSourceTokenKind::Number
        | JsonSourceTokenKind::Keyword
        | JsonSourceTokenKind::Invalid => {
            consume_array_value(containers);
            *pending_key_token = NO_TOKEN;
        }
        JsonSourceTokenKind::Comma | JsonSourceTokenKind::Colon => {}
        _ => {}
    }
}

fn decode_key(source: &str, tokens: &(impl ReadTokens + ?Sized), key_token: u32) -> Option<String> {
    let token = tokens.at(key_token as usize);
    source
        .get(token.range.clone())
        .and_then(|raw| crate::decode_string_literal(raw).map(std::borrow::Cow::into_owned))
}

impl CompactContainer {
    pub(crate) fn segment(
        &self,
        source: &str,
        tokens: &(impl ReadTokens + ?Sized),
    ) -> Option<JsonPathSegment> {
        if self.via_key_token != NO_TOKEN {
            decode_key(source, tokens, self.via_key_token).map(JsonPathSegment::Property)
        } else {
            (self.via_array_index != NO_TOKEN)
                .then_some(JsonPathSegment::ArrayIndex(self.via_array_index as usize))
        }
    }
}

fn path_from_containers(
    source: &str,
    tokens: &(impl ReadTokens + ?Sized),
    containers: &[CompactContainer],
) -> Vec<JsonPathSegment> {
    let mut path = Vec::with_capacity(containers.len());
    path.extend(
        containers
            .iter()
            .filter_map(|container| container.segment(source, tokens)),
    );
    path
}

/// Replay only the tokens after the closest indexed checkpoint. Every source
/// path query uses the same tolerant transitions, including incomplete input.
pub(crate) fn path_state_at_token(
    tokens: &(impl ReadTokens + ?Sized),
    end: usize,
    checkpoints: &[PathCheckpoint],
) -> PathCheckpoint {
    let checkpoint_index = checkpoints
        .partition_point(|checkpoint| checkpoint.token_index <= end)
        .saturating_sub(1);
    let mut state = checkpoints
        .get(checkpoint_index)
        .cloned()
        .unwrap_or(PathCheckpoint {
            token_index: 0,
            containers: Vec::new(),
            pending_key_token: NO_TOKEN,
        });
    for index in state.token_index..end {
        advance_path_state(
            tokens,
            index,
            &mut state.containers,
            &mut state.pending_key_token,
        );
    }
    state.token_index = end;
    state
}

pub(crate) fn path_state_at_offset(
    source: &str,
    tokens: &(impl ReadTokens + ?Sized),
    offset: usize,
    checkpoints: &[PathCheckpoint],
) -> PathCheckpoint {
    let limit = offset.min(source.len());
    let end = tokens.partition_point(|token| token.range.start < limit);
    path_state_at_token(tokens, end, checkpoints)
}

impl PathCheckpoint {
    pub(crate) fn object_path(
        &self,
        source: &str,
        tokens: &(impl ReadTokens + ?Sized),
    ) -> Vec<JsonPathSegment> {
        let Some((index, _)) = self
            .containers
            .iter()
            .enumerate()
            .rev()
            .find(|(_, container)| container.kind == b'{')
        else {
            return Vec::new();
        };
        path_from_containers(source, tokens, &self.containers[..=index])
    }

    fn next_value_path(
        &self,
        source: &str,
        tokens: &(impl ReadTokens + ?Sized),
    ) -> Option<Vec<JsonPathSegment>> {
        let Some(container) = self.containers.last() else {
            return Some(Vec::new());
        };
        let mut path = path_from_containers(source, tokens, &self.containers);
        if self.pending_key_token != NO_TOKEN {
            path.push(JsonPathSegment::Property(decode_key(
                source,
                tokens,
                self.pending_key_token,
            )?));
        } else if container.kind == b'[' {
            path.push(JsonPathSegment::ArrayIndex(container.next_index as usize));
        } else {
            return None;
        }
        Some(path)
    }
}

pub(crate) fn path_at_tokens(
    source: &str,
    tokens: &(impl ReadTokens + ?Sized),
    offset: usize,
) -> Vec<JsonPathSegment> {
    path_state_at_offset(source, tokens, offset, &[]).object_path(source, tokens)
}

pub(crate) fn value_path_at_tokens(
    source: &str,
    tokens: &(impl ReadTokens + ?Sized),
    offset: usize,
    checkpoints: &[PathCheckpoint],
) -> Option<Vec<JsonPathSegment>> {
    let offset = offset.min(source.len());
    // Prefer a scalar ending at the caret to the separator beginning there.
    // This keeps explicit completion immediately after a scalar on that value.
    let index = tokens.partition_point(|token| token.range.start <= offset);
    let candidate = index.checked_sub(1).and_then(|index| {
        let token = tokens.at(index);
        if offset <= token.range.end
            && matches!(
                token.kind,
                JsonSourceTokenKind::String
                    | JsonSourceTokenKind::Number
                    | JsonSourceTokenKind::Keyword
                    | JsonSourceTokenKind::Invalid
            )
        {
            Some(index)
        } else {
            index.checked_sub(1).filter(|&previous| {
                tokens.at(previous).range.end == offset
                    && matches!(
                        tokens.at(previous).kind,
                        JsonSourceTokenKind::String
                            | JsonSourceTokenKind::Number
                            | JsonSourceTokenKind::Keyword
                            | JsonSourceTokenKind::Invalid
                    )
            })
        }
    });
    if let Some(index) = candidate {
        if is_key_token(tokens, index) {
            return None;
        }
        return path_state_at_token(tokens, index, checkpoints).next_value_path(source, tokens);
    }
    let state = path_state_at_offset(source, tokens, offset, checkpoints);
    // Whitespace and closing delimiters inside arrays are insertion points.
    state
        .containers
        .last()
        .filter(|container| container.kind == b'[')?;
    state.next_value_path(source, tokens)
}

#[cfg(test)]
pub(super) fn object_keys_at_tokens(
    source: &str,
    tokens: &(impl ReadTokens + ?Sized),
    offset: usize,
) -> std::collections::HashSet<String> {
    let end = tokens.partition_point(|token| token.range.start < offset.min(source.len()));
    let state = path_state_at_token(tokens, end, &[]);
    let Some(owner) = state
        .containers
        .iter()
        .rposition(|container| container.kind == b'{')
    else {
        return std::collections::HashSet::new();
    };
    let target = path_from_containers(source, tokens, &state.containers[..=owner]);
    // Every object at the target's logical path contributes, so duplicate
    // properties merge like indexed lookups. Each object's path is built once.
    let mut containers = Vec::new();
    let mut pending_key_token = NO_TOKEN;
    let mut matching = Vec::new();
    let mut keys = std::collections::HashSet::new();
    for index in 0..end {
        advance_path_state(tokens, index, &mut containers, &mut pending_key_token);
        matching.truncate(containers.len());
        if matching.len() < containers.len() {
            matching.push(None);
        }
        if pending_key_token == index as u32 && containers.last().is_some_and(|c| c.kind == b'{') {
            let matches = matching
                .last_mut()
                .unwrap()
                .get_or_insert_with(|| path_from_containers(source, tokens, &containers) == target);
            if *matches {
                if let Some(key) = decode_key(source, tokens, index as u32) {
                    keys.insert(key);
                }
            }
        }
    }
    keys
}

/// Return the JSON pointer of the string value token containing `offset`.
/// Property names and non-string tokens intentionally return `None`.
#[cfg(test)]
pub(crate) fn json_pointer_at(source: &str, offset: usize) -> Option<String> {
    json_pointer_at_with_tokens(
        source,
        &super::scan_tokens_before(source, offset.saturating_add(1)),
        offset,
    )
}

/// Return the JSON pointer of a string value using a precomputed token stream.
pub fn json_pointer_at_with_tokens(
    source: &str,
    tokens: &[JsonSourceToken],
    offset: usize,
) -> Option<String> {
    let token = token_at_offset(tokens, offset)?;
    (token.kind == JsonSourceTokenKind::String && token.range.contains(&offset)).then_some(())?;
    let path = value_path_at_tokens(source, tokens, offset, &[])?;
    let mut pointer = String::new();
    for segment in path {
        pointer.push('/');
        match segment {
            JsonPathSegment::Property(key) => pointer.push_str(&escape_pointer_segment(&key)),
            JsonPathSegment::ArrayIndex(index) => pointer.push_str(&index.to_string()),
        }
    }
    Some(pointer)
}
