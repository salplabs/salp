//! Compare deep-cloning custom-component maps into schema contexts vs Arc share.
use std::collections::{BTreeMap, BTreeSet};
use std::hint::black_box;
use std::sync::Arc;

use criterion::{criterion_group, criterion_main, BenchmarkId, Criterion, Throughput};
use salp_bedrock_catalog::{BedrockProjectSettings, BedrockSchemaContext, PackRoots};

fn large_components(kinds: usize, names_per_kind: usize) -> BTreeMap<String, BTreeSet<String>> {
    let mut components = BTreeMap::new();
    for kind in 0..kinds {
        let mut names = BTreeSet::new();
        for name in 0..names_per_kind {
            names.insert(format!("demo:component_{kind}_{name}"));
        }
        components.insert(format!("kind_{kind}"), names);
    }
    components
}

fn build_owned(components: &BTreeMap<String, BTreeSet<String>>) -> BedrockSchemaContext {
    BedrockSchemaContext::new(
        BedrockProjectSettings::default(),
        Default::default(),
        PackRoots::default(),
        None,
        Arc::new(components.clone()),
    )
}

fn build_shared(components: &Arc<BTreeMap<String, BTreeSet<String>>>) -> BedrockSchemaContext {
    BedrockSchemaContext::new(
        BedrockProjectSettings::default(),
        Default::default(),
        PackRoots::default(),
        None,
        Arc::clone(components),
    )
}

fn schema_context_components(c: &mut Criterion) {
    let mut group = c.benchmark_group("schema_context_components");
    for &(kinds, names) in &[(8usize, 64), (32, 128), (64, 256)] {
        let owned = large_components(kinds, names);
        let shared = Arc::new(owned.clone());
        let entries = kinds * names;
        group.throughput(Throughput::Elements(entries as u64));
        group.bench_with_input(
            BenchmarkId::new("deep_clone_into_context", entries),
            &owned,
            |b, components| b.iter(|| black_box(build_owned(components))),
        );
        group.bench_with_input(
            BenchmarkId::new("arc_share_into_context", entries),
            &shared,
            |b, components| b.iter(|| black_box(build_shared(components))),
        );
    }
    group.finish();
}

criterion_group!(benches, schema_context_components);
criterion_main!(benches);
