use std::hint::black_box;

use criterion::{criterion_group, criterion_main, Criterion, Throughput};
use salp_json::{fuzzy_completion_score, FuzzyQuery};

/// Identifier- and path-shaped candidates like completion menus carry.
fn candidates() -> Vec<String> {
    let mut out = Vec::new();
    for index in 0..1500 {
        out.push(format!("minecraft:block_{index}_variant"));
        out.push(format!("textures/blocks/stone_{index}"));
        out.push(format!("query.behavior_group_{}", index % 97));
        out.push(format!("entity.demo.mob_{index}"));
    }
    out
}

pub fn fuzzy_scoring(c: &mut Criterion) {
    let candidates = candidates();
    let mut group = c.benchmark_group("fuzzy_score");
    group.throughput(Throughput::Elements(candidates.len() as u64));
    // One-letter, short prefix, mid-word, subsequence and no-match queries.
    for query in ["s", "st", "stone", "blk_v", "ent_bhv", "zzq"] {
        group.bench_function(format!("one_off/{query}"), |b| {
            b.iter(|| {
                candidates
                    .iter()
                    .filter_map(|candidate| fuzzy_completion_score(black_box(candidate), query))
                    .count()
            })
        });
        let prepared = FuzzyQuery::new(query);
        group.bench_function(format!("prepared/{query}"), |b| {
            b.iter(|| {
                candidates
                    .iter()
                    .filter_map(|candidate| prepared.score(black_box(candidate)))
                    .count()
            })
        });
    }
    group.finish();
}

criterion_group!(benches, fuzzy_scoring);
criterion_main!(benches);
