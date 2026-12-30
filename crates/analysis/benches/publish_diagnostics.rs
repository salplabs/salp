//! Publish path: `Diagnostic` + `data` map + `json!` + stringify, versus one
//! borrowed wire build written once.

use std::hint::black_box;

use criterion::{criterion_group, criterion_main, Criterion, Throughput};
use salp_analysis::{
    findings_to_lsp, DiagnosticResult, Finding, FindingRelated, PublishDiagnostics, Severity,
};
use salp_text::LineIndex;
use serde::Serialize;
use serde_json::json;
use std::sync::Arc;

fn component_source(components: usize) -> String {
    let mut source = String::from("{\n  \"components\": {\n");
    for index in 0..components {
        source.push_str(&format!(
            "    \"comp_{index:03}\": {{\"value\": {index}, \"max\": {index}}},\n"
        ));
    }
    source.push_str("    \"tail\": 1\n  }\n}\n");
    source
}

fn findings(source: &str, count: usize) -> Vec<Finding> {
    let step = (source.len() / count.max(1)).max(1);
    (0..count)
        .map(|index| {
            let start = (index * step).min(source.len().saturating_sub(1));
            let end = (start + 4).min(source.len());
            Finding {
                rule: "schema.unknown".into(),
                severity: if index % 5 == 0 {
                    Severity::Error
                } else {
                    Severity::Warning
                },
                message: format!("Unknown property {index}"),
                help: Some("Remove the property.".into()),
                range: start..end,
                code: Some("2322".into()),
                source: Some("json".into()),
                ..Default::default()
            }
        })
        .collect()
}

/// Main's path: `Diagnostic`s, a `json!` notification, then a stringify.
fn legacy_publish(uri: &str, source: &str, findings: &[Finding]) -> String {
    let diagnostics = findings_to_lsp(source, findings);
    serde_json::to_string(&json!({
        "jsonrpc": "2.0",
        "method": "textDocument/publishDiagnostics",
        "params": { "uri": uri, "version": 1, "diagnostics": diagnostics }
    }))
    .unwrap()
}

/// The envelope `salp_lsp` writes around [`PublishDiagnostics`].
#[derive(Serialize)]
struct Notification<'a> {
    jsonrpc: &'static str,
    method: &'static str,
    params: Params<'a>,
}

#[derive(Serialize)]
struct Params<'a> {
    uri: &'a str,
    version: Option<i32>,
    diagnostics: PublishDiagnostics<'a>,
}

fn direct_publish(uri: &str, source: &str, findings: &[Finding]) -> String {
    serde_json::to_string(&Notification {
        jsonrpc: "2.0",
        method: "textDocument/publishDiagnostics",
        params: Params {
            uri,
            version: Some(1),
            diagnostics: PublishDiagnostics::new(source, findings),
        },
    })
    .unwrap()
}

fn bench_publish(c: &mut Criterion) {
    let uri = "file:///proj/BP/entities/demo.json";
    let mut group = c.benchmark_group("publish-diagnostics");
    let single_source = component_source(8);
    let single = findings(&single_source, 1);
    group.bench_function("legacy/single", |b| {
        b.iter(|| black_box(legacy_publish(uri, &single_source, black_box(&single))))
    });
    group.bench_function("direct/single", |b| {
        b.iter(|| black_box(direct_publish(uri, &single_source, black_box(&single))))
    });

    let source = component_source(400);
    let many = findings(&source, 200);
    group.throughput(Throughput::Elements(many.len() as u64));
    group.bench_function("legacy/200", |b| {
        b.iter(|| black_box(legacy_publish(uri, &source, black_box(&many))))
    });
    group.bench_function("direct/200", |b| {
        b.iter(|| black_box(direct_publish(uri, &source, black_box(&many))))
    });

    // One finding with 40 related locations in two large files.
    let related_sources: [Arc<str>; 2] = [
        Arc::from(component_source(400)),
        Arc::from(component_source(300)),
    ];
    let mut related = findings(&source, 1);
    related[0].related = (0..40)
        .map(|index| FindingRelated {
            uri: format!("file:///proj/BP/entities/related_{}.json", index % 2),
            source: Arc::clone(&related_sources[index % 2]).into(),
            range: index * 100..index * 100 + 4,
            message: format!("declared here {index}"),
        })
        .collect();
    group.throughput(Throughput::Elements(40));
    group.bench_function("legacy/related-40", |b| {
        b.iter(|| black_box(legacy_publish(uri, &source, black_box(&related))))
    });
    group.bench_function("direct/related-40", |b| {
        b.iter(|| black_box(direct_publish(uri, &source, black_box(&related))))
    });

    let files: Vec<_> = (0..40)
        .map(|file| {
            let source = component_source(8);
            let findings = findings(&source, 8);
            (
                source,
                findings,
                format!("file:///proj/entity_{file:02}.json"),
            )
        })
        .collect();
    group.throughput(Throughput::Elements(40 * 8));
    group.bench_function("legacy/40x8", |b| {
        b.iter(|| {
            for (source, findings, uri) in &files {
                black_box(legacy_publish(uri, source, findings));
            }
        })
    });
    group.bench_function("direct/40x8", |b| {
        b.iter(|| {
            for (source, findings, uri) in &files {
                black_box(direct_publish(uri, source, findings));
            }
        })
    });
    group.finish();

    // The closed-file unchanged check on a 25 KB file, with a fresh line
    // index versus the one the analysis already built.
    let mut group = c.benchmark_group("publish-diagnostics-unchanged");
    let source: Arc<str> = Arc::from(component_source(500));
    for count in [10usize, 100] {
        let result = DiagnosticResult {
            uri: uri.into(),
            version: 0,
            revision: 0,
            findings: Some(findings(&source, count)),
            source: Arc::clone(&source).into(),
            cancelled: Default::default(),
            lines: Some(LineIndex::new(&source)),
        };
        let findings = result.findings.as_deref().unwrap();
        group.throughput(Throughput::Elements(count as u64));
        group.bench_function(format!("fresh-index/{count}"), |b| {
            b.iter(|| black_box(PublishDiagnostics::new(&source, findings).fingerprint()))
        });
        group.bench_function(format!("reused-index/{count}"), |b| {
            b.iter(|| black_box(result.publish_diagnostics().unwrap().fingerprint()))
        });
    }
    group.finish();
}

criterion_group!(benches, bench_publish);
criterion_main!(benches);
