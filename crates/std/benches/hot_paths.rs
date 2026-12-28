use std::collections::BTreeMap;
use std::hint::black_box;

use criterion::{criterion_group, criterion_main, BenchmarkId, Criterion, Throughput};
use salp_bundler::{transpile_typescript_module, ModuleOptions, SourceMapMode};
use salp_pipeline::ModuleContent;
use salp_pipeline::TransformSession;
use salp_project_config::BuildMode;
use salp_std::{stringify_json, PluginRegistry, TransformCx};
use serde_json::{json, Value};

fn large_object(keys: usize, payload_bytes: usize) -> Value {
    let payload = "x".repeat(payload_bytes);
    let mut map = serde_json::Map::new();
    map.insert("$schema".into(), json!("https://example.com/schema.json"));
    for index in 0..keys {
        map.insert(
            format!("key_{index}"),
            json!({
                "id": index,
                "blob": payload,
                "nested": { "a": index, "b": [index, index + 1] }
            }),
        );
    }
    Value::Object(map)
}

fn bench_stringify(c: &mut Criterion) {
    let mut group = c.benchmark_group("stringify_json");
    for &(keys, payload) in &[(50usize, 64), (200, 256), (50, 64 * 1024 / 50)] {
        let value = large_object(keys, payload);
        let bytes = serde_json::to_vec(&value).map(|v| v.len()).unwrap_or(0);
        group.throughput(Throughput::Bytes(bytes as u64));
        group.bench_with_input(
            BenchmarkId::new("release", format!("keys={keys}")),
            &value,
            |b, value| {
                b.iter(|| black_box(stringify_json(value, BuildMode::Production)));
            },
        );
        group.bench_with_input(
            BenchmarkId::new("development", format!("keys={keys}")),
            &value,
            |b, value| {
                b.iter(|| black_box(stringify_json(value, BuildMode::Debug)));
            },
        );
    }
    group.finish();
}

fn bench_json_merge(c: &mut Criterion) {
    let mut group = c.benchmark_group("json_merge");
    let registry = PluginRegistry::default();
    let base = ModuleContent::json(large_object(40, 1024));
    for fanout in [1usize, 8, 32] {
        let deps: Vec<ModuleContent> = (0..fanout)
            .map(|index| ModuleContent::json(json!({ "id": index, "extra": index })))
            .collect();
        let args: Vec<String> = (0..fanout)
            .map(|index| format!("dep-{index}.json"))
            .collect();
        group.bench_with_input(BenchmarkId::new("extend", fanout), &fanout, |b, _| {
            b.iter(|| {
                let content = ModuleContent::json(json!({ "name": "file", "values": [1] }));
                let options = BTreeMap::new();
                let mut session = TransformSession {
                    dependencies: args
                        .iter()
                        .enumerate()
                        .filter_map(|(index, path)| {
                            deps.get(index).cloned().map(|dep| (path.clone(), dep))
                        })
                        .collect(),
                    ..Default::default()
                };
                let mut ctx = TransformCx::new("file.json", &args, &options, &mut session);
                black_box(
                    registry
                        .pipeline()
                        .transform("extend", content, &mut ctx)
                        .unwrap(),
                );
            });
        });
        group.bench_with_input(BenchmarkId::new("import", fanout), &fanout, |b, _| {
            b.iter(|| {
                let content = base.clone();
                let options = BTreeMap::new();
                let mut session = TransformSession {
                    dependencies: args
                        .iter()
                        .enumerate()
                        .filter_map(|(index, path)| {
                            deps.get(index).cloned().map(|dep| (path.clone(), dep))
                        })
                        .collect(),
                    ..Default::default()
                };
                let mut ctx = TransformCx::new("file.json", &args, &options, &mut session);
                black_box(
                    registry
                        .pipeline()
                        .transform("import", content, &mut ctx)
                        .unwrap(),
                );
            });
        });
    }
    group.finish();
}

fn bench_typescript(c: &mut Criterion) {
    let source = {
        let mut out = String::from("export type Id = number;\n");
        for index in 0..200 {
            out.push_str(&format!(
                "export const value_{index}: Id = {index};\nexport function use_{index}(x: Id): Id {{ return x + {index}; }}\n"
            ));
        }
        out
    };
    let mut group = c.benchmark_group("typescript_transpile");
    group.bench_function("cold_unique_paths", |b| {
        let mut counter = 0u64;
        b.iter(|| {
            counter += 1;
            let path = format!("module_{counter}.ts");
            black_box(
                transpile_typescript_module(&path, &source, false, SourceMapMode::Off).unwrap(),
            );
        });
    });
    // Warm the cache once, then measure hit path.
    let _ = transpile_typescript_module("cached.ts", &source, false, SourceMapMode::Off).unwrap();
    group.bench_function("cache_hit", |b| {
        b.iter(|| {
            black_box(
                transpile_typescript_module("cached.ts", &source, false, SourceMapMode::Off)
                    .unwrap(),
            );
        });
    });
    group.finish();
}

/// One module of a bundle, from its source to what linking takes.
fn bench_bundle_module(c: &mut Criterion) {
    let mut group = c.benchmark_group("bundle_module");
    for (path, typed) in [("module.ts", true), ("module.js", false)] {
        let annotate = |name| if typed { name } else { "" };
        let mut source = String::from("import { world } from '@minecraft/server';\n");
        for index in 0..200 {
            source.push_str(&format!(
                "export const value_{index}{number} = {index};\nexport function use_{index}(x{number}, y{number}){number} {{ const z = x + y; world.sendMessage(`${{z}}`); return z * value_{index}; }}\nclass Class_{index} {{ field = {index}; method(a{number}) {{ return this.field + a; }} }}\nexport {{ Class_{index} }};\n",
                number = annotate(": number"),
            ));
        }
        let external = ["@minecraft/server".to_owned()].into();
        group.throughput(Throughput::Bytes(source.len() as u64));
        for mapped in [true, false] {
            let options = ModuleOptions::bundle(mapped);
            let name = if mapped {
                path.to_owned()
            } else {
                format!("{path}/off")
            };
            group.bench_function(name, |b| {
                b.iter(|| black_box(options.compile(path.into(), &source, &external).unwrap()));
            });
        }
    }
    group.finish();
}

fn bench_encode_lang(c: &mut Criterion) {
    let mut lang = String::new();
    for index in 0..5_000 {
        if index % 10 == 0 {
            lang.push_str(&format!("## comment {index}\n"));
        }
        lang.push_str(&format!("demo.key_{index}=Value {index}\n"));
    }
    let content = ModuleContent::lang(lang);
    c.bench_function("encode_lang_release", |b| {
        b.iter(|| black_box(salp_std::encode_content(&content, BuildMode::Production)));
    });
}

/// M6: the YAML loader plugin (it replaced a native serde_yml loader that
/// measured 19.6 us at 1 KB and 1.71 ms at 100 KB on the same documents).
fn bench_yaml(c: &mut Criterion) {
    let registry = tokio::runtime::Runtime::new()
        .unwrap()
        .block_on(PluginRegistry::load(&salp_fs::MemFs::new()))
        .expect("bundled plugins");
    let entity = |index: usize| {
        format!(
            "  demo:component_{index}:\n    value: {index}\n    list: [1, 2, 3]\n    name: \"value {index}\"\n"
        )
    };
    let mut group = c.benchmark_group("yaml");
    for (name, components) in [("1KB", 10), ("100KB", 1_000)] {
        let source = format!(
            "format_version: 1.21.0\nminecraft:entity:\n  description:\n    identifier: demo:yaml\ncomponents:\n{}",
            (0..components).map(entity).collect::<String>()
        );
        let path = camino::Utf8Path::new("BP/entities/demo.yaml");
        group.throughput(Throughput::Bytes(source.len() as u64));
        group.bench_function(BenchmarkId::new("plugin", name), |b| {
            b.iter(|| {
                black_box(
                    registry
                        .pipeline()
                        .load(
                            "yaml",
                            path,
                            source.as_bytes(),
                            BuildMode::Production,
                            &BTreeMap::new(),
                        )
                        .unwrap(),
                )
            })
        });
    }
    group.finish();
}

criterion_group!(
    benches,
    bench_stringify,
    bench_json_merge,
    bench_typescript,
    bench_bundle_module,
    bench_encode_lang,
    bench_yaml,
    bench_embedded
);
criterion_main!(benches);

/// Measure the production loader and encoder together. Vary the script
/// outside the timer so every iteration runs Oxc instead of a cache hit.
fn bench_embedded(c: &mut Criterion) {
    use camino::Utf8Path;
    use salp_project_config::builtins::BuiltinLoader;
    use salp_std::{BuildPipeline, BuiltinPipeline};
    let pipeline = BuiltinPipeline::new();
    let entries = (0..256)
        .map(|i| format!(r#""{i}":["v.x = q.life_time * {i} + 1;", "/tag  @s   add demo"]"#))
        .collect::<Vec<_>>()
        .join(",");
    let json = format!(r#"{{"animations":{{"animation.demo":{{"timeline":{{{entries}}}}}}}}}"#);
    let script = "p.runCommand('tag  @s   add demo');p.playAnimation('demo',{stopExpression:'q.life_time > 1'});\n".repeat(256);
    let mut group = c.benchmark_group("production_minify");
    for (name, loader, path, source, expected) in [
        (
            "timeline",
            BuiltinLoader::Json,
            "BP/animations/demo.json",
            json,
            "v.x=q.life_time*0+1;",
        ),
        (
            "script",
            BuiltinLoader::UnbundledScript,
            "BP/scripts/main.ts",
            script,
            "q.life_time>1",
        ),
    ] {
        let path = Utf8Path::new(path);
        let run = |text: &str| {
            let loaded = pipeline
                .registry()
                .load(
                    loader.name(),
                    path,
                    text.as_bytes(),
                    BuildMode::Production,
                    &BTreeMap::new(),
                )
                .unwrap();
            pipeline.encode_builtin(
                &BTreeMap::new(),
                &loaded.output_path,
                &loaded.content,
                BuildMode::Production,
            )
        };
        let result = run(&source);
        let text = std::str::from_utf8(&result).unwrap();
        assert!(text.contains(expected) && text.contains("tag @s add demo"));
        group.throughput(Throughput::Bytes(source.len() as u64));
        let mut n = 0u64;
        group.bench_function(name, |b| {
            if name == "script" {
                b.iter_batched_ref(
                    || {
                        n += 1;
                        format!("{source}// {n}")
                    },
                    |s| run(s),
                    criterion::BatchSize::PerIteration,
                );
            } else {
                b.iter(|| run(black_box(&source)));
            }
        });
    }
}
