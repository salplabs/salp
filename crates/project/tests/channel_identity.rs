//! A destination with a channel identity, such as a Dedicated Server instance,
//! gets channel UUIDs and a version that advances only when a resource pack changes.
#![cfg(not(target_arch = "wasm32"))]

use std::path::Path;
use std::sync::Arc;

use camino::{Utf8Path, Utf8PathBuf};
use salp_fs::NativeFs;
use salp_project::{BuildOptions, ProjectBuildHost};
use salp_project_config::parse_project_config;
use salp_project_config::target::{
    ChannelIdentity, TargetEntry, TargetName, TargetPlan, TargetResolver,
};
use salp_std::BuiltinPipeline;

struct Server(Utf8PathBuf);

impl TargetResolver for Server {
    fn resolve(&self, name: TargetName) -> Option<Utf8PathBuf> {
        (name == TargetName::Server).then(|| self.0.join("instance"))
    }

    fn identity(&self, name: TargetName) -> Option<ChannelIdentity> {
        (name == TargetName::Server).then(|| ChannelIdentity {
            label: "bds".into(),
            ledger: self.0.join("state/authority.json"),
            receipt: self.0.join("state/receipt.json"),
        })
    }
}

const BP: &str = r#"{"format_version":2,"header":{"name":"B","uuid":"11111111-1111-4111-8111-111111111111","version":[1,0,0]},"modules":[{"type":"data","uuid":"22222222-2222-4222-8222-222222222222","version":[1,0,0]}],"dependencies":[{"uuid":"33333333-3333-4333-8333-333333333333","version":[1,0,0]}]}"#;
const RP: &str = r#"{"format_version":2,"header":{"name":"R","uuid":"33333333-3333-4333-8333-333333333333","version":[1,0,0]},"modules":[{"type":"resources","uuid":"44444444-4444-4444-8444-444444444444","version":[1,0,0]}]}"#;

fn write(root: &Path, path: &str, text: &str) {
    let path = root.join(path);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

async fn build(root: &Utf8Path) {
    open(root, None)
        .await
        .build(&BuiltinPipeline::new())
        .await
        .unwrap();
}

async fn open(
    root: &Utf8Path,
    memory_outputs: Option<Arc<salp_project::MemoryOutputState>>,
) -> ProjectBuildHost {
    open_with(root, memory_outputs, false).await
}

async fn open_with(
    root: &Utf8Path,
    memory_outputs: Option<Arc<salp_project::MemoryOutputState>>,
    no_cache: bool,
) -> ProjectBuildHost {
    let config = parse_project_config(
        r#"{"name":"demo","packs":{"behaviorPack":"BP","resourcePack":"RP"}}"#,
    )
    .unwrap();
    ProjectBuildHost::open(
        Arc::new(NativeFs::new(root.as_std_path())),
        Arc::new(
            NativeFs::new(root.as_std_path())
                .for_outputs(vec![root.join("instance").into_std_path_buf()]),
        ),
        &config,
        BuildOptions {
            targets: TargetPlan {
                entries: vec![TargetEntry::Named(TargetName::Server)],
                pack_folder: None,
                label: None,
                resolver: Arc::new(Server(root.to_owned())),
            },
            memory_outputs,
            no_cache,
            ..Default::default()
        },
    )
    .await
    .unwrap()
}

fn manifest(root: &Utf8Path, kind: &str) -> serde_json::Value {
    let folder = if kind == "behavior" {
        "demo_BP"
    } else {
        "demo_RP"
    };
    let path = root.join(format!(
        "instance/development_{kind}_packs/{folder}/manifest.json"
    ));
    serde_json::from_slice(&std::fs::read(&path).unwrap_or_else(|error| panic!("{path}: {error}")))
        .unwrap()
}

#[tokio::test]
async fn server_packs_get_channel_uuids_and_a_version_that_follows_resources() {
    let dir = tempfile::tempdir().unwrap();
    let root = Utf8Path::from_path(dir.path()).unwrap();
    write(dir.path(), "BP/manifest.json", BP);
    write(dir.path(), "BP/functions/a.mcfunction", "say a");
    write(dir.path(), "RP/manifest.json", RP);
    write(dir.path(), "RP/texts/en_US.lang", "a=a");
    build(root).await;
    let behavior = manifest(root, "behavior");
    let resource = manifest(root, "resource");
    assert_ne!(
        behavior["header"]["uuid"],
        "11111111-1111-4111-8111-111111111111"
    );
    assert_eq!(
        behavior["dependencies"][0]["uuid"],
        resource["header"]["uuid"]
    );
    let first = resource["header"]["version"].clone();
    assert_eq!(behavior["header"]["version"], first);

    build(root).await;
    assert_eq!(manifest(root, "resource")["header"]["version"], first);

    // Behavior changes reload; they keep the version.
    write(dir.path(), "BP/functions/a.mcfunction", "say b");
    build(root).await;
    assert_eq!(manifest(root, "behavior")["header"]["version"], first);

    // A resource change must reach clients that cached the previous version.
    write(dir.path(), "RP/texts/en_US.lang", "a=b");
    build(root).await;
    let second = manifest(root, "resource")["header"]["version"].clone();
    assert_ne!(second, first);
    assert_eq!(manifest(root, "behavior")["header"]["version"], second);
    assert_eq!(
        manifest(root, "resource")["header"]["uuid"],
        resource["header"]["uuid"]
    );
}

#[tokio::test]
async fn a_resource_rebuilt_unchanged_in_memory_keeps_the_version() {
    let dir = tempfile::tempdir().unwrap();
    let root = Utf8Path::from_path(dir.path()).unwrap();
    write(dir.path(), "BP/manifest.json", BP);
    write(dir.path(), "RP/manifest.json", RP);
    write(dir.path(), "RP/texts/en_US.lang", "a=a");
    let pipeline = BuiltinPipeline::new();
    let mut session = open(root, Some(Arc::default())).await;
    session.build(&pipeline).await.unwrap();
    let first = manifest(root, "resource")["header"]["version"].clone();

    // Saved again with the same content: what clients cached is still current.
    write(dir.path(), "RP/texts/en_US.lang", "a=a");
    session
        .apply_changes(&[salp_project::BuildChange::Upsert(
            "RP/texts/en_US.lang".into(),
        )])
        .await
        .unwrap();
    session.build(&pipeline).await.unwrap();
    assert_eq!(manifest(root, "resource")["header"]["version"], first);

    write(dir.path(), "RP/texts/en_US.lang", "a=b");
    session
        .apply_changes(&[salp_project::BuildChange::Upsert(
            "RP/texts/en_US.lang".into(),
        )])
        .await
        .unwrap();
    session.build(&pipeline).await.unwrap();
    assert_ne!(manifest(root, "resource")["header"]["version"], first);
}

#[tokio::test]
async fn a_build_without_the_cache_keeps_the_version_of_unchanged_resources() {
    let dir = tempfile::tempdir().unwrap();
    let root = Utf8Path::from_path(dir.path()).unwrap();
    write(dir.path(), "BP/manifest.json", BP);
    write(dir.path(), "RP/manifest.json", RP);
    write(dir.path(), "RP/texts/en_US.lang", "a=a");
    build(root).await;
    let first = manifest(root, "resource")["header"]["version"].clone();
    for _ in 0..2 {
        open_with(root, None, true)
            .await
            .build(&BuiltinPipeline::new())
            .await
            .unwrap();
        assert_eq!(manifest(root, "resource")["header"]["version"], first);
    }
}
