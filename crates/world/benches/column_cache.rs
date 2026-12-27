//! PreviewColumnCache hit-path micro-benchmark.

use std::sync::Arc;

use criterion::{criterion_group, criterion_main, Criterion};
use salp_bedrock_formats::{McStructureBlock, McStructureSize};
use salp_world::{ChunkPreview, Dimension, PreviewCacheEntry, PreviewColumnCache};

fn preview(seed: i32) -> Arc<ChunkPreview> {
    Arc::new(ChunkPreview {
        x: seed,
        z: 0,
        dimension: Dimension::Overworld,
        y_base: 0,
        layer_count: 1,
        palette: vec![McStructureBlock::air()],
        quads: Vec::new(),
        pick_blocks: Vec::new(),
        size: McStructureSize {
            x: 16,
            y: 16,
            z: 16,
        },
    })
}

fn bench_column_cache_hits(c: &mut Criterion) {
    let entry = preview(0);
    let budget = PreviewCacheEntry::estimated_bytes(&entry) * 128;
    let mut cache = PreviewColumnCache::new(budget);
    for i in 0..64 {
        cache.insert(Dimension::Overworld, i, 0, preview(i));
    }
    c.bench_function("preview_column_cache_hit_refresh", |b| {
        b.iter(|| {
            let hit = cache.get(Dimension::Overworld, 0, 0);
            std::hint::black_box(hit.map(|p| p.x));
        });
    });
}

criterion_group!(benches, bench_column_cache_hits);
criterion_main!(benches);
