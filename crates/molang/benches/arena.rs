include!("../tests/support/corpus.rs");
use criterion::{criterion_group, BatchSize, Criterion};
use std::hint::black_box;
const ASSIGNMENT: &str = "variable.x=math.sin(query.life_time)+2;return variable.x;";

fn benchmarks(c: &mut Criterion) {
    let sources = inputs();
    let mut group = c.benchmark_group("arena");
    group.bench_function("parse_drop/corpus", |b| {
        b.iter(|| {
            for source in &sources {
                black_box(salp_molang::parse_expression(black_box(source)));
            }
        })
    });
    group.bench_function("editor/corpus", |bench| {
        bench.iter(|| {
            for source in &sources {
                black_box(salp_molang::parse(black_box(source)));
            }
        })
    });
    group.bench_function("editor/semantic_corpus", |bench| {
        bench.iter(|| {
            for source in &sources {
                let parsed = salp_molang::parse(black_box(source));
                black_box(parsed.semantic_spans());
            }
        })
    });
    group.bench_function("editor/semantic_assignment", |bench| {
        bench.iter(|| {
            let parsed = salp_molang::parse(black_box(ASSIGNMENT));
            black_box(parsed.semantic_spans());
        })
    });
    let source = ASSIGNMENT;
    group.bench_function("parse_drop/small", |b| {
        b.iter(|| black_box(salp_molang::parse_expression(black_box(source))))
    });
    group.bench_function("drop/corpus", |b| {
        b.iter_batched(
            || {
                sources
                    .iter()
                    .map(|s| salp_molang::parse_expression(s))
                    .collect::<Vec<_>>()
            },
            drop,
            BatchSize::SmallInput,
        )
    });
    for (label, input) in [("read", "variable.hand_bob"), ("assignment", source)] {
        group.bench_function(format!("variables/editor/{label}"), |bench| {
            bench.iter(|| {
                let ast = salp_molang::parse(black_box(input)).expression;
                for access in ast.variable_accesses() {
                    black_box(access);
                }
            })
        });
        group.bench_function(format!("variables/runtime/{label}"), |bench| {
            bench.iter(|| {
                let ast = salp_molang::parse_expression(black_box(input));
                for access in ast.variable_accesses() {
                    black_box(access);
                }
            })
        });
        group.bench_function(format!("variables/borrowed/{label}"), |bench| {
            bench.iter(|| {
                let ast = salp_molang::VariableExpression::parse(black_box(input));
                for access in ast.variable_accesses() {
                    black_box(access);
                }
            })
        });
    }
    let mixed = [
        "variable.hand_bob",
        "v.speed = q.speed * 2;",
        "v.x++",
        "v.x + v.y * v.z",
        "v.Mixed = 2;",
        "c.owning_entity->v.speed",
        "v.x = math.clamp(v.x, 0, 1);",
        "v.x ? v.y : v.z",
        "v.x = (v.y + 2) / 3;",
        source,
    ];
    group.bench_function("variables/borrowed/mixed", |bench| {
        bench.iter(|| {
            for input in mixed {
                let ast = salp_molang::VariableExpression::parse(black_box(input));
                for access in ast.variable_accesses() {
                    black_box(access);
                }
                if input.contains("->") {
                    black_box(ast.redirected_variable_accesses());
                }
            }
        })
    });
    group.finish();
}
criterion_group!(benches, benchmarks);
#[path = "support/alloc.rs"]
mod alloc;
fn main() {
    if std::env::var_os("SALP_ALLOCATIONS").is_some() {
        let sources = inputs();
        for (label, input) in [
            ("molang/variable_read", "variable.hand_bob"),
            ("molang/variable_assignment", ASSIGNMENT),
        ] {
            alloc::measure(label, || {
                let expression = salp_molang::VariableExpression::parse(black_box(input));
                for access in expression.variable_accesses() {
                    black_box(access);
                }
            });
        }
        alloc::measure("molang/small", || {
            black_box(salp_molang::parse_expression(ASSIGNMENT));
        });
        alloc::measure("molang/editor_corpus", || {
            for source in &sources {
                black_box(salp_molang::parse(source));
            }
        });
        alloc::measure("molang/corpus", || {
            for source in &sources {
                black_box(salp_molang::parse_expression(source));
            }
        });
    } else {
        benches();
    }
}
