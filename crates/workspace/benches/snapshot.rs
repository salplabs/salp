//! Workspace snapshot and search micro-benchmarks.

use std::collections::BTreeMap;
use std::sync::Arc;

use criterion::{criterion_group, criterion_main, Criterion};
use salp_fs::PathKey;
use salp_workspace::{SearchQuery, SourceContent, SourceSnapshot, WorkspaceSources};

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
    SourceSnapshot::from_sorted(1, sources.into_iter())
}

fn bench_snapshot_clone(c: &mut Criterion) {
    let snapshot = seeded_snapshot(2_000);
    c.bench_function("source_snapshot_clone_2k", |b| {
        b.iter(|| {
            let cloned = snapshot.clone();
            std::hint::black_box(cloned.revision);
            std::hint::black_box(cloned.len());
        });
    });
}

// A build can be reading the previous snapshot when the user saves.
// Measure the pair too, so moving a full map copy to the write is visible.
fn bench_live_snapshot(c: &mut Criterion) {
    let store = WorkspaceSources::default();
    for i in 0..100_000 {
        store.set_saved(format!("BP/f{i}.json").into(), Some("{}".into()));
    }
    store.set_overlays("editor", [("BP/f7.json".into(), "[7]".into())].into());
    c.bench_function("capture_one_edit_100k", |b| {
        b.iter(|| std::hint::black_box(store.snapshot(Some("editor"))));
    });
    let mut toggle = false;
    c.bench_function("capture_and_save_100k", |b| {
        b.iter(|| {
            let snapshot = store.snapshot(Some("editor"));
            toggle = !toggle;
            let source = if toggle { "[]" } else { "{}" };
            store.set_saved("BP/f20.json".into(), Some(source.into()));
            std::hint::black_box(snapshot)
        });
    });
    c.bench_function("forget_and_restore_one_100k", |b| {
        b.iter(|| {
            store.forget("BP/f20.json".into());
            store.set_saved("BP/f20.json".into(), Some("{}".into()));
        });
    });
    let saved = store.snapshot(None);
    let keys = saved
        .entries()
        .map(|(key, _)| PathKey::new(key.as_str()))
        .collect::<Vec<_>>();
    c.bench_function("saved_lookup_100k", |b| {
        let mut seed = 0x9e3779b97f4a7c15u64;
        b.iter(|| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            store.saved_revision(&keys[seed as usize % keys.len()])
        });
    });
    c.bench_function("from_sorted_100k", |b| {
        b.iter(|| {
            SourceSnapshot::from_sorted(
                1,
                keys.iter()
                    .zip(saved.entries())
                    .map(|(key, (_, source))| (key.clone(), source.clone())),
            )
        });
    });
    let text = salp_workspace::SourceContent::from("edited");
    let reopen = || {
        store.set_overlays("editor", Default::default());
        store.update_overlays(
            "editor",
            keys[..10_000]
                .iter()
                .map(|key| (key.clone(), Some(text.clone()))),
        );
    };
    c.bench_function("reopen_10k_overlays", |b| b.iter(reopen));
    reopen();
    let edit_path = &keys[5000];
    c.bench_function("capture_and_edit_10k_overlays", |b| {
        b.iter(|| {
            let snapshot = store.snapshot(Some("editor"));
            toggle = !toggle;
            let source = if toggle { "[]" } else { "{}" };
            store.update_overlays("editor", [(edit_path.clone(), Some(source.into()))]);
            std::hint::black_box(snapshot)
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
            let content = SourceContent::Text(Arc::clone(&shared).into());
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
    bench_live_snapshot,
    bench_search,
    bench_arc_share
);
criterion_main!(benches);
