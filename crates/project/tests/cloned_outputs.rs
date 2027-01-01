//! Large files a build copies unchanged are cloned from their source on
//! filesystems that share a root, and written from the prepared bytes when the
//! source changed in between.
#![cfg(not(target_arch = "wasm32"))]

mod support;
use std::path::Path;
use std::sync::Arc;

use salp_fs::NativeFs;
use salp_project::ProjectBuildHost;
use salp_project_config::parse_project_config;
use salp_std::BuiltinPipeline;

const SIZE: usize = 2 * 1024 * 1024;

fn sound(seed: u8) -> Vec<u8> {
    (0..SIZE)
        .map(|index| (index as u8).wrapping_mul(seed))
        .collect()
}

async fn open(root: &Path) -> ProjectBuildHost {
    let config = parse_project_config(r#"{"name":"t","packs":{"resourcePack":"RP"}}"#).unwrap();
    let fs = Arc::new(NativeFs::new(root));
    ProjectBuildHost::open(fs.clone(), fs, &config, support::options())
        .await
        .unwrap()
}

#[tokio::test]
async fn large_copied_files_publish_their_prepared_bytes() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    std::fs::create_dir_all(root.join("RP/sounds")).unwrap();
    std::fs::write(root.join("RP/sounds/a.ogg"), sound(3)).unwrap();
    let pipeline = BuiltinPipeline::new();

    let mut session = open(root).await;
    session.build(&pipeline).await.unwrap();
    assert_eq!(
        std::fs::read(root.join("out/RP/sounds/a.ogg")).unwrap(),
        sound(3)
    );

    // The source changes after the build read it but before it commits: the
    // output gets the bytes the build prepared, never the newer source.
    std::fs::write(root.join("RP/sounds/a.ogg"), sound(5)).unwrap();
    // Old enough to be cloned, so the commit takes the clone path.
    std::fs::File::options()
        .write(true)
        .open(root.join("RP/sounds/a.ogg"))
        .unwrap()
        .set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(60))
        .unwrap();
    let mut session = open(root).await;
    let permit = session
        .prepare_build(&pipeline)
        .await
        .unwrap()
        .into_permit();
    std::fs::write(root.join("RP/sounds/a.ogg"), sound(7)).unwrap();
    session.commit_build(permit, &pipeline).await.unwrap();
    assert_eq!(
        std::fs::read(root.join("out/RP/sounds/a.ogg")).unwrap(),
        sound(5)
    );
}

#[tokio::test]
async fn a_clone_of_a_read_only_source_stays_writable() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let source = root.join("RP/sounds/a.ogg");
    std::fs::create_dir_all(source.parent().unwrap()).unwrap();
    std::fs::write(&source, sound(3)).unwrap();
    // Old enough to clone, and read-only as some checkouts leave files.
    let file = std::fs::File::options().write(true).open(&source).unwrap();
    file.set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(60))
        .unwrap();
    drop(file);
    let mut permissions = std::fs::metadata(&source).unwrap().permissions();
    permissions.set_readonly(true);
    std::fs::set_permissions(&source, permissions).unwrap();

    let mut session = open(root).await;
    session.build(&BuiltinPipeline::new()).await.unwrap();
    let output = root.join("out/RP/sounds/a.ogg");
    assert_eq!(std::fs::read(&output).unwrap(), sound(3));
    assert!(!std::fs::metadata(&output).unwrap().permissions().readonly());
}
