//! Whole-file formatting, including parsing, path classification, schema
//! lookup, embedded language parsing, ordering and rendering.
use criterion::{criterion_group, criterion_main, Criterion, Throughput};
use salp_analysis::format_source;
use salp_json::Indent;
use std::hint::black_box;

fn bench(c: &mut Criterion) {
    let mut group = c.benchmark_group("format_source");
    let plain = (0..256)
        .map(|i| format!(r#""item{i}":[1,2,3]"#))
        .collect::<Vec<_>>()
        .join(",");
    let keys = (0..256)
        .rev()
        .map(|i| format!(r#""{i}":[1,2,3]"#))
        .collect::<Vec<_>>()
        .join(",");
    let timeline = (0..256)
        .rev()
        .map(|i| format!(r#""{i}":["v.x=q.life_time*{i}+1;","/tag  @s   add demo"]"#))
        .collect::<Vec<_>>()
        .join(",");
    let script = "p.runCommand('tag  @s   add demo');p.playAnimation('demo',{stopExpression:'q.life_time>1'});\n".repeat(256);
    let cases = [
        ("plain", "settings.json", format!("{{{plain}}}"), "item0"),
        (
            "keyframes",
            "BP/animations/demo.json",
            format!(
                r#"{{"animations":{{"animation.demo":{{"bones":{{"root":{{"position":{{{keys}}}}}}}}}}}}}"#
            ),
            r#""0""#,
        ),
        (
            "timeline",
            "BP/animations/demo.json",
            format!(r#"{{"animations":{{"animation.demo":{{"timeline":{{{timeline}}}}}}}}}"#),
            "v.x = q.life_time * 0 + 1;",
        ),
        ("script", "BP/scripts/main.ts", script, "q.life_time > 1"),
    ];
    // One fresh process per first-use sample. Fixture generation and CLI
    // startup are outside the timer. Criterion below measures steady state.
    if let Ok(case) = std::env::var("SALP_BENCH_FIRST_FORMAT") {
        let (_, path, source, marker) = cases
            .iter()
            .find(|row| row.0 == case)
            .expect("unknown fixture");
        let start = std::time::Instant::now();
        let pretty = format_source(path, source, Indent::Tab).unwrap().unwrap();
        let elapsed = start.elapsed();
        assert!(pretty.contains(marker));
        eprintln!("first format {case} {elapsed:?}");
        group.finish();
        return;
    }
    for (name, path, source, marker) in cases {
        let pretty = format_source(path, &source, Indent::Tab).unwrap().unwrap();
        assert!(pretty.contains(marker), "{name}: expected {marker}");
        if name == "timeline" || name == "script" {
            assert!(pretty.contains("tag @s add demo"));
        }
        if name == "keyframes" || name == "timeline" {
            assert!(pretty.find("\"0\"").unwrap() < pretty.find("\"255\"").unwrap());
        }
        assert_eq!(
            format_source(path, &pretty, Indent::Tab).unwrap().unwrap(),
            pretty
        );
        for (case, text) in [("input", &source), ("formatted", &pretty)] {
            group.throughput(Throughput::Bytes(text.len() as u64));
            group.bench_function(format!("{name}/{case}"), |b| {
                b.iter(|| {
                    format_source(black_box(path), black_box(text), Indent::Tab)
                        .unwrap()
                        .unwrap()
                })
            });
        }
    }
    group.finish();
}
criterion_group!(benches, bench);
criterion_main!(benches);
