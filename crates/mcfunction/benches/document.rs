//! Whole-document work an editor repeats on every change: parsing,
//! validating and highlighting a realistic function file.
use std::hint::black_box;

use criterion::{criterion_group, criterion_main, Criterion, Throughput};
use salp_mcfunction::{CommandAst, CommandDocument, CommandSyntax, McfunctionLanguageService};

const LINES: &[&str] = &[
    "# Spawn setup and per-tick logic",
    "execute as @a[tag=player,scores={mana=10..}] at @s run particle minecraft:basic_flame_particle ~ ~1 ~",
    "scoreboard players add @s mana 1",
    "tellraw @a {\"rawtext\":[{\"text\":\"Hello \"},{\"selector\":\"@s\"}]}",
    "setblock ~ ~-1 ~ stone_button [\"facing_direction\"=1]",
    "give @p diamond_sword 1 0 {\"minecraft:can_destroy\":{\"blocks\":[\"grass\"]}}",
    "execute if entity @e[type=zombie,r=10] run summon lightning_bolt ~ ~ ~",
    "tp @s ^ ^ ^2",
    "function demo/tick",
    "effect @a[m=survival] speed 10 1 true # inline note",
];

fn document(lines: usize) -> String {
    let mut source = String::new();
    for index in 0..lines {
        source.push_str(LINES[index % LINES.len()]);
        source.push('\n');
    }
    source
}

fn ensure_bedrock_data() {
    salp_bedrock_data::bedrock_data().expect("Bedrock data; run `cargo bedrock-data`");
}

fn benchmarks(c: &mut Criterion) {
    ensure_bedrock_data();
    let service = McfunctionLanguageService::default();
    let source = document(1000);
    let mut group = c.benchmark_group("mcfunction_document");
    group.throughput(Throughput::Bytes(source.len() as u64));
    group.bench_function("parse_lines_1000", |b| {
        b.iter(|| {
            for line in black_box(&source).lines() {
                black_box(CommandSyntax::parse(line));
            }
        })
    });
    group.bench_function("parse_document_1000", |b| {
        b.iter(|| black_box(CommandAst::parse(black_box(source.as_str()))))
    });
    group.bench_function("diagnostics_1000", |b| {
        b.iter(|| black_box(service.diagnostics(black_box(&source))))
    });
    group.bench_function("semantic_tokens_1000", |b| {
        b.iter(|| black_box(service.semantic_tokens(black_box(&source))))
    });
    group.finish();

    let unique: String = (0..1000)
        .map(|i| match i % 4 {
            0 => format!("execute as @a[tag=team_{i}] at @s run function game/room_{i}\n"),
            1 => format!("scoreboard players set player_{i} points {i}\n"),
            2 => format!("setblock {i} 64 ~ minecraft:stone\n"),
            _ => format!("tellraw @s {{\"rawtext\":[{{\"text\":\"Room {i} 🌳\"}}]}}\n"),
        })
        .collect();
    let index = CommandDocument::new(&unique);
    let mut group = c.benchmark_group("mcfunction_unique");
    group.bench_function("parse", |b| {
        b.iter(|| black_box(CommandDocument::new(black_box(&unique))))
    });
    group.bench_function("diagnostics", |b| {
        b.iter(|| black_box(service.diagnostics(black_box(&unique))))
    });
    group.bench_function("highlight_retained", |b| {
        b.iter(|| black_box(service.semantic_tokens_with_index(&unique, &index, None)))
    });
    group.bench_function("json_retained", |b| {
        b.iter(|| black_box(service.embedded_json_arguments(&unique, &index)))
    });
    let window = Some((750, 769));
    group.bench_function("highlight_window", |b| {
        b.iter(|| black_box(service.semantic_tokens_for_range(&unique, window)))
    });
    group.bench_function("highlight_window_retained", |b| {
        b.iter(|| black_box(service.semantic_tokens_with_index(&unique, &index, window)))
    });
    group.finish();

    let mut group = c.benchmark_group("mcfunction_structured");
    for depth in [1, 16, 56] {
        let items = (0..256)
            .map(|index| format!(r#"{{"text":"message {index}"}}"#))
            .collect::<Vec<_>>()
            .join(",");
        let line = format!(
            "tellraw @a {}{}{}",
            r#"{"rawtext":["#.repeat(depth),
            items,
            "]}".repeat(depth)
        );
        group.throughput(Throughput::Bytes(line.len() as u64));
        group.bench_function(format!("nested_{depth}"), |b| {
            b.iter(|| black_box(CommandSyntax::parse(black_box(&line))))
        });
    }
    group.finish();
}

criterion_group!(benches, benchmarks);
criterion_main!(benches);
