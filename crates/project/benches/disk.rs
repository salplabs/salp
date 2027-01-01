//! Builds on the native filesystem, where publishing and reading sources cost
//! more than compiling them. Every case opens a fresh session, as a CLI run
//! does; process startup is left out.

use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use camino::{Utf8Path, Utf8PathBuf};
use criterion::{criterion_group, criterion_main, BatchSize, Criterion};
use salp_fs::{MemFs, NativeFs};
use salp_project::{mcaddon_files, BuildOptions, ProjectBuildHost};
use salp_project_config::{
    parse_project_config, BuildMode, ProjectConfig, TargetEntry, TargetName, TargetPlan,
    TargetResolver,
};

struct Project {
    dir: tempfile::TempDir,
    config: ProjectConfig,
}

impl Project {
    fn root(&self) -> &Path {
        self.dir.path()
    }
}

const MANIFEST: &str = r#"{"format_version":2,"header":{"name":"B","uuid":"11111111-1111-4111-8111-111111111111","version":[1,0,0]},"modules":[{"type":"data","uuid":"22222222-2222-4222-8222-222222222222","version":[1,0,0]}]}"#;
const RP_MANIFEST: &str = r#"{"format_version":2,"header":{"name":"R","uuid":"33333333-3333-4333-8333-333333333333","version":[1,0,0]},"modules":[{"type":"resources","uuid":"44444444-4444-4444-8444-444444444444","version":[1,0,0]}]}"#;

/// Old enough that the trusted source inventory may vouch for it.
fn age(path: &Path) {
    std::fs::File::options()
        .write(true)
        .open(path)
        .unwrap()
        .set_modified(SystemTime::now() - Duration::from_secs(60))
        .unwrap();
}

/// Age every file and folder below `dir`.
fn age_tree(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries {
        let path = entry.unwrap().path();
        if path.is_dir() {
            age_tree(&path);
        } else {
            age(&path);
        }
    }
    // Windows can't open a folder as a file to set its time; stamps there
    // only follow the files.
    #[cfg(unix)]
    std::fs::File::open(dir)
        .unwrap()
        .set_modified(SystemTime::now() - Duration::from_secs(60))
        .unwrap();
}

fn write(root: &Path, path: &str, bytes: &[u8]) {
    let path = root.join(path);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, bytes).unwrap();
    age(&path);
}

/// Age `dir` and every folder below it, as a project untouched for a while.
fn age_folders(dir: &Path) {
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            age_folders(&path);
        }
    }
    #[cfg(unix)]
    std::fs::File::open(dir)
        .unwrap()
        .set_modified(SystemTime::now() - Duration::from_secs(60))
        .unwrap();
}

/// `files` JSON entities, `textures` 64 KiB textures, `sounds` 4 MiB sounds
/// and `scripts` TypeScript files.
fn project(files: usize, textures: usize, sounds: usize, scripts: usize) -> Project {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(root, "BP/manifest.json", MANIFEST.as_bytes());
    write(root, "RP/manifest.json", RP_MANIFEST.as_bytes());
    for index in 0..files {
        let entity =
            format!(r#"{{"id":{index},"components":{{"minecraft:health":{{"value":{index}}}}}}}"#);
        write(
            root,
            &format!("BP/entities/entity-{index}.json"),
            entity.as_bytes(),
        );
    }
    let texture = (0..64 * 1024).map(|byte| byte as u8).collect::<Vec<_>>();
    for index in 0..textures {
        let mut bytes = texture.clone();
        bytes.rotate_left(index);
        write(root, &format!("RP/textures/t{index}.png"), &bytes);
    }
    for index in 0..sounds {
        let mut bytes = vec![0u8; 4 * 1024 * 1024];
        bytes[index] = 1;
        write(root, &format!("RP/sounds/s{index}.ogg"), &bytes);
    }
    for index in 0..scripts {
        let script = format!("export const value{index}: number = {index};\n");
        write(
            root,
            &format!("BP/scripts/script-{index}.ts"),
            script.as_bytes(),
        );
    }
    for pack in ["BP", "RP"] {
        age_folders(&root.join(pack));
    }
    let config = parse_project_config(
        r#"{"name":"bench","packs":{"behaviorPack":"BP","resourcePack":"RP"},
            "salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]},{"name":"script","include":["**/*.ts"], "options": {"bundle": false}}]}}}"#,
    )
    .unwrap();
    Project { dir, config }
}

async fn build(project: &Project, pipeline: &salp_std::BuiltinPipeline, no_cache: bool) {
    let fs = Arc::new(NativeFs::new(project.root()));
    let mut session = ProjectBuildHost::open(
        fs.clone(),
        fs,
        &project.config,
        BuildOptions {
            mode: BuildMode::Production,
            targets: TargetPlan::folder("target/release"),
            no_cache,
            ..BuildOptions::default()
        },
    )
    .await
    .unwrap();
    session.build(pipeline).await.unwrap();
}

/// The export path: build into memory, version the entries and zip them once.
async fn export(project: &Project, pipeline: &salp_std::BuiltinPipeline) -> usize {
    let output = Arc::new(MemFs::new());
    let mut session = ProjectBuildHost::open(
        Arc::new(NativeFs::new(project.root())),
        output.clone(),
        &project.config,
        BuildOptions {
            mode: BuildMode::Production,
            targets: TargetPlan::folder("target/export"),
            no_cache: true,
            ..BuildOptions::default()
        },
    )
    .await
    .unwrap();
    session.build(pipeline).await.unwrap();
    let files = mcaddon_files(output.as_ref(), Utf8Path::new("target/export"))
        .await
        .unwrap();
    let (allocation, _) = salp_export::Channel {
        label: "bench",
        history: salp_export::History::State(None),
        minimum: None,
    }
    .assign_one(&files)
    .unwrap();
    let sealed = salp_export::finalize_files(files, &allocation, None).unwrap();
    salp_export::write_zip(&sealed, salp_export::ZipOptions::default())
        .unwrap()
        .len()
}

fn clean(project: &Project) {
    for folder in ["target", "salp/.local/cache"] {
        let _ = std::fs::remove_dir_all(project.root().join(folder));
    }
}

fn disk_benches(c: &mut Criterion) {
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let pipeline = salp_std::BuiltinPipeline::new();
    let mut group = c.benchmark_group("disk");
    group.sample_size(20);
    for (name, files, textures, sounds, scripts) in [
        ("plain-250", 250, 0, 0, 0),
        ("assets-250+200x64KiB", 250, 200, 0, 0),
        ("sounds-50+8x4MiB", 50, 0, 8, 0),
        ("typescript-50", 0, 0, 0, 50),
    ] {
        let fixture = project(files, textures, sounds, scripts);
        group.bench_function(format!("fresh/{name}"), |b| {
            b.iter_batched(
                || clean(&fixture),
                |()| runtime.block_on(build(&fixture, &pipeline, true)),
                BatchSize::PerIteration,
            )
        });
        runtime.block_on(build(&fixture, &pipeline, false));
        // Outputs must be old too, or the build can't trust its own stamp:
        // age them, then build once more to record a stamp over old outputs.
        for folder in ["target", "salp/.local/cache"] {
            age_tree(&fixture.root().join(folder));
        }
        runtime.block_on(build(&fixture, &pipeline, false));
        group.bench_function(format!("unchanged/{name}"), |b| {
            b.iter(|| runtime.block_on(build(&fixture, &pipeline, false)))
        });
        let edited = if scripts > 0 {
            "BP/scripts/script-0.ts"
        } else {
            "BP/entities/entity-0.json"
        };
        let mut edit = 0usize;
        group.bench_function(format!("one-edit/{name}"), |b| {
            b.iter_batched(
                || {
                    edit += 1;
                    let text = if scripts > 0 {
                        format!("export const value0: number = {edit};\n")
                    } else {
                        format!(r#"{{"id":{edit}}}"#)
                    };
                    std::fs::write(fixture.root().join(edited), text).unwrap();
                },
                |()| runtime.block_on(build(&fixture, &pipeline, false)),
                BatchSize::PerIteration,
            )
        });
        group.bench_function(format!("export/{name}"), |b| {
            b.iter(|| runtime.block_on(export(&fixture, &pipeline)))
        });
    }
    // No unchanged build between publishing and editing. The first edit
    // verifies the settled outputs, subsequent edits should only stat them.
    for files in [200, 4000] {
        let fixture = project(files, 0, 0, 0);
        runtime.block_on(build(&fixture, &pipeline, false));
        age_tree(&fixture.root().join("target"));
        let mut edit = 0usize;
        for case in ["successive-edits", "first-check"] {
            group.bench_function(format!("{case}/{files}"), |b| {
                b.iter_batched(
                    || {
                        if case == "first-check" {
                            // Repeat the first inspection of aged outputs without
                            // rebuilding the fixture or disturbing its ownership.
                            let path = fixture
                                .root()
                                .join("salp/.local/cache/build/production.outputs");
                            let saved = std::fs::read(&path).unwrap();
                            let mut saved = salp_cache::ownership::decode(&saved).unwrap();
                            saved
                                .entries
                                .values_mut()
                                .for_each(|owned| owned.time = None);
                            let entries = saved.entries.iter();
                            let entries = entries.map(|(path, owned)| (path.as_str(), *owned));
                            std::fs::write(path, salp_cache::ownership::encode(entries)).unwrap();
                        }
                        edit += 1;
                        std::fs::write(
                            fixture.root().join("BP/entities/entity-0.json"),
                            format!(r#"{{"id":{edit}}}"#),
                        )
                        .unwrap();
                    },
                    |()| runtime.block_on(build(&fixture, &pipeline, false)),
                    BatchSize::PerIteration,
                )
            });
        }
    }
    group.finish();
}

/// Stands in for Minecraft's folder, inside the fixture.
struct Game;

impl TargetResolver for Game {
    fn resolve(&self, name: TargetName) -> Option<Utf8PathBuf> {
        (name == TargetName::Minecraft).then(|| "target/com.mojang".into())
    }
}

/// Builds into Minecraft's development folders, with and without a label on
/// the packs: a save in a session that stays open, as while watching, and in
/// a new process.
fn development_benches(c: &mut Criterion) {
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let pipeline = salp_std::BuiltinPipeline::new();
    let icon = include_bytes!("../../../apps/desktop/src-tauri/icons/128x128@2x.png");
    let mut group = c.benchmark_group("development");
    group.sample_size(50);
    for (name, label) in [("authored", None), ("branded", Some("dev"))] {
        let fixture = project(250, 0, 0, 0);
        let root = fixture.root();
        write(root, "RP/pack_icon.png", icon);
        for language in 0..10 {
            let text = (0..500)
                .map(|line| format!("item.demo:thing_{line}.name=Thing {line}\n"))
                .collect::<String>();
            let path = format!("RP/texts/l{language}_XX.lang");
            write(root, &path, format!("pack.name=Demo\n{text}").as_bytes());
        }
        age_folders(&root.join("RP"));
        let open = || async {
            let fs = Arc::new(NativeFs::new(fixture.root()));
            ProjectBuildHost::open(
                fs.clone(),
                fs,
                &fixture.config,
                BuildOptions {
                    targets: TargetPlan {
                        entries: vec![TargetEntry::Named(TargetName::Minecraft)],
                        label: label.map(str::to_owned),
                        resolver: Arc::new(Game),
                        ..TargetPlan::default()
                    },
                    ..BuildOptions::default()
                },
            )
            .await
            .unwrap()
        };
        let build = || async { open().await.build(&pipeline).await.unwrap() };
        group.bench_function(format!("fresh/{name}"), |b| {
            b.iter_batched(
                || clean(&fixture),
                |()| runtime.block_on(build()),
                BatchSize::PerIteration,
            )
        });
        // A new process only builds partially over outputs it can trust.
        for folder in ["target", "salp/.local/cache"] {
            age_tree(&root.join(folder));
        }
        runtime.block_on(build());
        let mut session = runtime.block_on(open());
        session.keep_first_build();
        runtime.block_on(session.build(&pipeline)).unwrap();
        let mut edit = 0usize;
        for (what, path) in [
            ("entity", "BP/entities/entity-0.json"),
            ("name", "BP/manifest.json"),
            ("icon", "RP/pack_icon.png"),
        ] {
            let mut save = || {
                edit += 1;
                let bytes = match what {
                    "entity" => format!(r#"{{"id":{edit}}}"#).into_bytes(),
                    "name" => MANIFEST
                        .replace(r#""B""#, &format!(r#""B{edit}""#))
                        .into_bytes(),
                    // Decoders ignore what follows the image.
                    _ => [icon.as_slice(), &edit.to_le_bytes()].concat(),
                };
                std::fs::write(root.join(path), bytes).unwrap();
            };
            let changed = [Utf8PathBuf::from(path)];
            group.bench_function(format!("save-{what}/{name}"), |b| {
                b.iter_batched(
                    &mut save,
                    |()| {
                        runtime
                            .block_on(session.rebuild(&changed, &pipeline))
                            .unwrap()
                    },
                    BatchSize::PerIteration,
                )
            });
            // The new process starts from what the session's saves left.
            runtime.block_on(build());
            group.bench_function(format!("one-edit-{what}/{name}"), |b| {
                b.iter_batched(
                    &mut save,
                    |()| runtime.block_on(build()),
                    BatchSize::PerIteration,
                )
            });
        }
    }
    group.finish();
}

criterion_group!(benches, disk_benches, development_benches);
criterion_main!(benches);
