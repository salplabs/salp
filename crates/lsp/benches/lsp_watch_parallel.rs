//! Comparative bench: sequential vs parallel watched-file exclusion + reads.

use std::hint::black_box;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use camino::Utf8PathBuf;
use criterion::{criterion_group, criterion_main, BenchmarkId, Criterion, Throughput};
use salp_analysis::{classify_workspace_path, file_uri};
use salp_fs::NativeFs;
use salp_lsp::load_watched_file_batch;
use salp_workspace::{SourceExclusions, WorkspaceSources};

struct Fixture(PathBuf);

impl Fixture {
    fn new(tag: &str) -> Self {
        let root = std::env::temp_dir().join(format!(
            "salp-watch-bench-{}-{}-{tag}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&root).unwrap();
        Self(root)
    }

    fn write(&self, path: &str, source: &str) {
        let path = self.0.join(path);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(path, source).unwrap();
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[allow(clippy::type_complexity)]
fn setup_batch(
    file_count: usize,
) -> (
    Fixture,
    NativeFs,
    Arc<WorkspaceSources>,
    SourceExclusions,
    Vec<(Utf8PathBuf, Option<u64>, salp_analysis::WorkspacePathKind)>,
) {
    let fixture = Fixture::new(&file_count.to_string());
    fixture.write(
        "config.json",
        r#"{"name":"bench","packs":{"behaviorPack":"BP"}}"#,
    );
    let mut planned = Vec::with_capacity(file_count);
    for index in 0..file_count {
        let relative = format!("BP/entities/e_{index}.json");
        fixture.write(
            &relative,
            &format!(
                r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"demo:e{index}"}}}}}}"#
            ),
        );
        let path = Utf8PathBuf::from(relative);
        let kind = classify_workspace_path(&path);
        planned.push((path, Some(2), kind));
    }
    let fs = NativeFs::new(&fixture.0);
    let sources = Arc::new(WorkspaceSources::default());
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let excluded = runtime.block_on(async {
        let config_source = sources
            .read_shared(&fs, camino::Utf8Path::new("config.json"))
            .await
            .ok();
        let config = config_source
            .as_ref()
            .and_then(salp_workspace::SourceContent::text)
            .and_then(|source| salp_project_config::parse_project_config(source).ok());
        SourceExclusions::new(&fs, config.as_ref()).await
    });
    // Touch files so the next read must hit disk.
    for index in 0..file_count {
        fixture.write(
            &format!("BP/entities/e_{index}.json"),
            &format!(
                r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"demo:e{index}_v2"}}}}}}"#
            ),
        );
    }
    let _ = file_uri(&fixture.0);
    (fixture, fs, sources, excluded, planned)
}

fn benchmark_watch_parallel(c: &mut Criterion) {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .unwrap();
    let mut group = c.benchmark_group("lsp-watch-load");
    group.measurement_time(Duration::from_secs(8));
    for file_count in [8usize, 32, 64] {
        group.throughput(Throughput::Elements(file_count as u64));
        for parallel in [false, true] {
            let label = if parallel { "parallel" } else { "sequential" };
            group.bench_with_input(
                BenchmarkId::new(label, file_count),
                &(file_count, parallel),
                |b, &(file_count, parallel)| {
                    b.iter_batched(
                        || setup_batch(file_count),
                        |(fixture, fs, sources, excluded, planned)| {
                            let loaded = runtime.block_on(load_watched_file_batch(
                                &sources,
                                &fs,
                                camino::Utf8Path::new("config.json"),
                                &excluded,
                                planned,
                                parallel,
                            ));
                            black_box((fixture, loaded));
                        },
                        criterion::BatchSize::SmallInput,
                    );
                },
            );
        }
    }
    group.finish();
}

criterion_group!(benches, benchmark_watch_parallel);
criterion_main!(benches);
