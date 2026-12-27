//! The hand-off of a generator's outputs from a speculative build to the
//! editor index: publish, adopt, and the first completion that reads them.
//!
//! A generator emits `GENERATED` entities. Each round edits it in the editor
//! and runs the speculative cycle: prepare, publish, discard, then the index's
//! adoption and a `summon` completion listing the entities. Cases:
//! - `unchanged`: the edit leaves every output as it was;
//! - `one-changed`: one entity changes;
//! - `rotating`: every output gets a new path.
//!
//! Prints the median and p95 of each phase per case, and the heap the build
//! and editor still hold: grown while bounded caches fill, then per round.
//! `cargo bench --locked -p salp_service --bench generated_adoption`

use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicIsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use salp_fs::MemFs;
use salp_project::{BuildChange, BuildOptions, MemoryOutputState, ProjectBuildHost};
use salp_project_config::BuildMode;

struct Counting;
static LIVE: AtomicIsize = AtomicIsize::new(0);
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        LIVE.fetch_add(layout.size() as isize, Ordering::Relaxed);
        unsafe { System.alloc(layout) }
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        LIVE.fetch_sub(layout.size() as isize, Ordering::Relaxed);
        unsafe { System.dealloc(ptr, layout) }
    }
    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        LIVE.fetch_add(size as isize - layout.size() as isize, Ordering::Relaxed);
        unsafe { System.realloc(ptr, layout, size) }
    }
}
#[global_allocator]
static ALLOCATOR: Counting = Counting;

const GENERATED: usize = 1000;
const ROUNDS: usize = 60;
/// Rounds after which the editor's bounded caches have filled.
const SETTLED: usize = 30;
const GENERATOR: &str = "BP/scripts/entities.gen.js";
const FUNCTION: &str = "BP/functions/spawn.mcfunction";
const ROOT: &str = "file:///workspace";
const CONFIG: &str = r#"{
    "name": "generated",
    "namespace": "demo",
    "packs": { "behaviorPack": "BP" },
    "salp": { "build": { "loaders": [
        { "name": "generator", "include": ["**/*.gen.js"] },
        { "name": "json", "include": ["**/*.json"] }
    ] } }
}"#;

#[derive(Clone, Copy, PartialEq)]
enum Case {
    Unchanged,
    OneChanged,
    Rotating,
}

/// The generator for `round`: `Unchanged` differs only in a comment,
/// `OneChanged` in entity 0, `Rotating` in every output path.
fn generator(case: Case, round: usize) -> String {
    let (prefix, revision) = match case {
        Case::Unchanged => (String::from("gen"), 0),
        Case::OneChanged => (String::from("gen"), round),
        Case::Rotating => (format!("gen{round}"), 0),
    };
    format!(
        r#"// round {round}
const files = new Collection();
for (let index = 0; index < {GENERATED}; index++) {{
  const components = {{}};
  for (let component = 0; component < 12; component++) {{
    components["minecraft:c" + component] = {{ value: component, tags: ["a", "b", "c"] }};
  }}
  files.add(
    "BP/entities/{prefix}-" + index + ".json",
    {{ format_version: "1.21.0", "minecraft:entity": {{ description: {{ identifier: "demo:e" + index, is_spawnable: true, is_summonable: true }}, components, revision: index === 0 ? {revision} : 0 }} }},
    ["@extend(./base.json)"]
  );
}}
export default files;"#
    )
}

const BASE: &str = r#"{"minecraft:entity":{"components":{"minecraft:health":{"value":20}}}}"#;
const SUMMON: &str = "summon demo:";

struct Phases {
    prepare: Vec<Duration>,
    publish: Vec<Duration>,
    adopt: Vec<Duration>,
    complete: Vec<Duration>,
}

fn stat(samples: &mut [Duration]) -> String {
    samples.sort();
    let at = |q: f64| samples[((samples.len() - 1) as f64 * q).round() as usize];
    format!("{:>9.3?} / {:>9.3?}", at(0.5), at(0.95))
}

fn main() {
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let pipeline = salp_std::BuiltinPipeline::new();
    let config = salp_project_config::parse_project_config(CONFIG).unwrap();
    println!(
        "{:<12} {:>21} {:>21} {:>21} {:>21}   (median / p95)",
        "case", "prepare", "publish", "adopt", "completion"
    );
    for case in [Case::Unchanged, Case::OneChanged, Case::Rotating] {
        salp_std::reset_script_hosts();
        let source = Arc::new(MemFs::with_files([
            (GENERATOR.to_owned(), generator(case, 0).into_bytes()),
            ("BP/entities/base.json".to_owned(), BASE.as_bytes().to_vec()),
            (FUNCTION.to_owned(), SUMMON.as_bytes().to_vec()),
        ]));
        let (_, mut build) = runtime
            .block_on(ProjectBuildHost::start(
                source,
                Arc::new(MemFs::new()),
                &config,
                BuildOptions {
                    mode: BuildMode::Debug,
                    targets: salp_project_config::TargetPlan::folder("out"),
                    memory_outputs: Some(Arc::new(MemoryOutputState::default())),
                    no_cache: true,
                    ..Default::default()
                },
                &pipeline,
            ))
            .unwrap();
        let store = salp_analysis::ArtifactStore::new();
        let config_source: Arc<str> = CONFIG.into();
        build.share_artifacts(Arc::clone(&store));
        let mut analysis = salp_analysis::Analysis::try_new().unwrap();
        analysis.share_artifacts(Arc::clone(&store), Some("bench".into()));
        analysis
            .install_project(salp_analysis::WorkspaceSnapshot {
                root_uri: ROOT.into(),
                config_source: CONFIG.into(),
                files: [
                    (GENERATOR, generator(case, 0)),
                    ("BP/entities/base.json", BASE.to_owned()),
                    (FUNCTION, SUMMON.to_owned()),
                ]
                .into_iter()
                .map(|(path, source)| salp_analysis::WorkspaceFileEntry {
                    bytes: None,
                    path: path.into(),
                    source: source.into(),
                })
                .collect(),
                revision: 0,
            })
            .unwrap();
        let uri = format!("{ROOT}/{FUNCTION}");
        analysis.open_document(uri.clone(), "mcfunction".into(), 1, SUMMON.into(), false);
        let mut phases = Phases {
            prepare: Vec::new(),
            publish: Vec::new(),
            adopt: Vec::new(),
            complete: Vec::new(),
        };
        let (mut warm, mut settled) = (0, 0);
        for round in 1..=ROUNDS {
            let text = generator(case, round);
            let ticket = store.begin_outputs();
            let started = Instant::now();
            runtime.block_on(async {
                build
                    .apply_changes(&[BuildChange::SharedOverlay {
                        path: GENERATOR.into(),
                        source: text.as_str().into(),
                    }])
                    .await
                    .unwrap();
                build.prepare_build(&pipeline).await.unwrap();
            });
            let prepared = Instant::now();
            let (outputs, documents) = build.effective_outputs(false);
            store.publish_outputs(
                ticket,
                salp_analysis::OutputProvenance::Development {
                    config: Arc::clone(&config_source),
                    editor: Some("bench".into()),
                },
                outputs,
                &documents,
            );
            build.discard_prepared_build();
            let published = Instant::now();
            analysis.apply_workspace_file_change(GENERATOR, Some(&text), None);
            analysis.commit_project_now();
            let adopted = Instant::now();
            let (items, _) = analysis
                .completion_items_at(
                    &uri,
                    lsp_types::Position::new(0, SUMMON.len() as u32),
                    None,
                    false,
                )
                .unwrap();
            let completed = Instant::now();
            let generated = items
                .iter()
                .filter(|item| item.label.starts_with("demo:e"))
                .count();
            assert_eq!(
                generated, GENERATED,
                "round {round}: every generated entity completes"
            );
            // The first rounds warm caches and fill the editor once.
            if round > 2 {
                phases.prepare.push(prepared - started);
                phases.publish.push(published - prepared);
                phases.adopt.push(adopted - published);
                phases.complete.push(completed - adopted);
            }
            if round == 2 {
                warm = LIVE.load(Ordering::Relaxed);
            }
            if round == SETTLED {
                settled = LIVE.load(Ordering::Relaxed);
            }
        }
        let name = match case {
            Case::Unchanged => "unchanged",
            Case::OneChanged => "one-changed",
            Case::Rotating => "rotating",
        };
        println!(
            "{name:<12} {} {} {} {}",
            stat(&mut phases.prepare),
            stat(&mut phases.publish),
            stat(&mut phases.adopt),
            stat(&mut phases.complete),
        );
        let mib = |bytes: isize| bytes as f64 / (1 << 20) as f64;
        println!(
            "{:<12} heap +{:.1} MiB by round {SETTLED}, then {:.1} KiB per round",
            "",
            mib(settled - warm),
            (LIVE.load(Ordering::Relaxed) - settled) as f64 / 1024.0 / (ROUNDS - SETTLED) as f64
        );
    }
}
