//! Config rollback cost: checkpoint, reset and restore of the source store.

use criterion::{criterion_group, criterion_main, Criterion};
use salp_project::queries::SourceCapture;

fn bench_config_checkpoint(c: &mut Criterion) {
    let mut sources = SourceCapture::new();
    let files = (0..1_000).map(|index| {
        let path = format!("BP/e-{index}.json");
        (path.as_str().into(), format!(r#"{{"id":{index}}}"#).into())
    });
    sources.set_disk_sources(files.collect());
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
