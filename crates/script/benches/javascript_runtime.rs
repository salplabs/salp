use criterion::{criterion_group, criterion_main, BenchmarkId, Criterion, Throughput};
use salp_script::{InvocationContext, JavaScriptHost, ScriptValue};
use serde_json::json;
use std::hint::black_box;

fn json_arg(value: serde_json::Value) -> ScriptValue {
    ScriptValue::Json(value.to_string())
}

fn repeated_hook_invocation(c: &mut Criterion) {
    let source = "export function load(value) { return { value, ok: true }; }";
    let args = [json_arg(json!({"payload": (0..256).collect::<Vec<_>>()}))];
    c.bench_function("javascript_repeated_hook", |b| {
        let mut host = JavaScriptHost::new();
        b.iter(|| {
            let result = host
                .call_value(
                    "bench.js",
                    source,
                    "load",
                    black_box(&args),
                    &InvocationContext::default(),
                )
                .expect("benchmark hook succeeds");
            black_box(result);
        });
    });
}

fn cold_setup(c: &mut Criterion) {
    let document = ScriptValue::Document(std::sync::Arc::new(salp_json::JsonDocument::parse(
        r#"{"v":1}"#,
    )));
    c.bench_function("javascript_cold_document", |b| {
        b.iter(|| {
            let mut host = JavaScriptHost::new();
            let result = host
                .call_value(
                    "cold.js",
                    "export function load(value) { return value; }",
                    "load",
                    black_box(std::slice::from_ref(&document)),
                    &InvocationContext::default(),
                )
                .expect("first document hook succeeds");
            black_box(result);
        });
    });
    c.bench_function("javascript_cold_setup", |b| {
        b.iter(|| {
            let mut host = JavaScriptHost::new();
            let result = host
                .call_value(
                    "cold.js",
                    "export function load(value) { return value; }",
                    "load",
                    black_box(&[json_arg(json!(1))]),
                    &InvocationContext::default(),
                )
                .expect("cold hook succeeds");
            black_box(result);
        });
    });
}

fn pooled_setup(c: &mut Criterion) {
    c.bench_function("javascript_pooled_setup", |b| {
        let mut host = JavaScriptHost::new();
        b.iter(|| {
            let result = host
                .call_value(
                    "pooled.js",
                    "export function load(value) { return value; }",
                    "load",
                    black_box(&[json_arg(json!(1))]),
                    &InvocationContext::default(),
                )
                .expect("pooled hook succeeds");
            black_box(result);
        });
    });
}

fn byte_buffer_invocation(c: &mut Criterion) {
    c.bench_function("javascript_byte_buffer", |b| {
        let mut host = JavaScriptHost::new();
        let args = [json_arg(json!({ "bytes": (0..1024).collect::<Vec<_>>() }))];
        b.iter(|| {
            let result = host
                .call_value(
                    "bytes.js",
                    "export function load() { return new Uint8Array([1, 2, 3, 4]); }",
                    "load",
                    black_box(&args),
                    &InvocationContext::default(),
                )
                .expect("byte hook succeeds");
            black_box(result);
        });
    });
}

fn byte_buffer_value_invocation(c: &mut Criterion) {
    c.bench_function("javascript_byte_buffer_value", |b| {
        let mut host = JavaScriptHost::new();
        let args = [json_arg(json!({ "bytes": (0..1024).collect::<Vec<_>>() }))];
        b.iter(|| {
            let result = host
                .call_value(
                    "bytes-value.js",
                    "export function load() { return new Uint8Array([1, 2, 3, 4]); }",
                    "load",
                    black_box(&args),
                    &InvocationContext::default(),
                )
                .expect("byte hook succeeds");
            black_box(result);
        });
    });
}

fn byte_buffer_sizes(c: &mut Criterion) {
    let mut group = c.benchmark_group("javascript_byte_buffer_sizes");
    group.sample_size(50);
    for size in [4usize, 1024, 64 * 1024, 1024 * 1024] {
        let source = format!("export function load() {{ return new Uint8Array({size}); }}");
        let args: [ScriptValue; 0] = [];
        group.throughput(Throughput::Bytes(size as u64));
        group.bench_with_input(BenchmarkId::new("value", size), &source, |b, source| {
            let mut host = JavaScriptHost::new();
            b.iter(|| {
                let result = host
                    .call_value(
                        "bytes-sized.js",
                        source,
                        "load",
                        black_box(&args),
                        &InvocationContext::default(),
                    )
                    .expect("byte hook succeeds");
                black_box(result);
            });
        });
        group.bench_with_input(BenchmarkId::new("json", size), &source, |b, source| {
            let mut host = JavaScriptHost::new();
            b.iter(|| {
                let result = host
                    .call_value(
                        "bytes-sized-json.js",
                        source,
                        "load",
                        black_box(&args),
                        &InvocationContext::default(),
                    )
                    .expect("byte hook succeeds");
                black_box(result);
            });
        });
    }
    group.finish();
}

fn byte_buffer_kinds(c: &mut Criterion) {
    let mut group = c.benchmark_group("javascript_byte_buffer_kinds");
    group.sample_size(50);
    let args: [ScriptValue; 0] = [];
    for (kind, source) in [
        (
            "uint8array",
            "export function load() { return new Uint8Array(1024 * 1024); }",
        ),
        (
            "arraybuffer",
            "export function load() { return new ArrayBuffer(1024 * 1024); }",
        ),
    ] {
        group.bench_function(BenchmarkId::new("value", kind), |b| {
            let mut host = JavaScriptHost::new();
            b.iter(|| {
                let result = host
                    .call_value(
                        "bytes-kind.js",
                        source,
                        "load",
                        black_box(&args),
                        &InvocationContext::default(),
                    )
                    .expect("byte hook succeeds");
                black_box(result);
            });
        });
    }
    group.finish();
}

fn context_invocation(c: &mut Criterion) {
    let source = "import { dependency, passthrough } from '@salplabs/build'; export function load(value) { passthrough(); return { value, dependency: dependency('base.json') }; }";
    let args = [json_arg(json!({"value": 1}))];
    let mut context = InvocationContext::default();
    context.dependency.insert(
        "base.json".into(),
        json_arg(json!({"enabled": true, "items": [1, 2, 3]})),
    );
    c.bench_function("javascript_context", |b| {
        let mut host = JavaScriptHost::new();
        b.iter(|| {
            let result = host
                .call_value(
                    "context.js",
                    source,
                    "load",
                    black_box(&args),
                    black_box(&context),
                )
                .expect("benchmark context hook succeeds");
            black_box(result);
        });
    });
}

fn context_free_invocation(c: &mut Criterion) {
    let source = "export function output_path(path) { return path + '.json'; }";
    let args = [ScriptValue::Text("items/input".into())];
    let context = InvocationContext::default();
    let mut group = c.benchmark_group("javascript_context_free");
    group.bench_function("generic", |b| {
        let mut host = JavaScriptHost::new();
        b.iter(|| {
            let result = host
                .call_value(
                    "context-free.js",
                    source,
                    "output_path",
                    black_box(&args),
                    black_box(&context),
                )
                .expect("contextful hook succeeds");
            black_box(result);
        });
    });
    group.bench_function("direct", |b| {
        let mut host = JavaScriptHost::new();
        b.iter(|| {
            let result = host
                .call_value_without_context(
                    "context-free.js",
                    source,
                    "output_path",
                    black_box(&args),
                )
                .expect("context-free hook succeeds");
            black_box(result);
        });
    });
    group.finish();
}

fn generator_default_values(c: &mut Criterion) {
    let source = "export default { format_version: 1, name: 'pig', health: 10 };";
    c.bench_function("javascript_generator_default", |b| {
        let mut host = JavaScriptHost::new();
        b.iter(|| {
            let result = host
                .call_generator("generator.gen.js", black_box(source))
                .expect("generator succeeds");
            black_box(result);
        });
    });
}

fn generator_collections(c: &mut Criterion) {
    let mut group = c.benchmark_group("javascript_generator_collection");
    for count in [1usize, 100, 1000] {
        let source = format!(
            "import {{ Collection }} from '@salplabs/build'; const files = new Collection(); for (let i = 0; i < {count}; i++) files.add(`BP/items/${{i}}.json`, {{ value: i }}); export default files;"
        );
        group.bench_with_input(BenchmarkId::from_parameter(count), &source, |b, source| {
            let mut host = JavaScriptHost::new();
            b.iter(|| {
                let result = host
                    .call_generator("collection.gen.js", black_box(source))
                    .expect("generator succeeds");
                black_box(result);
            });
        });
    }
    group.finish();
}

fn generator_binary(c: &mut Criterion) {
    let source = "import { Collection } from '@salplabs/build'; const files = new Collection(); files.add('BP/items/data.bin', new Uint8Array(1024 * 1024)); export default files;";
    c.bench_function("javascript_generator_binary", |b| {
        let mut host = JavaScriptHost::new();
        b.iter(|| {
            let result = host
                .call_generator("binary.gen.js", black_box(source))
                .expect("generator succeeds");
            black_box(result);
        });
    });
}

fn generator_collection_generic(c: &mut Criterion) {
    let source = "import { Collection } from '@salplabs/build'; const files = new Collection(); for (let i = 0; i < 1000; i++) files.add(`BP/items/${i}.json`, { value: i }); export default files;";
    c.bench_function("javascript_generator_collection_generic", |b| {
        let mut host = JavaScriptHost::new();
        b.iter(|| {
            let result = host
                .call_value(
                    "generic-collection.gen.js",
                    black_box(source),
                    "__salp_default_value",
                    &[],
                    &InvocationContext::default(),
                )
                .expect("generator succeeds");
            black_box(result);
        });
    });
}

fn generator_cold_setup(c: &mut Criterion) {
    let source = "export default { format_version: 1, name: 'pig' };";
    c.bench_function("javascript_generator_cold", |b| {
        b.iter(|| {
            let mut host = JavaScriptHost::new();
            let result = host
                .call_generator("cold-generator.gen.js", black_box(source))
                .expect("generator succeeds");
            black_box(result);
        });
    });
}

fn generator_mixed_cold_setup(c: &mut Criterion) {
    let plugin_source = "export function load(value) { return value; }";
    let generator_source = "export default { format_version: 1, name: 'pig' };";
    let args = [json_arg(json!(1))];
    let context = InvocationContext::default();
    c.bench_function("javascript_mixed_shared_host_cold", |b| {
        b.iter(|| {
            let mut host = JavaScriptHost::new();
            black_box(
                host.call_value(
                    "plugin.js",
                    plugin_source,
                    "load",
                    black_box(&args),
                    &context,
                )
                .expect("plugin succeeds"),
            );
            black_box(
                host.call_generator("generator.gen.js", generator_source)
                    .expect("generator succeeds"),
            );
        });
    });
    c.bench_function("javascript_mixed_separate_hosts_cold", |b| {
        b.iter(|| {
            let mut plugin_host = JavaScriptHost::new();
            let mut generator_host = JavaScriptHost::new();
            black_box(
                plugin_host
                    .call_value(
                        "plugin.js",
                        plugin_source,
                        "load",
                        black_box(&args),
                        &context,
                    )
                    .expect("plugin succeeds"),
            );
            black_box(
                generator_host
                    .call_generator("generator.gen.js", generator_source)
                    .expect("generator succeeds"),
            );
        });
    });
}

criterion_group!(
    javascript,
    repeated_hook_invocation,
    cold_setup,
    pooled_setup,
    byte_buffer_invocation,
    byte_buffer_value_invocation,
    byte_buffer_sizes,
    byte_buffer_kinds,
    context_invocation,
    context_free_invocation,
    generator_default_values,
    generator_collections,
    generator_binary,
    generator_collection_generic,
    generator_cold_setup,
    generator_mixed_cold_setup
);
criterion_main!(javascript);
