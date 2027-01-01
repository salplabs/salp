//! Microbench: owned `HashSet<String>` sibling-key sets vs zero-copy `&str`.
//!
//! Property completion previously cloned every sibling key into a
//! `HashSet<String>` on each request. The production path now borrows from
//! `JsonSourceIndex` metadata / recovered `serde_json::Value` keys.

use std::collections::HashSet;
use std::hint::black_box;

use criterion::{criterion_group, criterion_main, BenchmarkId, Criterion, Throughput};
use salp_json::JsonSourceIndex;
use serde_json::{Map, Value};

fn large_object_source(key_count: usize) -> String {
    let mut source = String::from("{\n");
    for index in 0..key_count {
        if index > 0 {
            source.push_str(",\n");
        }
        source.push_str(&format!("  \"key_{index:04}\": {index}"));
    }
    // Leave the document open so completion sits inside the object.
    source.push_str(",\n  \"");
    source
}

fn large_object_value(key_count: usize) -> Value {
    let mut map = Map::with_capacity(key_count);
    for index in 0..key_count {
        map.insert(format!("key_{index:04}"), Value::from(index as u64));
    }
    Value::Object(map)
}

fn collect_owned_from_index(
    index: &JsonSourceIndex,
    source: &str,
    offset: usize,
) -> HashSet<String> {
    index.object_keys_at_offset(source, offset)
}

fn collect_borrowed_from_index<'a>(
    index: &'a JsonSourceIndex,
    source: &'a str,
    offset: usize,
) -> HashSet<&'a str> {
    index.object_keys_at_offset_str(source, offset)
}

fn collect_owned_from_value(value: &Value) -> HashSet<String> {
    value
        .as_object()
        .map(|object| object.keys().cloned().collect())
        .unwrap_or_default()
}

fn collect_borrowed_from_value(value: &Value) -> HashSet<&str> {
    value
        .as_object()
        .map(|object| object.keys().map(String::as_str).collect())
        .unwrap_or_default()
}

fn filter_candidates<K: std::borrow::Borrow<str> + Eq + std::hash::Hash>(
    existing: &HashSet<K>,
    candidates: &[String],
) -> usize {
    candidates
        .iter()
        .filter(|candidate| !existing.contains(candidate.as_str()))
        .count()
}

fn completion_object_keys(c: &mut Criterion) {
    let mut group = c.benchmark_group("completion_object_keys");

    for key_count in [256usize, 512, 1024] {
        let source = large_object_source(key_count);
        let offset = source.len();
        let index = JsonSourceIndex::scan(&source);
        // Prime lazy key metadata so timed iterations measure the set build.
        let _ = index.object_keys_at_offset_str(&source, offset);
        let value = large_object_value(key_count);
        let candidates: Vec<String> = (0..key_count)
            .step_by(2)
            .map(|index| format!("key_{index:04}"))
            .chain((0..32).map(|index| format!("missing_{index:02}")))
            .collect();

        group.throughput(Throughput::Elements(key_count as u64));

        group.bench_with_input(
            BenchmarkId::new("index_owned_HashSet_String", key_count),
            &key_count,
            |b, _| {
                b.iter(|| {
                    let existing = collect_owned_from_index(
                        black_box(&index),
                        black_box(&source),
                        black_box(offset),
                    );
                    black_box(filter_candidates(&existing, black_box(&candidates)))
                });
            },
        );

        group.bench_with_input(
            BenchmarkId::new("index_borrowed_HashSet_str", key_count),
            &key_count,
            |b, _| {
                b.iter(|| {
                    let existing = collect_borrowed_from_index(
                        black_box(&index),
                        black_box(&source),
                        black_box(offset),
                    );
                    black_box(filter_candidates(&existing, black_box(&candidates)))
                });
            },
        );

        group.bench_with_input(
            BenchmarkId::new("value_owned_HashSet_String", key_count),
            &key_count,
            |b, _| {
                b.iter(|| {
                    let existing = collect_owned_from_value(black_box(&value));
                    black_box(filter_candidates(&existing, black_box(&candidates)))
                });
            },
        );

        group.bench_with_input(
            BenchmarkId::new("value_borrowed_HashSet_str", key_count),
            &key_count,
            |b, _| {
                b.iter(|| {
                    let existing = collect_borrowed_from_value(black_box(&value));
                    black_box(filter_candidates(&existing, black_box(&candidates)))
                });
            },
        );

        group.bench_with_input(
            BenchmarkId::new("merged_owned_HashSet_String", key_count),
            &key_count,
            |b, _| {
                b.iter(|| {
                    let mut existing = collect_owned_from_index(
                        black_box(&index),
                        black_box(&source),
                        black_box(offset),
                    );
                    existing.extend(collect_owned_from_value(black_box(&value)));
                    black_box(filter_candidates(&existing, black_box(&candidates)))
                });
            },
        );

        group.bench_with_input(
            BenchmarkId::new("merged_borrowed_HashSet_str", key_count),
            &key_count,
            |b, _| {
                b.iter(|| {
                    let mut existing = collect_borrowed_from_index(
                        black_box(&index),
                        black_box(&source),
                        black_box(offset),
                    );
                    existing.extend(collect_borrowed_from_value(black_box(&value)));
                    black_box(filter_candidates(&existing, black_box(&candidates)))
                });
            },
        );
    }

    group.finish();
}

criterion_group!(benches, completion_object_keys);
criterion_main!(benches);
