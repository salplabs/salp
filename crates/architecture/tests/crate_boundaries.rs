//! Crate ownership holds and desktop-shell (Tauri) code stays out of `crates/`.

use std::fs;
use std::path::Path;

use regex::Regex;
use salp_architecture::*;

#[test]
fn crate_dependencies_respect_domain_ownership() {
    let root = root();
    let crates = root.join("crates");
    let metadata = workspace_metadata();
    let mut findings = Vec::new();
    for package in metadata["packages"].as_array().unwrap() {
        let manifest = Path::new(package["manifest_path"].as_str().unwrap());
        if !manifest.starts_with(&crates) {
            continue;
        }
        let krate = package["name"].as_str().unwrap();
        let forbidden = forbidden_domain_deps(krate);
        let foundation = foundation_allowed_domain_deps(krate);
        for dependency in package["dependencies"].as_array().unwrap() {
            // Cargo supplies the real package name for renamed/inherited/target edges.
            let name = dependency["name"].as_str().unwrap();
            if dependency["kind"] == "dev"
                && ALLOWED_DEV_DOMAIN_DEPS.contains(&format!("{krate}:{name}").as_str())
            {
                continue;
            }
            let outside_foundation = foundation
                .as_ref()
                .is_some_and(|allowed| name.starts_with("salp_") && !allowed.contains(name));
            if outside_foundation
                || forbidden.contains(name)
                || name == "tauri"
                || name.starts_with("tauri-")
            {
                let shown = manifest.strip_prefix(&root).unwrap().display();
                findings.push(format!("{shown}: {krate} must not depend on {name}"));
            }
        }
    }
    assert!(
        findings.is_empty(),
        "{}",
        report("Forbidden crate dependencies", &findings)
    );
}

#[test]
fn only_the_bundle_compiler_compiles_bundle_artifacts() {
    let metadata = workspace_metadata();
    let mut findings = Vec::new();
    for package in metadata["packages"].as_array().unwrap() {
        let krate = package["name"].as_str().unwrap();
        for dependency in package["dependencies"].as_array().unwrap() {
            let name = dependency["name"].as_str().unwrap();
            if name == BUNDLE_COMPILER {
                findings.push(format!("{krate} must not depend on {BUNDLE_COMPILER}"));
            }
            for (owner, feature) in BUNDLE_COMPILE_FEATURES {
                let enables = dependency["features"]
                    .as_array()
                    .is_some_and(|features| features.iter().any(|item| item == feature));
                // Only a crate's own tests see its dev-dependencies' features.
                let shipped = dependency["kind"] != "dev";
                if name == *owner && enables && shipped && krate != BUNDLE_COMPILER {
                    findings.push(format!("{krate} must not enable {owner}/{feature}"));
                }
            }
        }
    }
    assert!(
        findings.is_empty(),
        "{}",
        report("Bundle compiler boundary", &findings)
    );
}

fn rust_files(directory: &Path, files: &mut Vec<std::path::PathBuf>) {
    let mut entries: Vec<_> = fs::read_dir(directory)
        .unwrap()
        .map(|entry| entry.unwrap())
        .collect();
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        let path = entry.path();
        let kind = entry.file_type().unwrap();
        if kind.is_dir() {
            rust_files(&path, files);
        } else if kind.is_file() && path.extension().is_some_and(|ext| ext == "rs") {
            files.push(path);
        }
    }
}

#[test]
fn crate_sources_respect_owner_and_shell_boundaries() {
    let root = root();
    let crates = root.join("crates");
    let forbidden_patterns: Vec<Regex> = FORBIDDEN_SOURCE_PATTERNS
        .iter()
        .map(|pattern| Regex::new(pattern).unwrap())
        .collect();
    let decode = |name: &str| Regex::new(&format!(r"\b{name}\s*::")).unwrap();
    let wire_query = Regex::new(r"\bLanguageQuery(?:Result)?\b").unwrap();
    let foreign = Regex::new(r#"\bextern\s+""#).unwrap();
    let mut files = Vec::new();
    rust_files(&crates, &mut files);
    let mut findings = Vec::new();
    for path in files {
        let file = path
            .strip_prefix(&crates)
            .unwrap()
            .to_string_lossy()
            .replace('\\', "/");
        let folder = file.split('/').next().unwrap().to_owned();
        let shown = format!("crates/{file}");
        let text = fs::read_to_string(&path).unwrap();
        if FINDING_COMPUTATION_FILES.contains(&file.as_str()) {
            for name in ["lsp_types", "serde_json"] {
                if decode(name).is_match(&text) {
                    findings.push(format!(
                        "{shown}: finding computation must not decode {name} transport data"
                    ));
                }
            }
        }
        if TOKEN_COMPUTATION_FILES.contains(&file.as_str()) && decode("serde_json").is_match(&text)
        {
            findings.push(format!(
                "{shown}: semantic-token computation must keep native token data"
            ));
        }
        let owners: Vec<(&str, Regex)> = forbidden_owner_imports(&folder)
            .into_iter()
            .map(|owner| {
                let pattern = format!(r"\b{0}\s*::|\bextern\s+crate\s+{0}\b", regex::escape(owner));
                (owner, Regex::new(&pattern).unwrap())
            })
            .collect();
        for (index, line) in text.lines().enumerate() {
            let number = index + 1;
            if !line.trim_start().starts_with("//") {
                if ["analysis", "lsp"].contains(&folder.as_str()) && wire_query.is_match(line) {
                    findings.push(format!(
                        "{shown}:{number}: service wire query routing belongs in salp_service"
                    ));
                }
                if folder == "analysis" && foreign.is_match(line) {
                    findings.push(format!("{shown}:{number}: system calls belong to a host"));
                }
                for (owner, pattern) in &owners {
                    if pattern.is_match(line) {
                        findings.push(format!("{shown}:{number}: forbidden owner {owner}"));
                    }
                }
            }
            if forbidden_patterns
                .iter()
                .any(|pattern| pattern.is_match(line))
            {
                findings.push(format!("{shown}:{number}: {}", line.trim()));
            }
        }
    }
    assert!(
        findings.is_empty(),
        "{}",
        report(
            "Forbidden references under crates/ (Tauri belongs only in apps/desktop)",
            &findings
        )
    );
}

#[test]
fn source_inputs_have_one_owner_per_resource() {
    let root = root();
    let crates = root.join("crates");
    let constructor = Regex::new(r"\bSourceFile::new\s*\(").unwrap();
    let mut files = Vec::new();
    rust_files(&crates, &mut files);
    let mut findings = Vec::new();
    for path in files {
        let file = path
            .strip_prefix(&crates)
            .unwrap()
            .to_string_lossy()
            .replace('\\', "/");
        let production = file.split('/').nth(1) == Some("src")
            && !file.ends_with("tests.rs")
            && !file.ends_with("_tests.rs");
        if !production || SOURCE_INPUT_CONSTRUCTORS.contains(&file.as_str()) {
            continue;
        }
        let text = fs::read_to_string(&path).unwrap();
        // Unit-test modules sit at the end of a file.
        let production_text = text.split("#[cfg(test)]").next().unwrap_or_default();
        for (index, line) in production_text.lines().enumerate() {
            if constructor.is_match(line) && !line.trim_start().starts_with("//") {
                findings.push(format!("crates/{file}:{}: {}", index + 1, line.trim()));
            }
        }
    }
    assert!(
        findings.is_empty(),
        "{}",
        report(
            "SourceFile inputs are owned by salp_source::SourceInputs (see SOURCE_INPUT_CONSTRUCTORS)",
            &findings
        )
    );
}

#[test]
fn bedrock_resources_stay_external_to_rust_compilation() {
    let root = root();
    let crates = root.join("crates");
    let include = Regex::new(r#"include_(?:str|bytes|dir)!\s*\(\s*"([^"]+)""#).unwrap();
    let mut files = Vec::new();
    rust_files(&crates, &mut files);
    let mut findings = Vec::new();
    for path in files {
        let shown = path
            .strip_prefix(&root)
            .unwrap()
            .to_string_lossy()
            .replace('\\', "/");
        let in_bedrock = shown.starts_with("crates/bedrock/");
        for capture in include.captures_iter(&fs::read_to_string(&path).unwrap()) {
            let target = &capture[1];
            // The latest versions count without any data (see minecraft_versions.rs).
            if target.ends_with("/bedrock_data/minecraftVersions.json") {
                continue;
            }
            if in_bedrock
                || target.contains("bedrock_data")
                || (target.contains("OUT_DIR") && target.contains("bedrock"))
            {
                findings.push(format!("{shown}: embeds {target}"));
            }
        }
    }
    // Tauri embeds frontendDist; the staged copy excludes the external bundle.
    let tauri = fs::read_to_string(root.join("apps/desktop/src-tauri/tauri.conf.json")).unwrap();
    let tauri: serde_json::Value = serde_json::from_str(&tauri).unwrap();
    if tauri["build"]["frontendDist"] != "../../../target/desktop-frontend" {
        findings.push("apps/desktop/src-tauri/tauri.conf.json: frontendDist must be the staged frontend without Bedrock bundles".into());
    }
    assert!(
        findings.is_empty(),
        "{}",
        report("Bedrock resources must load at runtime", &findings)
    );
}
