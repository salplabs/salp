//! Native edit cost: an `@extend`
//! of a parsed file by a small dependency, encoded for release, through the
//! whole-value path it replaced and through edited values over the arena.
use std::hint::black_box;
use std::sync::Arc;

use criterion::{criterion_group, criterion_main, Criterion};
use salp_json::{EditSource, EditedValue, JsonDocument, JsonRead, JsonWriteOptions};
use salp_pipeline::{deep_merge_into, stringify_json, ArrayMerge};
use salp_project_config::BuildMode;

/// An entity-like file of roughly `members` × 100 bytes.
fn file(members: usize) -> Arc<JsonDocument> {
    let body = (0..members)
        .map(|index| {
            format!(
                r#""minecraft:component_{index}": {{"value": {index}, "list": [1, 2, 3], "nested": {{"flag": true, "name": "value {index}"}}}}"#
            )
        })
        .collect::<Vec<_>>()
        .join(",");
    Arc::new(JsonDocument::parse(format!(
        r#"{{"format_version": "1.21.0", "minecraft:entity": {{"description": {{"identifier": "demo:a"}}, "components": {{{body}}}}}}}"#
    )))
}

fn dependency() -> Arc<JsonDocument> {
    Arc::new(JsonDocument::parse(
        r#"{"minecraft:entity": {"description": {"is_spawnable": true}, "components": {"minecraft:health": {"value": 20, "max": 20}, "minecraft:component_3": {"value": 99}}}}"#,
    ))
}

fn release() -> JsonWriteOptions {
    JsonWriteOptions {
        pretty: false,
        omit_root_schema: true,
    }
}

fn edits(c: &mut Criterion) {
    let dependency = dependency();
    let mut group = c.benchmark_group("extend");
    for (name, members) in [("10KB", 100), ("1MB", 10_000)] {
        let file = file(members);
        group.bench_function(format!("value/{name}"), |b| {
            b.iter(|| {
                let mut value = file.root().unwrap().to_value();
                deep_merge_into(&mut value, dependency.root().unwrap(), ArrayMerge::Concat);
                black_box(stringify_json(&value, BuildMode::Production).len())
            });
        });
        group.bench_function(format!("edited/{name}"), |b| {
            b.iter(|| {
                let mut edited = EditedValue::document(Arc::clone(&file));
                edited.merge(EditSource::document(&dependency), false);
                black_box(edited.to_json_string(release()).len())
            });
        });
        group.bench_function(format!("edited-merge-only/{name}"), |b| {
            b.iter(|| {
                let mut edited = EditedValue::document(Arc::clone(&file));
                edited.merge(EditSource::document(&dependency), false);
                black_box(edited.opened_len())
            });
        });
        group.bench_function(format!("value-merge-only/{name}"), |b| {
            b.iter(|| {
                let mut value = file.root().unwrap().to_value();
                deep_merge_into(&mut value, dependency.root().unwrap(), ArrayMerge::Concat);
                black_box(JsonRead::object_len(&value))
            });
        });
    }
    group.finish();

    let mut group = c.benchmark_group("lang-import");
    let lang: Arc<str> = (0..20_000)
        .map(|index| format!("demo.key_{index}=Value {index}\n"))
        .collect::<String>()
        .into();
    let base: Arc<str> = "demo.base=Base\n".into();
    group.bench_function("string/600KB", |b| {
        b.iter(|| {
            let mut text = String::from(lang.as_ref());
            text.push_str(&base);
            black_box(text.len())
        });
    });
    group.bench_function("segments/600KB", |b| {
        b.iter(|| {
            let mut text = salp_pipeline::LangText::shared(Arc::clone(&lang));
            text.extend(&salp_pipeline::LangText::shared(Arc::clone(&base)));
            black_box(text.len())
        });
    });
    group.finish();
}

criterion_group!(benches, edits);
criterion_main!(benches);
