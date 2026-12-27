//! Repository-wide policy: one Rust toolchain pin, and Node or native-shim tooling only.

use std::collections::BTreeMap;
use std::fs;
use std::process::Command;

use regex::Regex;
use salp_architecture::*;

#[test]
fn toolchain_pin_matches_minimum_rust_version() {
    let root = root();
    let normalize = |version: &str| {
        let mut parts: Vec<u32> = version
            .split('.')
            .map(|part| part.parse().unwrap())
            .collect();
        parts.resize(3, 0);
        parts
    };
    let manifest = fs::read_to_string(root.join("Cargo.toml")).unwrap();
    let toolchain = fs::read_to_string(root.join("rust-toolchain.toml")).unwrap();
    let field = |text: &str, key: &str| {
        Regex::new(&format!(r#"(?m)^{key}\s*=\s*"([^"]+)""#))
            .unwrap()
            .captures(text)
            .unwrap()[1]
            .to_owned()
    };
    let minimum = field(&manifest, "rust-version");
    let pinned = field(&toolchain, "channel");
    assert_eq!(
        normalize(&minimum),
        normalize(&pinned),
        "Cargo.toml minimum Rust {minimum} differs from rust-toolchain.toml {pinned}"
    );
}

const INTERPRETER: &str = r"(?:python(?:[0-9]+(?:\.[0-9]+)?)?|py)(?:\.exe)?";

/// Returns policy violations for repository files, given their contents.
fn tooling_violations(files: &BTreeMap<String, String>) -> Vec<String> {
    let python_files = Regex::new(
        r"(?i)(?:\.(?:py|pyw|pyi|pyc|pyo)|(?:^|/)(?:pyproject\.toml|Pipfile(?:\.lock)?|poetry\.lock|uv\.lock|requirements(?:[.-][^/]*)?\.txt))$",
    )
    .unwrap();
    let shebang = Regex::new(&format!(r"(?i)^#![^\n]*\b{INTERPRETER}(?:\s|$)")).unwrap();
    let process_call = Regex::new(&format!(
        r#"(?i)\b(?:spawn(?:Sync)?|exec(?:File)?(?:Sync)?|run)\s*\(\s*['"`]{INTERPRETER}[\s'"`]"#
    ))
    .unwrap();
    let command = Regex::new(&format!(r#"(?im)(?:^|[\s;&|"']){INTERPRETER}(?:$|[\s"'])"#)).unwrap();
    let inspected = Regex::new(r"\.(?:[cm]?[jt]s|ya?ml|json|sh|ps1)$").unwrap();
    let javascript = Regex::new(r"\.[cm]?[jt]s$").unwrap();
    let mut errors = Vec::new();
    for (file, source) in files {
        let extension = file
            .rsplit_once('/')
            .map_or(file.as_str(), |(_, name)| name);
        let extension = extension.rsplit_once('.').map(|(_, extension)| extension);
        if python_files.is_match(file) {
            errors.push(format!(
                "{file}: Python tooling is prohibited; use Node ESM"
            ));
        }
        let shell = matches!(
            extension,
            Some("sh" | "bash" | "zsh" | "ps1" | "cmd" | "bat" | "rb" | "pl")
        );
        if shell && !NATIVE_SHIMS.contains(&file.as_str()) {
            errors.push(format!(
                "{file}: repository tooling must use Node; native bootstraps and process shims are the only shell exceptions"
            ));
        }
        if extension.is_some() && !inspected.is_match(file) {
            continue;
        }
        if shebang.is_match(source) {
            errors.push(format!("{file}: Python interpreter in shebang"));
        }
        if file.starts_with(".github/workflows/")
            && (source.to_lowercase().contains("actions/setup-python") || command.is_match(source))
        {
            errors.push(format!(
                "{file}: workflow must not install or invoke Python"
            ));
        }
        if javascript.is_match(file) && process_call.is_match(source) {
            errors.push(format!("{file}: tooling must not invoke Python"));
        }
        if file.ends_with("package.json") {
            let manifest: serde_json::Value = serde_json::from_str(source).unwrap();
            for (name, script) in manifest["scripts"].as_object().into_iter().flatten() {
                if command.is_match(script.as_str().unwrap_or_default()) {
                    errors.push(format!("{file}: script {name} invokes Python"));
                }
            }
        }
    }
    errors
}

#[test]
fn repository_tooling_runs_on_node_or_native_shims() {
    let root = root();
    // Respect ignored dependency/build trees and include new, uncommitted files.
    let output = Command::new("git")
        .args([
            "ls-files",
            "-z",
            "--cached",
            "--others",
            "--exclude-standard",
        ])
        .current_dir(&root)
        .output()
        .expect("git runs");
    assert!(output.status.success());
    let files: BTreeMap<String, String> = String::from_utf8(output.stdout)
        .unwrap()
        .split('\0')
        .filter(|file| !file.is_empty() && root.join(file).is_file())
        .map(|file| {
            let bytes = fs::read(root.join(file)).unwrap();
            (
                file.to_owned(),
                String::from_utf8_lossy(&bytes).into_owned(),
            )
        })
        .collect();
    let errors = tooling_violations(&files);
    assert!(errors.is_empty(), "{}", report("Tooling policy", &errors));
}

fn check(files: &[(&str, &str)]) -> Vec<String> {
    tooling_violations(
        &files
            .iter()
            .map(|(file, source)| (file.to_string(), source.to_string()))
            .collect(),
    )
}

#[test]
fn python_sources_stubs_and_manifests_are_rejected_anywhere() {
    let files = [
        "tools/helper.py",
        "fixtures/generate.pyw",
        "types/tool.pyi",
        "pyproject.toml",
        "ci/requirements-dev.txt",
    ];
    assert_eq!(check(&files.map(|file| (file, ""))).len(), 5);
}

#[test]
fn only_native_bootstraps_and_process_shims_may_use_a_shell() {
    assert!(check(&[
        ("scripts/install.sh", "#!/bin/sh"),
        ("scripts/install.ps1", "# installer"),
        (".cargo/macos-sign-run.sh", "#!/bin/sh"),
        (
            "crates/bds/src/runtime/macos/guest/runner.sh",
            "#!/usr/bin/env bash"
        ),
        ("tools/build.mjs", "console.log('ok')"),
    ])
    .is_empty());
    assert!(check(&[(".cargo/load-local.sh", "#!/bin/bash")])[0].contains("must use Node"));
}

#[test]
fn workflows_and_package_scripts_cannot_reintroduce_an_interpreter() {
    assert_eq!(
        check(&[(
            ".github/workflows/ci.yml",
            "- uses: actions/setup-python@v6"
        )])
        .len(),
        1
    );
    assert_eq!(
        check(&[(".github/workflows/ci.yml", "run: python3 tools/check.py")]).len(),
        1
    );
    assert_eq!(
        check(&[("package.json", r#"{"scripts":{"check":"py -3 check.py"}}"#)]).len(),
        1
    );
    assert!(check(&[("package.json", r#"{"scripts":{"check":"vp check"}}"#)]).is_empty());
}

#[test]
fn interpreter_process_calls_and_shebangs_are_rejected() {
    for call in [
        "spawnSync('python3', [])",
        "execFile('python.exe', [])",
        "run('py', [])",
    ] {
        assert_eq!(check(&[("tools/hidden.mjs", call)]).len(), 1, "{call}");
    }
    assert_eq!(
        check(&[("tools/hidden.js", "#!/usr/bin/env python3\nprint(1)")]).len(),
        1
    );
    assert_eq!(
        check(&[("tools/hidden", "#!/usr/bin/env python3\nprint(1)")]).len(),
        1
    );
}
