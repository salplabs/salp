//! Microbench for absolute semantic-token merge layouts.
//!
//! Compares the legacy AoS path (decode → `Vec<AbsoluteToken>` → encode)
//! against the packed SoA column merge used in production.

use std::hint::black_box;

use criterion::{criterion_group, criterion_main, BatchSize, Criterion, Throughput};

#[derive(Clone, Copy)]
struct AbsoluteToken {
    line: u32,
    start: u32,
    length: u32,
    token_type: u32,
    modifiers: u32,
}

#[derive(Clone, Default)]
struct PackedTokens {
    line: Vec<u32>,
    start: Vec<u32>,
    length: Vec<u32>,
    token_type: Vec<u32>,
    modifiers: Vec<u32>,
}

impl PackedTokens {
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

    fn from_absolute(tokens: &[AbsoluteToken]) -> Self {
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
}

fn encode_aos(tokens: &[AbsoluteToken]) -> Vec<u32> {
    let mut previous_line = 0;
    let mut previous_start = 0;
    let mut data = Vec::with_capacity(tokens.len() * 5);
    for token in tokens {
        let delta_line = token.line - previous_line;
        let delta_start = if delta_line == 0 {
            token.start - previous_start
        } else {
            token.start
        };
        data.extend([
            delta_line,
            delta_start,
            token.length,
            token.token_type,
            token.modifiers,
        ]);
        previous_line = token.line;
        previous_start = token.start;
    }
    data
}

fn decode_aos(data: &[u32]) -> Vec<AbsoluteToken> {
    let mut previous_line = 0;
    let mut previous_start = 0;
    let mut tokens = Vec::with_capacity(data.len() / 5);
    for &[delta_line, delta_start, length, token_type, modifiers] in data.as_chunks::<5>().0 {
        let line = previous_line + delta_line;
        let start = if delta_line == 0 {
            previous_start + delta_start
        } else {
            delta_start
        };
        tokens.push(AbsoluteToken {
            line,
            start,
            length,
            token_type,
            modifiers,
        });
        previous_line = line;
        previous_start = start;
    }
    tokens
}

/// Legacy AoS path: decode packed deltas into structs, dense-line overlay
/// suppress, sort structs, encode. Mirrors pre-SoA production merge.
fn merge_aos(data: Vec<u32>, embedded_tokens: Vec<AbsoluteToken>) -> Vec<u32> {
    let mut json_tokens = decode_aos(&data);
    let line_count = embedded_tokens
        .iter()
        .map(|token| token.line as usize)
        .max()
        .map_or(0, |line| line + 1);
    let mut embedded_by_line: Vec<Vec<(u32, u32)>> = vec![Vec::new(); line_count];
    for token in &embedded_tokens {
        embedded_by_line[token.line as usize].push((token.start, token.start + token.length));
    }
    json_tokens.retain(|json_token| {
        let Some(overlays) = embedded_by_line.get(json_token.line as usize) else {
            return true;
        };
        let json_end = json_token.start + json_token.length;
        !overlays
            .iter()
            .any(|&(start, end)| start < json_end && json_token.start < end)
    });
    json_tokens.extend(embedded_tokens);
    json_tokens.sort_by_key(|token| (token.line, token.start, token.length, token.token_type));
    encode_aos(&json_tokens)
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

/// Packed SoA path: keep embedded tokens in u32 columns, stream-decode host
/// JSON deltas, suppress overlaps, and emit merged LSP deltas without an AoS Vec.
fn merge_soa(data: Vec<u32>, mut embedded_tokens: PackedTokens) -> Vec<u32> {
    let line_count = embedded_tokens
        .line
        .iter()
        .map(|&line| line as usize)
        .max()
        .map_or(0, |line| line + 1);
    let mut embedded_by_line: Vec<Vec<(u32, u32)>> = vec![Vec::new(); line_count];
    for index in 0..embedded_tokens.len() {
        let line = embedded_tokens.line[index];
        let start = embedded_tokens.start[index];
        embedded_by_line[line as usize].push((start, start + embedded_tokens.length[index]));
    }
    embedded_tokens.sort_by_position();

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
        let overlaps = embedded_by_line
            .get(json_line as usize)
            .is_some_and(|overlays| {
                let json_end = json_start + length;
                overlays.iter().any(|&(overlay_start, overlay_end)| {
                    overlay_start < json_end && json_start < overlay_end
                })
            });
        if overlaps {
            continue;
        }
        let json_key = (json_line, json_start, length, token_type);
        // Strict `<` matches stable AoS sort after `json.extend(embedded)`.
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

/// ~20k lines, ~5 JSON tokens/line, one embedded overlay every 3rd line.
fn merge_fixture() -> (Vec<u32>, Vec<AbsoluteToken>, PackedTokens) {
    const LINES: u32 = 20_000;
    const JSON_PER_LINE: u32 = 5;

    let mut json = Vec::with_capacity((LINES * JSON_PER_LINE) as usize);
    for line in 0..LINES {
        for index in 0..JSON_PER_LINE {
            let start = index * 12;
            // Middle token on each line is a wide string that the embedded span overlaps.
            let length = if index == 2 { 16 } else { 4 };
            json.push(AbsoluteToken {
                line,
                start,
                length,
                token_type: if index == 2 { 2 } else { 1 },
                modifiers: 0,
            });
        }
    }

    let mut embedded = Vec::with_capacity((LINES / 3 + 1) as usize);
    for line in (0..LINES).step_by(3) {
        embedded.push(AbsoluteToken {
            line,
            start: 26,
            length: 8,
            token_type: 10,
            modifiers: 0,
        });
    }

    let packed_embedded = PackedTokens::from_absolute(&embedded);
    (encode_aos(&json), embedded, packed_embedded)
}

fn semantic_token_merge(c: &mut Criterion) {
    let (json_data, embedded_aos, embedded_soa) = merge_fixture();
    let token_count = (json_data.len() / 5 + embedded_aos.len()) as u64;

    // Sanity: both layouts must agree on the fixture.
    assert_eq!(
        merge_aos(json_data.clone(), embedded_aos.clone()),
        merge_soa(json_data.clone(), embedded_soa.clone())
    );

    let mut group = c.benchmark_group("semantic_token_merge");
    group.throughput(Throughput::Elements(token_count));

    group.bench_function("aos_decode_merge_encode", |b| {
        b.iter_batched(
            || (json_data.clone(), embedded_aos.clone()),
            |(json, embedded)| black_box(merge_aos(json, embedded)),
            BatchSize::LargeInput,
        )
    });

    group.bench_function("soa_packed_merge", |b| {
        b.iter_batched(
            || (json_data.clone(), embedded_soa.clone()),
            |(json, embedded)| black_box(merge_soa(json, embedded)),
            BatchSize::LargeInput,
        )
    });

    group.finish();
}

criterion_group!(benches, semantic_token_merge);
criterion_main!(benches);
