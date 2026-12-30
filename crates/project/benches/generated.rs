//! Builds whose outputs a generator script creates, as virtual files: a cold
//! build, a rebuild where the generator changes one of its files, and the
//! speculative host's cycle (overlay, prepare, publish, discard).

use std::sync::Arc;

use camino::{Utf8Path, Utf8PathBuf};
use criterion::{criterion_group, criterion_main, BatchSize, Criterion};
use salp_fs::{MemFs, ProjectFs};
use salp_project::{BuildChange, BuildOptions, MemoryOutputState, ProjectBuildHost};
use salp_project_config::BuildMode;

const GENERATED: usize = 1000;
const GENERATOR: &str = "BP/scripts/entities.gen.js";

/// A generator emitting `GENERATED` entities that each extend an authored
/// base; `changed` differs in entity 0 only.
fn generator(changed: u64) -> String {
    format!(
        r#"const files = new Collection();
for (let index = 0; index < {GENERATED}; index++) {{
  const components = {{}};
  for (let component = 0; component < 12; component++) {{
    components["minecraft:c" + component] = {{ value: component, tags: ["a", "b", "c"] }};
  }}
  files.add(
    "BP/entities/gen-" + index + ".json",
    {{ format_version: "1.21.0", "minecraft:entity": {{ description: {{ identifier: "demo:e" + index }}, components, revision: index === 0 ? {changed} : 0 }} }},
    ["@extend(./base.json)"]
  );
}}
export default files;"#
    )
}

fn source() -> Arc<MemFs> {
    Arc::new(MemFs::with_files([
        (GENERATOR.to_owned(), generator(0).into_bytes()),
        (
            "BP/entities/base.json".to_owned(),
            br#"{"minecraft:entity":{"components":{"minecraft:health":{"value":20}}}}"#.to_vec(),
        ),
    ]))
}

const CONFIG: &str = r#"{
    "name": "generated",
    "packs": { "behaviorPack": "BP" },
    "salp": { "build": { "loaders": [
        { "name": "generator", "include": ["**/*.gen.js"] },
        { "name": "json", "include": ["**/*.json"] }
    ] } }
}"#;

fn options(mode: BuildMode) -> BuildOptions {
    BuildOptions {
        mode,
        targets: salp_project_config::TargetPlan::folder("out"),
        memory_outputs: Some(Arc::new(MemoryOutputState::default())),
        no_cache: true,
        ..Default::default()
    }
}

fn benches(c: &mut Criterion) {
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let pipeline = salp_std::BuiltinPipeline::new();
    let config = salp_project_config::parse_project_config(CONFIG).unwrap();
    let start = |source: Arc<MemFs>, mode| {
        // A new session starts with fresh script modules, as hosts do.
        salp_std::reset_script_hosts();
        runtime
            .block_on(ProjectBuildHost::start(
                source,
                Arc::new(MemFs::new()),
                &config,
                options(mode),
                &pipeline,
            ))
            .unwrap()
    };

    c.bench_function("generated/full/1000", |b| {
        b.iter_batched(
            source,
            |source| start(source, BuildMode::Production),
            BatchSize::SmallInput,
        )
    });

    c.bench_function("generated/rebuild-one-changed/1000", |b| {
        let source = source();
        let (_, mut session) = start(source.clone(), BuildMode::Production);
        let mut changed = 0u64;
        b.iter(|| {
            changed += 1;
            runtime
                .block_on(async {
                    source
                        .write(Utf8Path::new(GENERATOR), generator(changed).as_bytes())
                        .await
                        .unwrap();
                    session
                        .rebuild(&[Utf8PathBuf::from(GENERATOR)], &pipeline)
                        .await
                })
                .unwrap();
        });
    });

    c.bench_function("generated/speculative-overlay/1000", |b| {
        let (_, mut session) = start(source(), BuildMode::Debug);
        let store = salp_source::ArtifactStore::new();
        let config_source: Arc<str> = CONFIG.into();
        session.share_artifacts(Arc::clone(&store));
        let mut previous: std::collections::HashMap<String, salp_source::Revision> =
            Default::default();
        let mut kept = (0usize, 0usize);
        let mut changed = 0u64;
        b.iter(|| {
            changed += 1;
            let ticket = store.begin_outputs();
            runtime.block_on(async {
                session
                    .apply_changes(&[BuildChange::SharedOverlay {
                        path: GENERATOR.into(),
                        source: generator(changed).into(),
                    }])
                    .await
                    .unwrap();
                session.prepare_build(&pipeline).await.unwrap();
            });
            let (outputs, documents) = session.effective_outputs(false);
            // Outputs the index gets back as the same allocation, which it
            // adopts without comparing or parsing text.
            kept.0 += outputs
                .iter()
                .filter(|output| {
                    previous
                        .get(&output.path)
                        .is_some_and(|text| text.same(&output.text))
                })
                .count();
            kept.1 += outputs.len();
            previous = outputs
                .iter()
                .map(|output| (output.path.clone(), output.text.clone()))
                .collect();
            store.publish_outputs(
                ticket,
                salp_source::OutputProvenance::Development {
                    config: Arc::clone(&config_source),
                    editor: Some("bench".into()),
                },
                outputs,
                &documents,
            );
            session.discard_prepared_build();
        });
        eprintln!(
            "speculative-overlay: {} of {} published outputs kept their text allocation",
            kept.0, kept.1
        );
    });
}

criterion_group! {
    name = generated;
    config = Criterion::default().sample_size(20);
    targets = benches
}
criterion_main!(generated);
