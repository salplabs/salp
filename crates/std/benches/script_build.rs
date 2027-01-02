//! Full builds whose modules run a JavaScript plugin transformer, so the
//! cost of crossing the JS boundary shows next to the rest of a build.

use std::sync::Arc;

use criterion::{criterion_group, criterion_main, BatchSize, Criterion, Throughput};
use salp_fs::MemFs;
use salp_project::{build_with_config, BuildOptions};
use salp_project_config::BuildMode;

struct Fixture {
    source: Arc<MemFs>,
    modules: u64,
    config: salp_project_config::ProjectConfig,
}

fn options() -> BuildOptions {
    BuildOptions {
        mode: BuildMode::Production,
        targets: salp_project_config::TargetPlan::folder("out"),
        ..Default::default()
    }
}

/// About 40 KB of entity-shaped JSON: many small components.
fn entity_json(index: usize) -> String {
    let components = (0..240)
        .map(|component| {
            format!(
                r#""minecraft:component_{component}":{{"value":{component},"enabled":true,"name":"component {index} \u00e9","list":[1,2.50,{{"deep":null}}]}}"#
            )
        })
        .collect::<Vec<_>>()
        .join(",");
    format!(
        r#"{{"format_version":"1.20.0","minecraft:entity":{{"description":{{"identifier":"bench:e{index}"}},"components":{{{components}}}}}}}"#
    )
}

/// A project whose 50 entities each run one JavaScript transformer, which may
/// read a 40 KB dependency named in its arguments.
fn script_fixture(transformer: &str, with_dependency: bool) -> Fixture {
    let directive = if with_dependency {
        "/** @script(./base.json) */\n"
    } else {
        "/** @script */\n"
    };
    let mut inputs = vec![(
        "BP/entities/base.json".to_owned(),
        entity_json(0).into_bytes(),
    )];
    for index in 1..=50 {
        inputs.push((
            format!("BP/entities/entity-{index}.json"),
            format!("{directive}{}", entity_json(index)).into_bytes(),
        ));
    }
    fixture(transformer, inputs)
}

/// Many small files, the shape of most packs, that each run one transformer.
fn many_files_fixture() -> Fixture {
    fixture(
        "export function apply(path, value) { value.format_version = '1.21.0'; return value; }",
        (0..1_000)
            .map(|index| {
                (
                    format!("BP/items/item-{index}.json"),
                    format!(
                        "/** @script */\n{{\"format_version\":\"1.20.0\",\"minecraft:item\":{{\"description\":{{\"identifier\":\"bench:i{index}\"}},\"components\":{{\"minecraft:max_stack_size\":{}}}}}}}",
                        index % 64 + 1
                    )
                    .into_bytes(),
                )
            })
            .collect(),
    )
}

/// A project with these files and one JavaScript transformer, `@script`.
fn fixture(transformer: &str, mut inputs: Vec<(String, Vec<u8>)>) -> Fixture {
    let modules = inputs.len() as u64;
    inputs.extend([
        (
            "salp/extensions/bench/manifest.json".to_owned(),
            br#"{"id":"bench","name":"bench","version":"1.0.0","contributes":{"transformers":[{"name":"script","path":"./transformer.js","formats":["json"]}]}}"#.to_vec(),
        ),
        (
            "salp/extensions/bench/transformer.js".to_owned(),
            transformer.as_bytes().to_vec(),
        ),
    ]);
    Fixture {
        source: Arc::new(MemFs::with_files(inputs)),
        modules,
        config: salp_project_config::parse_project_config(
            r#"{
                "name": "scripts",
                "packs": { "behaviorPack": "BP" },
                "salp": { "build": { "loaders": [{ "name": "json", "include": ["**/*.json"] }] } }
            }"#,
        )
        .unwrap(),
    }
}

fn script_benches(c: &mut Criterion) {
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let mut group = c.benchmark_group("scripts");
    group.sample_size(10);
    for (name, fixture) in [
        (
            "edit-one-field",
            "export function apply(path, value) { value.format_version = '1.21.0'; return value; }",
            false,
        ),
        (
            "read-keys-unchanged",
            "export function apply(path, value) { Object.keys(value['minecraft:entity'].components); return null; }",
            false,
        ),
        (
            "read-every-value",
            "export function apply(path, value) { let n = 0; for (const c of Object.values(value['minecraft:entity'].components)) n += c.value; value.total = n; return value; }",
            false,
        ),
        (
            "unused-dependency",
            "export function apply(path, value) { value.format_version = '1.21.0'; return value; }",
            true,
        ),
        (
            "used-dependency",
            "import { dependency } from '@salplabs/build'; export function apply(path, value, args, options) { value.base = dependency(args[0])['format_version']; return value; }",
            true,
        ),
    ]
    .map(|(name, transformer, with_dependency)| {
        (name, script_fixture(transformer, with_dependency))
    })
    .into_iter()
    .chain([("1000-small-files", many_files_fixture())])
    {
        group.throughput(Throughput::Elements(fixture.modules));
        group.bench_function(name, |b| {
            b.iter_batched(
                || {
                    let plugins = runtime
                        .block_on(salp_std::PluginRegistry::load(fixture.source.as_ref()))
                        .unwrap();
                    salp_std::BuiltinPipeline::with_plugins(plugins)
                },
                |pipeline| {
                    runtime
                        .block_on(build_with_config(
                            fixture.source.clone(),
                            Arc::new(MemFs::new()),
                            &fixture.config,
                            options(),
                            &pipeline,
                        ))
                        .unwrap();
                },
                BatchSize::LargeInput,
            )
        });
    }
    group.finish();
}

criterion_group!(benches, script_benches);
criterion_main!(benches);
