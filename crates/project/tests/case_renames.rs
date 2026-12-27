//! Outputs whose names differ only in case are one file on the usual disks of
//! macOS and Windows.

mod support;
use std::sync::Arc;

use camino::Utf8Path;
use salp_fs::{CaselessFs, MemFs, ProjectFs};
use salp_project::{BuildChange, BuildOptions, ProjectBuildHost};
use salp_project_config::{parse_project_config, BuildMode, TargetPlan};
use salp_std::BuiltinPipeline;

const OLD: &str = "BP/Entities/cow.json";
const NEW: &str = "BP/entities/cow.json";

async fn start(source: &Arc<MemFs>, output: &Arc<CaselessFs>, mode: BuildMode) -> ProjectBuildHost {
    let config = parse_project_config(
        r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":["json"]}}}"#,
    )
    .unwrap();
    let options = BuildOptions {
        targets: TargetPlan::folder("out"),
        mode,
        ..Default::default()
    };
    let (_, session) = ProjectBuildHost::start(
        source.clone(),
        output.clone(),
        &config,
        options,
        &BuiltinPipeline::new(),
    )
    .await
    .unwrap();
    session
}

async fn rename(source: &MemFs, content: &[u8]) {
    source.remove_file(Utf8Path::new(OLD)).await.unwrap();
    source.write(Utf8Path::new(NEW), content).await.unwrap();
}

async fn built(output: &CaselessFs) -> Vec<u8> {
    let path = format!("out/{NEW}");
    output.read(Utf8Path::new(&path)).await.unwrap()
}

#[tokio::test]
async fn a_renamed_source_keeps_its_output() {
    for content in [b"[1]", b"[2]"] {
        for whole in [false, true] {
            let source = Arc::new(MemFs::with_files([(OLD, "[1]")]));
            let output = Arc::new(CaselessFs::default());
            let mut session = start(&source, &output, BuildMode::Production).await;
            rename(&source, content).await;
            if whole {
                session = start(&source, &output, BuildMode::Production).await;
            } else {
                session
                    .apply_changes(&[
                        BuildChange::Upsert(OLD.into()),
                        BuildChange::Upsert(NEW.into()),
                    ])
                    .await
                    .unwrap();
                session.build(&BuiltinPipeline::new()).await.unwrap();
            }
            assert_eq!(built(&output).await, content);
            drop(session);
        }
    }
}

#[tokio::test]
async fn an_output_another_mode_renamed_is_kept() {
    let source = Arc::new(MemFs::with_files([(OLD, "[]")]));
    let output = Arc::new(CaselessFs::default());
    start(&source, &output, BuildMode::Debug).await;
    rename(&source, b"[]").await;
    start(&source, &output, BuildMode::Production).await;
    // This mode still knows the old name, and finds the new one up to date.
    start(&source, &output, BuildMode::Debug).await;
    assert_eq!(built(&output).await, b"[]");
}

#[tokio::test]
async fn a_renamed_source_deleted_later_leaves_nothing_behind() {
    for whole in [false, true] {
        let source = Arc::new(MemFs::with_files([(OLD, "[]"), ("BP/other.json", "[]")]));
        let output = Arc::new(CaselessFs::default());
        // The debug cache keeps knowing the old name.
        start(&source, &output, BuildMode::Debug).await;
        rename(&source, b"[]").await;
        let mut session = start(&source, &output, BuildMode::Production).await;
        source.remove_file(Utf8Path::new(NEW)).await.unwrap();
        if whole {
            session = start(&source, &output, BuildMode::Production).await;
        } else {
            session
                .rebuild(&[NEW.into()], &BuiltinPipeline::new())
                .await
                .unwrap();
        }
        let path = format!("out/{NEW}");
        assert!(!output.exists(Utf8Path::new(&path)).await.unwrap());
        assert!(output
            .exists(Utf8Path::new("out/BP/other.json"))
            .await
            .unwrap());
        drop(session);
    }
}

/// The old name still opens on a disk that ignores case, and watchers report
/// it along with the new one.
#[tokio::test]
async fn sessions_forget_the_old_name_of_a_source() {
    let folder = tempfile::tempdir().unwrap();
    for (index, (old, new)) in [
        ("BP/entities/cow.json", "BP/entities/Cow.json"),
        ("BP/entities/cow.json", "BP/Entities/cow.json"),
    ]
    .into_iter()
    .enumerate()
    {
        for apply in [false, true] {
            let root = folder.path().join(format!("Project{index}{apply}"));
            let source = Arc::new(salp_fs::NativeFs::new(&root));
            source.write(Utf8Path::new(old), b"[1]").await.unwrap();
            let output = Arc::new(MemFs::default());
            let config = parse_project_config(
                r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":["json"]}}}"#,
            )
            .unwrap();
            let options = support::options();
            let pipeline = BuiltinPipeline::new();
            let (_, mut session) = ProjectBuildHost::start(
                source.clone(),
                output.clone(),
                &config,
                options,
                &pipeline,
            )
            .await
            .unwrap();
            let folder_of = |path: &str| root.join(Utf8Path::new(path).parent().unwrap());
            if folder_of(old) == folder_of(new) {
                std::fs::rename(root.join(old), root.join(new)).unwrap();
            } else {
                std::fs::rename(folder_of(old), folder_of(new)).unwrap();
            }
            for expected in [true, false] {
                if !expected {
                    source.remove_file(Utf8Path::new(new)).await.unwrap();
                }
                if apply {
                    let changes = if expected { vec![old, new] } else { vec![new] };
                    let changes = changes
                        .into_iter()
                        .map(|path| BuildChange::Upsert(path.into()))
                        .collect::<Vec<_>>();
                    session.apply_changes(&changes).await.unwrap();
                    session.build(&pipeline).await.unwrap();
                } else {
                    session
                        .rebuild(&[old.into(), new.into()], &pipeline)
                        .await
                        .unwrap();
                }
                for (path, exists) in [(old, false), (new, expected)] {
                    let path = format!("out/{path}");
                    let found = output.exists(Utf8Path::new(&path)).await.unwrap();
                    assert_eq!(found, exists, "{path} apply {apply}");
                }
            }
        }
    }
}

/// Folders in the output are spelled as in the source, also when a file in them
/// is renamed at the same time.
#[tokio::test]
async fn a_renamed_folder_is_renamed_in_the_output() {
    let folder = tempfile::tempdir().unwrap();
    for (index, (whole, file)) in [(false, "cow"), (true, "cow"), (false, "pig"), (true, "pig")]
        .into_iter()
        .enumerate()
    {
        let output = Arc::new(salp_fs::NativeFs::new(
            folder.path().join(format!("Out{index}")),
        ));
        let old = "BP/Entities/Mobs/cow.json";
        let new = format!("BP/entities/mobs/{file}.json");
        let new = Utf8Path::new(&new);
        let source = Arc::new(MemFs::with_files([(old, "[1]"), ("BP/Other/a.json", "[]")]));
        let config = parse_project_config(
            r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":["json"]}}}"#,
        )
        .unwrap();
        let options = support::options();
        let pipeline = BuiltinPipeline::new();
        let start = || {
            ProjectBuildHost::start(
                source.clone(),
                output.clone(),
                &config,
                options.clone(),
                &pipeline,
            )
        };
        let (_, mut session) = start().await.unwrap();
        session.flush_cache().await;
        source.remove_file(Utf8Path::new(old)).await.unwrap();
        source.write(new, b"[1]").await.unwrap();
        if whole {
            start().await.unwrap();
        } else {
            session
                .rebuild(&[old.into(), new.into()], &pipeline)
                .await
                .unwrap();
        }
        let mut files = output.walk_files(Utf8Path::new("out")).await.unwrap();
        files.sort();
        let expected = ["out/BP/Other/a.json".into(), Utf8Path::new("out").join(new)];
        assert_eq!(files, expected, "whole {whole}");
    }
}

#[tokio::test]
async fn a_pack_renamed_in_the_config_stays_our_own() {
    let folder = tempfile::tempdir().unwrap();
    let output = Arc::new(salp_fs::NativeFs::new(folder.path().join("Project")));
    let source = Arc::new(MemFs::default());
    let pipeline = BuiltinPipeline::new();
    let built = ["manifest.json", "a.json"];
    for pack in ["packs/Cool", "packs/cool", "packs/Cool"] {
        source.remove_dir_all("packs".into()).await.unwrap();
        for file in built {
            let path = Utf8Path::new(pack).join(file);
            source.write(&path, b"{}").await.unwrap();
        }
        let config = parse_project_config(&format!(
            r#"{{"name":"t","packs":{{"behaviorPack":"{pack}"}},"salp":{{"build":{{"loaders":["json"],"packFolder":"[pack]"}}}}}}"#,
        ))
        .unwrap();
        let options = support::options();
        let (_, mut session) =
            ProjectBuildHost::start(source.clone(), output.clone(), &config, options, &pipeline)
                .await
                .unwrap();
        session.flush_cache().await;
        let mut files = output.walk_files(Utf8Path::new("out")).await.unwrap();
        files.sort();
        let mut expected = built
            .iter()
            .map(|file| format!("out/{pack}/{file}").into())
            .collect::<Vec<camino::Utf8PathBuf>>();
        expected.sort();
        // Where case matters, the folder of the old name stays as well.
        files.retain(|path| path.starts_with(format!("out/{pack}")));
        assert_eq!(files, expected);
    }
}
