mod support;
use std::sync::Arc;
use support::options;

use camino::Utf8Path;
use salp_fs::{MemFs, ProjectFs};
use salp_project::{BuildError, BuildOptions, ProjectBuildHost};
use salp_project_config::parse_project_config;
use salp_std::BuiltinPipeline;

fn config() -> salp_project_config::ProjectConfig {
    parse_project_config(r#"{"name":"test","packs":{"behaviorPack":"BP","resourcePack":"RP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}}"#).unwrap()
}

fn source() -> Arc<MemFs> {
    Arc::new(project_files())
}

fn project_files() -> MemFs {
    MemFs::with_files([
        ("BP/manifest.json", r#"{"header":{"name":"ours"}}"#),
        ("BP/entity.json", r#"{"value":1}"#),
        ("RP/manifest.json", r#"{"header":{"name":"our resources"}}"#),
    ])
}

#[tokio::test]
async fn foreign_pack_blocks_all_output_before_any_partial_publication() {
    let output = Arc::new(MemFs::with_files([
        ("out/RP/manifest.json", "foreign pack"),
        ("out/RP/keep.txt", "foreign content"),
    ]));
    let error = ProjectBuildHost::start(
        source(),
        output.clone(),
        &config(),
        options(),
        &BuiltinPipeline::new(),
    )
    .await
    .err()
    .unwrap();
    assert!(
        matches!(error, BuildError::UnmanagedOutputPack { manifest, pack, destination } if manifest == "out/RP/manifest.json" && pack == "resourcePack" && destination == "project:out")
    );
    assert!(!output
        .exists(Utf8Path::new("out/BP/entity.json"))
        .await
        .unwrap());
    assert_eq!(
        output
            .read(Utf8Path::new("out/RP/manifest.json"))
            .await
            .unwrap(),
        b"foreign pack"
    );
    assert_eq!(
        output.read(Utf8Path::new("out/RP/keep.txt")).await.unwrap(),
        b"foreign content"
    );
}

#[tokio::test]
async fn explicit_adoption_preserves_unrelated_files_and_establishes_ownership() {
    let source = source();
    let output = Arc::new(MemFs::with_files([
        ("out/BP/manifest.json", "foreign"),
        ("out/BP/keep.txt", "keep"),
    ]));
    let mut adopt = options();
    adopt.overwrite = vec![salp_project_config::OverwriteRule::parse("behaviorPack")];
    let (_, mut session) = ProjectBuildHost::start(
        source.clone(),
        output.clone(),
        &config(),
        adopt,
        &BuiltinPipeline::new(),
    )
    .await
    .unwrap();
    session.flush_cache().await;
    ProjectBuildHost::start(
        source,
        output.clone(),
        &config(),
        options(),
        &BuiltinPipeline::new(),
    )
    .await
    .unwrap();
    assert_eq!(
        output.read(Utf8Path::new("out/BP/keep.txt")).await.unwrap(),
        b"keep"
    );
}

#[tokio::test]
async fn same_project_restarts_and_no_cache_builds_retain_ownership() {
    let source = source();
    let output = Arc::new(MemFs::default());
    for no_cache in [true, true, false] {
        let mut options = options();
        options.no_cache = no_cache;
        let (_, mut session) = ProjectBuildHost::start(
            source.clone(),
            output.clone(),
            &config(),
            options,
            &BuiltinPipeline::new(),
        )
        .await
        .unwrap();
        session.flush_cache().await;
    }
}

#[tokio::test]
async fn replaced_manifest_is_not_treated_as_owned_even_with_a_cache() {
    let source = source();
    let output = Arc::new(MemFs::default());
    let (_, mut session) = ProjectBuildHost::start(
        source.clone(),
        output.clone(),
        &config(),
        options(),
        &BuiltinPipeline::new(),
    )
    .await
    .unwrap();
    session.flush_cache().await;
    output
        .write(
            Utf8Path::new("out/BP/manifest.json"),
            b"replaced by someone else",
        )
        .await
        .unwrap();
    let error = ProjectBuildHost::start(
        source,
        output.clone(),
        &config(),
        options(),
        &BuiltinPipeline::new(),
    )
    .await
    .err()
    .unwrap();
    assert!(matches!(error, BuildError::UnmanagedOutputPack { .. }));
}

#[tokio::test]
async fn pack_appearing_after_prepare_blocks_commit_and_keeps_prepared_outputs() {
    let output = Arc::new(MemFs::default());
    let pipeline = BuiltinPipeline::new();
    let mut session = ProjectBuildHost::open(source(), output.clone(), &config(), options())
        .await
        .unwrap();
    let permit = session
        .prepare_build(&pipeline)
        .await
        .unwrap()
        .into_permit();
    output
        .write(Utf8Path::new("out/BP/manifest.json"), b"new foreign pack")
        .await
        .unwrap();
    let error = session.commit_build(permit, &pipeline).await.unwrap_err();
    assert!(matches!(error, BuildError::UnmanagedOutputPack { .. }));
    assert!(!output
        .exists(Utf8Path::new("out/BP/entity.json"))
        .await
        .unwrap());
    output
        .remove_file(Utf8Path::new("out/BP/manifest.json"))
        .await
        .unwrap();
    let permit = session
        .prepare_build(&pipeline)
        .await
        .unwrap()
        .into_permit();
    session.commit_build(permit, &pipeline).await.unwrap();
}

#[tokio::test]
async fn unrelated_destination_files_without_a_pack_manifest_are_retained() {
    let output = Arc::new(MemFs::with_files([("out/BP/notes.txt", "notes")]));
    ProjectBuildHost::start(
        source(),
        output.clone(),
        &config(),
        options(),
        &BuiltinPipeline::new(),
    )
    .await
    .unwrap();
    assert_eq!(
        output
            .read(Utf8Path::new("out/BP/notes.txt"))
            .await
            .unwrap(),
        b"notes"
    );
}

/// A project disk that can stop taking the build cache, as when it is full or
/// Salp is killed before it saves.
struct UnsavedFs {
    inner: MemFs,
    failing: std::sync::atomic::AtomicBool,
}

impl UnsavedFs {
    fn fail_saves(&self, failing: bool) {
        self.failing
            .store(failing, std::sync::atomic::Ordering::SeqCst);
    }

    fn project() -> Arc<Self> {
        Arc::new(Self {
            inner: project_files(),
            failing: Default::default(),
        })
    }
}

impl ProjectFs for UnsavedFs {
    salp_fs::delegate_project_fs!(inner; read, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir);

    fn write<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> salp_fs::FsFuture<'a, ()> {
        Box::pin(async move {
            // Only the caches themselves; the note about a publication is
            // saved before any output changes.
            let cache = path.as_str().contains("cache/build/debug.outputs")
                || path.as_str().contains("cache/build/production.outputs");
            if cache && self.failing.load(std::sync::atomic::Ordering::SeqCst) {
                return Err(salp_fs::FsError::Other("disk full".into()));
            }
            self.inner.write(path, bytes).await
        })
    }
}

async fn rename_pack(source: &dyn ProjectFs, session: &mut ProjectBuildHost, name: &str) {
    let manifest = Utf8Path::new("BP/manifest.json");
    let text = format!(r#"{{"header":{{"name":"{name}"}}}}"#);
    source.write(manifest, text.as_bytes()).await.unwrap();
    session
        .rebuild(&[manifest.to_path_buf()], &BuiltinPipeline::new())
        .await
        .unwrap();
}

#[tokio::test]
async fn full_builds_know_the_manifests_the_session_rebuilt() {
    let pipeline = BuiltinPipeline::new();
    let source = source();
    let output = Arc::new(MemFs::default());
    let (_, mut session) = ProjectBuildHost::start(
        source.clone(),
        output.clone(),
        &config(),
        options(),
        &pipeline,
    )
    .await
    .unwrap();
    rename_pack(source.as_ref(), &mut session, "renamed").await;
    session.update_config(&config(), &pipeline).await.unwrap();
}

#[tokio::test]
async fn full_builds_know_the_manifests_of_builds_that_were_not_saved() {
    let pipeline = BuiltinPipeline::new();
    let source = UnsavedFs::project();
    let output = Arc::new(MemFs::default());
    source.fail_saves(true);
    let (_, mut session) = ProjectBuildHost::start(
        source.clone(),
        output.clone(),
        &config(),
        options(),
        &pipeline,
    )
    .await
    .unwrap();
    rename_pack(source.as_ref(), &mut session, "renamed").await;
    session.update_config(&config(), &pipeline).await.unwrap();
    // Switching the mode forgets the cache of the old one, but not this.
    session
        .set_mode(salp_project_config::BuildMode::Debug, output.clone())
        .await;
    session.build(&pipeline).await.unwrap();
}

#[tokio::test]
async fn a_build_killed_before_it_saves_leaves_a_pack_of_its_own() {
    let pipeline = BuiltinPipeline::new();
    let source = UnsavedFs::project();
    let output = Arc::new(MemFs::default());
    let config = config();
    let start = || {
        ProjectBuildHost::start(
            source.clone(),
            output.clone(),
            &config,
            options(),
            &pipeline,
        )
    };
    source.fail_saves(true);
    let (_, mut session) = start().await.unwrap();
    // Nor does a session killed between two changes of a manifest.
    rename_pack(source.as_ref(), &mut session, "renamed").await;
    drop(session);
    source.fail_saves(false);

    // Somebody else's pack is still refused.
    let manifest = Utf8Path::new("out/BP/manifest.json");
    let ours = output.read(manifest).await.unwrap();
    output.write(manifest, b"foreign").await.unwrap();
    let error = start().await.err().unwrap();
    assert!(matches!(error, BuildError::UnmanagedOutputPack { .. }));

    output.write(manifest, &ours).await.unwrap();
    start().await.unwrap();
    // The saved cache owns the packs now, and nothing else is left behind.
    let mut saved = source
        .read_dir(Utf8Path::new("salp/.local/cache/build"))
        .await
        .unwrap()
        .into_iter()
        .map(|entry| entry.name)
        .collect::<Vec<_>>();
    saved.sort();
    assert!(
        !saved.iter().any(|name| name.contains("publishing")),
        "{saved:?}"
    );
    start().await.unwrap();
}

#[tokio::test]
async fn a_build_to_another_folder_keeps_what_a_killed_build_left() {
    let source = UnsavedFs::project();
    let output = Arc::new(MemFs::default());
    let (config, pipeline) = (config(), BuiltinPipeline::new());
    let build = |folder: &'static str| {
        let options = BuildOptions {
            targets: salp_project_config::TargetPlan::folder(folder),
            ..options()
        };
        ProjectBuildHost::start(source.clone(), output.clone(), &config, options, &pipeline)
    };
    source.fail_saves(true);
    build("out").await.unwrap();
    source.fail_saves(false);
    // One session saves twice.
    let (_, mut session) = build("other").await.unwrap();
    rename_pack(source.as_ref(), &mut session, "renamed").await;
    session.flush_cache().await;
    build("out").await.unwrap();
    // By now every pack is in the saved cache.
    let note = Utf8Path::new("salp/.local/cache/build/production_publishing.json");
    assert!(!source.exists(note).await.unwrap());
}

#[tokio::test]
async fn an_update_of_salp_after_a_killed_build_knows_the_pack() {
    let pipeline = BuiltinPipeline::new();
    let source = UnsavedFs::project();
    let output = Arc::new(MemFs::default());
    let config = config();
    let start = || {
        ProjectBuildHost::start(
            source.clone(),
            output.clone(),
            &config,
            options(),
            &pipeline,
        )
    };
    source.fail_saves(true);
    drop(start().await.unwrap());
    source.fail_saves(false);

    // Records of what can be computed again say which Salp made them, and
    // another one ignores them.
    let folder = Utf8Path::new("salp/.local/cache/build");
    for entry in source.read_dir(folder).await.unwrap() {
        let path = folder.join(entry.name);
        let mut saved: serde_json::Value =
            serde_json::from_slice(&source.read(&path).await.unwrap()).unwrap();
        if let Some(salp) = saved.get_mut("salp") {
            *salp = "0.0.1".into();
        }
        source
            .write(&path, &serde_json::to_vec(&saved).unwrap())
            .await
            .unwrap();
    }
    start().await.unwrap();
}

#[tokio::test]
async fn sessions_know_the_manifests_another_build_of_the_project_wrote() {
    let pipeline = BuiltinPipeline::new();
    let source = source();
    let output = Arc::new(MemFs::default());
    let config = config();
    let start = || {
        ProjectBuildHost::start(
            source.clone(),
            output.clone(),
            &config,
            options(),
            &pipeline,
        )
    };
    let (_, mut session) = start().await.unwrap();
    session.flush_cache().await;
    // `salp build` runs next to the session before that has saved this.
    rename_pack(source.as_ref(), &mut session, "renamed").await;
    let text = br#"{"header":{"name":"again"}}"#;
    source
        .write(Utf8Path::new("BP/manifest.json"), text)
        .await
        .unwrap();
    let (_, mut other) = start().await.unwrap();
    other.flush_cache().await;
    session.update_config(&config, &pipeline).await.unwrap();
}

#[tokio::test]
async fn both_modes_know_the_manifests_the_other_one_published() {
    let pipeline = BuiltinPipeline::new();
    let source = source();
    let output = Arc::new(MemFs::default());
    let config = config();
    for (mode, name) in [
        (salp_project_config::BuildMode::Production, "first"),
        (salp_project_config::BuildMode::Debug, "second"),
        (salp_project_config::BuildMode::Production, "third"),
        (salp_project_config::BuildMode::Debug, "third"),
    ] {
        let text = format!(r#"{{"header":{{"name":"{name}"}}}}"#);
        source
            .write(Utf8Path::new("BP/manifest.json"), text.as_bytes())
            .await
            .unwrap();
        let options = BuildOptions { mode, ..options() };
        let (_, mut session) =
            ProjectBuildHost::start(source.clone(), output.clone(), &config, options, &pipeline)
                .await
                .unwrap();
        session.flush_cache().await;
    }
}

/// An output disk whose next manifest write ends after the old text was cut or
/// extended to the new length, as when Salp is killed there.
#[derive(Default)]
struct CutFs {
    inner: MemFs,
    cutting: std::sync::atomic::AtomicBool,
    cut: tokio::sync::Notify,
}

impl ProjectFs for CutFs {
    salp_fs::delegate_project_fs!(inner; read, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir);

    fn write<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> salp_fs::FsFuture<'a, ()> {
        Box::pin(async move {
            let cut = path == "out/BP/manifest.json"
                && self.cutting.load(std::sync::atomic::Ordering::SeqCst);
            if !cut {
                return self.inner.write(path, bytes).await;
            }
            let mut old = self.inner.read(path).await?;
            old.truncate(bytes.len());
            old.extend(&bytes[old.len()..]);
            self.inner.write(path, &old).await?;
            // The process is gone: nothing puts the old text back.
            self.cut.notify_one();
            std::future::pending().await
        })
    }
}

#[tokio::test]
async fn a_manifest_cut_off_by_a_killed_build_is_still_known() {
    use salp_project_config::BuildMode;
    let pipeline = BuiltinPipeline::new();
    let config = config();
    let manifest = Utf8Path::new("BP/manifest.json");
    // The second time the other mode wrote the longer text, and this one's own
    // cache already has the shorter one.
    let long = "a much longer name";
    for (other_mode, first, second) in [
        (false, long, "short"),
        (true, long, "short"),
        (false, "short", long),
    ] {
        let source = source();
        let output = Arc::new(CutFs::default());
        let build = |mode, name: &'static str| {
            let (source, output) = (source.clone(), output.clone());
            let (config, pipeline) = (&config, &pipeline);
            async move {
                let text = format!(r#"{{"header":{{"name":"{name}"}}}}"#);
                source.write(manifest, text.as_bytes()).await.unwrap();
                let options = BuildOptions { mode, ..options() };
                let (_, mut session) =
                    ProjectBuildHost::start(source, output, config, options, pipeline).await?;
                session.flush_cache().await;
                Ok::<_, BuildError>(())
            }
        };
        let mode = if other_mode {
            build(BuildMode::Production, second).await.unwrap();
            BuildMode::Debug
        } else {
            BuildMode::Production
        };
        build(mode, first).await.unwrap();

        output
            .cutting
            .store(true, std::sync::atomic::Ordering::SeqCst);
        tokio::select! {
            _ = build(BuildMode::Production, second) => panic!("nothing was cut"),
            () = output.cut.notified() => {}
        }
        output
            .cutting
            .store(false, std::sync::atomic::Ordering::SeqCst);
        let built = Utf8Path::new("out/BP/manifest.json");
        let cut = output.read(built).await.unwrap();
        assert!(serde_json::from_slice::<serde_json::Value>(&cut).is_err());

        build(BuildMode::Production, second).await.unwrap();
        let text = output.read(built).await.unwrap();
        assert!(String::from_utf8(text).unwrap().contains(second));
    }
}

#[tokio::test]
async fn an_adopted_pack_with_the_same_manifest_is_known_after_a_killed_build() {
    let pipeline = BuiltinPipeline::new();
    let output = Arc::new(MemFs::default());
    let config = config();
    let start = |source: &Arc<UnsavedFs>, options| {
        ProjectBuildHost::start(source.clone(), output.clone(), &config, options, &pipeline)
    };
    start(&UnsavedFs::project(), options()).await.unwrap();
    // The cache is gone, the pack isn't.
    let source = UnsavedFs::project();
    assert!(start(&source, options()).await.is_err());
    source.fail_saves(true);
    let mut adopt = options();
    adopt.overwrite = ["behaviorPack", "resourcePack"]
        .map(salp_project_config::OverwriteRule::parse)
        .to_vec();
    start(&source, adopt).await.unwrap();
    source.fail_saves(false);
    start(&source, options()).await.unwrap();
}

#[tokio::test]
async fn withdrawing_a_prepared_addition_does_not_remove_an_unpublished_path() {
    use salp_project::BuildChange;

    let source = Arc::new(MemFs::with_files([("BP/initial.json", "{}")]));
    let output = Arc::new(MemFs::new());
    let pipeline = BuiltinPipeline::new();
    let (_, mut session) = ProjectBuildHost::start(
        source.clone(),
        output.clone(),
        &config(),
        options(),
        &pipeline,
    )
    .await
    .unwrap();
    let new = Utf8Path::new("BP/new.json");
    let destination = Utf8Path::new("out/BP/new.json");
    source.write(new, b"{}").await.unwrap();
    session
        .apply_changes(&[BuildChange::Upsert(new.into())])
        .await
        .unwrap();
    let stats = session.prepare_build(&pipeline).await.unwrap().report();
    assert_eq!(stats.files_written, 1);
    assert!(!output.exists(destination).await.unwrap());
    output.write(destination, b"unrelated file").await.unwrap();
    source.remove_file(new).await.unwrap();
    session
        .apply_changes(&[BuildChange::Remove(new.into())])
        .await
        .unwrap();
    let stats = session.build(&pipeline).await.unwrap();
    assert_eq!(output.read(destination).await.unwrap(), b"unrelated file");
    assert_eq!(stats.files_pruned, 0);
}

#[cfg(unix)]
#[tokio::test]
async fn an_output_folder_that_became_a_link_to_the_sources_is_refused() {
    use std::os::unix::fs::symlink;
    let pipeline = BuiltinPipeline::new();
    for (link, name) in [
        (".", "project"),
        ("BP", "pack"),
        ("worlds/Lobby", "world"),
        // The output of `BP/BP/entity.json` would be `BP/entity.json` itself.
        ("..", "parent"),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let root = &dir.path().join("BP");
        let read = |path: &str| std::fs::read_to_string(root.join(path)).unwrap();
        let sources = [
            ("BP/manifest.json", "{}"),
            ("BP/entity.json", r#"{"value":1}"#),
            ("BP/BP/entity.json", r#"{"value":3}"#),
            ("worlds/Lobby/BP/entity.json", "world"),
        ];
        for (path, text) in sources {
            std::fs::create_dir_all(root.join(path).parent().unwrap()).unwrap();
            std::fs::write(root.join(path), text).unwrap();
        }
        let open = || async {
            let source = Arc::new(salp_fs::NativeFs::new(root));
            let output = salp_fs::NativeFs::new(root).for_outputs(["out".into()]);
            ProjectBuildHost::open(source, Arc::new(output), &config(), options())
                .await
                .unwrap()
        };
        let mut session = open().await;
        session.build(&pipeline).await.unwrap();

        // The open session only looks at the folder again when it publishes.
        std::fs::write(root.join("BP/entity.json"), r#"{"value":2}"#).unwrap();
        let changed = [camino::Utf8PathBuf::from("BP/entity.json")];
        std::fs::rename(root.join("out"), root.join("elsewhere")).unwrap();
        symlink(link, root.join("out")).unwrap();
        let error = session.rebuild(&changed, &pipeline).await.err().unwrap();
        assert!(error.to_string().contains("own files"), "{name}: {error}");
        // Another session finds the link before it looks for sources.
        let error = open().await.build(&pipeline).await.err().unwrap();
        assert!(error.to_string().contains("own files"), "{name}: {error}");
        assert_eq!(read("BP/manifest.json"), "{}", "{name}");
        assert_eq!(read("BP/entity.json"), r#"{"value":2}"#, "{name}");
        assert_eq!(read("worlds/Lobby/BP/entity.json"), "world", "{name}");

        // A link to a folder that holds only outputs is fine.
        std::fs::remove_file(root.join("out")).unwrap();
        symlink("elsewhere", root.join("out")).unwrap();
        open().await.build(&pipeline).await.unwrap();
        assert!(read("elsewhere/BP/entity.json").contains('2'), "{name}");
    }
}
