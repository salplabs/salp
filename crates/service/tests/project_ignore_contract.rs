//! Every walk that admits project files must honor the one project-wide
//! ignore policy ([`salp_workspace::ProjectIgnore`]). A new entry point that
//! keeps its own ignore list belongs in this contract.
#![cfg(all(not(target_arch = "wasm32"), feature = "build", feature = "language"))]

use camino::{Utf8Path, Utf8PathBuf};
use salp_fs::{NativeFs, ProjectFs};
use salp_project::{BuildOptions, ProjectBuildHost};
use salp_workspace::{ProjectIgnore, SourceExclusions, WorkspaceSources};
use std::collections::BTreeSet;
use std::sync::Arc;

const ENTITY: &str =
    r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:e"}}}"#;

/// Paths every scope sees: authored sources, Dash output at the root and
/// inside a pack, gitignored output, and an ignored-but-required dependency.
const FILES: &[&str] = &[
    "BP/entities/source.json",
    "BP/scripts/main.ts",
    "BP/builds/inside_pack.json",
    "BP/out/gitignored.json",
    "builds/dist/demo BP/entities/generated.json",
    "builds/dev/demo BP/scripts/main.js",
    "out/generated.json",
    "node_modules/@minecraft/server/index.d.ts",
];

/// Files added after the initial capture, observed by incremental paths.
const LATE_FILES: &[&str] = &[
    "BP/entities/late.json",
    "BP/builds/late.json",
    "BP/out/late.json",
    "builds/dist/demo BP/entities/late.json",
];

struct Fixture {
    _dir: tempfile::TempDir,
    root: std::path::PathBuf,
    fs: NativeFs,
    config_source: String,
    config: salp_project_config::ProjectConfig,
}

impl Fixture {
    fn new(dash: bool) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_owned();
        let compiler = if dash {
            r#","compiler":{"plugins":[]}"#
        } else {
            ""
        };
        let config_source =
            format!(r#"{{"name":"contract","packs":{{"behaviorPack":"./BP"}}{compiler}}}"#);
        let write = |path: &str, contents: &str| {
            let path = root.join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, contents).unwrap();
        };
        write("config.json", &config_source);
        write(".gitignore", "out/\nnode_modules\n");
        for path in FILES {
            let contents = match *path {
                path if path.ends_with(".json") => ENTITY,
                // Script capture resolves only the packages a script names.
                "BP/scripts/main.ts" => "import '@minecraft/server';",
                _ => "",
            };
            write(path, contents);
        }
        let config = salp_project_config::parse_project_config(&config_source).unwrap();
        Self {
            fs: NativeFs::new(&root),
            root,
            _dir: dir,
            config_source,
            config,
        }
    }

    fn add_late_files(&self) {
        for path in LATE_FILES {
            let path = self.root.join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, ENTITY).unwrap();
        }
    }

    async fn ignore(&self) -> ProjectIgnore {
        ProjectIgnore::load(&self.fs, Some(&self.config)).await
    }

    fn root_uri(&self) -> String {
        salp_lsp::file_uri(&self.root)
    }
}

/// Admitted paths per entry point, in a stable order for failure output.
async fn admitted(fixture: &Fixture) -> Vec<(&'static str, BTreeSet<String>)> {
    let fs = &fixture.fs;
    let config = &fixture.config;
    let paths = |paths: Vec<Utf8PathBuf>| paths.into_iter().map(|p| p.to_string()).collect();
    let mut scopes = Vec::new();

    scopes.push((
        "discover_source_files",
        paths(
            salp_workspace::discover_source_files(fs, config)
                .await
                .unwrap(),
        ),
    ));
    scopes.push((
        "discover_search_files",
        paths(
            salp_workspace::discover_search_files(fs)
                .await
                .unwrap()
                .files
                .into_iter()
                .map(|file| file.path)
                .collect(),
        ),
    ));
    scopes.push((
        "typescript sources",
        salp_typescript::load_sources_with_config(fs, None, Some(&fixture.config_source), false)
            .await
            .unwrap()
            .files
            .into_keys()
            .collect(),
    ));
    let snapshot = salp_lsp::capture(
        &WorkspaceSources::default(),
        fs,
        &fixture.root_uri(),
        salp_lsp::CapturePolicy::packs(Utf8Path::new("config.json"), false),
        &|_, _| {},
    )
    .await
    .unwrap();
    scopes.push((
        "language snapshot",
        snapshot.files.into_iter().map(|file| file.path).collect(),
    ));

    let source_fs: Arc<dyn ProjectFs> = Arc::new(NativeFs::new(&fixture.root));
    let (_, build) = ProjectBuildHost::start(
        source_fs,
        Arc::new(salp_fs::MemFs::new()),
        config,
        BuildOptions::default(),
        &salp_std::BuiltinPipeline::new(),
    )
    .await
    .unwrap();
    scopes.push((
        "build inventory",
        build
            .inventory()
            .keys()
            .map(|path| path.to_string())
            .collect(),
    ));

    fixture.add_late_files();
    let all_files = fs.walk_files(Utf8Path::new("")).await.unwrap();
    let planned = all_files
        .iter()
        .map(|path| {
            let kind = salp_analysis::WorkspaceInput::builtin(path);
            (path.clone(), Some(1), kind)
        })
        .filter(|(_, _, kind)| !matches!(kind, salp_analysis::WorkspaceInput::Skip))
        .collect();
    let excluded = SourceExclusions::new(fs, Some(config)).await;
    scopes.push((
        "watched file reload",
        salp_lsp::load_watched_file_batch(
            &Arc::new(WorkspaceSources::default()),
            fs,
            Utf8Path::new("config.json"),
            &excluded,
            planned,
            true,
        )
        .await
        .into_iter()
        .map(|(path, _, _)| path.to_string())
        .collect(),
    ));
    scopes.push((
        "build directory rescan",
        paths(build.directory_changes(Utf8Path::new("")).await.unwrap()),
    ));
    scopes
}

fn assert_no_scope_admits(
    scopes: &[(&str, BTreeSet<String>)],
    ignore: &ProjectIgnore,
    label: &str,
) {
    for (scope, paths) in scopes {
        let leaked = paths
            .iter()
            .filter(|path| ignore.excludes(Utf8Path::new(path)))
            .collect::<Vec<_>>();
        assert!(
            leaked.is_empty(),
            "{label}: {scope} admitted ignored paths {leaked:?}"
        );
    }
}

fn scope<'a>(scopes: &'a [(&str, BTreeSet<String>)], name: &str) -> &'a BTreeSet<String> {
    &scopes.iter().find(|(scope, _)| *scope == name).unwrap().1
}

#[tokio::test]
async fn dash_projects_exclude_builds_and_gitignored_paths_from_every_scope() {
    let fixture = Fixture::new(true);
    let ignore = fixture.ignore().await;
    let scopes = admitted(&fixture).await;
    assert_no_scope_admits(&scopes, &ignore, "dash");
    for (scope, paths) in &scopes {
        assert!(
            !paths
                .iter()
                .any(|path| path.split('/').any(|part| part == "builds")),
            "dash: {scope} admitted Dash output {paths:?}"
        );
    }
    // Policy must not starve scopes of authored inputs or dependency types.
    assert!(scope(&scopes, "language snapshot").contains("BP/entities/source.json"));
    assert!(
        scope(&scopes, "typescript sources").contains("node_modules/@minecraft/server/index.d.ts")
    );
    assert!(scope(&scopes, "build directory rescan").contains("BP/entities/late.json"));
}

#[tokio::test]
async fn projects_without_compiler_keep_builds_but_exclude_gitignored_paths() {
    let fixture = Fixture::new(false);
    let ignore = fixture.ignore().await;
    let scopes = admitted(&fixture).await;
    assert_no_scope_admits(&scopes, &ignore, "non-dash");
    for (scope, paths) in &scopes {
        assert!(
            !paths.iter().any(|path| path.contains("out/")),
            "non-dash: {scope} admitted gitignored output {paths:?}"
        );
    }
    for name in [
        "discover_source_files",
        "language snapshot",
        "build inventory",
    ] {
        assert!(
            scope(&scopes, name).contains("BP/builds/inside_pack.json"),
            "non-dash: {name} dropped builds/ without a compiler key"
        );
    }
    assert!(scope(&scopes, "typescript sources").contains("builds/dev/demo BP/scripts/main.js"));
    assert!(scope(&scopes, "build directory rescan").contains("BP/builds/late.json"));
}
