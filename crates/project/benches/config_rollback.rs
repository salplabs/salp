//! Config rollback cost: checkpoint, reset and restore of the source store.

use criterion::{criterion_group, criterion_main, Criterion};
use salp_project::queries::SourceCapture;
use salp_workspace::ProjectChange;

fn bench_config_checkpoint(c: &mut Criterion) {
    let mut sources = SourceCapture::new();
    sources.apply_source_changes((0..1_000).map(|index| ProjectChange::Upsert {
        path: format!("BP/e-{index}.json").into(),
        source: format!(r#"{{"id":{index}}}"#).into(),
    }));
    c.bench_function("update_config_checkpoint_restore_1k", |b| {
        b.iter(|| {
            let checkpoint = sources.checkpoint_sources();
            sources.reset_saved_sources();
            sources.restore_sources(&checkpoint);
            std::hint::black_box(sources.revision());
        });
    });
}

criterion_group!(benches, bench_config_checkpoint);
criterion_main!(benches);
