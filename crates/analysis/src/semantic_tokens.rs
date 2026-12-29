//! Native semantic-token data and embedded-language merging.
//! The LSP adapter owns result ids, deltas and wire serialization.

use crate::queries::SalpDatabase;
use lsp_types::{Position, Range, SemanticToken};
use salp_bedrock_catalog::BedrockCatalog;
use salp_mcfunction::McfunctionLanguageService;
use salp_molang::MolangLanguageService;
use std::borrow::Borrow;

use salp_json::{JsonSourceToken, JsonSourceTokenKind};
use salp_mcfunction::{McfunctionSource, ParsedEmbeddedMcfunction};

#[cfg(test)]
use crate::documents::AbsoluteSemanticToken;
use crate::documents::{
    scan_embedded_json, scan_embedded_json_intersecting, Document, DocumentSnapshot, Language,
};
use crate::LineIndex;

/// The one semantic-token computation for a document version. Molang and
/// `.lang` tokens come from salsa; JSON and mcfunction merge embedded
/// languages over the completed document snapshot.
pub(crate) fn document_tokens(
    db: Option<impl Borrow<SalpDatabase>>,
    services: &crate::analysis::Services,
    bedrock: &Option<BedrockCatalog>,
    document: &Document,
    range: Option<Range>,
) -> Box<[u32]> {
    let file = document.input.map(|input| input.file);
    match document.language {
        Language::Json | Language::Extension | Language::Mcfunction => {
            let snapshot =
                document.ensure_analysis_with_db(bedrock, db.as_ref().map(Borrow::borrow), file);
            // The token walk reads the immutable snapshot. Release the worker's
            // database view before that walk can make a later edit wait.
            drop(db);
            semantic_tokens_for_document_uncached(
                &document.text,
                snapshot,
                &services.molang,
                &services.mcfunction,
                range,
            )
            .into_boxed_slice()
        }
        // A script's tokens are TypeScript's; Salp adds its command strings'.
        Language::Script => {
            let snapshot = document.effective_snapshot();
            if snapshot.embedded_mcfunction().is_empty() {
                return Box::default();
            }
            semantic_tokens_for_document_uncached(
                &document.text,
                snapshot,
                &services.molang,
                &services.mcfunction,
                range,
            )
            .into_boxed_slice()
        }
        Language::Molang | Language::Lang | Language::Other => {
            let Some((file, db)) = file.zip(db) else {
                return Box::default();
            };
            // URI aliases share one project input, but can have different buffers.
            let data = if document.matches_content(file.revision(db.borrow())) {
                let tokens = crate::queries::semantic_token_data(
                    db.borrow(),
                    file,
                    services.requires,
                    Some(services.catalog),
                )
                .data
                .clone();
                drop(db);
                tokens
            } else {
                drop(db);
                let snapshot = document.ensure_analysis_with_db(bedrock, None, None);
                if let Some(lang) = snapshot.lang() {
                    crate::queries::lang_tokens(&document.text, lang).into_boxed_slice()
                } else if let Some(parsed) = snapshot.molang() {
                    let tokens = services
                        .molang
                        .semantic_tokens_parsed(&document.text, parsed);
                    flatten_tokens(&tokens.data).into_boxed_slice()
                } else {
                    return Box::default();
                }
            };
            match range {
                Some(range) => filter_semantic_tokens(&data, &range).into_boxed_slice(),
                None => data,
            }
        }
    }
}

pub(crate) fn line_range_to_byte_range_with_index(
    source: &str,
    range: &Range,
    line_index: &LineIndex,
) -> std::ops::Range<usize> {
    line_index.offset(source.len(), range.start)..line_index.offset(source.len(), range.end)
}

pub(crate) fn byte_spans_intersect(
    left: &std::ops::Range<usize>,
    right: &std::ops::Range<usize>,
) -> bool {
    left.start < right.end && right.start < left.end
}

/// Absolute semantic tokens as packed parallel `u32` columns (SoA).
/// Merge and filter stay in these columns instead of decoding to
/// `Vec<AbsoluteSemanticToken>` and encoding again.
#[derive(Clone, Default)]
struct PackedAbsoluteTokens {
    line: Vec<u32>,
    start: Vec<u32>,
    length: Vec<u32>,
    token_type: Vec<u32>,
    modifiers: Vec<u32>,
}

impl PackedAbsoluteTokens {
    fn with_capacity(capacity: usize) -> Self {
        Self {
            line: Vec::with_capacity(capacity),
            start: Vec::with_capacity(capacity),
            length: Vec::with_capacity(capacity),
            token_type: Vec::with_capacity(capacity),
            modifiers: Vec::with_capacity(capacity),
        }
    }

    fn len(&self) -> usize {
        self.line.len()
    }

    fn push(&mut self, line: u32, start: u32, length: u32, token_type: u32, modifiers: u32) {
        self.line.push(line);
        self.start.push(start);
        self.length.push(length);
        self.token_type.push(token_type);
        self.modifiers.push(modifiers);
    }

    fn push_clipped(
        &mut self,
        start: Position,
        end: Position,
        kind: u32,
        modifiers: u32,
        range: Option<&Range>,
    ) {
        if start.line != end.line {
            return;
        }
        let mut column = start.character;
        let mut length = end.character.saturating_sub(column);
        if let Some(requested) = range {
            if !token_intersects_range(start.line, column, length, requested) {
                return;
            }
            clip_token_columns_to_range(start.line, &mut column, &mut length, requested);
        }
        if length > 0 {
            self.push(start.line, column, length, kind, modifiers);
        }
    }

    #[cfg(test)]
    fn from_absolute(tokens: &[AbsoluteSemanticToken]) -> Self {
        let mut packed = Self::with_capacity(tokens.len());
        for token in tokens {
            packed.push(
                token.line,
                token.start,
                token.length,
                token.token_type,
                token.modifiers,
            );
        }
        packed
    }

    fn decode(data: &[u32]) -> Self {
        let mut previous_line = 0;
        let mut previous_start = 0;
        let mut packed = Self::with_capacity(data.len() / 5);
        for &[delta_line, delta_start, length, token_type, modifiers] in data.as_chunks::<5>().0 {
            let line = previous_line + delta_line;
            let start = if delta_line == 0 {
                previous_start + delta_start
            } else {
                delta_start
            };
            packed.push(line, start, length, token_type, modifiers);
            previous_line = line;
            previous_start = start;
        }
        packed
    }

    fn encode(&self) -> Vec<u32> {
        let mut previous_line = 0;
        let mut previous_start = 0;
        let mut data = Vec::with_capacity(self.len() * 5);
        for index in 0..self.len() {
            let line = self.line[index];
            let start = self.start[index];
            let delta_line = line - previous_line;
            let delta_start = if delta_line == 0 {
                start - previous_start
            } else {
                start
            };
            data.extend([
                delta_line,
                delta_start,
                self.length[index],
                self.token_type[index],
                self.modifiers[index],
            ]);
            previous_line = line;
            previous_start = start;
        }
        data
    }

    fn sort_key(&self, index: usize) -> (u32, u32, u32, u32) {
        (
            self.line[index],
            self.start[index],
            self.length[index],
            self.token_type[index],
        )
    }

    fn sort_by_position(&mut self) {
        let len = self.len();
        if len <= 1 {
            return;
        }
        let mut order: Vec<usize> = (0..len).collect();
        order.sort_unstable_by_key(|&index| (self.sort_key(index), index));
        let mut scratch = vec![0u32; len];
        for column in [
            &mut self.line,
            &mut self.start,
            &mut self.length,
            &mut self.token_type,
            &mut self.modifiers,
        ] {
            for (slot, &index) in scratch.iter_mut().zip(order.iter()) {
                *slot = column[index];
            }
            column.copy_from_slice(&scratch);
        }
    }

    /// Compact columns in place, keeping indices where `keep` is true.
    fn retain_indices(&mut self, keep: &[bool]) {
        debug_assert_eq!(keep.len(), self.len());
        let mut write = 0;
        for (read, &kept) in keep.iter().enumerate() {
            if !kept {
                continue;
            }
            if write != read {
                self.line[write] = self.line[read];
                self.start[write] = self.start[read];
                self.length[write] = self.length[read];
                self.token_type[write] = self.token_type[read];
                self.modifiers[write] = self.modifiers[read];
            }
            write += 1;
        }
        self.line.truncate(write);
        self.start.truncate(write);
        self.length.truncate(write);
        self.token_type.truncate(write);
        self.modifiers.truncate(write);
    }

    #[cfg(test)]
    fn to_absolute(&self) -> Vec<AbsoluteSemanticToken> {
        (0..self.len())
            .map(|index| AbsoluteSemanticToken {
                line: self.line[index],
                start: self.start[index],
                length: self.length[index],
                token_type: self.token_type[index],
                modifiers: self.modifiers[index],
            })
            .collect()
    }
}

fn token_intersects_range(line: u32, start: u32, length: u32, range: &Range) -> bool {
    let token_end_char = start.saturating_add(length);
    if line < range.start.line {
        return false;
    }
    if line > range.end.line {
        return false;
    }
    if line == range.start.line && token_end_char <= range.start.character {
        return false;
    }
    if line == range.end.line && start >= range.end.character {
        return false;
    }
    true
}

fn clip_token_columns_to_range(line: u32, start: &mut u32, length: &mut u32, range: &Range) {
    if line == range.start.line && *start < range.start.character {
        let clip = range.start.character - *start;
        *start += clip;
        *length = length.saturating_sub(clip);
    }
    if line == range.end.line {
        let token_end = start.saturating_add(*length);
        if token_end > range.end.character {
            *length = range.end.character.saturating_sub(*start);
        }
    }
}

pub(crate) fn filter_semantic_tokens(data: &[u32], range: &Range) -> Vec<u32> {
    // Delta-encoded input is already document-ordered; clipping preserves order.
    let mut tokens = PackedAbsoluteTokens::decode(data);
    let mut keep = vec![false; tokens.len()];
    for (index, kept) in keep.iter_mut().enumerate() {
        let line = tokens.line[index];
        if !token_intersects_range(line, tokens.start[index], tokens.length[index], range) {
            continue;
        }
        clip_token_columns_to_range(
            line,
            &mut tokens.start[index],
            &mut tokens.length[index],
            range,
        );
        *kept = tokens.length[index] > 0;
    }
    tokens.retain_indices(&keep);
    tokens.encode()
}

#[cfg(test)]
fn decode_semantic_tokens(data: &[u32]) -> Vec<AbsoluteSemanticToken> {
    PackedAbsoluteTokens::decode(data).to_absolute()
}

fn flatten_tokens(tokens: &[SemanticToken]) -> Vec<u32> {
    tokens
        .iter()
        .flat_map(|token| {
            [
                token.delta_line,
                token.delta_start,
                token.length,
                token.token_type,
                token.token_modifiers_bitset,
            ]
        })
        .collect()
}

pub(crate) fn projected_tokens(snapshot: &DocumentSnapshot, range: Option<Range>) -> Vec<u32> {
    let data = crate::features::projected::semantic_tokens(snapshot);
    match range {
        Some(range) => filter_semantic_tokens(&data, &range),
        None => data,
    }
}

pub(crate) fn semantic_tokens_for_document_uncached(
    source: &str,
    snapshot: &DocumentSnapshot,
    molang: &MolangLanguageService,
    mcfunction: &McfunctionLanguageService,
    range: Option<Range>,
) -> Vec<u32> {
    if snapshot.extension_language().is_some() {
        return projected_tokens(snapshot, range);
    }
    if snapshot.language() == Language::Molang {
        let tokens = snapshot
            .molang()
            .map_or_else(lsp_types::SemanticTokens::default, |parsed| {
                molang.semantic_tokens_parsed_for_range(source, parsed, range)
            });
        return flatten_tokens(&tokens.data);
    }
    if snapshot.language() == Language::Mcfunction {
        let line_range = range.map(|r| (r.start.line, r.end.line));
        let Some(index) = snapshot.mcfunction_index() else {
            // Lightweight snapshots only have embedded highlighting.
            return merge_embedded_json_semantic_tokens(
                Vec::new(),
                source,
                snapshot,
                std::slice::from_ref(snapshot.standalone_command()),
                mcfunction,
                range,
            );
        };
        // Standalone commands have identity byte mapping and arguments never
        // cross a physical line. Project the JSON lexer directly into host
        // columns without a second binding pass or per-argument snapshots.
        let mut host = snapshot.line_index.cursor();
        let mut inner = snapshot.line_index.cursor();
        let mut mapped = PackedAbsoluteTokens::with_capacity(0);
        let tokens = mcfunction.semantic_tokens_with_json_ranges(
            index,
            line_range,
            |offset| host.position(source, offset),
            |argument| {
                let Some(text) = source.get(argument.clone()) else {
                    return;
                };
                let directives = salp_json::TransformerComment::discover(text)
                    .map(|comment| comment.tokens(text))
                    .unwrap_or_default();
                let _ = salp_json::for_each_token(text, |token| {
                    json_highlights(text, &token, &directives, |span, kind| {
                        if span.is_empty() {
                            return;
                        }
                        let start = inner.position(source, argument.start + span.start);
                        let end = inner.position(source, argument.start + span.end);
                        mapped.push_clipped(start, end, kind, 0, range.as_ref());
                    });
                    std::ops::ControlFlow::Continue(())
                });
            },
        );
        let combined = merge_absolute_tokens(flatten_tokens(&tokens.data), mapped);
        // Host highlighting is line-windowed; clip characters so range results
        // match `filter_semantic_tokens` on the full-document encoding.
        return match range {
            Some(range) => filter_semantic_tokens(&combined, &range),
            None => combined,
        };
    }
    if snapshot.language() == Language::Script {
        // Only the command strings: TypeScript highlights the rest.
        let tokens = mcfunction.document_semantic_tokens(
            McfunctionSource::JsoncParsed {
                source,
                lines: &snapshot.line_index,
                entries: snapshot.embedded_mcfunction(),
            },
            range,
        );
        return merge_embedded_json_semantic_tokens(
            flatten_tokens(&tokens.data),
            source,
            snapshot,
            snapshot.embedded_mcfunction(),
            mcfunction,
            range,
        );
    }
    let mut combined = snapshot.json_tokens().map_or_else(
        || json_semantic_tokens(source, range, &snapshot.line_index),
        |tokens| {
            json_semantic_tokens_from_tokens_for_range(source, tokens, range, &snapshot.line_index)
        },
    );
    if !snapshot.embedded_molang().is_empty() {
        let embedded = molang.document_semantic_tokens_for_entries(
            source,
            &snapshot.line_index,
            snapshot.embedded_molang(),
            range,
        );
        combined = merge_semantic_tokens(combined, embedded);
    }
    if !snapshot.embedded_mcfunction().is_empty() {
        let embedded = mcfunction.document_semantic_tokens(
            McfunctionSource::JsoncParsed {
                source,
                lines: &snapshot.line_index,
                entries: snapshot.embedded_mcfunction(),
            },
            range,
        );
        combined = merge_semantic_tokens(combined, embedded);
    }
    combined = merge_embedded_json_semantic_tokens(
        combined,
        source,
        snapshot,
        snapshot.embedded_mcfunction(),
        mcfunction,
        range,
    );
    combined
}

pub(crate) fn merge_embedded_json_semantic_tokens(
    combined: Vec<u32>,
    source: &str,
    snapshot: &DocumentSnapshot,
    entries: &[ParsedEmbeddedMcfunction],
    mcfunction: &McfunctionLanguageService,
    range: Option<Range>,
) -> Vec<u32> {
    let host_byte_range = range.as_ref().map(|requested| {
        line_range_to_byte_range_with_index(source, requested, &snapshot.line_index)
    });
    let embedded_docs = match host_byte_range.as_ref() {
        Some(byte_range) => scan_embedded_json_intersecting(entries, mcfunction, byte_range),
        None => scan_embedded_json(entries, mcfunction),
    };
    // Every embed's tokens go into one overlay merged once: merging per embed
    // rewrote the whole document's tokens for each JSON argument.
    let mut mapped = PackedAbsoluteTokens::with_capacity(0);
    for embedded in embedded_docs {
        if let Some(byte_range) = host_byte_range.as_ref() {
            let embed_host = embedded.map_byte_range(0..embedded.source.len());
            if !byte_spans_intersect(&embed_host, byte_range) {
                continue;
            }
        }
        let inner = embedded.snapshot();
        let inner_tokens = json_semantic_tokens_from_tokens_for_range(
            &inner.source,
            inner.json_tokens().expect("embedded JSON index"),
            None,
            &inner.line_index,
        );
        let inner_tokens = PackedAbsoluteTokens::decode(&inner_tokens);
        for index in 0..inner_tokens.len() {
            // Map through byte offsets: the embed's span map goes straight to
            // host bytes, and the host's own line index gives positions, so no
            // line index is rebuilt per token.
            let line = inner_tokens.line[index];
            let start = inner_tokens.start[index];
            let inner_len = inner.source.len();
            let local = inner
                .line_index
                .offset(inner_len, Position::new(line, start))
                ..inner.line_index.offset(
                    inner_len,
                    Position::new(line, start + inner_tokens.length[index]),
                );
            let host = embedded.map_byte_range(local);
            let start = snapshot.line_index.position(source, host.start);
            let end = snapshot.line_index.position(source, host.end);
            mapped.push_clipped(
                start,
                end,
                inner_tokens.token_type[index],
                inner_tokens.modifiers[index],
                range.as_ref(),
            );
        }
    }
    merge_absolute_tokens(combined, mapped)
}

pub(crate) fn json_semantic_tokens(
    source: &str,
    range: Option<Range>,
    lines: &LineIndex,
) -> Vec<u32> {
    json_semantic_tokens_from_tokens_for_range(
        source,
        salp_json::JsonSourceIndex::scan(source).tokens(),
        range,
        lines,
    )
}

pub(crate) fn json_semantic_tokens_from_tokens_for_range(
    source: &str,
    tokens: &salp_json::JsonTokens,
    range: Option<Range>,
    lines: &LineIndex,
) -> Vec<u32> {
    let byte_range = range
        .as_ref()
        .map(|r| line_range_to_byte_range_with_index(source, r, lines));
    let mut bounds = 0..tokens.len();
    if let Some(range) = &byte_range {
        bounds.end = tokens.partition_point(|t| t.range.start < range.end);
        bounds.start = tokens
            .partition_point(|t| t.range.end <= range.start)
            .min(bounds.end);
    }
    let tokens = tokens.iter().take(bounds.end).skip(bounds.start);
    let directives = salp_json::TransformerComment::discover(source)
        .map(|comment| comment.tokens(source))
        .unwrap_or_default();
    // The lexer and transformer scanner both emit in source order. Write
    // LSP deltas as we walk instead of collecting and sorting absolute spans.
    let mut lines = lines.cursor();
    let mut previous_line = 0;
    let mut previous_start = 0;
    let mut data = Vec::with_capacity(tokens.len() * 2);
    for token in tokens {
        json_highlights(source, &token, &directives, |span, kind| {
            let start = span.start.min(source.len());
            let end = span.end.min(source.len());
            if start >= end {
                return;
            }
            let start_line = lines.line(start);
            let end_line = lines.line(end);
            for line in start_line..=end_line {
                let bounds = if line == end_line {
                    lines.bounds()
                } else {
                    lines.index().line_start(line)..lines.index().line_end(line)
                };
                let segment = start.max(bounds.start)..end.min(bounds.end);
                if segment.is_empty()
                    || byte_range
                        .as_ref()
                        .is_some_and(|r| !byte_spans_intersect(&segment, r))
                {
                    continue;
                }
                let column = lines.column(line, segment.start);
                let length = lines.column(line, segment.end) - column;
                push_delta_token(
                    &mut data,
                    &mut previous_line,
                    &mut previous_start,
                    line as u32,
                    column,
                    length,
                    kind,
                    0,
                );
            }
        });
    }
    data
}

/// Whether the string that ends at `end` names a property.
fn is_json_key(source: &str, end: usize) -> bool {
    source.as_bytes()[end..]
        .iter()
        .find(|byte| !byte.is_ascii_whitespace())
        == Some(&b':')
}

/// Semantic spans in JSON source bytes, shared by document and embedded lexers.
fn json_highlights(
    source: &str,
    token: &JsonSourceToken,
    directives: &[salp_json::transformer::TransformerToken],
    mut emit: impl FnMut(std::ops::Range<usize>, u32),
) {
    let kind = match token.kind {
        JsonSourceTokenKind::String if is_json_key(source, token.range.end) => 2,
        JsonSourceTokenKind::String => 6,
        JsonSourceTokenKind::Number => 5,
        JsonSourceTokenKind::Keyword => 0,
        JsonSourceTokenKind::Comment => {
            let mut cursor = token.range.start;
            for directive in directives.iter().filter(|directive| {
                directive.range.start >= token.range.start && directive.range.end <= token.range.end
            }) {
                emit(cursor..directive.range.start, 8);
                use salp_json::transformer::TransformerTokenKind;
                let kind = match directive.kind {
                    TransformerTokenKind::Name => 3,
                    TransformerTokenKind::Option => 2,
                    TransformerTokenKind::String => 6,
                    TransformerTokenKind::Number => 5,
                    TransformerTokenKind::Keyword => 0,
                    TransformerTokenKind::Operator => 7,
                };
                emit(directive.range.clone(), kind);
                cursor = directive.range.end;
            }
            emit(cursor..token.range.end, 8);
            return;
        }
        _ => return,
    };
    emit(token.range.clone(), kind);
}

/// Merge host JSON tokens with embedded Molang tokens while preserving the
/// LSP delta encoding. A JSON string token is suppressed when an embedded
/// token occupies part of it, so the expression receives its semantic types
/// without losing keys, numbers, or comments elsewhere in the document.
pub(crate) fn merge_semantic_tokens(
    json_tokens: Vec<u32>,
    embedded: lsp_types::SemanticTokens,
) -> Vec<u32> {
    merge_absolute_tokens(
        json_tokens,
        PackedAbsoluteTokens::decode(&flatten_tokens(&embedded.data)),
    )
}

#[allow(clippy::too_many_arguments)]
fn push_delta_token(
    out: &mut Vec<u32>,
    previous_line: &mut u32,
    previous_start: &mut u32,
    line: u32,
    start: u32,
    length: u32,
    token_type: u32,
    modifiers: u32,
) {
    let delta_line = line - *previous_line;
    let delta_start = if delta_line == 0 {
        start - *previous_start
    } else {
        start
    };
    out.extend([delta_line, delta_start, length, token_type, modifiers]);
    *previous_line = line;
    *previous_start = start;
}

fn merge_absolute_tokens(data: Vec<u32>, mut embedded_tokens: PackedAbsoluteTokens) -> Vec<u32> {
    if embedded_tokens.len() == 0 {
        return data;
    }
    if !(1..embedded_tokens.len())
        .all(|i| embedded_tokens.sort_key(i - 1) <= embedded_tokens.sort_key(i))
    {
        embedded_tokens.sort_by_position();
    }
    let mut overlap = 0;
    let mut previous_line = 0u32;
    let mut previous_start = 0u32;
    let mut embedded_index = 0usize;
    let mut out = Vec::with_capacity(data.len() + embedded_tokens.len() * 5);

    let mut json_line = 0u32;
    let mut json_start = 0u32;
    for &[delta_line, delta_start, length, token_type, modifiers] in data.as_chunks::<5>().0 {
        json_line += delta_line;
        json_start = if delta_line == 0 {
            json_start + delta_start
        } else {
            delta_start
        };
        // Host starts never move backwards. Retire overlays that ended
        // before this host token. The earliest remaining start decides overlap,
        // even if a previous host token extended past several overlays.
        while overlap < embedded_tokens.len()
            && (embedded_tokens.line[overlap] < json_line
                || (embedded_tokens.line[overlap] == json_line
                    && embedded_tokens.start[overlap] + embedded_tokens.length[overlap]
                        <= json_start))
        {
            overlap += 1;
        }
        if overlap < embedded_tokens.len()
            && embedded_tokens.line[overlap] == json_line
            && embedded_tokens.start[overlap] < json_start + length
        {
            continue;
        }
        let json_key = (json_line, json_start, length, token_type);
        // Strict `<` matches stable AoS sort after `json.extend(embedded)`:
        // equal keys keep the host JSON token ahead of the embedded token.
        while embedded_index < embedded_tokens.len()
            && embedded_tokens.sort_key(embedded_index) < json_key
        {
            push_delta_token(
                &mut out,
                &mut previous_line,
                &mut previous_start,
                embedded_tokens.line[embedded_index],
                embedded_tokens.start[embedded_index],
                embedded_tokens.length[embedded_index],
                embedded_tokens.token_type[embedded_index],
                embedded_tokens.modifiers[embedded_index],
            );
            embedded_index += 1;
        }
        push_delta_token(
            &mut out,
            &mut previous_line,
            &mut previous_start,
            json_line,
            json_start,
            length,
            token_type,
            modifiers,
        );
    }
    while embedded_index < embedded_tokens.len() {
        push_delta_token(
            &mut out,
            &mut previous_line,
            &mut previous_start,
            embedded_tokens.line[embedded_index],
            embedded_tokens.start[embedded_index],
            embedded_tokens.length[embedded_index],
            embedded_tokens.token_type[embedded_index],
            embedded_tokens.modifiers[embedded_index],
        );
        embedded_index += 1;
    }
    out
}

#[cfg(test)]
pub(crate) fn encode_semantic_tokens(tokens: &[AbsoluteSemanticToken]) -> Vec<u32> {
    PackedAbsoluteTokens::from_absolute(tokens).encode()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn token(line: u32, start: u32, length: u32, token_type: u32) -> AbsoluteSemanticToken {
        AbsoluteSemanticToken {
            line,
            start,
            length,
            token_type,
            modifiers: 0,
        }
    }

    fn packed(tokens: &[AbsoluteSemanticToken]) -> PackedAbsoluteTokens {
        PackedAbsoluteTokens::from_absolute(tokens)
    }

    #[test]
    fn packed_sort_preserves_equal_position_token_order() {
        let mut tokens = Vec::new();
        for modifier in 0..64 {
            let mut item = token(1, 2, 3, 4);
            item.modifiers = modifier;
            tokens.push(item);
        }
        let mut columns = packed(&tokens);
        columns.sort_by_position();
        assert_eq!(columns.modifiers, (0..64).collect::<Vec<_>>());
    }

    #[test]
    fn merge_handles_unsorted_and_nested_overlays_with_overlapping_host_spans() {
        let host = encode_semantic_tokens(&[
            token(0, 0, 3, 1),
            token(0, 3, 40, 1),
            token(0, 5, 1, 1),
            token(0, 16, 2, 1),
            token(0, 18, 2, 1),
            token(0, 20, 2, 1),
            token(1, 3, 1, 1),
        ]);
        let overlays = [token(0, 18, 2, 6), token(0, 4, 1, 5), token(0, 3, 13, 6)];
        assert_eq!(
            merge_absolute_tokens(host, packed(&overlays)),
            encode_semantic_tokens(&[
                token(0, 0, 3, 1),
                token(0, 3, 13, 6),
                token(0, 4, 1, 5),
                token(0, 16, 2, 1),
                token(0, 18, 2, 6),
                token(0, 20, 2, 1),
                token(1, 3, 1, 1),
            ])
        );
    }

    #[test]
    fn merge_handles_sparse_high_line_numbers() {
        let line = 1_000_000_000;
        let json = encode_semantic_tokens(&[token(line, 0, 5, 1)]);
        let embedded = [token(line, 1, 2, 10)];
        assert_eq!(
            merge_absolute_tokens(json, packed(&embedded)),
            encode_semantic_tokens(&embedded)
        );
    }

    #[test]
    fn merge_suppresses_overlapping_json_tokens_and_keeps_neighbors() {
        let json = encode_semantic_tokens(&[
            token(0, 0, 5, 1),  // key — no overlap
            token(0, 8, 20, 2), // string covering the embedded span
            token(1, 0, 4, 1),  // next-line key — no embedded on this line
            token(2, 2, 6, 2),  // string on a line without overlays
        ]);
        let embedded = [token(0, 10, 8, 10)];

        let merged = decode_semantic_tokens(&merge_absolute_tokens(json, packed(&embedded)));
        assert_eq!(
            merged
                .iter()
                .map(|t| (t.line, t.start, t.length, t.token_type))
                .collect::<Vec<_>>(),
            vec![(0, 0, 5, 1), (0, 10, 8, 10), (1, 0, 4, 1), (2, 2, 6, 2),]
        );
    }

    #[test]
    fn merge_keeps_json_token_when_embedded_spans_do_not_overlap() {
        let json = encode_semantic_tokens(&[token(0, 0, 4, 2), token(0, 20, 4, 2)]);
        let embedded = [token(0, 8, 4, 10)];

        let merged = decode_semantic_tokens(&merge_absolute_tokens(json, packed(&embedded)));
        assert_eq!(
            merged
                .iter()
                .map(|t| (t.line, t.start, t.length, t.token_type))
                .collect::<Vec<_>>(),
            vec![(0, 0, 4, 2), (0, 8, 4, 10), (0, 20, 4, 2)]
        );
    }

    #[test]
    fn merge_with_empty_embedded_is_identity_encode() {
        let json_tokens = [token(3, 1, 2, 4), token(5, 0, 1, 7)];
        let encoded = encode_semantic_tokens(&json_tokens);
        assert_eq!(
            merge_absolute_tokens(encoded.clone(), PackedAbsoluteTokens::default()),
            encoded
        );
    }

    #[test]
    fn filter_clips_and_keeps_packed_column_order() {
        let full = encode_semantic_tokens(&[
            token(0, 0, 4, 1),
            token(1, 0, 5, 2),
            token(1, 3, 4, 3),
            token(2, 0, 2, 4),
        ]);
        let range = Range::new(Position::new(1, 2), Position::new(1, 5));
        let filtered = decode_semantic_tokens(&filter_semantic_tokens(&full, &range));
        assert_eq!(
            filtered
                .iter()
                .map(|t| (t.line, t.start, t.length, t.token_type))
                .collect::<Vec<_>>(),
            vec![(1, 2, 3, 2), (1, 3, 2, 3)]
        );
    }

    #[test]
    fn packed_roundtrip_matches_aos_encode_decode() {
        let tokens = [token(0, 0, 4, 1), token(0, 10, 8, 10), token(3, 1, 2, 4)];
        let encoded = encode_semantic_tokens(&tokens);
        let packed = PackedAbsoluteTokens::decode(&encoded);
        assert_eq!(packed.encode(), encoded);
        let absolute = packed.to_absolute();
        assert_eq!(
            absolute
                .iter()
                .map(|t| (t.line, t.start, t.length, t.token_type, t.modifiers))
                .collect::<Vec<_>>(),
            tokens
                .iter()
                .map(|t| (t.line, t.start, t.length, t.token_type, t.modifiers))
                .collect::<Vec<_>>()
        );
    }

    fn many_tellraw_mcfunction(lines: usize) -> String {
        let mut source = String::new();
        for index in 0..lines {
            source.push_str(&format!(
                "tellraw @a {{\"rawtext\":[{{\"text\":\"line-{index}\"}}]}}\n"
            ));
        }
        source.push_str("say done\n");
        source
    }

    /// Every tellraw's JSON keys are highlighted at their UTF-16 columns,
    /// including after non-ASCII text, when all embeds merge in one pass.
    #[test]
    fn embedded_json_tokens_land_on_their_host_columns() {
        let source = "tellraw @a {\"rawtext\":[{\"text\":\"é🦀\"}]}\r\nsay é🦀 tellraw\ntellraw @s {\"rawtext\":[{\"text\":\"x\"}]}\n";
        let snapshot = DocumentSnapshot::new(1, "mcfunction", "file:///a.mcfunction", source);
        let tokens = semantic_tokens_for_document_uncached(
            source,
            &snapshot,
            &MolangLanguageService::default(),
            &McfunctionLanguageService::default(),
            None,
        );
        let tokens = PackedAbsoluteTokens::decode(&tokens).to_absolute();
        let utf16 = |line: &str, byte: usize| line[..byte].encode_utf16().count() as u32;
        for (line_number, line) in source.lines().enumerate() {
            for key in ["\"rawtext\"", "\"text\""] {
                let Some(byte) = line.find(key) else {
                    continue;
                };
                let column = utf16(line, byte);
                assert!(
                    tokens.iter().any(|token| token.line == line_number as u32
                        && token.start == column
                        && token.length == key.len() as u32),
                    "{key} on line {line_number} at column {column}: {tokens:?}"
                );
            }
        }
        // The value after the non-ASCII text keeps its UTF-16 width.
        let value = utf16(
            source.lines().next().unwrap(),
            source.find("\"é🦀\"").unwrap(),
        );
        assert!(tokens
            .iter()
            .any(|token| token.line == 0 && token.start == value && token.length == 5));
    }

    #[test]
    fn streaming_command_json_matches_snapshot_projection() {
        let source = concat!(
            "say not_json\r\n",
            "execute as @a[tag=🌳] run tellraw @s {\"rawtext\":[{\"text\":\"é🦀\"}]}\r\n",
            "tellraw @a {\"a\":2,\"b\":true,/*note*/\"c\":null}\n",
            "give @s stone 1 0 {\"minecraft:keep_on_death\":{}}\n",
            "tellraw @s /*@foo(1)*/\n",
            "tellraw @s {\"rawtext\":[{\"text\":\"unfinished",
        );
        let snapshot = DocumentSnapshot::new(1, "mcfunction", "file:///a.mcfunction", source);
        let service = McfunctionLanguageService::default();
        let molang = MolangLanguageService::default();
        for range in [
            None,
            Some(Range::new(Position::new(1, 41), Position::new(3, 32))),
            Some(Range::new(Position::new(4, 0), Position::new(5, 37))),
        ] {
            let host = service.semantic_tokens_with_index(
                source,
                snapshot.mcfunction_index().unwrap(),
                range.map(|r| (r.start.line, r.end.line)),
            );
            let expected = merge_embedded_json_semantic_tokens(
                flatten_tokens(&host.data),
                source,
                &snapshot,
                std::slice::from_ref(snapshot.standalone_command()),
                &service,
                range,
            );
            let expected = match range {
                Some(range) => filter_semantic_tokens(&expected, &range),
                None => expected,
            };
            assert_eq!(
                semantic_tokens_for_document_uncached(source, &snapshot, &molang, &service, range),
                expected
            );
        }
    }

    #[test]
    fn range_request_matches_clipped_full_document_for_embedded_json() {
        let source = many_tellraw_mcfunction(24);
        let snapshot = DocumentSnapshot::new(1, "mcfunction", "file:///a.mcfunction", &source);
        let molang = MolangLanguageService::default();
        let mcfunction = McfunctionLanguageService::default();
        let full =
            semantic_tokens_for_document_uncached(&source, &snapshot, &molang, &mcfunction, None);
        assert!(!full.is_empty());
        let ranges = [
            Range::new(Position::new(0, 0), Position::new(0, 40)),
            Range::new(Position::new(5, 0), Position::new(8, 0)),
            Range::new(Position::new(20, 10), Position::new(22, 5)),
            Range::new(Position::new(23, 0), Position::new(24, 8)),
        ];
        for range in ranges {
            let ranged = semantic_tokens_for_document_uncached(
                &source,
                &snapshot,
                &molang,
                &mcfunction,
                Some(range),
            );
            assert_eq!(
                ranged,
                filter_semantic_tokens(&full, &range),
                "range {range:?}"
            );
        }
    }

    #[test]
    fn range_merge_only_considers_intersecting_embeds() {
        let source = many_tellraw_mcfunction(40);
        let snapshot = DocumentSnapshot::new(1, "mcfunction", "file:///a.mcfunction", &source);
        let mcfunction = McfunctionLanguageService::default();
        let entries = std::slice::from_ref(snapshot.standalone_command());
        let full = crate::documents::scan_embedded_json(entries, &mcfunction);
        assert!(full.len() >= 40, "expected one JSON arg per tellraw");

        let range = Range::new(Position::new(10, 0), Position::new(12, 0));
        let byte_range = line_range_to_byte_range_with_index(&source, &range, &snapshot.line_index);
        let intersecting =
            crate::documents::scan_embedded_json_intersecting(entries, &mcfunction, &byte_range);
        assert!(
            intersecting.len() < full.len(),
            "range scan should skip distant embeds ({} vs {})",
            intersecting.len(),
            full.len()
        );

        let host_key = |embedded: crate::documents::EmbeddedJsonDocument| {
            (
                embedded.host.embedded.source_span().start,
                embedded.command_range.clone(),
                embedded.source.to_string(),
            )
        };
        let filter_intersecting = |docs: Vec<crate::documents::EmbeddedJsonDocument>| {
            docs.into_iter()
                .filter(|embedded| {
                    let host = embedded.map_byte_range(0..embedded.source.len());
                    byte_spans_intersect(&host, &byte_range)
                })
                .map(host_key)
                .collect::<Vec<_>>()
        };
        assert_eq!(
            filter_intersecting(intersecting),
            filter_intersecting(full),
            "windowed scan must cover every embed that intersects the range"
        );

        let molang = MolangLanguageService::default();
        let ranged = semantic_tokens_for_document_uncached(
            &source,
            &snapshot,
            &molang,
            &mcfunction,
            Some(range),
        );
        let full_tokens =
            semantic_tokens_for_document_uncached(&source, &snapshot, &molang, &mcfunction, None);
        assert_eq!(ranged, filter_semantic_tokens(&full_tokens, &range));
    }
}
