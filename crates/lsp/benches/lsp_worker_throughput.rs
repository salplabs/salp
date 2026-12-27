//! Comparative benches: serial vs pooled workspace-diagnostic workers, plus the
//! interactive deferred-edit + completion path.

use std::hint::black_box;
use std::thread;
use std::time::Duration;

use criterion::{criterion_group, criterion_main, BenchmarkId, Criterion, Throughput};
mod support;
use salp_lsp::Dispatcher;
use serde_json::json;

fn seeded(file_count: usize, workspace_workers: Option<usize>) -> (Dispatcher, String) {
    let (mut server, uri, source) =
        support::entity_workspace(file_count, "file:///salp/workspace/worker-bench");
    server.handle(json!({
        "jsonrpc": "2.0",
        "id": 0,
        "method": "initialize",
        "params": { "capabilities": {} }
    }));
    if let Some(workers) = workspace_workers {
        server.enable_workspace_diagnostics(workers);
    }
    server.handle_deferred_encoded(json!({
        "jsonrpc": "2.0",
        "method": "textDocument/didOpen",
        "params": {
            "textDocument": {
                "uri": uri,
                "languageId": "json",
                "version": 1,
                "text": source
            }
        }
    }));
    (server, uri)
}

fn force_sweep_setup(file_count: usize, workers: usize) -> Dispatcher {
    let (mut server, _) = seeded(file_count, Some(workers));
    drain_until_idle(&mut server);
    server.apply_workspace_file_change(
        "BP/items/touch.json",
        Some(
            r#"{"format_version":"1.21.0","minecraft:item":{"description":{"identifier":"demo:touch"},"components":{}}}"#,
        ),
        None,
    );
    server
}

fn drain_until_idle(server: &mut Dispatcher) {
    let started = std::time::Instant::now();
    while server.has_deferred_work() && started.elapsed() < Duration::from_secs(30) {
        black_box(
            server.poll_encoded_diagnostics_with_budget(true, Some(Duration::from_millis(4))),
        );
        thread::sleep(Duration::from_millis(1));
    }
}

fn benchmark_worker_throughput(c: &mut Criterion) {
    let mut interactive = c.benchmark_group("lsp-interactive");
    for file_count in [64usize, 256] {
        interactive.throughput(Throughput::Elements(file_count as u64));
        interactive.bench_with_input(
            BenchmarkId::new("deferred-change-then-completion", file_count),
            &file_count,
            |b, &file_count| {
                let (mut server, uri) = seeded(file_count, None);
                drain_until_idle(&mut server);
                let mut version = 1;
                b.iter(|| {
                    version += 1;
                    black_box(server.handle_deferred_encoded(json!({
                        "jsonrpc": "2.0",
                        "method": "textDocument/didChange",
                        "params": {
                            "textDocument": { "uri": uri.clone(), "version": version },
                            "contentChanges": [{
                                "range": {
                                    "start": { "line": 0, "character": 1 },
                                    "end": { "line": 0, "character": 1 }
                                },
                                "text": " "
                            }]
                        }
                    })));
                    black_box(server.handle(json!({
                        "jsonrpc": "2.0",
                        "id": version,
                        "method": "textDocument/completion",
                        "params": {
                            "textDocument": { "uri": uri.clone() },
                            "position": { "line": 0, "character": 2 }
                        }
                    })));
                    black_box(server.poll_encoded_diagnostics_with_budget(
                        false,
                        Some(Duration::from_millis(4)),
                    ));
                });
            },
        );
    }
    interactive.finish();

    let mut sweep = c.benchmark_group("lsp-workspace-diag-worker");
    sweep.measurement_time(Duration::from_secs(12));
    for file_count in [64usize, 256] {
        sweep.throughput(Throughput::Elements(file_count as u64));
        for workers in [1usize, 4] {
            sweep.bench_with_input(
                BenchmarkId::new(format!("force-sweep-drain/workers-{workers}"), file_count),
                &(file_count, workers),
                |b, &(file_count, workers)| {
                    b.iter_batched(
                        || force_sweep_setup(file_count, workers),
                        |mut server| {
                            assert_eq!(server.workspace_diagnostic_workers(), workers);
                            drain_until_idle(&mut server);
                            black_box(server);
                        },
                        criterion::BatchSize::LargeInput,
                    );
                },
            );
        }
    }
    sweep.finish();
}

criterion_group!(benches, benchmark_worker_throughput);
criterion_main!(benches);
