//! Workspace snapshot and search micro-benchmarks.

use std::collections::BTreeMap;
use std::sync::Arc;

use criterion::{criterion_group, criterion_main, Criterion};
use salp_fs::PathKey;
use salp_workspace::{SearchQuery, SourceContent, SourceSnapshot};

fn seeded_snapshot(files: usize) -> SourceSnapshot {
    let sources = (0..files)
        .map(|index| {
            (
                PathKey::new(format!("BP/entities/e-{index}.json")),
                SourceContent::from(format!(
                    r#"{{"minecraft:entity":{{"description":{{"identifier":"demo:e{index}"}}}}}}"#
                )),
            )
        })
        .collect::<BTreeMap<_, _>>();
    SourceSnapshot::new(1, sources)
}

fn bench_snapshot_clone(c: &mut Criterion) {
    let snapshot = seeded_snapshot(2_000);
    c.bench_function("source_snapshot_clone_2k", |b| {
        b.iter(|| {
            let cloned = snapshot.clone();
            std::hint::black_box(cloned.revision);
            std::hint::black_box(cloned.sources().len());
        });
    });
}

fn bench_search(c: &mut Criterion) {
    let snapshot = seeded_snapshot(500);
    let query = SearchQuery {
        pattern: "demo:e".into(),
        case_sensitive: false,
        whole_word: false,
        regex: false,
        include_globs: Vec::new(),
        exclude_globs: Vec::new(),
        expected_revision: Some(snapshot.revision),
    };
    c.bench_function("source_snapshot_search_500", |b| {
        b.iter(|| {
            let hits = snapshot.find(&query).expect("search");
            std::hint::black_box(hits.len());
        });
    });
}

fn bench_arc_share(c: &mut Criterion) {
    let shared: Arc<str> = Arc::from("shared-payload");
    c.bench_function("source_content_text_arc_clone", |b| {
        b.iter(|| {
            let content = SourceContent::Text(Arc::clone(&shared));
            std::hint::black_box(content.text().map(|s| s.len()));
        });
    });
}

fn bench_pack_sources(c: &mut Criterion) {
    let config = salp_project_config::parse_project_config(
        r#"{"name":"bench","packs":{"behaviorPack":"BP/","resourcePack":"RP"}}"#,
    )
    .unwrap();
    let paths = (0..3_000)
        .map(|i| {
            let pack = if i % 2 == 0 { "BP" } else { "RP" };
            PathKey::new(format!("{pack}/entities/e-{i}.json"))
        })
        .collect::<Vec<_>>();
    c.bench_function("pack_sources_3k", |b| {
        b.iter(|| {
            let ignore = salp_workspace::ProjectIgnore::from_config(Some(&config));
            paths
                .iter()
                .filter(|path| ignore.is_pack_source_path(path))
                .count()
        });
    });
}

criterion_group!(
    benches,
    bench_pack_sources,
    bench_snapshot_clone,
    bench_search,
    bench_arc_share
);
criterion_main!(benches);
