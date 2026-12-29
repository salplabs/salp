use std::{fs, process::Command};

mod support;
use support::isolated;

#[test]
fn build_requires_explicit_adoption_then_retains_pack_ownership() {
    let root = tempfile::tempdir().unwrap();
    support::write(
        root.path(),
        "config.json",
        r#"{"name":"test","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}}"#,
    );
    support::write(
        root.path(),
        "BP/manifest.json",
        r#"{"header":{"name":"ours"}}"#,
    );
    support::write(root.path(), "BP/entity.json", r#"{"value":1}"#);
    support::write(root.path(), "out/BP/manifest.json", "foreign pack");
    support::write(root.path(), "out/BP/notes.txt", "keep");
    let run = |extra: &[&str]| {
        isolated(Command::new(env!("CARGO_BIN_EXE_salp")))
            .args(["build", "--target", "out", "--quiet"])
            .args(extra)
            .current_dir(root.path())
            .output()
            .unwrap()
    };
    let denied = run(&[]);
    assert!(!denied.status.success());
    assert!(String::from_utf8_lossy(&denied.stderr).contains("--overwrite behaviorPack@project"));
    assert!(!root.path().join("out/BP/entity.json").exists());
    assert_eq!(
        fs::read_to_string(root.path().join("out/BP/manifest.json")).unwrap(),
        "foreign pack"
    );
    // Replacing another pack, or this pack in another target, is not enough.
    for extra in [
        &["--overwrite", "resourcePack"][..],
        &["--overwrite", "behaviorPack@minecraft"][..],
    ] {
        assert!(!run(extra).status.success());
    }
    for extra in [
        &["--overwrite", "behaviorPack@project"][..],
        &["--no-cache"][..],
        &[][..],
    ] {
        let result = run(extra);
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
    }
    assert_eq!(
        fs::read_to_string(root.path().join("out/BP/notes.txt")).unwrap(),
        "keep"
    );
}

#[test]
fn build_and_dev_help_expose_the_deliberate_overwrite_flag() {
    for command in ["build", "dev"] {
        let output = isolated(Command::new(env!("CARGO_BIN_EXE_salp")))
            .args([command, "--help"])
            .output()
            .unwrap();
        assert!(output.status.success());
        assert!(String::from_utf8_lossy(&output.stdout).contains("--overwrite <PACK[@TARGET]>"));
    }
}

#[test]
#[cfg(unix)]
fn builds_never_write_through_links_inside_a_target() {
    let root = tempfile::tempdir().unwrap();
    fs::create_dir_all(root.path().join("BP/entities")).unwrap();
    fs::create_dir_all(root.path().join("out/BP")).unwrap();
    fs::write(root.path().join("config.json"), r#"{"name":"test","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}}"#).unwrap();
    fs::write(
        root.path().join("BP/entities/pig.json"),
        r#"{ "value": 1 }"#,
    )
    .unwrap();
    // A link from the output back into the sources, as a sync tool might leave.
    std::os::unix::fs::symlink(
        root.path().join("BP/entities"),
        root.path().join("out/BP/entities"),
    )
    .unwrap();
    let output = isolated(Command::new(env!("CARGO_BIN_EXE_salp")))
        .args(["build", "--target", "out", "--quiet"])
        .current_dir(root.path())
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(
        String::from_utf8_lossy(&output.stderr).contains("through the link"),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        fs::read_to_string(root.path().join("BP/entities/pig.json")).unwrap(),
        r#"{ "value": 1 }"#
    );
}

#[test]
fn builds_into_minecraft_carry_the_profiles_label() {
    let root = tempfile::tempdir().unwrap();
    let game = tempfile::tempdir().unwrap();
    fs::create_dir_all(root.path().join("BP")).unwrap();
    fs::write(
        root.path().join("config.json"),
        r#"{"name":"test","packs":{"behaviorPack":"BP"},"salp":{"profiles":{"play":{"extends":"release","target":"minecraft"}}}}"#,
    )
    .unwrap();
    let source = r#"{"header":{"name":"Mobs","uuid":"11111111-1111-4111-8111-111111111111","version":[1,0,0]},"modules":[{"type":"data"}]}"#;
    fs::write(root.path().join("BP/manifest.json"), source).unwrap();
    let built = |args: &[&str]| {
        let result = isolated(Command::new(env!("CARGO_BIN_EXE_salp")))
            .env("SALP_COM_MOJANG_PATH", game.path())
            .args(["build", "--quiet"])
            .args(args)
            .current_dir(root.path())
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        let manifest = game
            .path()
            .join("development_behavior_packs/test_BP/manifest.json");
        let manifest: serde_json::Value =
            serde_json::from_slice(&fs::read(manifest).unwrap()).unwrap();
        manifest["header"]["name"].as_str().unwrap().to_owned()
    };
    assert_eq!(built(&["--profile", "dev"]), "Mobs [dev]");
    assert_eq!(built(&["--profile", "play"]), "Mobs");
    // The mode decides, as it does for exports.
    assert_eq!(
        built(&["--profile", "play", "--mode", "debug"]),
        "Mobs [play]"
    );
    assert_eq!(
        fs::read_to_string(root.path().join("BP/manifest.json")).unwrap(),
        source
    );
}

#[test]
fn nested_target_override_is_excluded_with_and_without_cache() {
    let root = tempfile::tempdir().unwrap();
    support::write(
        root.path(),
        "config.json",
        r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#,
    );
    support::write(root.path(), "BP/nested/target/a.json", "{}");
    for extra in [&[][..], &[][..], &["--no-cache"][..]] {
        let output = isolated(Command::new(env!("CARGO_BIN_EXE_salp")))
            .args(["build", "--target", "BP/target", "--quiet"])
            .args(extra)
            .current_dir(root.path())
            .output()
            .unwrap();
        assert!(output.status.success(), "{output:?}");
        let pack = root.path().join("BP/target/BP");
        assert!(pack.join("nested/target/a.json").is_file());
        assert!(!pack.join("target").exists());
    }
}
