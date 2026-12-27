//! First completion after a source replacement, including snapshot preparation.
//! Unlike the retained-index service probe, this includes the standalone adapter.
//! This native harness excludes transport, worker scheduling and browser UI.
use std::hint::black_box;
use std::time::Duration;

use criterion::{criterion_group, criterion_main, BenchmarkId, Criterion};
use lsp_types::Position;
use salp_analysis::Analysis;

fn first_completion(c: &mut Criterion) {
    salp_bedrock_data::bedrock_data().expect("Bedrock data; run `cargo bedrock-data`");
    let uri = "file:///bench/first_completion.mcfunction";
    let mut group = c.benchmark_group("mcfunction_first_completion");
    group.sample_size(10);
    group.warm_up_time(Duration::from_millis(500));
    group.measurement_time(Duration::from_secs(2));
    for lines in [1, 1_000, 10_000] {
        // A fixed-width comment edit invalidates the snapshot without changing
        // completion context. Fixture/catalog setup stays outside the timing.
        let mut source = String::from("# 0\n");
        source.push_str(&"say hé😀\n".repeat(lines - 1));
        let command = "execute as @s run game";
        source.push_str(command);
        let position = Position::new(lines as u32, command.len() as u32);
        for deferred in [false, true] {
            source.replace_range(2..3, "0");
            let mut analysis = Analysis::try_new().expect("analysis");
            analysis.open_document(uri.into(), "mcfunction".into(), 0, source.clone(), deferred);
            let expected = analysis
                .completion_items_at(uri, position, None, false)
                .expect("completion");
            assert!(!expected.0.is_empty());
            let mode = if deferred { "deferred" } else { "retained" };
            let mut version = 0;
            group.bench_with_input(BenchmarkId::new(mode, lines), &lines, |b, _| {
                b.iter(|| {
                    version += 1;
                    source.replace_range(2..3, if version % 2 == 0 { "0" } else { "1" });
                    analysis.open_document(
                        uri.into(),
                        "mcfunction".into(),
                        version,
                        source.clone(),
                        deferred,
                    );
                    black_box(
                        analysis
                            .completion_items_at(uri, position, None, false)
                            .expect("completion"),
                    )
                });
            });
        }
    }
    group.finish();
}

criterion_group!(benches, first_completion);
criterion_main!(benches);
