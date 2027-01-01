//! A new process builds only the sources that changed and what imports them.
#![cfg(not(target_arch = "wasm32"))]

mod support;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use camino::Utf8Path;
use salp_fs::{FsFuture, NativeFs, ProjectFs};
use salp_project::{BuildStats, ProjectBuildHost};
use salp_project_config::parse_project_config;
use salp_std::BuiltinPipeline;

struct ReadLog {
    inner: NativeFs,
    reads: Mutex<Vec<String>>,
}

impl ProjectFs for ReadLog {
    salp_fs::delegate_project_fs!(inner; write, metadata, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir);

    fn canonicalize<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, camino::Utf8PathBuf> {
        self.inner.canonicalize(path)
    }

    fn read<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<u8>> {
        self.reads.lock().unwrap().push(path.to_string());
        self.inner.read(path)
    }
}

/// Someone saves `path` just before a build first reads it, or right after.
struct SavedOnRead {
    after: bool,
    inner: NativeFs,
    root: std::path::PathBuf,
    path: &'static str,
    text: Mutex<Option<&'static str>>,
}

impl ProjectFs for SavedOnRead {
    salp_fs::delegate_project_fs!(inner; write, metadata, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir);

    fn read<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<u8>> {
        Box::pin(async move {
            let read = self.inner.read(path).await;
            if path == self.path {
                let text = self.text.lock().unwrap().take();
                if let Some(text) = text {
                    write(&self.root, self.path, text, 30);
                    if !self.after {
                        return self.inner.read(path).await;
                    }
                }
            }
            read
        })
    }
}

/// Written well before a build, so its metadata can prove that it is unchanged.
fn write(root: &Path, path: &str, text: &str, age_secs: u64) {
    let path = root.join(path);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, text).unwrap();
    std::fs::File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(SystemTime::now() - Duration::from_secs(age_secs))
        .unwrap();
}

const CONFIG: &str = r#"{"name":"test","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}}"#;

async fn build(root: &Path) -> (BuildStats, Vec<String>) {
    build_with(root, CONFIG).await
}

async fn build_with(root: &Path, config: &str) -> (BuildStats, Vec<String>) {
    try_build(root, config, Arc::new(NativeFs::new(root)))
        .await
        .unwrap()
}

async fn try_build(
    root: &Path,
    config: &str,
    output: Arc<dyn ProjectFs>,
) -> Result<(BuildStats, Vec<String>), Box<salp_project::BuildError>> {
    let source = Arc::new(ReadLog {
        inner: NativeFs::new(root),
        reads: Mutex::default(),
    });
    let config = parse_project_config(config).unwrap();
    let mut session = ProjectBuildHost::open(source.clone(), output, &config, support::options())
        .await
        .unwrap();
    let stats = session.build(&BuiltinPipeline::new()).await?;
    let mut reads = source
        .reads
        .lock()
        .unwrap()
        .iter()
        .filter(|path| path.starts_with("BP/"))
        .cloned()
        .collect::<Vec<_>>();
    reads.sort();
    reads.dedup();
    Ok((stats, reads))
}

fn output(root: &Path, path: &str) -> serde_json::Value {
    serde_json::from_slice(&std::fs::read(root.join("out").join(path)).unwrap()).unwrap()
}

#[tokio::test]
async fn only_changed_sources_and_their_dependents_build_in_a_new_process() {
    let dir = entities();
    let root = dir.path();
    write(root, "BP/entities/base.json", r#"{"health":1}"#, 120);
    write(
        root,
        "BP/entities/child.json",
        "/** @extend(./base.json) */\n{\"name\":\"child\"}",
        120,
    );
    let (first, _) = build(root).await;
    assert_eq!(first.files_discovered, 11);

    // An independent file: only it and the manifests are read.
    write(root, "BP/entities/other-0.json", r#"{"id":"edited"}"#, 90);
    let (stats, reads) = build(root).await;
    assert_eq!(reads, ["BP/entities/other-0.json", "BP/manifest.json"]);
    assert_eq!(stats.files_written, 1);
    assert_eq!(stats.files_discovered, 11);
    assert_eq!(output(root, "BP/entities/other-0.json")["id"], "edited");
    assert!(root.join("out/BP/entities/other-7.json").is_file());

    // A base file: the file that extends it builds again too.
    write(root, "BP/entities/base.json", r#"{"health":5}"#, 60);
    let (_, reads) = build(root).await;
    assert_eq!(
        reads,
        [
            "BP/entities/base.json",
            "BP/entities/child.json",
            "BP/manifest.json"
        ]
    );
    assert_eq!(output(root, "BP/entities/child.json")["health"], 5);

    // Nothing changed: the whole build is reused.
    let (unchanged, reads) = build(root).await;
    assert_eq!(unchanged.files_written, 0);
    assert_eq!(reads, ["BP/manifest.json"]);

    // An added file can resolve another import: everything builds.
    write(root, "BP/entities/new.json", r#"{"id":"new"}"#, 60);
    let (added, reads) = build(root).await;
    assert_eq!(added.files_written, 1);
    assert_eq!(reads.len(), 12);
}

fn entities() -> tempfile::TempDir {
    entities_with_prefix("other")
}

fn entities_with_prefix(prefix: &str) -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(
        root,
        "BP/manifest.json",
        r#"{"format_version":2,"header":{"uuid":"11111111-1111-4111-8111-111111111111","version":[1,0,0]},"modules":[{"type":"data","uuid":"22222222-2222-4222-8222-222222222222","version":[1,0,0]}]}"#,
        120,
    );
    for index in 0..8 {
        write(
            root,
            &format!("BP/entities/{prefix}-{index}.json"),
            &format!(r#"{{"id":{index}}}"#),
            120,
        );
    }
    dir
}

#[tokio::test]
async fn stale_graph_cannot_hide_a_new_dependent() {
    let dir = entities();
    let root = dir.path();
    let graph = root.join("salp/.local/cache/build/production-graph.json");
    write(root, "BP/entities/base.json", r#"{"health":1}"#, 120);
    build(root).await;
    let previous = std::fs::read(&graph).unwrap();

    write(
        root,
        "BP/entities/child.json",
        "/** @extend(./base.json) */\n{\"name\":\"child\"}",
        90,
    );
    build(root).await;
    assert_eq!(output(root, "BP/entities/child.json")["health"], 1);

    // Simulate interruption after the new inputs and stamp reached disk.
    std::fs::write(graph, previous).unwrap();
    write(root, "BP/entities/base.json", r#"{"health":5}"#, 60);
    build(root).await;
    assert_eq!(output(root, "BP/entities/child.json")["health"], 5);
}

const OTHER: &str = "out/BP/entities/other-7.json";
const EDIT: &str = "BP/entities/other-0.json";

fn change_same_length(root: &Path, path: &str) -> String {
    let path = root.join(path);
    let original = std::fs::read_to_string(&path).unwrap();
    let changed = original.replace('7', "8");
    assert_ne!(original, changed);
    std::fs::write(path, changed).unwrap();
    original
}

#[tokio::test]
async fn successive_edits_skip_only_settled_outputs_and_repair_same_size_changes() {
    let dir = entities();
    let root = dir.path();
    build(root).await;
    let original = std::fs::read_to_string(root.join(OTHER)).unwrap();
    write(root, OTHER, &original, 120);
    let old_time = root.join(OTHER).metadata().unwrap().modified().unwrap();
    let log = Arc::new(ReadLog {
        inner: NativeFs::new(root),
        reads: Mutex::default(),
    });
    let read_other = || {
        std::mem::take(&mut *log.reads.lock().unwrap())
            .iter()
            .any(|path| path == OTHER)
    };

    write(root, EDIT, r#"{"id":1}"#, 90);
    let (stats, _) = try_build(root, CONFIG, log.clone()).await.unwrap();
    assert_eq!(stats.files_written, 1);
    assert!(read_other());
    write(root, EDIT, r#"{"id":2}"#, 60);
    let (stats, _) = try_build(root, CONFIG, log.clone()).await.unwrap();
    assert_eq!(stats.files_written, 1);
    assert!(
        !read_other(),
        "the previous partial build verified this output"
    );

    change_same_length(root, OTHER);
    write(root, EDIT, r#"{"id":3}"#, 30);
    build(root).await;
    assert_eq!(std::fs::read_to_string(root.join(OTHER)).unwrap(), original);

    // Repair wrote the original bytes. Even though the cache entry is
    // identical, the old timestamp no longer proves the file unchanged.
    change_same_length(root, OTHER);
    std::fs::File::options()
        .write(true)
        .open(root.join(OTHER))
        .unwrap()
        .set_modified(old_time)
        .unwrap();
    build(root).await;
    assert_eq!(std::fs::read_to_string(root.join(OTHER)).unwrap(), original);
}

#[tokio::test]
async fn same_size_edit_immediately_after_publication_is_repaired() {
    let dir = entities();
    let root = dir.path();
    build(root).await;
    let original = change_same_length(root, OTHER);
    build(root).await;
    assert_eq!(std::fs::read_to_string(root.join(OTHER)).unwrap(), original);
}

#[tokio::test]
async fn same_size_edit_after_failed_partial_build_is_repaired() {
    let dir = entities();
    let root = dir.path();
    build(root).await;
    let original = std::fs::read_to_string(root.join(OTHER)).unwrap();
    write(root, OTHER, &original, 120);
    write(root, EDIT, "{", 90);
    assert!(try_build(root, CONFIG, Arc::new(NativeFs::new(root)))
        .await
        .is_err());
    change_same_length(root, OTHER);
    write(root, EDIT, r#"{"id":2}"#, 60);
    build(root).await;
    assert_eq!(std::fs::read_to_string(root.join(OTHER)).unwrap(), original);
}

#[tokio::test]
async fn a_size_change_does_not_hide_later_same_size_source_edits() {
    let dir = entities();
    let root = dir.path();
    build(root).await;
    write(root, EDIT, r#"{"id":"longer"}"#, 90);
    write(root, "BP/entities/other-7.json", r#"{"id":9}"#, 90);
    let (stats, reads) = build(root).await;
    assert_eq!(stats.files_written, 2);
    assert!(!reads.iter().any(|path| path == "BP/entities/other-6.json"));
    assert_eq!(output(root, "BP/entities/other-7.json")["id"], 9);
}

#[tokio::test]
async fn immediate_build_after_a_partial_prepare_updates_unloaded_dependents() {
    let dir = entities();
    let root = dir.path();
    write(root, "BP/entities/base.json", r#"{"health":1}"#, 120);
    write(
        root,
        "BP/entities/child.json",
        "/** @extend(./base.json) */\n{\"name\":\"child\"}",
        120,
    );
    build(root).await;
    write(root, "BP/entities/other-0.json", r#"{"id":"edited"}"#, 90);
    let fs = Arc::new(NativeFs::new(root));
    let config = parse_project_config(CONFIG).unwrap();
    let mut session = ProjectBuildHost::open(fs.clone(), fs, &config, support::options())
        .await
        .unwrap();
    let pipeline = BuiltinPipeline::new();
    session.prepare_build(&pipeline).await.unwrap();
    write(root, "BP/entities/base.json", r#"{"health":5}"#, 60);
    session
        .apply_changes(&[salp_project::BuildChange::Upsert(
            "BP/entities/base.json".into(),
        )])
        .await
        .unwrap();
    session.build(&pipeline).await.unwrap();
    assert_eq!(output(root, "BP/entities/child.json")["health"], 5);
    assert_eq!(output(root, "BP/entities/other-0.json")["id"], "edited");
}

#[tokio::test]
async fn discarding_a_partial_prepare_leaves_disk_intact_and_rebuilds_every_source() {
    let dir = entities();
    let root = dir.path();
    build(root).await;
    let path = "BP/entities/other-0.json";
    write(root, path, r#"{"id":"edited"}"#, 90);
    let fs = Arc::new(NativeFs::new(root));
    let config = parse_project_config(CONFIG).unwrap();
    let mut session = ProjectBuildHost::open(fs.clone(), fs, &config, support::options())
        .await
        .unwrap();
    let pipeline = BuiltinPipeline::new();
    let permit = session
        .prepare_build(&pipeline)
        .await
        .unwrap()
        .into_permit();
    session.discard_prepared_build();
    assert!(session.commit_build(permit, &pipeline).await.is_err());
    assert_eq!(output(root, path)["id"], 0);
    session.build(&pipeline).await.unwrap();
    assert_eq!(output(root, path)["id"], "edited");
    assert_eq!(output(root, "BP/entities/other-7.json")["id"], 7);
    assert!(session
        .built_files()
        .unwrap()
        .contains_key("BP/entities/other-7.json"));
}

#[tokio::test]
async fn service_builds_also_build_partially_and_trust_only_intact_outputs() {
    let dir = entities();
    let root = dir.path();
    build(root).await;

    // Hosts that ask for a permit prepare and commit; that builds partially too.
    write(root, "BP/entities/other-0.json", r#"{"id":"edited"}"#, 90);
    let source = Arc::new(ReadLog {
        inner: NativeFs::new(root),
        reads: Mutex::default(),
    });
    let config = parse_project_config(CONFIG).unwrap();
    let mut session = ProjectBuildHost::open(
        source.clone(),
        Arc::new(NativeFs::new(root)),
        &config,
        support::options(),
    )
    .await
    .unwrap();
    let pipeline = BuiltinPipeline::new();
    let permit = session
        .prepare_build(&pipeline)
        .await
        .unwrap()
        .into_permit();
    session.commit_build(permit, &pipeline).await.unwrap();
    let graph = session.dependency_graph();
    assert!(graph.built && !graph.current && graph.nodes.is_empty());
    assert!(session.built_files().is_none());
    let reads = source.reads.lock().unwrap().clone();
    assert_eq!(
        reads
            .iter()
            .filter(|path| path.ends_with("_inputs.json"))
            .count(),
        1
    );
    assert!(!reads.iter().any(|path| path == "BP/entities/other-7.json"));
    assert_eq!(output(root, "BP/entities/other-0.json")["id"], "edited");

    // An output deleted by hand isn't trusted: the next edit builds everything.
    std::fs::remove_file(root.join("out/BP/entities/other-7.json")).unwrap();
    write(root, "BP/entities/other-1.json", r#"{"id":"again"}"#, 60);
    let (_, reads) = build(root).await;
    assert!(reads.contains(&"BP/entities/other-7.json".to_owned()));
    assert!(root.join("out/BP/entities/other-7.json").is_file());
}

#[tokio::test]
async fn a_changed_script_import_rebuilds_the_bundle_that_imports_it() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(
        root,
        "BP/manifest.json",
        r#"{"format_version":2,"header":{"uuid":"11111111-1111-4111-8111-111111111111","version":[1,0,0]},"modules":[{"type":"script","language":"javascript","entry":"scripts/main.js","uuid":"22222222-2222-4222-8222-222222222222","version":[1,0,0]}]}"#,
        120,
    );
    write(
        root,
        "BP/scripts/main.ts",
        "import { value } from './helper';\nconsole.log(value);\n",
        120,
    );
    write(
        root,
        "BP/scripts/helper.ts",
        "export const value = 'first-value';\n",
        120,
    );
    for index in 0..6 {
        write(root, &format!("BP/entities/e{index}.json"), "{}", 120);
    }
    let config = r#"{"name":"test","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]},{"name":"script","include":["**/*.ts"]}]}}}"#;
    build_with(root, config).await;
    let bundle = std::fs::read_to_string(root.join("out/BP/scripts/main.js")).unwrap();
    assert!(bundle.contains("first-value"), "{bundle}");

    write(
        root,
        "BP/scripts/helper.ts",
        "export const value = 'second-value';\n",
        60,
    );
    build_with(root, config).await;
    let bundle = std::fs::read_to_string(root.join("out/BP/scripts/main.js")).unwrap();
    assert!(bundle.contains("second-value"), "{bundle}");

    // The entry changes and its unchanged import still bundles with it.
    write(
        root,
        "BP/scripts/main.ts",
        "import { value } from './helper';\nconsole.log('entry', value);\n",
        30,
    );
    build_with(root, config).await;
    let bundle = std::fs::read_to_string(root.join("out/BP/scripts/main.js")).unwrap();
    assert!(
        bundle.contains("entry") && bundle.contains("second-value"),
        "{bundle}"
    );
}

#[tokio::test]
async fn a_changed_file_that_picks_up_an_unchanged_dependency_builds_it_in() {
    let dir = entities_with_prefix("filler");
    let root = dir.path();
    write(root, "BP/entities/base.json", r#"{"health":1}"#, 120);
    write(root, "BP/entities/other.json", r#"{"speed":9}"#, 120);
    write(
        root,
        "BP/entities/child.json",
        "/** @extend(./base.json) */\n{\"name\":\"child\"}",
        120,
    );
    build(root).await;
    // The child now extends a file it never used, which didn't change.
    write(
        root,
        "BP/entities/child.json",
        "/** @extend(./other.json) */\n{\"name\":\"child\"}",
        60,
    );
    build(root).await;
    assert_eq!(output(root, "BP/entities/child.json")["speed"], 9);
}

/// Every file below `folder` with its text.
fn texts(folder: &Path) -> std::collections::BTreeMap<String, String> {
    let mut found = std::collections::BTreeMap::new();
    let mut folders = vec![folder.to_owned()];
    while let Some(next) = folders.pop() {
        for entry in std::fs::read_dir(next).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                folders.push(path);
            } else {
                let name = path.strip_prefix(folder).unwrap().to_str().unwrap();
                found.insert(
                    salp_fs::normalize_slashes(name),
                    std::fs::read_to_string(&path).unwrap(),
                );
            }
        }
    }
    found
}

#[tokio::test]
async fn a_base_saved_during_a_build_reaches_everything_that_extends_it() {
    let dir = entities();
    let root = dir.path();
    let child = "/** @extend(./base.json) */\n{\"name\":\"child\"}";
    write(root, "BP/entities/base.json", r#"{"health":1}"#, 120);
    write(root, "BP/entities/child.json", child, 120);
    write(root, "BP/entities/sibling.json", child, 120);
    build(root).await;

    // Only the child changed, so the build reads the base but not the sibling.
    let edited = child.replace("child", "edited");
    write(root, "BP/entities/child.json", &edited, 60);
    let source = Arc::new(SavedOnRead {
        after: false,
        inner: NativeFs::new(root),
        root: root.to_owned(),
        path: "BP/entities/base.json",
        text: Mutex::new(Some(r#"{"health":5}"#)),
    });
    let config = parse_project_config(CONFIG).unwrap();
    let output = Arc::new(NativeFs::new(root));
    let mut session = ProjectBuildHost::open(source.clone(), output, &config, support::options())
        .await
        .unwrap();
    session.build(&BuiltinPipeline::new()).await.unwrap();
    assert!(source.text.lock().unwrap().is_none(), "the base was read");
    let during = texts(&root.join("out"));
    build(root).await;
    let afterwards = texts(&root.join("out"));

    let fresh = tempfile::tempdir().unwrap();
    for (path, text) in texts(&root.join("BP")) {
        write(&fresh.path().join("BP"), &path, &text, 60);
    }
    build(fresh.path()).await;
    let full = texts(&fresh.path().join("out"));
    assert_eq!(during, full);
    assert_eq!(afterwards, full);
}

#[tokio::test]
async fn a_partial_build_checks_the_ownership_it_reloads() {
    struct Interleaved {
        inner: NativeFs,
        cleared: tokio::sync::Notify,
        paused: std::sync::atomic::AtomicBool,
        resume: tokio::sync::Notify,
    }
    impl ProjectFs for Interleaved {
        salp_fs::delegate_project_fs!(inner; read, write, metadata, create_dir_all, remove_dir_all, exists, is_dir, read_dir);
        fn remove_file<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
            Box::pin(async move {
                self.inner.remove_file(path).await?;
                if path.ends_with("production_stamp.json")
                    && !self.paused.swap(true, std::sync::atomic::Ordering::Relaxed)
                {
                    self.cleared.notify_one();
                    self.resume.notified().await;
                }
                Ok(())
            })
        }
    }

    let dir = entities();
    let root = dir.path();
    build(root).await;
    write(root, EDIT, r#"{"id":"edited"}"#, 90);
    let fs = Arc::new(Interleaved {
        inner: NativeFs::new(root),
        cleared: Default::default(),
        paused: Default::default(),
        resume: Default::default(),
    });
    let config = parse_project_config(CONFIG).unwrap();
    let mut session = ProjectBuildHost::open(
        fs.clone(),
        Arc::new(NativeFs::new(root)),
        &config,
        support::options(),
    )
    .await
    .unwrap();
    let pipeline = BuiltinPipeline::new();
    let first = session.build(&pipeline);
    tokio::pin!(first);
    tokio::select! {
        _ = &mut first => panic!("the build never cleared its stamp"),
        () = fs.cleared.notified() => {}
    }
    let other = "BP/entities/other-7.json";
    write(root, other, r#"{"id":777}"#, 60);
    build(root).await;
    assert_eq!(output(root, other)["id"], 777);
    write(root, other, r#"{"id":7}"#, 120);
    fs.resume.notify_one();
    first.await.unwrap();
    build(root).await;
    assert_eq!(output(root, other)["id"], 7);
}

#[tokio::test]
async fn a_recorded_output_outside_of_the_target_is_never_removed() {
    let dir = entities();
    let root = dir.path();
    build(root).await;
    let graph = root.join("salp/.local/cache/build/production-graph.json");
    let recorded = std::fs::read_to_string(&graph).unwrap();
    let moved = recorded.replace("out/BP/entities/other-0.json", "BP/entities/other-1.json");
    assert_ne!(moved, recorded);
    std::fs::write(&graph, moved).unwrap();

    write(root, "BP/entities/other-0.json", r#"{"id":"edited"}"#, 90);
    let (_, reads) = build(root).await;
    assert_eq!(reads, ["BP/entities/other-0.json", "BP/manifest.json"]);
    assert!(root.join("BP/entities/other-1.json").is_file());
}

#[tokio::test]
async fn a_source_saved_while_a_session_reads_it_keeps_its_earlier_time() {
    let dir = entities();
    let root = dir.path();
    let path = "BP/entities/other-0.json";
    let source = Arc::new(SavedOnRead {
        after: true,
        inner: NativeFs::new(root),
        root: root.to_path_buf(),
        path,
        text: Mutex::default(),
    });
    let config = parse_project_config(CONFIG).unwrap();
    let output = Arc::new(NativeFs::new(root));
    let mut session = ProjectBuildHost::open(source.clone(), output, &config, support::options())
        .await
        .unwrap();
    session.build(&BuiltinPipeline::new()).await.unwrap();

    write(root, path, r#"{"id":1}"#, 90);
    let read = source.metadata(path.into()).await.unwrap();
    *source.text.lock().unwrap() = Some(r#"{"id":2}"#);
    let changes = [salp_project::BuildChange::Upsert(path.into())];
    session.apply_changes(&changes).await.unwrap();
    // The new time would make the old contents look current.
    let known = session.inventory().iter();
    let mut known = known.filter(|(known, _)| known.as_str() == path);
    assert_eq!(known.next().unwrap().1.modified_ns, read.modified_ns);
}
