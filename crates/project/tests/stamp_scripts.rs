//! Projects with scripts reuse and extend the last build too. Bundles look
//! outside the packs, so whatever changes there has to be noticed.
#![cfg(not(target_arch = "wasm32"))]

mod support;
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use camino::Utf8Path;
use salp_fs::{FsFuture, NativeFs, ProjectFs};
use salp_project::{BuildStats, ProjectBuildHost};
use salp_project_config::parse_project_config;
use salp_std::BuiltinPipeline;

const CONFIG: &str = r#"{"name":"test","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]},{"name":"script","include":["**/*.ts"]}]}}}"#;

/// Native filesystem that records which files were read.
struct ReadLog {
    inner: NativeFs,
    reads: Mutex<Vec<String>>,
}

impl ProjectFs for ReadLog {
    salp_fs::delegate_project_fs!(inner; write, metadata, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir);

    fn read_dir_with_links<'a>(
        &'a self,
        path: &'a Utf8Path,
    ) -> FsFuture<'a, (Vec<salp_fs::DirEntry>, bool)> {
        self.inner.read_dir_with_links(path)
    }

    fn canonicalize<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, camino::Utf8PathBuf> {
        self.inner.canonicalize(path)
    }

    fn read<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<u8>> {
        self.reads.lock().unwrap().push(path.to_string());
        self.inner.read(path)
    }
}

/// Written well before a build, so its metadata can prove that it is unchanged.
fn write(root: &Path, path: &str, text: &str) {
    let path = root.join(path);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, text).unwrap();
    std::fs::File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(SystemTime::now() - Duration::from_secs(60))
        .unwrap();
}

fn project() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(
        root,
        "BP/manifest.json",
        r#"{"format_version":2,"header":{"uuid":"11111111-1111-4111-8111-111111111111","version":[1,0,0]},"modules":[{"type":"script","language":"javascript","entry":"scripts/main.js","uuid":"22222222-2222-4222-8222-222222222222","version":[1,0,0]}]}"#,
    );
    for index in 0..8 {
        let path = format!("BP/entities/e{index}.json");
        write(root, &path, &format!(r#"{{"id":"e{index}"}}"#));
    }
    write(
        root,
        "node_modules/pkg/package.json",
        r#"{"name":"pkg","main":"index.js"}"#,
    );
    write(
        root,
        "node_modules/pkg/index.js",
        "export const pkg = \"installed-1\";\n",
    );
    write(
        root,
        "node_modules/pkg/other.js",
        "export const pkg = \"installed-other\";\n",
    );
    write(
        root,
        "BP/scripts/helper.ts",
        "export const helper = \"helper-1\";\n",
    );
    write(
        root,
        "BP/scripts/main.ts",
        "import { pkg } from \"pkg\";\nimport { helper } from \"./helper\";\nconsole.warn(pkg, helper);\n",
    );
    dir
}

/// Build in a new process's session, returning the pack files it read.
async fn try_build(root: &Path) -> Result<(BuildStats, Vec<String>), String> {
    let source = Arc::new(ReadLog {
        inner: NativeFs::new(root),
        reads: Mutex::default(),
    });
    let config = parse_project_config(CONFIG).unwrap();
    let output = Arc::new(NativeFs::new(root));
    let mut session = ProjectBuildHost::open(source.clone(), output, &config, support::options())
        .await
        .unwrap();
    let stats = session
        .build(&BuiltinPipeline::new())
        .await
        .map_err(|error| error.to_string())?;
    let mut reads = std::mem::take(&mut *source.reads.lock().unwrap());
    reads.retain(|path| path.starts_with("BP/"));
    reads.sort();
    reads.dedup();
    Ok((stats, reads))
}

async fn build(root: &Path) -> (BuildStats, Vec<String>) {
    try_build(root).await.unwrap()
}

fn outputs(root: &Path) -> BTreeMap<String, String> {
    fn visit(folder: &Path, base: &Path, found: &mut BTreeMap<String, String>) {
        for entry in std::fs::read_dir(folder).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                visit(&path, base, found);
            } else {
                let name = path.strip_prefix(base).unwrap().to_str().unwrap();
                found.insert(
                    salp_fs::normalize_slashes(name),
                    std::fs::read_to_string(&path).unwrap(),
                );
            }
        }
    }
    let mut found = BTreeMap::new();
    visit(&root.join("out"), &root.join("out"), &mut found);
    found
}

/// What the project builds to with nothing recorded.
async fn fresh_outputs(root: &Path) -> BTreeMap<String, String> {
    let copy = tempfile::tempdir().unwrap();
    copy_project(root, copy.path());
    build(copy.path()).await;
    outputs(copy.path())
}

fn copy_project(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap() {
        let path = entry.unwrap().path();
        let name = path.file_name().unwrap();
        if name == "out" || name == "salp" {
            continue;
        }
        let target = to.join(name);
        if path.is_symlink() {
            #[cfg(unix)]
            std::os::unix::fs::symlink(std::fs::read_link(&path).unwrap(), target).unwrap();
        } else if path.is_dir() {
            copy_project(&path, &target);
        } else {
            std::fs::copy(&path, target).unwrap();
        }
    }
}

const MANIFEST: &str = "BP/manifest.json";

/// Build after a change, which must give what a fresh build gives.
async fn build_like_fresh(root: &Path, change: &str) -> Vec<String> {
    let (_, reads) = build(root).await;
    assert_eq!(outputs(root), fresh_outputs(root).await, "after {change}");
    reads
}

/// Nothing changed since the last build, so this one reads only the manifest.
async fn assert_reused(root: &Path, change: &str) {
    let (stats, reads) = build(root).await;
    assert_eq!(reads, [MANIFEST], "after {change}");
    assert_eq!(stats.files_written, 0, "after {change}");
}

#[tokio::test]
async fn an_unchanged_project_with_scripts_reads_only_its_manifests() {
    let dir = project();
    let root = dir.path();
    let (_, reads) = build(root).await;
    assert_eq!(reads.len(), 11);
    assert!(outputs(root)["BP/scripts/main.js"].contains("installed-1"));
    assert_reused(root, "nothing").await;

    // Written again without a change: only the contents can tell.
    let package = root.join("node_modules/pkg/index.js");
    let text = std::fs::read(&package).unwrap();
    std::fs::write(&package, text).unwrap();
    assert_reused(root, "an equal package").await;
}

#[tokio::test]
async fn replacing_an_external_import_with_its_old_time_invalidates_the_bundle() {
    let dir = project();
    let root = dir.path();
    build(root).await;
    assert_reused(root, "unchanged import").await;
    let package = root.join("node_modules/pkg/index.js");
    let time = std::fs::metadata(&package).unwrap().modified().unwrap();
    let original = std::fs::read_to_string(&package).unwrap();
    std::fs::write(&package, original.replace("installed-1", "installed-2")).unwrap();
    std::fs::File::options()
        .write(true)
        .open(package)
        .unwrap()
        .set_modified(time)
        .unwrap();
    build_like_fresh(root, "a replacement with the same size and time").await;
    assert!(outputs(root)["BP/scripts/main.js"].contains("installed-2"));
    assert_reused(root, "rebuilt import").await;
}

#[tokio::test]
async fn whatever_a_bundle_would_find_outside_the_packs_triggers_a_build() {
    type Change = (&'static str, fn(&Path), Option<&'static str>);
    let changes: &[Change] = &[
        (
            "a package's code",
            |root| {
                write(
                    root,
                    "node_modules/pkg/index.js",
                    "export const pkg = \"installed-2\";\n",
                );
            },
            Some("installed-2"),
        ),
        (
            "a package's entry",
            |root| {
                let text = r#"{"name":"pkg","main":"other.js"}"#;
                write(root, "node_modules/pkg/package.json", text);
            },
            Some("installed-other"),
        ),
        (
            "a nearer node_modules",
            |root| {
                write(
                    root,
                    "BP/node_modules/pkg/index.js",
                    "export const pkg = \"nearer\";\n",
                );
            },
            Some("nearer"),
        ),
        (
            "a new tsconfig.json with an alias",
            |root| {
                write(root, "lib/pkg.ts", "export const pkg = \"aliased\";\n");
                let text = r#"{"compilerOptions":{"paths":{"pkg":["./lib/pkg.ts"]}}}"#;
                write(root, "tsconfig.json", text);
            },
            Some("aliased"),
        ),
    ];
    for (change, apply, expected) in changes {
        let dir = project();
        let root = dir.path();
        build(root).await;
        assert_reused(root, "the first build").await;
        apply(root);
        build_like_fresh(root, change).await;
        if let Some(expected) = expected {
            let bundle = &outputs(root)["BP/scripts/main.js"];
            assert!(bundle.contains(expected), "after {change}: {bundle}");
        }
        assert_reused(root, change).await;
    }
}

#[tokio::test]
async fn a_glob_sees_a_new_file_ignored_by_pack_discovery() {
    let dir = project();
    let root = dir.path();
    write(root, ".gitignore", "BP/scripts/features/nested/new.ts\n");
    write(
        root,
        "BP/scripts/main.ts",
        r#"console.log(import.meta.globEager("./features/**/*.ts"));"#,
    );
    write(
        root,
        "BP/scripts/features/nested/a.ts",
        "export const a = 1;",
    );
    #[cfg(unix)]
    for folder in ["BP/scripts/features", "BP/scripts/features/nested"] {
        std::fs::File::open(root.join(folder))
            .unwrap()
            .set_modified(SystemTime::now() - Duration::from_secs(60))
            .unwrap();
    }
    build(root).await;
    #[cfg(unix)]
    assert_reused(root, "unchanged glob").await;
    write(
        root,
        "BP/scripts/features/nested/new.ts",
        "export const added = 2;",
    );
    build(root).await;
    assert!(outputs(root)["BP/scripts/main.js"].contains("./features/nested/new.ts"));
}

#[tokio::test]
async fn a_removed_package_is_missed() {
    let dir = project();
    let root = dir.path();
    build(root).await;
    let package = root.join("node_modules/pkg");
    let away = root.join("pkg-away");
    std::fs::rename(&package, &away).unwrap();
    let built = try_build(root).await;
    let missing = built.is_err() || !outputs(root)["BP/scripts/main.js"].contains("installed-1");
    assert!(missing, "the old bundle was kept");
    std::fs::rename(&away, &package).unwrap();
    build_like_fresh(root, "putting it back").await;
    assert!(outputs(root)["BP/scripts/main.js"].contains("installed-1"));
}

#[cfg(unix)]
#[tokio::test]
async fn a_linked_package_that_points_elsewhere_triggers_a_build() {
    let dir = project();
    let root = dir.path();
    std::fs::remove_dir_all(root.join("node_modules/pkg")).unwrap();
    for version in ["one", "two"] {
        let folder = format!("store/{version}");
        write(
            root,
            &format!("{folder}/package.json"),
            r#"{"name":"pkg","main":"index.js"}"#,
        );
        let code = format!("export const pkg = \"linked-{version}\";\n");
        write(root, &format!("{folder}/index.js"), &code);
    }
    let link = root.join("node_modules/pkg");
    std::os::unix::fs::symlink("../store/one", &link).unwrap();
    build(root).await;
    assert!(outputs(root)["BP/scripts/main.js"].contains("linked-one"));
    assert_reused(root, "a linked package").await;
    std::fs::remove_file(&link).unwrap();
    std::os::unix::fs::symlink("../store/two", &link).unwrap();
    build_like_fresh(root, "another link").await;
    assert!(outputs(root)["BP/scripts/main.js"].contains("linked-two"));
}

#[tokio::test]
async fn dropping_a_scripts_last_import_restores_the_strict_warning() {
    let dir = project();
    let root = dir.path();
    std::fs::remove_file(root.join("BP/scripts/helper.ts")).unwrap();
    let config = parse_project_config(r#"{"name":"test","packs":{"behaviorPack":"BP","resourcePack":"RP"},"salp":{"build":{"loaders":["json","script"],"finalizers":[]}}}"#).unwrap();
    let open_strict = || async {
        let fs = Arc::new(NativeFs::new(root));
        let mut session = ProjectBuildHost::open(fs.clone(), fs, &config, support::options())
            .await
            .unwrap();
        session.set_strict(true);
        session
    };
    write(
        root,
        "RP/manifest.json",
        r#"{"modules":[{"type":"resources"}]}"#,
    );
    write(root, "RP/shared.ts", "console.log('shared');");
    write(
        root,
        "BP/scripts/main.ts",
        "import '../../RP/shared.ts'; console.log('entry');",
    );
    let pipeline = BuiltinPipeline::new();
    let mut session = open_strict().await;
    session.build(&pipeline).await.unwrap();
    write(root, "BP/scripts/main.ts", "console.log('entry');");
    session
        .apply_changes(&[salp_project::BuildChange::Upsert(
            "BP/scripts/main.ts".into(),
        )])
        .await
        .unwrap();
    for result in [
        open_strict().await.build(&pipeline).await,
        session.build(&pipeline).await,
    ] {
        assert!(
            matches!(result, Err(salp_project::BuildError::Strict { warnings })
            if warnings.iter().any(|warning| warning.contains("RP/shared.ts")))
        );
    }
}

#[tokio::test]
async fn a_change_inside_the_packs_builds_only_what_depends_on_it() {
    let dir = project();
    let root = dir.path();
    build(root).await;
    write(root, "BP/entities/e3.json", r#"{"id":"edited"}"#);
    let reads = build_like_fresh(root, "an entity").await;
    assert_eq!(reads, ["BP/entities/e3.json", MANIFEST]);
    assert_reused(root, "an entity").await;

    write(
        root,
        "BP/scripts/helper.ts",
        "export const helper = \"helper-2\";\n",
    );
    build_like_fresh(root, "a script").await;
    assert!(outputs(root)["BP/scripts/main.js"].contains("helper-2"));
    assert_reused(root, "a script").await;

    // The partial build passed on what the bundle found outside.
    write(
        root,
        "node_modules/pkg/index.js",
        "export const pkg = \"installed-2\";\n",
    );
    build_like_fresh(root, "a package after partial builds").await;
    assert!(outputs(root)["BP/scripts/main.js"].contains("installed-2"));

    // A script that starts to look somewhere new.
    write(
        root,
        "node_modules/late/index.js",
        "export const late = \"late-1\";\n",
    );
    write(
        root,
        "BP/scripts/main.ts",
        "import { late } from \"late\";\nconsole.warn(late);\n",
    );
    build_like_fresh(root, "a new import").await;
    assert_reused(root, "a new import").await;
    write(
        root,
        "node_modules/late/index.js",
        "export const late = \"late-2\";\n",
    );
    build_like_fresh(root, "the newly imported package").await;
    assert!(outputs(root)["BP/scripts/main.js"].contains("late-2"));
}

#[tokio::test]
async fn a_pack_file_is_an_output_exactly_while_no_bundle_holds_it() {
    let with = "import data from \"../entities/e3.json\";\nconsole.warn(data.id);\n";
    let without = "console.warn(\"alone\");\n";
    let edited = "import data from \"../entities/e3.json\";\nconsole.warn(\"again\", data.id);\n";
    for (change, before, after) in [
        ("a removed import", with, without),
        ("a new import", without, with),
        ("an edit that keeps the import", with, edited),
    ] {
        let dir = project();
        let root = dir.path();
        write(root, "BP/scripts/main.ts", before);
        build(root).await;
        write(root, "BP/scripts/main.ts", after);
        let reads = build_like_fresh(root, change).await;
        let bundled = after != without;
        let output = outputs(root).contains_key("BP/entities/e3.json");
        assert_ne!(output, bundled, "{change}");
        // Only a script that bundles the same files as before builds alone.
        let all = reads.contains(&"BP/entities/e0.json".to_owned());
        assert_eq!(all, after != edited, "{change}: {reads:?}");
    }
}

#[tokio::test]
async fn a_one_shot_build_never_takes_a_script_build_for_its_own() {
    let dir = project();
    let root = dir.path();
    build(root).await;
    write(
        root,
        "node_modules/pkg/index.js",
        "export const pkg = \"installed-2\";\n",
    );
    let config = parse_project_config(CONFIG).unwrap();
    let fs = Arc::new(NativeFs::new(root));
    salp_project::build_with_config(
        fs.clone(),
        fs,
        &config,
        support::options(),
        &BuiltinPipeline::new(),
    )
    .await
    .unwrap();
    assert!(outputs(root)["BP/scripts/main.js"].contains("installed-2"));
}

#[test]
fn windows_output_keys_use_project_separators() {
    let dir = tempfile::tempdir().unwrap();
    write(dir.path(), r"out/BP\scripts\main.js", "example");
    assert_eq!(outputs(dir.path())["BP/scripts/main.js"], "example");
}

#[tokio::test]
async fn export_cannot_reuse_a_generator_without_checking_its_imports() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(root, "shared/value.ts", "export const value = 1;");
    write(root, "BP/a.gen.ts", "import { Collection } from '@salplabs/build'; import { value } from '../shared/value'; const c = new Collection(); c.add('BP/a.json', { value }); export default c;");
    let config = parse_project_config(r#"{"name":"test","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"generator","include":["**/*.gen.ts"]},{"name":"json","include":["**/*.json"]}]}}}"#).unwrap();
    let fs = Arc::new(NativeFs::new(root));
    let pipeline = BuiltinPipeline::new();
    let mut session = ProjectBuildHost::open(fs.clone(), fs.clone(), &config, support::options())
        .await
        .unwrap();
    session.build(&pipeline).await.unwrap();
    assert!(outputs(root)["BP/a.json"].contains('1'));
    let sources = session.trusted_sources(&pipeline).await;
    write(root, "shared/value.ts", "export const value = 222;");
    if let Some(sources) = sources {
        let unchanged = salp_project::inputs_unchanged(fs.as_ref(), &config, &sources).await;
        assert!(unchanged.unwrap().is_none());
    }
}

/// Neither reads anything but its own file, so both are like plain JSON here.
#[tokio::test]
async fn debug_messages_and_single_scripts_are_recorded_too() {
    let config = CONFIG.replace(
        r#""include":["**/*.ts"]"#,
        r#""include":["**/*.ts"],"options":{"bundle":false}"#,
    );
    let config = parse_project_config(&config).unwrap();
    let build = async |root: &Path| {
        let fs = Arc::new(NativeFs::new(root));
        let pipeline = BuiltinPipeline::new();
        let mut session =
            ProjectBuildHost::open(fs.clone(), fs.clone(), &config, support::options())
                .await
                .unwrap();
        let stats = session.build(&pipeline).await.unwrap();
        (stats, session.trusted_sources(&pipeline).await)
    };
    let dir = project();
    let root = dir.path();
    let debug = |sound: &str| {
        write(
            root,
            "BP/animations/walk.json",
            &format!(
                r#"/* @debug */ {{"animations":{{"walk":{{"timeline":{{"0.0":["{sound}"]}}}}}}}}"#
            ),
        );
    };
    debug("step");
    let (_, sources) = build(root).await;
    assert!(outputs(root)["BP/animations/walk.json"].contains("step"));
    assert!(outputs(root).contains_key("BP/scripts/helper.js"));
    let sources = sources.expect("an export can be reused");
    let unchanged = salp_project::inputs_unchanged(&NativeFs::new(root), &config, &sources).await;
    assert!(unchanged.unwrap().is_some());
    let (stats, _) = build(root).await;
    assert_eq!(stats.files_written, 0);

    debug("jump");
    write(
        root,
        "BP/scripts/helper.ts",
        "export const helper = \"helper-2\";\n",
    );
    build(root).await;
    let copy = tempfile::tempdir().unwrap();
    copy_project(root, copy.path());
    build(copy.path()).await;
    assert_eq!(outputs(root), outputs(copy.path()));
    assert!(outputs(root)["BP/animations/walk.json"].contains("jump"));
    assert!(outputs(root)["BP/scripts/helper.js"].contains("helper-2"));
}

#[tokio::test]
async fn changed_ignore_rules_can_hide_a_new_script_candidate() {
    let dir = project();
    let root = dir.path();
    write(
        root,
        "BP/scripts/main.ts",
        "import { helper } from './helper.js'; console.log(helper);",
    );
    let fs = Arc::new(NativeFs::new(root));
    let config = parse_project_config(CONFIG).unwrap();
    let pipeline = BuiltinPipeline::new();
    let mut session = ProjectBuildHost::open(fs.clone(), fs.clone(), &config, support::options())
        .await
        .unwrap();
    session.build(&pipeline).await.unwrap();
    let sources = session.trusted_sources(&pipeline).await.unwrap();
    assert_reused(root, "unchanged rules").await;
    write(root, ".gitignore", "BP/scripts/helper.js\n");
    write(
        root,
        "BP/scripts/helper.js",
        "export const helper = 'winner';",
    );
    build_like_fresh(root, "an ignored file wins resolution").await;
    assert!(outputs(root)["BP/scripts/main.js"].contains("winner"));
    let unchanged = salp_project::inputs_unchanged(fs.as_ref(), &config, &sources).await;
    assert!(unchanged.unwrap().is_none());
}

/// Discovery leaves the link out, as its target is ignored. A bundle takes it.
#[cfg(unix)]
#[tokio::test]
async fn a_new_link_to_an_ignored_script_is_noticed() {
    let dir = project();
    let root = dir.path();
    write(root, ".gitignore", "BP/scripts/real.ts\n");
    write(root, "BP/scripts/real.ts", "export const dep = 'linked';");
    write(root, "BP/scripts/dep.js", "export const dep = 'written';");
    write(
        root,
        "BP/scripts/main.ts",
        "import { dep } from './dep'; console.log(dep);",
    );
    build(root).await;
    assert!(outputs(root)["BP/scripts/main.js"].contains("written"));
    assert_reused(root, "the first build").await;
    std::os::unix::fs::symlink("real.ts", root.join("BP/scripts/dep.ts")).unwrap();
    build_like_fresh(root, "a link to an ignored script").await;
    assert!(outputs(root)["BP/scripts/main.js"].contains("linked"));
}

/// The loader of a script that isn't bundled looks for the entry as well.
#[tokio::test]
async fn looking_for_an_entry_keeps_builds_reusable() {
    let dir = project();
    let root = dir.path();
    write(root, "BP/scripts/spare.ts", "export const spare = 1;");
    build(root).await;
    assert_reused(root, "the first build").await;
    write(root, "BP/scripts/spare.ts", "export const spare = 2;");
    build_like_fresh(root, "a script that isn't bundled").await;
    assert_reused(root, "a partial build without the entry").await;

    std::fs::remove_file(root.join("BP/scripts/main.ts")).unwrap();
    std::fs::create_dir(root.join("BP/scripts/main.ts")).unwrap();
    write(root, "BP/scripts/main.js", "console.log(1);");
    build_like_fresh(root, "a folder with the name of an entry").await;
    assert_reused(root, "a folder with the name of an entry").await;

    // A folder is no script, so the one beside it is the entry.
    std::fs::remove_dir(root.join("BP/scripts/main.ts")).unwrap();
    std::fs::remove_file(root.join("BP/scripts/main.js")).unwrap();
    std::fs::create_dir(root.join("BP/scripts/main.js")).unwrap();
    write(root, "BP/scripts/main.ts", "console.log(2);");
    build_like_fresh(root, "a folder in place of the entry").await;
    assert!(outputs(root).contains_key("BP/scripts/main.js"));
    std::fs::remove_dir(root.join("BP/scripts/main.js")).unwrap();
    build_like_fresh(root, "the folder is gone").await;
    assert!(outputs(root).contains_key("BP/scripts/main.js"));
}

#[cfg(unix)]
#[tokio::test]
async fn a_new_link_to_an_ignored_manifest_is_noticed() {
    let dir = project();
    let root = dir.path();
    write(root, ".gitignore", "BP/scripts/other.json\n");
    write(root, "BP/scripts/other.json", "{}");
    build(root).await;
    assert!(outputs(root).contains_key("BP/scripts/main.js"));
    assert_reused(root, "the first build").await;
    std::os::unix::fs::symlink("other.json", root.join("BP/scripts/manifest.json")).unwrap();
    build_like_fresh(root, "a link to an ignored manifest").await;
    assert!(!outputs(root).contains_key("BP/scripts/main.js"));
}

#[cfg(unix)]
#[tokio::test]
async fn a_link_in_place_of_an_empty_folder_is_noticed() {
    for path in ["BP/scripts/manifest.json", "BP/scripts/dep.js"] {
        let dir = project();
        let root = dir.path();
        write(root, ".gitignore", "BP/scripts/other.*\n");
        write(root, "BP/scripts/other.json", "{}");
        write(root, "BP/scripts/other.js", "export const dep = 'linked';");
        write(root, "BP/scripts/dep.ts", "export const dep = 'written';");
        write(
            root,
            "BP/scripts/main.ts",
            "import { dep } from './dep.js'; console.log(dep);",
        );
        std::fs::create_dir(root.join(path)).unwrap();
        build(root).await;
        assert!(outputs(root)["BP/scripts/main.js"].contains("written"));
        assert_reused(root, "the first build").await;
        std::fs::remove_dir(root.join(path)).unwrap();
        let other = Path::new("other").with_extension(Path::new(path).extension().unwrap());
        std::os::unix::fs::symlink(other, root.join(path)).unwrap();
        build_like_fresh(root, path).await;
        let main = outputs(root).remove("BP/scripts/main.js");
        assert!(!main.is_some_and(|main| main.contains("written")), "{path}");
    }
}

/// The manifest the loader looks for is a folder, which a glob lists as well.
/// Windows opens no folder to set its time.
#[cfg(unix)]
#[tokio::test]
async fn a_folder_that_is_listed_and_looked_for_stays_listed() {
    let dir = project();
    let root = dir.path();
    write(root, ".gitignore", "BP/scripts/manifest.json/new.ts\n");
    write(
        root,
        "BP/scripts/main.ts",
        r#"console.log(import.meta.globEager("./manifest.json/*.ts"));"#,
    );
    write(root, "BP/scripts/manifest.json/a.ts", "export const a = 1;");
    std::fs::File::open(root.join("BP/scripts/manifest.json"))
        .unwrap()
        .set_modified(SystemTime::now() - Duration::from_secs(60))
        .unwrap();
    build(root).await;
    write(root, "BP/entities/e0.json", r#"{"id":"edited"}"#);
    let (_, reads) = build(root).await;
    assert!(reads.len() < 5, "a partial build: {reads:?}");
    write(
        root,
        "BP/scripts/manifest.json/new.ts",
        "export const added = 2;",
    );
    build_like_fresh(root, "a file in a listed folder").await;
    assert!(outputs(root)["BP/scripts/main.js"].contains("new.ts"));
}

/// Times that changed without the contents are recorded again.
#[cfg(unix)]
#[tokio::test]
async fn a_package_with_new_permissions_is_read_once() {
    use std::os::unix::fs::PermissionsExt;
    let dir = project();
    let root = dir.path();
    let record = || {
        let path = root.join("salp/.local/cache/build/production_inputs.json");
        std::fs::read_to_string(path).unwrap()
    };
    build(root).await;
    let first = record();
    let package = root.join("node_modules/pkg/index.js");
    let set_mode = |mode| {
        std::fs::set_permissions(&package, std::fs::Permissions::from_mode(mode)).unwrap();
    };
    set_mode(0o600);
    assert_reused(root, "new permissions").await;
    let second = record();
    assert_ne!(first, second);
    assert_reused(root, "nothing").await;
    assert_eq!(second, record());

    set_mode(0o644);
    write(root, "BP/entities/e0.json", r#"{"id":"edited"}"#);
    build(root).await;
    let partial = record();
    assert_reused(root, "a partial build").await;
    assert_eq!(partial, record());
}

#[cfg(unix)]
#[tokio::test]
async fn a_glob_sees_a_repaired_link_without_a_folder_edit() {
    let dir = project();
    let root = dir.path();
    write(root, ".gitignore", "BP/scripts/features/new.ts\n");
    write(
        root,
        "BP/scripts/main.ts",
        r#"console.log(import.meta.globEager("./features/*.ts"));"#,
    );
    write(root, "BP/scripts/features/a.ts", "export const a = 1;");
    std::os::unix::fs::symlink(
        "../../../shared/plugin.ts",
        root.join("BP/scripts/features/new.ts"),
    )
    .unwrap();
    std::fs::File::open(root.join("BP/scripts/features"))
        .unwrap()
        .set_modified(SystemTime::now() - Duration::from_secs(60))
        .unwrap();
    build(root).await;
    assert!(!outputs(root)["BP/scripts/main.js"].contains("new.ts"));
    write(root, "shared/plugin.ts", "export const added = 2;");
    build(root).await;
    assert!(outputs(root)["BP/scripts/main.js"].contains("./features/new.ts"));
}
