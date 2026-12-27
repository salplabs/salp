use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use camino::{Utf8Path, Utf8PathBuf};
use criterion::{criterion_group, criterion_main, BatchSize, Criterion, Throughput};
use salp_fs::{MemFs, NativeFs, ProjectFs};
use salp_project::{build_with_config, BuildOptions, MemoryOutputState, ProjectBuildHost};
use salp_project_config::BuildMode;
use salp_workspace::discover_pack_files;

struct Fixture {
    source: Arc<MemFs>,
    output: Arc<MemFs>,
    config: salp_project_config::ProjectConfig,
}

fn fixture(files: usize, with_dependencies: bool, with_contents: bool) -> Fixture {
    let mut inputs = Vec::with_capacity(files);
    for index in 0..files {
        let path = format!("BP/entities/entity-{index}.json");
        let content = if with_dependencies && index > 0 {
            format!("/** @extend(./entity-0.json) */\n{{\"id\":{index}}}")
        } else {
            format!("{{\"id\":{index}}}")
        };
        inputs.push((path, content.into_bytes()));
    }
    let mut fixture = Fixture {
        source: Arc::new(MemFs::with_files(inputs)),
        output: Arc::new(MemFs::new()),
        config: salp_project_config::parse_project_config(
            r#"{
                "name": "benchmark",
                "packs": { "behaviorPack": "BP" },
                "salp": { "build": { "loaders": [{ "name": "json", "include": ["**/*.json"] }] } }
            }"#,
        )
        .unwrap(),
    };
    if with_contents {
        fixture.config.salp.build.finalizers = Some(vec![salp_project_config::FinalizerConfig {
            name: "packContents".into(),
            packs: None,
            files: None,
            options: None,
        }]);
    }
    fixture
}

fn typescript_fixture(files: usize, salt: usize) -> Fixture {
    let inputs = (0..files)
        .map(|index| {
            (
                format!("BP/scripts/script-{index}.ts"),
                format!("export const value{index}: number = {};\n", index + salt).into_bytes(),
            )
        })
        .collect::<Vec<_>>();
    Fixture {
        source: Arc::new(MemFs::with_files(inputs)),
        output: Arc::new(MemFs::new()),
        config: salp_project_config::parse_project_config(
            r#"{
                "name": "typescript-benchmark",
                "packs": { "behaviorPack": "BP" },
                "salp": { "build": { "loaders": [{ "name": "script", "include": ["**/*.ts"], "options": {"bundle": false} }] } }
            }"#,
        )
        .unwrap(),
    }
}

fn binary_fixture(files: usize, asset: Vec<u8>) -> Fixture {
    let mut inputs = (0..files)
        .map(|index| {
            (
                format!("BP/entities/entity-{index}.json"),
                format!("{{\"id\":{index}}}").into_bytes(),
            )
        })
        .collect::<Vec<_>>();
    inputs.push(("RP/textures/large.bin".into(), asset));
    Fixture {
        source: Arc::new(MemFs::with_files(inputs)),
        output: Arc::new(MemFs::new()),
        config: salp_project_config::parse_project_config(
            r#"{
                "name": "binary-benchmark",
                "packs": { "behaviorPack": "BP", "resourcePack": "RP" },
                "salp": { "build": { "loaders": [{ "name": "json", "include": ["**/*.json"] }] } }
            }"#,
        )
        .unwrap(),
    }
}

fn options(memory_outputs: Option<Arc<MemoryOutputState>>) -> BuildOptions {
    options_with(memory_outputs, false, false)
}

fn options_with(
    memory_outputs: Option<Arc<MemoryOutputState>>,
    no_cache: bool,
    profile: bool,
) -> BuildOptions {
    BuildOptions {
        mode: BuildMode::Production,
        targets: salp_project_config::TargetPlan::folder("out"),
        strict: false,
        memory_outputs,
        profile,
        trust_output: false,
        no_cache,
        overwrite: Vec::new(),
        evaluate_only: false,
    }
}

fn leaf_scaling_bench(
    c: &mut Criterion,
    runtime: &tokio::runtime::Runtime,
    pipeline: &salp_std::BuiltinPipeline,
    group_name: &str,
    no_cache: bool,
    profile: bool,
) {
    let mut incremental = c.benchmark_group(group_name);
    incremental.sample_size(20);
    for size in [250usize, 1_000, 10_000] {
        // Element count is project size for Criterion throughput labels only;
        // the timed work should stay near-constant in |dirty|.
        incremental.throughput(Throughput::Elements(size as u64));
        incremental.bench_function(format!("n-{size}"), |b| {
            let fixture = fixture(size, false, false);
            let memory = Arc::new(MemoryOutputState::default());
            let (_, mut session) = runtime
                .block_on(ProjectBuildHost::start(
                    fixture.source.clone(),
                    fixture.output,
                    &fixture.config,
                    options_with(Some(memory), no_cache, profile),
                    pipeline,
                ))
                .unwrap();
            let leaf = Utf8PathBuf::from(format!("BP/entities/entity-{}.json", size - 1));
            let mut value = 0u64;
            b.iter(|| {
                value = value.wrapping_add(1);
                let result = runtime
                    .block_on(async {
                        fixture
                            .source
                            .write(&leaf, format!("{{\"id\":{value}}}").as_bytes())
                            .await
                            .unwrap();
                        session.rebuild(std::slice::from_ref(&leaf), pipeline).await
                    })
                    .unwrap();
                if profile {
                    std::hint::black_box(result.stats.profile);
                }
            });
        });
    }
    incremental.finish();
}

fn large_json_fixture() -> Fixture {
    let mut inputs = Vec::new();
    let blob = "x".repeat(64 * 1024);
    inputs.push((
        "BP/entities/base.json".to_owned(),
        format!("{{\"blob\":\"{blob}\"}}").into_bytes(),
    ));
    for index in 1..50 {
        inputs.push((
            format!("BP/entities/entity-{index}.json"),
            format!("/** @extend(./base.json) */\n{{\"id\":{index}}}").into_bytes(),
        ));
    }
    Fixture {
        source: Arc::new(MemFs::with_files(inputs)),
        output: Arc::new(MemFs::new()),
        config: salp_project_config::parse_project_config(
            r#"{
                "name": "large-json",
                "packs": { "behaviorPack": "BP" },
                "salp": { "build": { "loaders": [{ "name": "json", "include": ["**/*.json"] }] } }
            }"#,
        )
        .unwrap(),
    }
}

fn native_builds(criterion: &mut Criterion, runtime: &tokio::runtime::Runtime) {
    let pipeline = salp_std::BuiltinPipeline::new();
    let config = binary_fixture(0, Vec::new()).config;
    let inputs = (0..250)
        .map(|index| {
            (
                format!("BP/entities/entity-{index}.json"),
                format!("{{\"id\":{index}}}").into_bytes(),
            )
        })
        .collect::<Vec<_>>();
    let setup = |count: usize| {
        let directory = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(directory.path().join("BP/entities")).unwrap();
        for (path, bytes) in &inputs[..count] {
            std::fs::write(directory.path().join(path), bytes).unwrap();
        }
        let disk = Arc::new(NativeFs::new(directory.path()));
        (directory, disk)
    };
    let build = |source: Arc<dyn ProjectFs>, output: Arc<dyn ProjectFs>| {
        runtime
            .block_on(build_with_config(
                source,
                output,
                &config,
                options(None),
                &pipeline,
            ))
            .unwrap()
    };
    let mut fresh = criterion.benchmark_group("native/fresh");
    fresh.sample_size(10);
    for count in [16, 50, 100, 250] {
        fresh.bench_function(format!("plain-{count}"), |bench| {
            bench.iter_batched_ref(
                || setup(count),
                |(_, disk)| {
                    assert_eq!(build(disk.clone(), disk.clone()).files_written, count);
                },
                BatchSize::PerIteration,
            )
        });
    }
    fresh.finish();
    let texture_pack = || {
        let (directory, disk) = setup(32);
        let textures = directory.path().join("RP/textures");
        std::fs::create_dir_all(&textures).unwrap();
        let mut bytes = vec![0xff; 256 * 1024];
        for index in 0..32 {
            bytes[1] = index;
            std::fs::write(textures.join(format!("texture-{index}.bin")), &bytes).unwrap();
        }
        (directory, disk)
    };
    let mut textures = criterion.benchmark_group("native/texture-pack");
    textures.sample_size(10);
    textures.bench_function("fresh", |bench| {
        bench.iter_batched_ref(
            texture_pack,
            |(_, disk)| assert_eq!(build(disk.clone(), disk.clone()).files_written, 64),
            BatchSize::PerIteration,
        );
    });
    textures.bench_function("unchanged", |bench| {
        let (_directory, disk) = texture_pack();
        assert_eq!(build(disk.clone(), disk.clone()).files_written, 64);
        bench.iter(|| {
            let stats = build(disk.clone(), disk.clone());
            assert_eq!((stats.files_cached, stats.files_written), (64, 0));
        });
    });
    textures.finish();
    let setup = || setup(inputs.len());
    let mut group = criterion.benchmark_group("native/plain-250");
    group.sample_size(10);
    for (name, disk_source, disk_output) in [
        ("fresh-memory-output", true, false),
        ("fresh-memory-source", false, true),
    ] {
        group.bench_function(name, |bench| {
            bench.iter_batched_ref(
                || {
                    let (directory, disk) = setup();
                    let source: Arc<dyn ProjectFs> = if disk_source {
                        disk.clone()
                    } else {
                        Arc::new(MemFs::with_files(inputs.clone()))
                    };
                    let output: Arc<dyn ProjectFs> = if disk_output {
                        disk
                    } else {
                        Arc::new(MemFs::new())
                    };
                    (directory, source, output)
                },
                |(_, source, output)| {
                    assert_eq!(
                        build(source.clone(), output.clone()).files_written,
                        inputs.len()
                    );
                },
                BatchSize::PerIteration,
            )
        });
    }
    group.bench_function("unchanged", |bench| {
        let (_directory, disk) = setup();
        assert_eq!(
            build(disk.clone(), disk.clone()).files_written,
            inputs.len()
        );
        bench.iter(|| {
            assert_eq!(build(disk.clone(), disk.clone()).files_cached, inputs.len());
        });
    });
    group.bench_function("one-edit", |bench| {
        let (directory, disk) = setup();
        assert_eq!(
            build(disk.clone(), disk.clone()).files_written,
            inputs.len()
        );
        let mut toggle = false;
        bench.iter_batched(
            || {
                toggle = !toggle;
                std::fs::write(
                    directory.path().join(&inputs[0].0),
                    if toggle {
                        br#"{"id":1}"#
                    } else {
                        br#"{"id":0}"#
                    },
                )
                .unwrap();
            },
            |()| {
                let stats = build(disk.clone(), disk.clone());
                assert_eq!(
                    (stats.files_written, stats.files_cached),
                    (1, inputs.len() - 1)
                );
            },
            BatchSize::PerIteration,
        );
    });
    group.finish();
}

fn build_benches(c: &mut Criterion) {
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let pipeline = salp_std::BuiltinPipeline::new();
    native_builds(c, &runtime);

    c.bench_function("discovery/10000-json", |b| {
        b.iter_batched(
            || fixture(10_000, false, false),
            |fixture| {
                runtime
                    .block_on(discover_pack_files(
                        fixture.source.as_ref(),
                        &fixture.config,
                    ))
                    .unwrap();
            },
            BatchSize::LargeInput,
        )
    });

    let full_build = |fixture: Fixture| {
        runtime
            .block_on(build_with_config(
                fixture.source,
                fixture.output,
                &fixture.config,
                options(None),
                &pipeline,
            ))
            .unwrap();
    };
    c.bench_function("full/plain-250", |b| {
        b.iter_batched(
            || fixture(250, false, false),
            full_build,
            BatchSize::SmallInput,
        )
    });

    // Fresh output with a persisted cache where one authored file changed.
    c.bench_function("cold/one-changed/plain-250", |b| {
        b.iter_batched(
            || {
                let fixture = fixture(250, false, false);
                runtime
                    .block_on(build_with_config(
                        fixture.source.clone(),
                        Arc::new(MemFs::new()),
                        &fixture.config,
                        options(None),
                        &pipeline,
                    ))
                    .unwrap();
                runtime
                    .block_on(
                        fixture
                            .source
                            .write(Utf8Path::new("BP/entities/entity-0.json"), b"{\"id\":-1}"),
                    )
                    .unwrap();
                fixture
            },
            |fixture| {
                runtime
                    .block_on(build_with_config(
                        fixture.source,
                        Arc::new(MemFs::new()),
                        &fixture.config,
                        options(None),
                        &pipeline,
                    ))
                    .unwrap();
            },
            BatchSize::SmallInput,
        )
    });

    c.bench_function("warm/full/plain-250", |b| {
        let fixture = fixture(250, false, false);
        b.iter(|| {
            runtime
                .block_on(build_with_config(
                    fixture.source.clone(),
                    fixture.output.clone(),
                    &fixture.config,
                    options(None),
                    &pipeline,
                ))
                .unwrap();
        });
    });

    let mut large = c.benchmark_group("large-project");
    large.sample_size(10);
    large.throughput(Throughput::Elements(10_000));
    large.bench_function("full/plain-10000", |b| {
        b.iter_batched(
            || fixture(10_000, false, false),
            full_build,
            BatchSize::LargeInput,
        )
    });
    large.finish();

    let mut corpus = c.benchmark_group("acceptance-corpus");
    corpus.sample_size(10);
    corpus.throughput(Throughput::Elements(1_000));
    corpus.bench_function("full/dependency-graph-1000", |b| {
        b.iter_batched(
            || fixture(1_000, true, false),
            full_build,
            BatchSize::LargeInput,
        )
    });
    corpus.throughput(Throughput::Elements(500));
    let typescript_salt = AtomicUsize::new(0);
    corpus.bench_function("full/typescript-500", |b| {
        b.iter_batched(
            || {
                let salt = typescript_salt.fetch_add(1, Ordering::Relaxed);
                typescript_fixture(500, salt)
            },
            full_build,
            BatchSize::LargeInput,
        )
    });
    corpus.throughput(Throughput::Bytes(256 * 1024));
    corpus.bench_function("full/binary-assets", |b| {
        b.iter_batched(
            || binary_fixture(250, vec![0x5a; 256 * 1024]),
            full_build,
            BatchSize::LargeInput,
        )
    });
    corpus.throughput(Throughput::Bytes(4 * 1024 * 1024));
    corpus.bench_function("full/binary-texture", |bench| {
        bench.iter_batched(
            || binary_fixture(250, vec![0xff; 4 * 1024 * 1024]),
            |fixture| {
                let stats = runtime
                    .block_on(build_with_config(
                        fixture.source,
                        fixture.output,
                        &fixture.config,
                        options(None),
                        &pipeline,
                    ))
                    .unwrap();
                assert_eq!(stats.files_written, 251);
            },
            BatchSize::PerIteration,
        )
    });
    corpus.finish();

    c.bench_function("full/dependencies-250", |b| {
        b.iter_batched(
            || fixture(250, true, false),
            full_build,
            BatchSize::SmallInput,
        )
    });

    let start_and_edit = |fixture: Fixture, path: &str| {
        let memory = Arc::new(MemoryOutputState::default());
        let (_, mut session) = runtime
            .block_on(ProjectBuildHost::start(
                fixture.source.clone(),
                fixture.output,
                &fixture.config,
                options(Some(memory)),
                &pipeline,
            ))
            .unwrap();
        runtime
            .block_on(async {
                fixture
                    .source
                    .write(Utf8Path::new(path), b"{\"id\":999}")
                    .await
                    .unwrap();
                session.rebuild(&[Utf8PathBuf::from(path)], &pipeline).await
            })
            .unwrap();
    };
    c.bench_function("dev/shared-dependency-and-finalizer-250", |b| {
        b.iter_batched(
            || fixture(250, true, true),
            |fixture| start_and_edit(fixture, "BP/entities/entity-0.json"),
            BatchSize::SmallInput,
        )
    });

    c.bench_function("dev/leaf-update-250", |b| {
        b.iter_batched(
            || fixture(250, false, false),
            |fixture| start_and_edit(fixture, "BP/entities/entity-249.json"),
            BatchSize::SmallInput,
        )
    });

    // Retain the session outside Criterion's iteration closure so this
    // benchmark measures the incremental rebuild itself rather than session
    // discovery/startup. The source value changes every iteration to keep the
    // leaf dirty while preserving a stable graph and output set.
    let rebuild_only = |c: &mut Criterion, name: &str, edit: &str, rebuild: &str| {
        c.bench_function(name, |b| {
            let fixture = fixture(250, false, false);
            let memory = Arc::new(MemoryOutputState::default());
            let (_, mut session) = runtime
                .block_on(ProjectBuildHost::start(
                    fixture.source.clone(),
                    fixture.output,
                    &fixture.config,
                    options(Some(memory)),
                    &pipeline,
                ))
                .unwrap();
            let mut value = 0u64;
            b.iter(|| {
                value = value.wrapping_add(1);
                runtime
                    .block_on(async {
                        fixture
                            .source
                            .write(
                                Utf8Path::new(edit),
                                format!("{{\"id\":{value}}}").as_bytes(),
                            )
                            .await
                            .unwrap();
                        session
                            .rebuild(&[Utf8PathBuf::from(rebuild)], &pipeline)
                            .await
                    })
                    .unwrap();
            });
        });
    };
    rebuild_only(
        c,
        "dev/rebuild-only/leaf-250",
        "BP/entities/entity-249.json",
        "BP/entities/entity-249.json",
    );

    // Scaling: leaf rebuild cost should stay near-flat as project size grows
    // when reverse indexes keep work proportional to the dirty set.
    leaf_scaling_bench(
        c,
        &runtime,
        &pipeline,
        "dev/rebuild-only/leaf-scaling",
        false,
        false,
    );
    leaf_scaling_bench(
        c,
        &runtime,
        &pipeline,
        "dev/rebuild-only/leaf-scaling-no-cache",
        true,
        false,
    );
    leaf_scaling_bench(
        c,
        &runtime,
        &pipeline,
        "dev/rebuild-only/leaf-scaling-profiled",
        true,
        true,
    );

    rebuild_only(
        c,
        "dev/directory-change/entities-250",
        "BP/entities/entity-0.json",
        "BP/entities",
    );

    c.bench_function("warm/full/profiled-plain-250", |b| {
        let fixture = fixture(250, false, false);
        b.iter(|| {
            let mut opts = options(None);
            opts.profile = true;
            let stats = runtime
                .block_on(build_with_config(
                    fixture.source.clone(),
                    fixture.output.clone(),
                    &fixture.config,
                    opts,
                    &pipeline,
                ))
                .unwrap();
            std::hint::black_box(stats.profile);
        });
    });

    c.bench_function("warm/full/large-json-dependencies-50", |bench| {
        let fixture = large_json_fixture();
        let build = || {
            runtime
                .block_on(build_with_config(
                    fixture.source.clone(),
                    fixture.output.clone(),
                    &fixture.config,
                    options(None),
                    &pipeline,
                ))
                .unwrap()
        };
        assert_eq!(build().files_written, 50);
        bench.iter(|| {
            let stats = build();
            assert_eq!((stats.files_cached, stats.files_written), (50, 0));
        });
    });

    c.bench_function("full/large-json-dependencies-50", |b| {
        b.iter_batched(large_json_fixture, full_build, BatchSize::SmallInput)
    });
}

criterion_group!(benches, build_benches);
criterion_main!(benches);
