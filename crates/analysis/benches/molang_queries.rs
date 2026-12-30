use std::hint::black_box;

use criterion::{criterion_group, criterion_main, BatchSize, Criterion};
use salp_analysis::queries::{molang_analysis, semantic_token_data, SalpDatabase, SourceFile};
use salsa::Setter;

fn features(db: &SalpDatabase, file: SourceFile) {
    let diagnostics = molang_analysis(db, file).parsed.diagnostics();
    black_box(diagnostics);
    black_box(diagnostics.is_empty());
    black_box(semantic_token_data(db, file, None, None));
}
fn benchmarks(c: &mut Criterion) {
    let source = "variable.x=math.sin(query.life_time)+1;".repeat(128);
    let mut group = c.benchmark_group("Molang queries");
    group.bench_function("cold", |b| {
        b.iter_batched(
            || {
                let db = SalpDatabase::default();
                let file =
                    SourceFile::new(&db, "bench.molang".into(), source.clone().into(), false);
                (db, file)
            },
            |(db, file)| features(&db, file),
            BatchSize::SmallInput,
        )
    });
    let mut db = SalpDatabase::default();
    let file = SourceFile::new(&db, "bench.molang".into(), source.clone().into(), false);
    features(&db, file);
    group.bench_function("warm", |b| b.iter(|| features(&db, file)));
    let edited = format!("{source}variable.y=2;");
    let mut alternate = false;
    group.bench_function("edit", |b| {
        b.iter(|| {
            alternate = !alternate;
            file.set_revision(&mut db).to(if alternate {
                edited.clone().into()
            } else {
                source.clone().into()
            });
            features(&db, file)
        })
    });
    group.finish();
}
criterion_group!(benches, benchmarks);
criterion_main!(benches);
