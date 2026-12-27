//! `minecraftVersions.json` is the only place that names the latest versions.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use regex::Regex;
use salp_architecture::*;
use serde_json::Value;

const DATA: &str = "crates/bedrock/bedrock_data";

fn data(file: &str) -> Value {
    let text = fs::read_to_string(root().join(DATA).join(file)).unwrap();
    serde_json::from_str(&text).unwrap()
}

fn numbers(version: &str) -> Vec<u32> {
    version.split('.').map(|n| n.parse().unwrap()).collect()
}

#[test]
fn the_latest_versions_match_the_format_versions() {
    let latest = data("minecraftVersions.json");
    let [stable, preview] = ["stable", "preview"].map(|name| latest[name].as_str().unwrap());
    let formats = data("formatVersions.json");
    assert_eq!(
        formats.as_object().unwrap().len(),
        1,
        "formatVersions.json only lists versions; minecraftVersions.json names the latest"
    );
    let formats: Vec<&str> = formats["formatVersions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|version| version.as_str().unwrap())
        .collect();
    assert!(
        formats.is_sorted_by(|left, right| numbers(left) < numbers(right)),
        "formatVersions.json must list each version once, oldest first"
    );
    assert!(
        formats.contains(&stable),
        "formatVersions.json must list the stable version {stable}"
    );
    // Without a preview newer than the stable version, both are the same.
    assert_eq!(
        formats.last(),
        Some(&preview),
        "the preview version must be the last of formatVersions.json"
    );
}

/// `text` without its inline unit-test modules, which may stand anywhere. Their
/// lines stay as empty ones, so line numbers still count.
fn production(text: &str) -> String {
    static TESTS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?ms)^#\[cfg\(test\)\]\n(?:pub(?:\(\w+\))? )?mod \w+ \{.*?^\}$").unwrap()
    });
    TESTS
        .replace_all(text, |tests: &regex::Captures| {
            "\n".repeat(tests[0].matches('\n').count())
        })
        .into_owned()
}

/// Something named after the latest, default or target version that is set to
/// a version, or a target version that falls back to one.
fn names_a_latest_version() -> Regex {
    Regex::new(
        r#"(?ix)
        \b(?: \w*(?:newest|latest|current|stable|preview)\w*
            | \w*(?:default|target|catalog|game|minecraft|bedrock)_?version )
        \s* (?: : [^=;,{}"`]{0,40} )? [=:] \s* (?: some\( \s* )? &? ["'`] 1\.\d+\.\d+(?:\.\d+)? ["'`]
        | target_?version [^;{}]{0,120}? (?: \?\? | \|\| | unwrap_or\w*\( ) [^;"'`]{0,20} ["'`] 1\.\d+\.\d+(?:\.\d+)? ["'`]
        "#,
    )
    .unwrap()
}

fn sources(directory: &Path, out: &mut Vec<PathBuf>) {
    for entry in fs::read_dir(directory).unwrap() {
        let path = entry.unwrap().path();
        let name = path.file_name().unwrap().to_string_lossy();
        if path.is_dir() {
            // Installed, built or test-only.
            let skipped = [
                "node_modules",
                "target",
                "dist",
                "tests",
                "test",
                "benches",
                "examples",
                "vendor",
            ];
            if !name.starts_with('.') && !skipped.contains(&name.as_ref()) {
                sources(&path, out);
            }
        } else if [".rs", ".ts", ".tsx", ".js", ".mjs"]
            .iter()
            .any(|extension| name.ends_with(extension))
            && !name.contains(".test.")
            && !name.ends_with("tests.rs")
        {
            out.push(path);
        }
    }
}

#[test]
fn nothing_else_names_a_latest_version() {
    let root = root();
    let mut files = Vec::new();
    for folder in ["apps", "crates", "extensions", "packages"] {
        sources(&root.join(folder), &mut files);
    }
    let pattern = names_a_latest_version();
    // Whatever its name is, the version itself gives a second copy away.
    let versions = data("minecraftVersions.json");
    let versions =
        ["stable", "preview"].map(|name| regex::escape(versions[name].as_str().unwrap()));
    let latest = Regex::new(&format!(r#"["'`](?:{})["'`]"#, versions.join("|"))).unwrap();
    let mut findings = Vec::new();
    for path in files {
        let text = fs::read_to_string(&path).unwrap();
        let production = production(&text);
        for found in pattern
            .find_iter(&production)
            .chain(latest.find_iter(&production))
        {
            let line = production[..found.start()].matches('\n').count() + 1;
            let shown = path.strip_prefix(&root).unwrap().display();
            let found = found.as_str().split_whitespace().collect::<Vec<_>>();
            findings.push(format!("{shown}:{line}: {}", found.join(" ")));
        }
    }
    findings.sort();
    findings.dedup();
    assert!(
        findings.is_empty(),
        "{}",
        report(
            &format!("Read the latest versions from {DATA}/minecraftVersions.json"),
            &findings
        )
    );
}

#[test]
fn the_pattern_finds_what_it_should() {
    let pattern = names_a_latest_version();
    for source in [
        r#"const NEWEST_VERSION: &str = "1.26.50";"#,
        r#"const LATEST: &'static str = "1.26.60";"#,
        "pub const CATALOG_VERSION: &str =\n    \"1.26.60\";",
        r#"target_version: Some("1.26.50".into()),"#,
        "export const latestStable = '1.26.60'",
        "{ currentStable: '1.26.60' }",
        "format_version: targetVersion ?? '1.17.10'",
        r#"config.target_version.as_deref().unwrap_or("1.26.60")"#,
    ] {
        assert!(pattern.is_match(source), "{source}");
    }
    for source in [
        "export const JIGSAW_FORMAT_VERSION = '1.21.100'",
        "format_version: document.formatVersion ?? '1.21.30'",
        // The `config.json` of a test or probe.
        r#"{"targetVersion": "1.21.0"}"#,
        r#""targetVersion": [">=", "1.26.60"]"#,
        "preview: { host: '127.0.0.1' }",
        "latestVersion: '0.3.1'",
    ] {
        assert!(!pattern.is_match(source), "{source}");
    }
}

#[test]
fn only_inline_test_modules_are_not_production_code() {
    let declared = "#[cfg(test)]\nmod tests;\nconst A: u32 = 1;\n";
    assert_eq!(production(declared), declared);
    assert_eq!(
        production("fn a() {}\n#[cfg(test)]\nmod tests {\n    fn b() {}\n}\nfn c() {}\n"),
        "fn a() {}\n\n\n\n\nfn c() {}\n"
    );
}
