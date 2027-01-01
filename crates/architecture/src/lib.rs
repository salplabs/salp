//! Declarative ownership policy for manifest, source and resolved-graph checks.
//!
//! The policy lives here as data; `tests/` checks the live workspace against it,
//! so `cargo test` enforces it. Cargo resolves manifest edges and independent
//! native/WASM feature graphs. No policy is inferred from folder names.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::Value;

pub type Names = BTreeSet<&'static str>;

fn set(groups: &[&[&'static str]]) -> Names {
    groups
        .iter()
        .flat_map(|group| group.iter().copied())
        .collect()
}

fn union(sets: &[&Names], extra: &[&'static str]) -> Names {
    sets.iter()
        .flat_map(|names| names.iter().copied())
        .chain(extra.iter().copied())
        .collect()
}

pub const BUILD_DEPS: &[&str] = &[
    "salp_bundler",
    "salp_dash",
    "salp_pipeline",
    "salp_std",
    "salp_script",
];
pub const LANGUAGE_DEPS: &[&str] = &[
    "salp_analysis",
    "salp_lsp",
    "salp_molang",
    "salp_mcfunction",
];
const CATALOG_FORBIDDEN: &[&str] = &[
    "salp_bedrock",
    "salp_source",
    "salsa",
    "salp_analysis",
    "salp_lsp",
    "salp_service",
];
const NEUTRAL_ANALYSIS_ALLOWED: &[&str] = &[
    "salp_language_analysis",
    "salp_fs",
    "salp_revision",
    "salp_syntax",
    "salp_protocol",
    "salp_editor_types",
];
const NEUTRAL_ANALYSIS_FORBIDDEN: &[&str] = &["salsa", "jsonschema", "lsp-types"];
const BEDROCK_CATALOG_FORBIDDEN: &[&str] = &[
    "salp_bedrock",
    "salp_source",
    "salsa",
    "salp_analysis",
    "salp_lsp",
    "salp_service",
    "salp_world",
    "salp_mcfunction",
];

pub fn utility_forbidden() -> Names {
    set(&[
        BUILD_DEPS,
        &[
            "salp_bedrock",
            "salp_bedrock_catalog",
            "salp_source",
            "salp_language_analysis",
            "salsa",
            "jsonschema",
        ],
    ])
}

pub fn format_forbidden() -> Names {
    union(
        &[&utility_forbidden(), &set(&[LANGUAGE_DEPS])],
        &[
            "salp_world",
            "rusty-leveldb",
            "salp_bedrock_data",
            "salp_fs",
            "salp_project_config",
            "salp_project",
            "salp_workspace",
            "salp_service",
            "salp_host",
        ],
    )
}

/// Domain crates that must not depend on the listed packages on any edge.
pub fn forbidden_domain_deps(krate: &str) -> Names {
    match krate {
        "salp_bedrock_formats" => format_forbidden(),
        "salp_bedrock_catalog" => set(&[BEDROCK_CATALOG_FORBIDDEN]),
        "salp_mcfunction" => set(&[&["salp_bedrock", "salp_source", "salsa"]]),
        "salp_bedrock_data" => set(&[&["salsa", "jsonschema"]]),
        "salp_lint" => set(&[&["salp_lsp", "lsp-types"]]),
        "salp_language_analysis" => set(&[&["lsp-types", "salsa", "jsonschema"]]),
        "salp_protocol" => set(&[&[
            "salp_fs",
            "salp_bedrock",
            "salp_workspace",
            "salp_project",
            "salp_std",
            "salp_lsp",
            "salp_pipeline",
        ]]),
        "salp_cache" => set(&[&[
            "salp_bedrock",
            "salp_workspace",
            "salp_project",
            "salp_std",
            "salp_pipeline",
        ]]),
        "salp_analysis" => set(&[&[
            "salp_lsp",
            "salp_service",
            "salp_project",
            "salp_std",
            "salp_protocol",
            // System calls belong to the hosts.
            "libc",
            "windows-sys",
        ]]),
        "salp_lsp" => set(&[&["salp_project", "salp_std", "salp_protocol"]]),
        "salp_project_config" => set(&[&[
            "salp_project",
            "salp_std",
            "salp_workspace",
            "salp_pipeline",
        ]]),
        // Dash runs before the build, which must not know of it.
        "salp_project" => set(&[&["salp_dash"]]),
        "salp_dash" => set(&[&["salp_project", "salp_std", "salp_pipeline", "salp_service"]]),
        "salp_pipeline" => set(&[&[
            "salp_project",
            "salp_std",
            "salp_workspace",
            "salp_lsp",
            "salp_dash",
        ]]),
        "salp_workspace" => set(&[&["salp_project", "salp_std", "salp_bedrock"]]),
        "salp_std" => set(&[&["salp_project", "salp_dash"]]),
        "salp_world" => set(&[&["salp_project", "salp_std"]]),
        "salp_bds" => set(&[&["salp_project", "salp_std", "salp_service", "salp_workspace"]]),
        _ => Names::new(),
    }
}

/// The Bedrock bundle compiler. It sits above every Bedrock crate and runs in
/// `cargo bedrock-data` and `salp data`, so only the CLI may depend on it.
pub const BUNDLE_COMPILER: &str = "salp_bedrock_bundle";
pub const BUNDLE_COMPILER_USER: &str = "salp_cli";
/// `(crate, feature)` pairs that compile bundle artifacts. Only the bundle
/// compiler, the feature anchor and tests of what it compiles enable them;
/// other runtime builds decode the artifacts instead.
pub const BUNDLE_COMPILE_FEATURES: &[(&str, &str)] = &[
    ("salp_bedrock", "compile"),
    ("salp_bedrock_catalog", "compile"),
];

/// Selected next to a crate by `cargo test-crate` and `cargo check-crate`, so
/// both resolve the same features whichever crate is named.
pub const FEATURE_ANCHOR: &str = "salp_dev_features";

/// `crate:dependency` dev edges that are allowed despite the domain rules.
pub const ALLOWED_DEV_DOMAIN_DEPS: &[&str] = &["salp_std:salp_project", "salp_bds:salp_project"];

/// Every Salp dependency of a foundation needs a demonstrated consumer. This also
/// guards future domains, renamed dependencies, and build/dev edges.
pub fn foundation_allowed_domain_deps(krate: &str) -> Option<Names> {
    Some(match krate {
        "salp_protocol" => set(&[&["salp_editor_types"]]),
        // The JSON parse of an open file lives with its source input,
        // below Bedrock semantics; the parser has no Bedrock dependency.
        "salp_source" => set(&[&["salp_json", "salp_revision"]]),
        "salp_editor_types" | "salp_syntax" | "salp_zstd" | "salp_host" | "salp_image_codec" => {
            Names::new()
        }
        "salp_bedrock_data" => set(&[&["salp_zstd"]]),
        "salp_bedrock_formats" => set(&[&["salp_protocol", "salp_image_codec"]]),
        "salp_revision" => set(&[&["salp_syntax"]]),
        "salp_language_analysis" => set(&[&["salp_fs", "salp_revision", "salp_syntax"]]),
        _ => return None,
    })
}

/// Line patterns forbidden anywhere under `crates/`.
pub const FORBIDDEN_SOURCE_PATTERNS: &[&str] = &[
    // Device folders come from `salp_protocol::StorageArea`, never a literal.
    r#"data_root\(\)\s*\.join\(\s*""#,
    r#"device_dir\(\s*""#,
    r"^\s*#!?\[allow\([^)]*\bdead_code\b",
    r"\btauri\s*::",
    r"\btauri_plugin_",
    r"\buse\s+tauri\b",
    r"\bextern\s+crate\s+tauri\b",
];

/// Paths (crate folder names) that must not reference these owners in source.
pub fn forbidden_owner_imports(folder: &str) -> Names {
    match folder {
        "bedrock_formats" => union(&[&format_forbidden()], &["rusty_leveldb", "std::fs"]),
        "analysis" => set(&[&[
            "salp_lsp",
            "salp_service",
            "salp_protocol",
            "libc",
            "windows_sys",
        ]]),
        "bedrock_catalog" => set(&[BEDROCK_CATALOG_FORBIDDEN]),
        "mcfunction" => set(&[&["salp_bedrock", "salsa"]]),
        "lint" => set(&[&["salp_lsp"]]),
        _ => Names::new(),
    }
}

pub const FINDING_COMPUTATION_FILES: &[&str] = &[
    "analysis/src/batch.rs",
    "analysis/src/rules.rs",
    "analysis/src/findings.rs",
];
pub const TOKEN_COMPUTATION_FILES: &[&str] =
    &["analysis/src/semantic_tokens.rs", "analysis/src/jobs.rs"];

/// Only the workspace input owner and standalone editor documents may
/// create source inputs. Pack indexes consume revisions directly.
pub const SOURCE_INPUT_CONSTRUCTORS: &[&str] = &["source/src/lib.rs", "analysis/src/analysis.rs"];

pub fn resolved_domain_allowlist(krate: &str) -> Option<Names> {
    Some(match krate {
        "salp_language_analysis" => set(&[NEUTRAL_ANALYSIS_ALLOWED]),
        "salp_host" => set(&[&["salp_host"]]),
        "salp_source" => set(&[&["salp_source", "salp_json", "salp_revision", "salp_syntax"]]),
        "salp_protocol" => set(&[&["salp_protocol", "salp_editor_types"]]),
        "salp_editor_types" => set(&[&["salp_editor_types"]]),
        _ => return None,
    })
}

/// Independently shipped engines whose resolved graphs must exclude other engines.
pub struct QueryBoundary {
    pub package: &'static str,
    pub features: &'static str,
    pub target: Option<&'static str>,
    pub forbidden: Names,
}

const WASM: Option<&str> = Some("wasm32-unknown-unknown");

pub const WASM_FORBIDDEN_PACKAGE_PREFIXES: &[&str] = &["rquickjs", "tauri", "wasmtime"];
const WASM_NATIVE_DEPS: &[&str] = &["notify", "salp_bds", "salp_bedrock_bundle", "tokio", "zstd"];

pub const SHIPPED_CLI_DEPS: &[&str] = &[
    "salp_analysis",
    "salp_bds",
    "salp_lint",
    "salp_lsp",
    "salp_service",
    "salp_std",
    "salp_world",
    "rquickjs",
    "wasmtime",
];

pub fn query_boundaries() -> Vec<QueryBoundary> {
    let neutral = set(&[NEUTRAL_ANALYSIS_FORBIDDEN]);
    let catalog = union(&[&set(&[CATALOG_FORBIDDEN]), &set(&[BUILD_DEPS])], &[]);
    let service: Names = union(
        &[
            &set(&[CATALOG_FORBIDDEN]),
            &set(&[BUILD_DEPS]),
            &set(&[LANGUAGE_DEPS]),
        ],
        &[],
    )
    .into_iter()
    .filter(|name| *name != "salp_service")
    .collect();
    let debugger_only = ["oxc_sourcemap"];
    let build_service = union(&[&set(&[LANGUAGE_DEPS])], &["salp_bedrock"]);
    let analysis = union(&[&set(&[BUILD_DEPS])], &["salp_lsp", "salp_service"]);
    let project_build = union(
        &[&set(&[LANGUAGE_DEPS])],
        &["salp_bedrock", "salp_bedrock_catalog", "jsonschema"],
    );
    let utility = union(&[&utility_forbidden(), &set(&[LANGUAGE_DEPS])], &[]);
    let both = |package, forbidden: Names| {
        [
            QueryBoundary {
                package,
                features: "",
                target: None,
                forbidden: forbidden.clone(),
            },
            QueryBoundary {
                package,
                features: "",
                target: WASM,
                forbidden,
            },
        ]
    };
    let one = |package, features, target, forbidden| QueryBoundary {
        package,
        features,
        target,
        forbidden,
    };
    let mut boundaries = Vec::new();
    boundaries.extend(both("salp_editor_types", neutral.clone()));
    boundaries.extend(both("salp_host", neutral.clone()));
    boundaries.extend(both("salp_source", set(&[&["jsonschema", "lsp-types"]])));
    boundaries.extend(both("salp_protocol", neutral.clone()));
    boundaries.extend(both("salp_language_analysis", neutral));
    boundaries.extend(both("salp_bedrock_formats", format_forbidden()));
    boundaries.extend(both("salp_bedrock_catalog", catalog.clone()));
    boundaries.extend(both("salp_mcfunction", catalog));
    boundaries.extend([
        one(
            "salp_service",
            "native",
            None,
            union(&[&service], &debugger_only),
        ),
        one(
            "salp_service",
            "native,language",
            None,
            set(&[&debugger_only]),
        ),
        one("salp_service", "native,world", None, set(&[&debugger_only])),
        one("salp_service", "wasm", WASM, service),
        one("salp_service", "native,build", None, build_service.clone()),
        one("salp_service", "wasm,build", WASM, build_service),
        one("salp_analysis", "", None, analysis.clone()),
        one("salp_analysis", "wasm", WASM, analysis),
        one("salp_project", "native,build", None, project_build.clone()),
        one("salp_project", "wasm,build", WASM, project_build),
        one(
            "salp_lint",
            "language",
            None,
            set(&[&["salp_lsp", "salp_service"]]),
        ),
    ]);
    boundaries.extend(both("salp_bedrock_data", utility.clone()));
    boundaries.extend([
        one("salp_project", "", None, utility.clone()),
        one("salp_project", "native", None, utility.clone()),
        one("salp_project", "wasm", WASM, utility),
        one(
            "salp_lint",
            "",
            None,
            union(&[&set(&[BUILD_DEPS]), &set(&[LANGUAGE_DEPS])], &["salsa"]),
        ),
        one(
            "salp_wasm",
            "build,language",
            WASM,
            set(&[&["salp_world"], WASM_NATIVE_DEPS]),
        ),
        one(
            "salp_wasm",
            "world",
            WASM,
            set(&[BUILD_DEPS, LANGUAGE_DEPS, WASM_NATIVE_DEPS]),
        ),
    ]);
    // Check transitive dependencies too. A host or feature must not pull
    // the retired query runtime back into either shipped engine.
    for boundary in &mut boundaries {
        boundary.forbidden.insert("salsa");
    }
    boundaries
}

/// Crates on the host axis must declare non-empty `native` and `wasm` features.
pub const HOST_AXIS: &[&str] = &["project", "lsp", "std", "dash", "fs", "workspace"];
/// Target-architecture markers; they do not gate optional crates.
pub const ALLOW_EMPTY_WASM: &[&str] = &["fs"];
/// `salp_wasm` domain features; each must enable real optional dependencies.
/// The shipped artifacts are `build,language` and `world`.
pub const WASM_FEATURES: &[&str] = &["build", "language", "world"];

pub const ALLOWED_LICENSES: &[&str] = &[
    "0BSD",
    "Apache-2.0",
    "BSD-2-Clause",
    "BSD-3-Clause",
    "CC0-1.0",
    "ISC",
    "MIT",
    "MIT-0",
    "MPL-2.0",
    "OpenSSL",
    "Unicode-3.0",
    "Unicode-DFS-2016",
    "Zlib",
    "BSL-1.0",
    "GPL-2.0-only",
    "LLVM-exception",
    "Unlicense",
    "CDLA-Permissive-2.0",
    "LGPL-2.1-only",
    "LGPL-2.1-or-later",
];

/// Returns why a package's SPDX expression is rejected, if it is.
pub fn license_failure(license: Option<&str>) -> Option<String> {
    let Some(license) = license.filter(|license| !license.is_empty()) else {
        return Some("<missing>".into());
    };
    let unknown: BTreeSet<&str> = license
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '.' || c == '-'))
        .filter(|id| !id.is_empty())
        .filter(|id| !ALLOWED_LICENSES.contains(id) && !["OR", "AND", "WITH"].contains(id))
        .collect();
    (!unknown.is_empty()).then(|| {
        let unknown: Vec<_> = unknown.into_iter().collect();
        format!("{license} (unknown: {})", unknown.join(", "))
    })
}

/// Installers run before Node exists; the Cargo runner must exec the binary in
/// place; the BDS guest scripts run inside a Linux VM without Node.
pub const NATIVE_SHIMS: &[&str] = &[
    "scripts/install.sh",
    "scripts/install.ps1",
    ".cargo/macos-sign-run.sh",
    "crates/bds/src/runtime/macos/guest/install.sh",
    "crates/bds/src/runtime/macos/guest/runner.sh",
];

pub fn root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()
        .unwrap()
}

/// Runs the Cargo that is running these tests and returns its stdout.
pub fn cargo(args: &[&str]) -> String {
    let cargo = std::env::var("CARGO").unwrap_or_else(|_| "cargo".into());
    let output = Command::new(cargo)
        .args(args)
        .current_dir(root())
        .output()
        .expect("cargo runs");
    assert!(
        output.status.success(),
        "cargo {} failed:\n{}",
        args.join(" "),
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).expect("cargo prints UTF-8")
}

/// `cargo metadata` for workspace members only.
pub fn workspace_metadata() -> Value {
    serde_json::from_str(&cargo(&[
        "metadata",
        "--no-deps",
        "--locked",
        "--format-version",
        "1",
    ]))
    .expect("cargo metadata is JSON")
}

/// Formats violations for an assertion message.
pub fn report(title: &str, findings: &[String]) -> String {
    format!("{title}:\n  - {}", findings.join("\n  - "))
}
