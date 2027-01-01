mod support;
use std::sync::{Arc, Mutex};
use support::options;

use camino::Utf8Path;
use salp_fs::{FsFuture, MemFs, ProjectFs};
use salp_project::{build_with_config, BuildOptions, BuildStats, ProjectBuildHost};
use salp_project_config::{parse_project_config, BuildMode};
use salp_std::BuiltinPipeline;

const RELEASE_STAMP: &str = "salp/.local/cache/build/production_stamp.json";

/// Source filesystem that records writes. A full build always rewrites its
/// stamp; a reused build writes nothing.
struct WriteLog {
    inner: MemFs,
    writes: Mutex<Vec<String>>,
}

impl WriteLog {
    fn rebuilt(&self) -> bool {
        let mut writes = self.writes.lock().unwrap();
        let rebuilt = writes.iter().any(|path| path.ends_with("_stamp.json"));
        writes.clear();
        rebuilt
    }
}

impl ProjectFs for WriteLog {
    salp_fs::delegate_project_fs!(inner; read, metadata, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir);

    fn write<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> FsFuture<'a, ()> {
        self.writes.lock().unwrap().push(path.to_string());
        self.inner.write(path, bytes)
    }
}

fn source(files: &[(&str, &str)]) -> Arc<WriteLog> {
    Arc::new(WriteLog {
        inner: MemFs::with_files(files.iter().copied()),
        writes: Mutex::default(),
    })
}

fn config(overlapping_loaders: bool) -> salp_project_config::ProjectConfig {
    let extra = if overlapping_loaders {
        r#",{"name":"json","include":["BP/*.json"]}"#
    } else {
        ""
    };
    parse_project_config(&format!(
        r#"{{"name":"test","packs":{{"behaviorPack":"BP"}},"salp":{{"build":{{"loaders":[{{"name":"json","include":["**/*.json"]}}{extra}]}}}}}}"#
    ))
    .unwrap()
}

async fn build(source: &Arc<WriteLog>, output: &Arc<MemFs>, options: BuildOptions) -> BuildStats {
    build_with_config(
        source.clone(),
        output.clone(),
        &config(false),
        options,
        &BuiltinPipeline::new(),
    )
    .await
    .unwrap()
}

fn entities() -> Arc<WriteLog> {
    source(&[
        ("BP/manifest.json", r#"{"header":{"name":"ours"}}"#),
        ("BP/base.json", r#"{"a":1}"#),
        ("BP/entity.json", "/** @extend(./base.json) */\n{\"b\":2}"),
    ])
}

#[tokio::test]
async fn a_build_never_stamps_another_builds_output_as_its_own() {
    let source = source(&[("BP/y.json", "{}")]);
    let output = Arc::new(MemFs::new());
    build(&source, &output, options()).await;

    let y = Utf8Path::new("BP/y.json");
    source
        .write(Utf8Path::new("BP/x.json"), b"{}")
        .await
        .unwrap();
    let pipeline = BuiltinPipeline::new();
    let mut first =
        ProjectBuildHost::open(source.clone(), output.clone(), &config(false), options())
            .await
            .unwrap();
    let permit = first.prepare_build(&pipeline).await.unwrap().into_permit();

    // The first build already verified y and will only write x.
    source.write(y, br#"{"other":true}"#).await.unwrap();
    build(&source, &output, options()).await;
    source.write(y, b"{}").await.unwrap();
    first.commit_build(permit, &pipeline).await.unwrap();

    build(&source, &output, options()).await;
    assert_eq!(
        output.read(Utf8Path::new("out/BP/y.json")).await.unwrap(),
        b"{}"
    );
}

#[tokio::test]
async fn independent_one_shot_outputs_match_retained_graph_in_both_modes() {
    let files = [
        (
            "BP/item.json",
            r#"{ /* keep in dev */ "$schema":"test", "id":1 }"#,
        ),
        ("BP/notes.txt", "untouched\r\n"),
    ];
    for mode in [BuildMode::Debug, BuildMode::Production] {
        let mut options = BuildOptions { mode, ..options() };
        options
            .targets
            .entries
            .push(salp_project_config::target::TargetEntry::Path(
                "second".into(),
            ));
        let inputs = source(&files);
        let direct = Arc::new(MemFs::new());
        let retained = Arc::new(MemFs::new());
        let actual = build(&inputs, &direct, options.clone()).await;
        let (expected, _) = ProjectBuildHost::start(
            source(&files),
            retained.clone(),
            &config(false),
            options.clone(),
            &BuiltinPipeline::new(),
        )
        .await
        .unwrap();
        let stats = |stats: &BuildStats| {
            serde_json::to_value(salp_protocol::BuildStats::from(stats)).unwrap()
        };
        assert_eq!(stats(&actual), stats(&expected));
        for root in ["out", "second"] {
            for (path, _) in files {
                let target = Utf8Path::new(root).join(path);
                assert_eq!(
                    direct.read(&target).await.unwrap(),
                    retained.read(&target).await.unwrap()
                );
            }
        }
        assert!(inputs.rebuilt());
        assert_eq!(
            build(&inputs, &direct, options).await.files_cached,
            files.len() * 2
        );
        assert!(!inputs.rebuilt());
    }
}

#[tokio::test]
async fn passthrough_assets_keep_exact_bytes_across_reuse_edits_and_repair() {
    let inputs = source(&[
        ("BP/a.json", r#"{"a":1}"#),
        ("BP/c.txt", "keep\r\n"),
        ("BP/e.json", r#"{"e":2}"#),
    ]);
    let output = Arc::new(MemFs::new());
    let asset = Utf8Path::new("BP/b.bin");
    let target = Utf8Path::new("out/BP/b.bin");
    inputs.write(asset, &[255, 0, 1]).await.unwrap();
    inputs
        .write(Utf8Path::new("BP/d.bin"), &[254, 2])
        .await
        .unwrap();
    assert_eq!(build(&inputs, &output, options()).await.files_written, 5);
    assert!(inputs.rebuilt());
    assert_eq!(build(&inputs, &output, options()).await.files_cached, 5);
    assert!(!inputs.rebuilt());
    assert_eq!(output.read(target).await.unwrap(), [255, 0, 1]);
    assert_eq!(
        output.read(Utf8Path::new("out/BP/d.bin")).await.unwrap(),
        [254, 2]
    );
    assert_eq!(
        output.read(Utf8Path::new("out/BP/c.txt")).await.unwrap(),
        b"keep\r\n"
    );

    inputs.write(asset, &[255, 0, 2]).await.unwrap();
    let edited = build(&inputs, &output, options()).await;
    assert_eq!((edited.files_written, edited.files_cached), (1, 4));
    assert_eq!(output.read(target).await.unwrap(), [255, 0, 2]);
    output.write(target, &[255, 0, 3]).await.unwrap();
    assert_eq!(build(&inputs, &output, options()).await.files_written, 1);
    assert_eq!(output.read(target).await.unwrap(), [255, 0, 2]);

    inputs
        .write(
            Utf8Path::new("BP/e.json"),
            b"/** @extend(./a.json) */\n{\"e\":2}",
        )
        .await
        .unwrap();
    let transformed = build(&inputs, &output, options()).await;
    assert_eq!(
        (transformed.files_written, transformed.files_cached),
        (1, 4)
    );
    assert_eq!(
        output.read(Utf8Path::new("out/BP/e.json")).await.unwrap(),
        br#"{"a":1,"e":2}"#
    );
    assert_eq!(output.read(target).await.unwrap(), [255, 0, 2]);
}

#[tokio::test]
async fn unchanged_pure_build_reuses_its_verified_outputs() {
    let source = entities();
    let output = Arc::new(MemFs::new());
    let first = build(&source, &output, options()).await;
    assert!(source.rebuilt());
    assert_eq!(first.files_written, 3);
    assert!(source
        .inner
        .exists(Utf8Path::new(RELEASE_STAMP))
        .await
        .unwrap());

    let second = build(&source, &output, options()).await;
    assert!(!source.rebuilt());
    assert_eq!(second.files_written, 0);
    assert_eq!(second.files_cached, 3);
    assert_eq!(second.files_discovered, first.files_discovered);
    assert_eq!(second.files_rebuilt, first.files_rebuilt);
}

#[tokio::test]
async fn large_outputs_keep_their_identity_across_reuse_and_repair() {
    let blob = "x".repeat(128 * 1024);
    let base = format!(r#"{{"blob":"{blob}"}}"#);
    let source = source(&[
        ("BP/base.json", &base),
        ("BP/one.json", "/** @extend(./base.json) */\n{\"id\":1}"),
        ("BP/two.json", "/** @extend(./base.json) */\n{\"id\":2}"),
    ]);
    let output = Arc::new(MemFs::new());
    assert_eq!(build(&source, &output, options()).await.files_written, 3);
    assert!(source.rebuilt());
    assert_eq!(build(&source, &output, options()).await.files_cached, 3);
    assert!(!source.rebuilt());

    let one = Utf8Path::new("out/BP/one.json");
    let two = Utf8Path::new("out/BP/two.json");
    let expected = output.read(one).await.unwrap();
    let other = output.read(two).await.unwrap();
    assert!(expected.len() > blob.len());
    assert_eq!(expected.len(), other.len());
    assert_ne!(expected, other);
    output.write(one, &other).await.unwrap();
    let stats = build(&source, &output, options()).await;
    assert_eq!((stats.files_written, stats.files_cached), (1, 2));
    assert_eq!(output.read(one).await.unwrap(), expected);
    assert_eq!(output.read(two).await.unwrap(), other);
}

#[tokio::test]
async fn edited_or_deleted_outputs_are_rebuilt() {
    let source = entities();
    let output = Arc::new(MemFs::new());
    build(&source, &output, options()).await;
    let entity = Utf8Path::new("out/BP/entity.json");
    let expected = output.read(entity).await.unwrap();

    output.write(entity, b"edited").await.unwrap();
    let stats = build(&source, &output, options()).await;
    assert_eq!(stats.files_written, 1);
    assert_eq!(output.read(entity).await.unwrap(), expected);

    output.remove_file(entity).await.unwrap();
    let stats = build(&source, &output, options()).await;
    assert_eq!(stats.files_written, 1);
    assert_eq!(output.read(entity).await.unwrap(), expected);
}

#[tokio::test]
async fn a_changed_dependency_rebuilds_its_dependents() {
    let source = entities();
    let output = Arc::new(MemFs::new());
    build(&source, &output, options()).await;
    source
        .write(Utf8Path::new("BP/base.json"), br#"{"a":3}"#)
        .await
        .unwrap();
    source.rebuilt();
    let stats = build(&source, &output, options()).await;
    assert!(source.rebuilt());
    assert_eq!(stats.files_written, 2);
    assert_eq!(
        output
            .read(Utf8Path::new("out/BP/entity.json"))
            .await
            .unwrap(),
        br#"{"a":3,"b":2}"#
    );
}

#[tokio::test]
async fn no_cache_and_warning_builds_are_not_stamped() {
    let source = entities();
    let output = Arc::new(MemFs::new());
    let no_cache = BuildOptions {
        no_cache: true,
        ..options()
    };
    build(&source, &output, no_cache).await;
    assert!(!source
        .inner
        .exists(Utf8Path::new(RELEASE_STAMP))
        .await
        .unwrap());

    build(&source, &output, options()).await;
    assert!(source
        .inner
        .exists(Utf8Path::new(RELEASE_STAMP))
        .await
        .unwrap());
    // Every module warns that two loaders match it; the earlier stamp goes.
    let warned = build_with_config(
        source.clone(),
        output.clone(),
        &config(true),
        options(),
        &BuiltinPipeline::new(),
    )
    .await
    .unwrap();
    assert!(!warned.warnings.is_empty());
    assert!(!source
        .inner
        .exists(Utf8Path::new(RELEASE_STAMP))
        .await
        .unwrap());
}

/// Output filesystem whose writes fail, as a full disk would.
struct FailingWrites(MemFs);

impl ProjectFs for FailingWrites {
    salp_fs::delegate_project_fs!(0; read, metadata, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir);

    fn write<'a>(&'a self, path: &'a Utf8Path, _bytes: &'a [u8]) -> FsFuture<'a, ()> {
        Box::pin(async move {
            Err(salp_fs::FsError::Write {
                path: path.to_owned(),
                message: "disk full".into(),
            })
        })
    }
}

#[tokio::test]
async fn a_failed_build_drops_the_stamp_it_no_longer_matches() {
    let source = entities();
    let output = Arc::new(MemFs::new());
    build(&source, &output, options()).await;
    let stamp = Utf8Path::new(RELEASE_STAMP);
    assert!(source.inner.exists(stamp).await.unwrap());

    source
        .inner
        .write(Utf8Path::new("BP/base.json"), br#"{"a":2}"#)
        .await
        .unwrap();
    let failed = build_with_config(
        source.clone(),
        Arc::new(FailingWrites(MemFs::new())),
        &config(false),
        options(),
        &BuiltinPipeline::new(),
    )
    .await;
    assert!(failed.is_err());
    // Reverting to the stamped sources must not trust outputs the failed
    // build may have half written.
    assert!(!source.inner.exists(stamp).await.unwrap());
}
