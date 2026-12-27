//! The compiler binary, run as hosts' packaging scripts run it.

use salp_bedrock_bundle::bundle_name;
use std::{fs, process::Command};

const BINARY: &str = env!("CARGO_BIN_EXE_package_bedrock_data");

/// Separate processes compile identical bundles, and `--check` accepts them.
#[test]
fn separate_processes_compile_identical_bundles() {
    let directories = [tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap()];
    for directory in &directories {
        let status = Command::new(BINARY)
            .arg("--no-stamp")
            .arg("--out-dir")
            .arg(directory.path())
            .status()
            .unwrap();
        assert!(status.success());
    }
    let name = bundle_name(env!("CARGO_PKG_VERSION"));
    assert_eq!(
        fs::read(directories[0].path().join(&name)).unwrap(),
        fs::read(directories[1].path().join(&name)).unwrap()
    );
    let checked = Command::new(BINARY)
        .arg("--check")
        .arg("--out-dir")
        .arg(directories[0].path())
        .status()
        .unwrap();
    assert!(checked.success());
}

/// `--check` rejects a bundle the current compiler would not write.
#[test]
fn check_rejects_another_compilers_bundle() {
    let directory = tempfile::tempdir().unwrap();
    fs::write(
        directory
            .path()
            .join(bundle_name(env!("CARGO_PKG_VERSION"))),
        b"other",
    )
    .unwrap();
    let output = Command::new(BINARY)
        .arg("--check")
        .arg("--out-dir")
        .arg(directory.path())
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("cargo bedrock-data"));
}

#[test]
fn directory_flags_require_a_path_before_packaging() {
    for flag in ["--out-dir", "--source"] {
        for next in [None, Some("--check"), Some("-h"), Some("")] {
            let directory = tempfile::tempdir().unwrap();
            let output = Command::new(BINARY)
                .current_dir(directory.path())
                .args(["--out-dir", "result", flag])
                .args(next)
                .output()
                .unwrap();
            assert!(!output.status.success(), "{flag} {next:?}");
            let diagnostic = String::from_utf8_lossy(&output.stderr);
            assert!(
                diagnostic.contains(flag) && diagnostic.contains("Usage:"),
                "{diagnostic}"
            );
            assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 0);
        }
    }
}
