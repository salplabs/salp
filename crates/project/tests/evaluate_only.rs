//! `BuildOptions::evaluate_only`: a build that only answers what it makes of
//! the sources reads no file it would copy, and still finds clashing outputs.

use std::sync::{Arc, Mutex};

use camino::Utf8Path;
use salp_fs::{FsFuture, MemFs, ProjectFs};
use salp_project::{BuildError, BuildOptions, ProjectBuildHost};
use salp_project_config::parse_project_config;
use salp_std::BuiltinPipeline;

/// Records which files were read.
struct ReadLog {
    inner: MemFs,
    reads: Mutex<Vec<String>>,
}

impl ProjectFs for ReadLog {
    salp_fs::delegate_project_fs!(inner; write, metadata, remove_file, create_dir_all, remove_dir_all, read_dir, exists, is_dir);

    fn read<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<u8>> {
        self.reads.lock().unwrap().push(path.to_string());
        self.inner.read(path)
    }
}

/// The outputs of `files` and the sources the build read.
async fn evaluate(files: &[(&str, &str)]) -> (Result<Vec<String>, BuildError>, Vec<String>) {
    let config = parse_project_config(
        r#"{"name":"test","packs":{"behaviorPack":"BP","resourcePack":"RP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json","**/*.jsonc"]}]}}}"#,
    )
    .unwrap();
    let source = Arc::new(ReadLog {
        inner: MemFs::with_files(files.iter().copied()),
        reads: Mutex::default(),
    });
    let mut session = ProjectBuildHost::open(
        source.clone(),
        Arc::new(MemFs::new()),
        &config,
        BuildOptions {
            targets: salp_project_config::TargetPlan::folder("out"),
            evaluate_only: true,
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let outputs = session
        .prepare_build(&BuiltinPipeline::new())
        .await
        .map(|_| {
            let (outputs, _) = session.effective_outputs(false);
            outputs
                .into_iter()
                .map(|output| output.path.to_string())
                .collect()
        });
    let reads = std::mem::take(&mut *source.reads.lock().unwrap());
    (outputs, reads)
}

#[tokio::test]
async fn files_a_build_only_copies_stay_unread() {
    let (outputs, reads) = evaluate(&[
        ("BP/entities/a.json", r#"{"id":"a"}"#),
        ("RP/textures/a.png", "pixels"),
    ])
    .await;
    // The index lists copied files itself.
    assert_eq!(outputs.unwrap(), ["BP/entities/a.json"]);
    assert!(reads.iter().any(|path| path == "BP/entities/a.json"));
    assert!(
        !reads.iter().any(|path| path.ends_with(".png")),
        "{reads:?}"
    );
}

#[tokio::test]
async fn two_sources_of_one_output_still_clash() {
    let (outputs, _) = evaluate(&[
        ("BP/entities/a.json", r#"{"id":"a"}"#),
        ("BP/entities/a.jsonc", r#"{"id":"a"}"#),
    ])
    .await;
    assert!(
        matches!(outputs, Err(BuildError::OutputCollision { .. })),
        "{outputs:?}"
    );
}
