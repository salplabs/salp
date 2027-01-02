//! Test support: guests built from this repository, the way an author
//! builds them.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;

/// `crates/extension_host/tests/guests/yaml`: a language with every language
/// feature, or `None` when the toolchain has no `wasm32-unknown-unknown` target.
pub fn yaml_guest() -> Option<&'static [u8]> {
    static BYTES: OnceLock<Option<Vec<u8>>> = OnceLock::new();
    BYTES
        .get_or_init(|| build("yaml", "salp_extension_yaml"))
        .as_deref()
}

/// The files of [`yaml_guest`]'s extension, installed in a project.
pub fn yaml_extension() -> Option<[(&'static str, &'static [u8]); 2]> {
    Some([
        (
            "salp/extensions/yaml/manifest.json",
            include_bytes!("../tests/guests/yaml/manifest.json"),
        ),
        (
            "salp/extensions/yaml/salp_extension_yaml.wasm",
            yaml_guest()?,
        ),
    ])
}

/// `crates/extension_host/tests/guests/shout`: a `shout` transformer that
/// returns `{"shouted": <content>, "path": <path>}` or fails when its first
/// argument is `fail`, and a `lines` loader that reads `x.txt` to `x.json`
/// as `{"lines": <count>}`, passing on `@shout` from its options.
pub fn shout_guest() -> Option<&'static [u8]> {
    static BYTES: OnceLock<Option<Vec<u8>>> = OnceLock::new();
    BYTES
        .get_or_init(|| build("shout", "shout_guest"))
        .as_deref()
}

fn build(guest: &str, artifact: &str) -> Option<Vec<u8>> {
    let sysroot = Command::new("rustc")
        .args(["--print", "sysroot"])
        .output()
        .ok()?;
    let sysroot = PathBuf::from(String::from_utf8(sysroot.stdout).ok()?.trim());
    if !sysroot.join("lib/rustlib/wasm32-unknown-unknown").exists() {
        eprintln!("skipping guest tests: no wasm32-unknown-unknown target");
        return None;
    }
    let crate_root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let manifest = crate_root
        .join("tests/guests")
        .join(guest)
        .join("Cargo.toml");
    let root = crate_root.join("../..");
    // A separate target directory: the test build holds the lock on ours.
    let target = root.join("target/tmp/guests");
    let cargo = std::env::var_os("CARGO").unwrap_or_else(|| "cargo".into());
    let status = Command::new(cargo)
        .current_dir(&root)
        // Build as an author would, not with this test run's environment.
        .env_clear()
        .envs(
            ["PATH", "HOME", "RUSTUP_HOME", "CARGO_HOME"]
                .iter()
                .filter_map(|name| Some((name, std::env::var_os(name)?))),
        )
        .args(["build", "--release", "--quiet"])
        .args(["--offline", "--locked", "--manifest-path"])
        .arg(manifest)
        .args(["--target", "wasm32-unknown-unknown", "--target-dir"])
        .arg(&target)
        .status()
        .expect("run cargo");
    assert!(status.success(), "building the {artifact} guest failed");
    Some(
        std::fs::read(target.join(format!("wasm32-unknown-unknown/release/{artifact}.wasm")))
            .expect("guest output"),
    )
}
