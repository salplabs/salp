mod support;
use std::sync::Arc;

use camino::{Utf8Path, Utf8PathBuf};
use salp_fs::{MemFs, ProjectFs};
use salp_project::{BuildError, BuildOptions, ProjectBuildHost};
use salp_project_config::{
    parse_project_config, TargetEntry, TargetName, TargetPlan, TargetResolver,
};
use salp_std::BuiltinPipeline;

/// Resolves `minecraft` to a `mojang` folder beside the project outputs.
struct Mojang;

impl TargetResolver for Mojang {
    fn resolve(&self, name: TargetName) -> Option<Utf8PathBuf> {
        (name == TargetName::Minecraft).then(|| Utf8PathBuf::from("mojang"))
    }
}

fn config() -> salp_project_config::ProjectConfig {
    // Pack ids say nothing about kinds, so the manifests must.
    parse_project_config(
        r#"{"name":"demo","packs":{"main":"BP","art":"RP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}}"#,
    )
    .unwrap()
}

const PACK_FILES: [(&str, &str); 4] = [
    (
        "BP/manifest.json",
        r#"{"header":{"uuid":"AAAA-1"},"modules":[{"type":"data"}]}"#,
    ),
    ("BP/entities/pig.json", r#"{"value":1}"#),
    (
        "RP/manifest.json",
        r#"{"header":{"uuid":"aaaa-2"},"modules":[{"type":"resources"}]}"#,
    ),
    ("RP/textures/pig.json", r#"{"value":2}"#),
];

fn source() -> Arc<MemFs> {
    Arc::new(MemFs::with_files(PACK_FILES))
}

fn options() -> BuildOptions {
    BuildOptions {
        targets: TargetPlan {
            entries: vec![
                TargetEntry::Path("out".into()),
                TargetEntry::Named(TargetName::Minecraft),
            ],
            pack_folder: None,
            label: None,
            resolver: Arc::new(Mojang),
        },
        ..Default::default()
    }
}

async fn exists(fs: &MemFs, path: &str) -> bool {
    fs.exists(Utf8Path::new(path)).await.unwrap()
}

#[tokio::test]
async fn one_build_publishes_every_destination_and_prunes_them_together() {
    let source = source();
    let output = Arc::new(MemFs::new());
    let pipeline = BuiltinPipeline::new();
    let (stats, mut session) = ProjectBuildHost::start(
        source.clone(),
        output.clone(),
        &config(),
        options(),
        &pipeline,
    )
    .await
    .unwrap();
    assert_eq!(stats.files_written, 8, "four outputs in two destinations");
    let report = |stats: &salp_project::BuildStats| {
        stats
            .published
            .iter()
            .map(|destination| {
                (
                    destination.id.clone(),
                    destination.written.len(),
                    destination.removed.len(),
                )
            })
            .collect::<Vec<_>>()
    };
    assert_eq!(
        report(&stats),
        [("project".to_owned(), 4, 0), ("minecraft".to_owned(), 4, 0)]
    );
    for path in [
        "out/BP/entities/pig.json",
        "out/RP/textures/pig.json",
        "mojang/development_behavior_packs/demo_BP/entities/pig.json",
        "mojang/development_behavior_packs/demo_BP/manifest.json",
        "mojang/development_resource_packs/demo_RP/textures/pig.json",
    ] {
        assert!(exists(&output, path).await, "{path}");
    }

    source
        .remove_file(Utf8Path::new("BP/entities/pig.json"))
        .await
        .unwrap();
    let rebuilt = session
        .rebuild(&[Utf8PathBuf::from("BP/entities/pig.json")], &pipeline)
        .await
        .unwrap();
    assert_eq!(
        report(&rebuilt.into()),
        [("project".to_owned(), 0, 1), ("minecraft".to_owned(), 0, 1)]
    );
    assert!(!exists(&output, "out/BP/entities/pig.json").await);
    assert!(
        !exists(
            &output,
            "mojang/development_behavior_packs/demo_BP/entities/pig.json"
        )
        .await
    );
    assert!(
        exists(
            &output,
            "mojang/development_behavior_packs/demo_BP/manifest.json"
        )
        .await
    );
    session.flush_cache().await;

    // A cold build of a project that stopped publishing to Minecraft prunes
    // only its own pack folders there.
    output
        .write(
            Utf8Path::new("mojang/development_behavior_packs/other/manifest.json"),
            b"another project",
        )
        .await
        .unwrap();
    let only_out = support::options();
    ProjectBuildHost::start(source, output.clone(), &config(), only_out, &pipeline)
        .await
        .unwrap();
    assert!(
        exists(
            &output,
            "mojang/development_behavior_packs/other/manifest.json"
        )
        .await
    );
}

#[tokio::test]
async fn changing_manifest_kind_redirects_the_whole_pack() {
    let source = source();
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
    let manifest = Utf8Path::new("BP/manifest.json");
    source
        .write(
            manifest,
            br#"{"header":{"uuid":"AAAA-1"},"modules":[{"type":"resources"}]}"#,
        )
        .await
        .unwrap();
    session
        .rebuild(&[manifest.into()], &pipeline)
        .await
        .unwrap();
    for file in ["manifest.json", "entities/pig.json"] {
        let path = format!("mojang/development_resource_packs/demo_BP/{file}");
        assert!(exists(&output, &path).await, "{path}");
    }
}

#[tokio::test]
async fn a_foreign_pack_in_any_destination_blocks_every_destination() {
    let output = Arc::new(MemFs::with_files([(
        "mojang/development_resource_packs/demo_RP/manifest.json",
        "someone else's pack",
    )]));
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
    assert!(matches!(
        error,
        BuildError::UnmanagedOutputPack { manifest, pack, destination }
            if manifest == "mojang/development_resource_packs/demo_RP/manifest.json"
                && pack == "art"
                && destination == "minecraft"
    ));
    assert!(!exists(&output, "out/BP/entities/pig.json").await);
}

#[tokio::test]
async fn replacing_is_scoped_to_one_pack_in_one_destination() {
    let foreign = "mojang/development_resource_packs/demo_RP/manifest.json";
    for (rule, allowed) in [
        ("art@project", false),
        ("main@minecraft", false),
        ("art@minecraft", true),
        ("*@minecraft", true),
    ] {
        let output = Arc::new(MemFs::with_files([(foreign, "someone else's pack")]));
        let mut options = options();
        options.overwrite = vec![salp_project_config::OverwriteRule::parse(rule)];
        let built = ProjectBuildHost::start(
            source(),
            output.clone(),
            &config(),
            options,
            &BuiltinPipeline::new(),
        )
        .await;
        assert_eq!(built.is_ok(), allowed, "{rule}");
    }
}

#[tokio::test]
async fn development_packs_with_the_built_uuid_stay_ours_without_a_cache() {
    // As after deleting `salp/.local/cache`: the pack in Minecraft is still this
    // project's by its manifest UUID, in any letter case.
    let output = Arc::new(MemFs::with_files([
        (
            "mojang/development_behavior_packs/demo_BP/manifest.json",
            r#"{"header":{"uuid":"aaaa-1"}}"#,
        ),
        ("out/BP/manifest.json", r#"{"header":{"uuid":"aaaa-1"}}"#),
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
    // Project folders still require the cache.
    assert!(matches!(
        error,
        BuildError::UnmanagedOutputPack { destination, .. } if destination == "project:out"
    ));
    output
        .remove_file(Utf8Path::new("out/BP/manifest.json"))
        .await
        .unwrap();
    ProjectBuildHost::start(
        source(),
        output,
        &config(),
        options(),
        &BuiltinPipeline::new(),
    )
    .await
    .unwrap();
}

#[tokio::test]
async fn changing_targets_moves_the_next_build() {
    let output = Arc::new(MemFs::new());
    let pipeline = BuiltinPipeline::new();
    let (_, mut session) = ProjectBuildHost::start(
        source(),
        output.clone(),
        &config(),
        support::options(),
        &pipeline,
    )
    .await
    .unwrap();
    assert!(
        !exists(
            &output,
            "mojang/development_behavior_packs/demo_BP/manifest.json"
        )
        .await
    );
    session.set_targets(options().targets, output.clone());
    session.build(&pipeline).await.unwrap();
    assert!(
        exists(
            &output,
            "mojang/development_behavior_packs/demo_BP/manifest.json"
        )
        .await
    );
    assert_eq!(session.targets().destinations().len(), 2);
}

#[tokio::test]
async fn development_destinations_say_which_reload_picks_up_a_build() {
    use salp_project_config::reload::PackReload;
    let source = source();
    source
        .write(Utf8Path::new("BP/functions/tick.mcfunction"), b"say one")
        .await
        .unwrap();
    let output = Arc::new(MemFs::new());
    let pipeline = BuiltinPipeline::new();
    let (stats, mut session) = ProjectBuildHost::start(
        source.clone(),
        output.clone(),
        &config(),
        options(),
        &pipeline,
    )
    .await
    .unwrap();
    let reloads = |stats: &salp_project::BuildStats| {
        stats
            .published
            .iter()
            .map(|destination| destination.reload)
            .collect::<Vec<_>>()
    };
    // Project folders reload nothing; new packs need loading.
    assert_eq!(reloads(&stats), [None, Some(PackReload::Packs)]);

    source
        .write(Utf8Path::new("BP/functions/tick.mcfunction"), b"say two")
        .await
        .unwrap();
    let rebuilt = session
        .rebuild(
            &[Utf8PathBuf::from("BP/functions/tick.mcfunction")],
            &pipeline,
        )
        .await
        .unwrap();
    assert_eq!(reloads(&rebuilt.into()), [None, Some(PackReload::Scripts)]);

    source
        .write(Utf8Path::new("BP/entities/pig.json"), br#"{"value":3}"#)
        .await
        .unwrap();
    let rebuilt = session
        .rebuild(&[Utf8PathBuf::from("BP/entities/pig.json")], &pipeline)
        .await
        .unwrap();
    assert_eq!(reloads(&rebuilt.into()), [None, Some(PackReload::Packs)]);
}

#[cfg(unix)]
#[tokio::test]
async fn a_linked_pack_folder_in_minecraft_is_left_alone() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    for (path, text) in PACK_FILES {
        std::fs::create_dir_all(root.join(path).parent().unwrap()).unwrap();
        std::fs::write(root.join(path), text).unwrap();
    }
    // A developer linked the behavior pack straight into Minecraft.
    std::fs::create_dir_all(root.join("mojang/development_behavior_packs")).unwrap();
    std::os::unix::fs::symlink(
        root.join("BP"),
        root.join("mojang/development_behavior_packs/demo_BP"),
    )
    .unwrap();
    let fs = Arc::new(salp_fs::NativeFs::new(root));
    let outputs = Arc::new(
        salp_fs::NativeFs::new(root).for_outputs(vec![root.join("mojang"), root.join("out")]),
    );
    let mut session = ProjectBuildHost::open(fs, outputs, &config(), options())
        .await
        .unwrap();
    let stats = session.build(&BuiltinPipeline::new()).await.unwrap();
    assert!(stats
        .warnings
        .iter()
        .any(|warning| warning.contains("is a link")));
    // The resource pack still lands, and the linked sources are untouched.
    assert!(root
        .join("mojang/development_resource_packs/demo_RP/manifest.json")
        .is_file());
    assert_eq!(
        std::fs::read_to_string(root.join("BP/entities/pig.json")).unwrap(),
        r#"{"value":1}"#
    );
}

#[cfg(unix)]
#[tokio::test]
async fn a_link_to_minecraft_may_lead_above_the_project() {
    let dir = tempfile::tempdir().unwrap();
    let root = &dir.path().join("development_behavior_packs/project");
    for (path, text) in PACK_FILES {
        std::fs::create_dir_all(root.join(path).parent().unwrap()).unwrap();
        std::fs::write(root.join(path), text).unwrap();
    }
    std::os::unix::fs::symlink(dir.path(), root.join("mojang")).unwrap();
    let fs = Arc::new(salp_fs::NativeFs::new(root));
    let outputs =
        salp_fs::NativeFs::new(root).for_outputs(vec![root.join("mojang"), root.join("out")]);
    let mut session = ProjectBuildHost::open(fs, Arc::new(outputs), &config(), options())
        .await
        .unwrap();
    session.build(&BuiltinPipeline::new()).await.unwrap();
    let published = dir.path().join("development_behavior_packs/demo_BP");
    assert!(published.join("manifest.json").is_file());
}

#[tokio::test]
async fn per_pack_reports_are_relative_to_each_output_folder() {
    let source = source();
    let mut options = options();
    options.targets.entries = vec![TargetEntry::PerPack(
        [
            ("main".into(), "out/b".into()),
            ("art".into(), "out/r".into()),
        ]
        .into(),
    )];
    let pipeline = BuiltinPipeline::new();
    let (stats, mut session) = ProjectBuildHost::start(
        source.clone(),
        Arc::new(MemFs::new()),
        &config(),
        options,
        &pipeline,
    )
    .await
    .unwrap();
    let published = salp_protocol::BuildStats::from(&stats).published;
    assert_eq!(published.len(), 2);
    let art = published.iter().find(|dest| dest.root == "out/r").unwrap();
    assert_eq!(art.written, ["RP/manifest.json", "RP/textures/pig.json"]);
    source
        .remove_file(Utf8Path::new("RP/textures/pig.json"))
        .await
        .unwrap();
    let rebuilt: salp_project::BuildStats = session
        .rebuild(&[Utf8PathBuf::from("RP/textures/pig.json")], &pipeline)
        .await
        .unwrap()
        .into();
    let published = salp_protocol::BuildStats::from(&rebuilt).published;
    assert_eq!(
        published
            .iter()
            .find(|dest| dest.root == "out/r")
            .unwrap()
            .removed,
        ["RP/textures/pig.json"]
    );
}

#[tokio::test]
async fn a_retry_for_one_project_folder_cannot_replace_the_next_folder() {
    let output = Arc::new(MemFs::with_files([
        ("out/BP/manifest.json", "first"),
        ("other/BP/manifest.json", "second"),
    ]));
    let run = |root: &str, rule: Option<&str>| {
        let mut options = options();
        options.targets.entries = vec![TargetEntry::Path(root.into())];
        options.overwrite = rule
            .into_iter()
            .map(salp_project_config::OverwriteRule::parse)
            .collect();
        let output = output.clone();
        async move {
            ProjectBuildHost::start(
                source(),
                output,
                &config(),
                options,
                &BuiltinPipeline::new(),
            )
            .await
            .err()
        }
    };
    let Some(BuildError::UnmanagedOutputPack {
        pack, destination, ..
    }) = run("out", None).await
    else {
        panic!("expected a prompt for out")
    };
    let rule = format!("{pack}@{destination}");
    let retry = run("other", Some(&rule)).await;
    assert!(
        matches!(retry, Some(BuildError::UnmanagedOutputPack { destination, .. }) if destination == "project:other")
    );
    assert_eq!(
        output
            .read(Utf8Path::new("other/BP/manifest.json"))
            .await
            .unwrap(),
        b"second"
    );
    assert_eq!(rule, "main@project:out");
    assert!(run("out", Some(&rule)).await.is_none());
    assert!(run("other", Some("main@project")).await.is_none());
}

#[tokio::test]
async fn overwrite_retry_is_limited_to_the_failed_folder() {
    let first = "out @home/BP/manifest.json";
    let second = "other/BP/manifest.json";
    let output = Arc::new(MemFs::with_files([
        (first, "foreign one"),
        (second, "foreign two"),
    ]));
    let mut options = options();
    options.targets.entries = vec![
        TargetEntry::Path("out @home".into()),
        TargetEntry::Path("other".into()),
    ];
    let run = |options| {
        let output = output.clone();
        async move {
            ProjectBuildHost::start(
                source(),
                output,
                &config(),
                options,
                &BuiltinPipeline::new(),
            )
            .await
            .err()
        }
    };
    let conflict = run(options.clone()).await.unwrap();
    let BuildError::UnmanagedOutputPack {
        pack,
        destination,
        manifest,
    } = &conflict
    else {
        panic!("{conflict}")
    };
    assert_eq!(manifest, first);
    let selector = format!("{pack}@{destination}");
    let mut retry = options.clone();
    retry.overwrite = vec![salp_project_config::OverwriteRule::parse(&selector)];
    assert!(
        matches!(run(retry).await,Some(BuildError::UnmanagedOutputPack {manifest,..}) if manifest == second)
    );
    let quoted = if cfg!(windows) {
        "--overwrite \"main@project:out @home\""
    } else {
        "--overwrite 'main@project:out @home'"
    };
    assert!(conflict.to_string().contains(quoted), "{conflict}");
    // Without a folder the rule fits neither, and the error names the one to pass.
    options.overwrite = vec![salp_project_config::OverwriteRule::parse("main@project")];
    let message = run(options).await.unwrap().to_string();
    assert!(message.contains(quoted), "{message}");
    assert_eq!(
        output.read(Utf8Path::new(first)).await.unwrap(),
        b"foreign one"
    );
    assert_eq!(
        output.read(Utf8Path::new(second)).await.unwrap(),
        b"foreign two"
    );
}

#[tokio::test]
async fn case_aliases_probe_the_output_volume_independently_of_the_project_root() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("Builds");
    std::fs::create_dir(&root).unwrap();
    let lower = dir.path().join("builds");
    let fs = salp_fs::NativeFs::new(dir.path().join("missing-project"))
        .for_outputs([root.clone(), lower.clone()]);
    let mut options = options();
    options.targets.entries = [&root, &lower]
        .into_iter()
        .map(|p| TargetEntry::Path(p.to_str().unwrap().into()))
        .collect();
    let plan = options
        .targets
        .resolve(&config(), |_| None)
        .for_output(&fs)
        .await
        .unwrap();
    assert_eq!(
        plan.destinations().len(),
        if lower.exists() { 1 } else { 2 }
    );
}

#[tokio::test]
async fn rerouting_a_pack_protects_the_previous_manifest_and_reports_removals() {
    for replace in [true, false] {
        let source = source();
        let output = Arc::new(MemFs::new());
        let pipeline = BuiltinPipeline::new();
        let mut options = options();
        options.targets = TargetPlan::folder("A");
        let (_, mut session) = ProjectBuildHost::start(
            source.clone(),
            output.clone(),
            &config(),
            options.clone(),
            &pipeline,
        )
        .await
        .unwrap();
        session.flush_cache().await;
        drop(session);
        let path = Utf8Path::new("A/RP/manifest.json");
        if replace {
            output.write(path, b"other pack").await.unwrap();
        }
        options.targets.entries = vec![TargetEntry::PerPack(
            [("main".into(), "A".into()), ("art".into(), "B".into())].into(),
        )];
        let result =
            ProjectBuildHost::start(source, output.clone(), &config(), options, &pipeline).await;
        if replace {
            assert!(
                matches!(result, Err(BuildError::UnmanagedOutputPack { manifest, pack, destination }) if manifest == path && pack == "art" && destination == "project:A")
            );
            assert_eq!(output.read(path).await.unwrap(), b"other pack");
        } else {
            let stats = result.unwrap().0;
            let old = stats
                .published
                .iter()
                .find(|dest| dest.id == "project:A")
                .unwrap();
            assert!(old.removed.iter().any(|removed| removed == path));
        }
    }
}

/// With a shared folder name, `art` looks like it used to live where `main` does.
#[tokio::test]
async fn one_approval_is_enough_when_packs_share_a_folder_name() {
    let config = config();
    let source = source();
    let output = Arc::new(MemFs::new());
    let pipeline = BuiltinPipeline::new();
    let mut options = options();
    options.targets.pack_folder = Some(salp_project_config::PackNaming {
        template: "[project]".into(),
        profile: "dev".into(),
        label: None,
    });
    options.targets.entries = vec![TargetEntry::PerPack(
        [
            ("main".into(), "out/b".into()),
            ("art".into(), "out/r".into()),
        ]
        .into(),
    )];
    for (path, pack, folder) in [
        ("out/b/demo/manifest.json", "main", "project:out/b"),
        ("out/r/demo/manifest.json", "art", "project:out/r"),
    ] {
        let start = |options| {
            ProjectBuildHost::start(source.clone(), output.clone(), &config, options, &pipeline)
        };
        let (_, mut session) = start(options.clone()).await.unwrap();
        session.flush_cache().await;
        drop(session);
        let path = Utf8Path::new(path);
        output.write(path, b"foreign pack").await.unwrap();
        let conflict = start(options.clone()).await.err().unwrap();
        assert!(
            matches!(&conflict, BuildError::UnmanagedOutputPack { pack: p, destination, .. } if p == pack && destination == folder),
            "{conflict}"
        );
        assert!(conflict
            .to_string()
            .ends_with(&format!("--overwrite {pack}@{folder}")));
        let mut retry = options.clone();
        retry.overwrite = vec![salp_project_config::OverwriteRule::parse(&format!(
            "{pack}@{folder}"
        ))];
        let (_, mut session) = start(retry).await.unwrap();
        session.flush_cache().await;
        assert_ne!(output.read(path).await.unwrap(), b"foreign pack");
    }
}

#[tokio::test]
async fn pruning_a_nested_former_target_keeps_foreign_manifests() {
    let source = source();
    let output = Arc::new(MemFs::new());
    let pipeline = BuiltinPipeline::new();
    let mut options = options();
    let routes = |art: &str| {
        vec![TargetEntry::PerPack(
            [("main".into(), "A".into()), ("art".into(), art.into())].into(),
        )]
    };
    options.targets.entries = routes("A/mobile");
    let (_, mut session) = ProjectBuildHost::start(
        source.clone(),
        output.clone(),
        &config(),
        options.clone(),
        &pipeline,
    )
    .await
    .unwrap();
    session.flush_cache().await;
    drop(session);
    let path = Utf8Path::new("A/mobile/RP/manifest.json");
    assert!(output.exists(path).await.unwrap());
    output.write(path, b"foreign pack").await.unwrap();
    options.targets.entries = routes("B");
    let result =
        ProjectBuildHost::start(source, output.clone(), &config(), options, &pipeline).await;
    assert_eq!(output.read(path).await.unwrap(), b"foreign pack");
    assert!(result
        .err()
        .unwrap()
        .to_string()
        .contains("A/mobile/RP/manifest.json"));
}

#[tokio::test]
async fn rerouting_an_unpublished_edit_leaves_the_previous_pack_alone() {
    let source = source();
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
    let entity = Utf8Path::new("BP/entities/pig.json");
    source.write(entity, br#"{"value":3}"#).await.unwrap();
    session
        .apply_changes(&[salp_project::BuildChange::Upsert(entity.into())])
        .await
        .unwrap();
    session.prepare_build(&pipeline).await.unwrap();

    let old = Utf8Path::new("mojang/development_behavior_packs/demo_BP");
    output
        .write(&old.join("manifest.json"), b"foreign pack")
        .await
        .unwrap();
    output
        .write(&old.join("entities/pig.json"), b"foreign entity")
        .await
        .unwrap();
    let manifest = Utf8Path::new("BP/manifest.json");
    source
        .write(
            manifest,
            br#"{"header":{"uuid":"AAAA-1"},"modules":[{"type":"resources"}]}"#,
        )
        .await
        .unwrap();
    session
        .rebuild(&[manifest.into()], &pipeline)
        .await
        .unwrap();
    assert_eq!(
        output.read(&old.join("entities/pig.json")).await.unwrap(),
        b"foreign entity"
    );
    assert_eq!(
        output.read(&old.join("manifest.json")).await.unwrap(),
        b"foreign pack"
    );
    assert!(
        exists(
            &output,
            "mojang/development_resource_packs/demo_BP/entities/pig.json"
        )
        .await
    );
}

#[tokio::test]
async fn an_unpublished_write_never_owns_a_file_in_a_shared_output_root() {
    reroute_manifestless_pack(false, LayoutChange::Sibling).await;
}

#[tokio::test]
async fn rerouting_a_published_pack_checks_a_new_manifest_in_the_old_folder() {
    reroute_manifestless_pack(true, LayoutChange::Sibling).await;
}

#[tokio::test]
async fn nested_reroute_checks_the_manifest_above_the_new_pack() {
    reroute_manifestless_pack(true, LayoutChange::NestedPack).await;
}

#[tokio::test]
async fn nested_reroute_checks_the_manifest_above_a_second_destination() {
    reroute_manifestless_pack(true, LayoutChange::NestedTarget).await;
}

#[tokio::test]
async fn nested_reroute_checks_the_manifest_above_a_reused_output() {
    reroute_manifestless_pack(true, LayoutChange::Reuse).await;
}

enum LayoutChange {
    Reuse,
    Sibling,
    NestedPack,
    NestedTarget,
}

async fn reroute_manifestless_pack(publish: bool, layout: LayoutChange) {
    let (id, template, former, file) =
        if matches!(layout, LayoutChange::NestedPack | LayoutChange::Reuse) {
            ("main", "packs/[packType]", "out/packs", "resource/pig.json")
        } else {
            (
                "behaviorPack",
                "[packType]",
                "out/behavior",
                "entities/pig.json",
            )
        };
    let source = Arc::new(MemFs::with_files([(format!("BP/{file}"), "{}")]));
    let output = Arc::new(MemFs::new());
    let pipeline = BuiltinPipeline::new();
    let config =
        parse_project_config(&format!(r#"{{"name":"demo","packs":{{"{id}":"BP"}}}}"#)).unwrap();
    let mut options = options();
    options.targets.entries = vec![TargetEntry::Path("out".into())];
    if matches!(layout, LayoutChange::NestedTarget) {
        options
            .targets
            .entries
            .push(TargetEntry::Path("out/behavior/entities".into()));
    }
    options.targets.pack_folder = Some(salp_project_config::PackNaming {
        template: template.into(),
        profile: "dev".into(),
        label: None,
    });
    let mut session = ProjectBuildHost::open(source.clone(), output.clone(), &config, options)
        .await
        .unwrap();
    let prepared = session.prepare_build(&pipeline).await.unwrap();
    let stats = prepared.report();
    let permit = prepared.into_permit();
    assert!(stats.files_written > 0);
    let old = salp_fs::project_child(Utf8Path::new(former), file);
    if publish {
        session.commit_build(permit, &pipeline).await.unwrap();
        assert!(output.exists(&old).await.unwrap());
    }
    let foreign = salp_fs::project_child(Utf8Path::new(former), "manifest.json");
    output.write(&foreign, b"foreign pack").await.unwrap();
    output.write(&old, b"foreign entity").await.unwrap();
    let manifest = Utf8Path::new("BP/manifest.json");
    source
        .write(manifest, br#"{"modules":[{"type":"resources"}]}"#)
        .await
        .unwrap();
    let mut changed = vec![manifest.to_owned()];
    if matches!(layout, LayoutChange::Reuse) {
        let before = Utf8Path::new("BP/resource/pig.json");
        let after = Utf8Path::new("BP/pig.json");
        source.remove_file(before).await.unwrap();
        source.write(after, br#"{"value":2}"#).await.unwrap();
        changed.extend([before.to_owned(), after.to_owned()]);
    }
    let result = session.rebuild(&changed, &pipeline).await;
    assert_eq!(output.read(&old).await.unwrap(), b"foreign entity");
    let new = format!("out/{}/{file}", template.replace("[packType]", "resource"));
    if publish {
        assert!(result.err().unwrap().to_string().contains(foreign.as_str()));
        assert!(!exists(&output, &new).await);
    } else {
        result.unwrap();
        assert!(exists(&output, &new).await);
    }
}
