use std::fs;
use std::path::Path;
use std::process::{Command, Output};

mod support;
use support::{isolated, write};

fn lint(root: &Path, arguments: &[&str]) -> (Output, serde_json::Value) {
    let output = isolated(Command::new(env!("CARGO_BIN_EXE_salp")))
        .args(["check", "--category", "language", "--format", "json"])
        .args(arguments)
        .current_dir(root)
        .output()
        .unwrap();
    let report = serde_json::from_slice(&output.stdout).unwrap_or_else(|error| {
        panic!(
            "invalid report: {error}; stdout={}; stderr={}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        )
    });
    (output, report)
}

fn project() -> tempfile::TempDir {
    let root = tempfile::tempdir().unwrap();
    write(
        root.path(),
        "config.json",
        r#"{"name":"script-types","packs":{}}"#,
    );
    root
}

#[test]
fn checks_script_api_types_without_emitting_javascript() {
    let root = project();
    write(
        root.path(),
        "node_modules/@minecraft/server/package.json",
        r#"{"name":"@minecraft/server","version":"1.18.0","types":"index.d.ts"}"#,
    );
    write(
        root.path(),
        "node_modules/@minecraft/server/index.d.ts",
        "export interface Player { name: string; }\nexport const world: { getAllPlayers(): Player[]; sendMessage(message: string): void; };\nexport const system: { run(callback: () => void): number; };\n",
    );
    let source = "import { world, system } from '@minecraft/server';\nconst names: string[] = world.getAllPlayers().map(player => player.name);\nsystem.run(() => world.sendMessage(names.join(', ')));\n";
    write(root.path(), "BP/scripts/main.ts", source);
    write(
        root.path(),
        "tsconfig.json",
        r#"{"compilerOptions":{"strict":true,"target":"ES2022","module":"ESNext","moduleResolution":"Bundler","noEmit":false,"declaration":true,"outDir":"emitted"},"include":["BP/scripts/*.ts"]}"#,
    );
    let (output, report) = lint(root.path(), &[]);
    assert!(
        output.status.success(),
        "{report}\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(report["filesChecked"], 3);
    assert_eq!(report["errors"], 0);
    assert_eq!(
        fs::read_to_string(root.path().join("BP/scripts/main.ts")).unwrap(),
        source
    );
    assert!(!root.path().join("BP/scripts/main.js").exists());
    assert!(!root.path().join("emitted").exists());
}

#[test]
fn javascript_type_checking_is_opt_in_by_default() {
    let root = project();
    write(
        root.path(),
        "main.js",
        "export function identity(value) { return value; }\n/** @type {number} */\nexport const count = 'wrong';\n",
    );
    let (output, report) = lint(root.path(), &[]);
    assert!(
        output.status.success(),
        "{report}\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(report["filesChecked"], 2);
    assert_eq!(report["errors"], 0);
}

#[test]
fn reports_cross_module_and_opted_in_javascript_type_errors_with_locations() {
    let root = project();
    write(
        root.path(),
        "BP/scripts/value.ts",
        "export const value: number = 42;\n",
    );
    write(
        root.path(),
        "BP/scripts/main.ts",
        "import { value } from './value';\nconst text: string = value;\n",
    );
    write(
        root.path(),
        "BP/scripts/helper.js",
        "// @ts-check\n/** @type {number} */\nconst count = 'wrong';\n",
    );
    let (output, report) = lint(root.path(), &[]);
    assert!(!output.status.success(), "{report}");
    let diagnostics = report["diagnostics"].as_array().unwrap();
    for (path, line) in [("BP/scripts/main.ts", 1), ("BP/scripts/helper.js", 2)] {
        let diagnostic = diagnostics
            .iter()
            .find(|finding| {
                finding["path"] == path
                    && finding["rule"] == "std/typescript/check"
                    && finding["severity"] == "error"
            })
            .unwrap_or_else(|| panic!("missing type error for {path}: {report}"));
        assert_eq!(diagnostic["range"]["start"]["line"], line);
        assert_eq!(diagnostic["severity"], "error");
        assert_eq!(diagnostic["category"], "language");
    }
}

#[test]
fn respects_root_typescript_project_configuration() {
    let root = project();
    write(root.path(), "good.ts", "const good: number = 1;\n");
    write(root.path(), "excluded.ts", "const bad: string = 42;\n");
    write(
        root.path(),
        "tsconfig.json",
        r#"{"compilerOptions":{"strict":true,"target":"ES2022","module":"ESNext","noEmit":true},"files":["good.ts"]}"#,
    );
    let (output, report) = lint(root.path(), &[]);
    assert!(
        output.status.success(),
        "{report}\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(report["errors"], 0);
}

#[test]
fn uses_project_installed_script_api_declarations() {
    let root = project();
    write(
        root.path(),
        "main.ts",
        "import { world } from '@minecraft/server';\nconst custom: number = world.projectOnlyProperty;\n",
    );
    write(
        root.path(),
        "node_modules/@minecraft/server/package.json",
        r#"{"name":"@minecraft/server","version":"1.18.0","types":"index.d.ts"}"#,
    );
    write(
        root.path(),
        "node_modules/@minecraft/server/index.d.ts",
        "export const world: { projectOnlyProperty: number };\n",
    );
    let (output, report) = lint(root.path(), &[]);
    assert!(
        output.status.success(),
        "{report}\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(report["errors"], 0);
}

#[test]
fn invalid_typescript_configuration_fails_with_one_lint_report() {
    let root = project();
    write(root.path(), "main.ts", "const value: number = 1;\n");
    write(
        root.path(),
        "tsconfig.json",
        r#"{"compilerOptions":{"strict":"invalid"}}"#,
    );
    let (output, report) = lint(root.path(), &[]);
    assert!(!output.status.success(), "{report}");
    assert!(report["errors"].as_u64().unwrap() > 0);
    let findings = report["diagnostics"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|finding| {
            finding["message"]
                .as_str()
                .is_some_and(|message| message.contains("strict"))
        })
        .collect::<Vec<_>>();
    assert_eq!(findings.len(), 1);
    assert_eq!(findings[0]["path"], "tsconfig.json");
    let (_, cached) = lint(root.path(), &[]);
    assert_eq!(cached["diagnostics"], report["diagnostics"]);
}

#[cfg(unix)]
#[test]
fn reads_installed_typings_through_pnpm_package_links() {
    let root = project();
    write(root.path(), "main.ts", "import { world } from '@minecraft/server';\nconst custom: number = world.projectOnlyProperty;\n");
    write(
        root.path(),
        "node_modules/.pnpm/server/package.json",
        r#"{"name":"@minecraft/server","version":"1.18.0","types":"index.d.ts"}"#,
    );
    write(
        root.path(),
        "node_modules/.pnpm/server/index.d.ts",
        "export const world: { projectOnlyProperty: number };\n",
    );
    fs::create_dir_all(root.path().join("node_modules/@minecraft")).unwrap();
    std::os::unix::fs::symlink(
        root.path().join("node_modules/.pnpm/server"),
        root.path().join("node_modules/@minecraft/server"),
    )
    .unwrap();
    let (output, report) = lint(root.path(), &[]);
    assert!(
        output.status.success(),
        "{report}\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(report["errors"], 0);
}

#[test]
fn loads_extended_configuration_and_imported_json() {
    let root = project();
    write(
        root.path(),
        "tsconfig.json",
        r#"{"extends":"./configs/base.json","include":["main.ts"]}"#,
    );
    write(
        root.path(),
        "configs/base.json",
        r#"{"compilerOptions":{"resolveJsonModule":true,"module":"ESNext","moduleResolution":"Bundler","allowSyntheticDefaultImports":true,"strict":true,"noEmit":true}}"#,
    );
    write(root.path(), "settings.json", r#"{"value":42}"#);
    write(
        root.path(),
        "main.ts",
        "import settings from './settings.json';\nconst value: number = settings.value;\n",
    );
    let (output, report) = lint(root.path(), &[]);
    assert!(
        output.status.success(),
        "{report}\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(report["errors"], 0);
}

#[test]
fn custom_salp_configuration_excludes_its_generated_script_outputs() {
    let root = tempfile::tempdir().unwrap();
    write(
        root.path(),
        "custom.json",
        r#"{"name":"custom","packs":{"behaviorPack":"BP"},"salp":{"profiles":{"release":{"target":"compiled"}}}}"#,
    );
    write(
        root.path(),
        "BP/scripts/main.ts",
        "export const valid: number = 1;\n",
    );
    write(
        root.path(),
        "compiled/main.js",
        "// @ts-check\n/** @type {number} */\nconst generated = 'invalid';\n",
    );
    let (output, report) = lint(root.path(), &["--config", "custom.json"]);
    assert!(
        output.status.success(),
        "{report}\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(report["filesChecked"], 2);
    assert!(!root.path().join("config.json").exists());
}

#[test]
fn acquisition_errors_follow_language_rule_severities_and_selected_paths() {
    let root = project();
    write(
        root.path(),
        "BP/scripts/main.ts",
        "import '@minecraft/server';\n",
    );
    write(
        root.path(),
        "BP/scripts/other.ts",
        "export const valid = 1;\n",
    );
    // A local selector that cannot be acquired gives a deterministic failure
    // without depending on npm availability or the user's cache.
    write(
        root.path(),
        "BP/manifest.json",
        r#"{"dependencies":[{"module_name":"@minecraft/server","version":"file:missing"}]}"#,
    );
    let (output, report) = lint(root.path(), &[]);
    assert!(!output.status.success(), "{report}");
    let acquisition = report["diagnostics"]
        .as_array()
        .unwrap()
        .iter()
        .find(|finding| finding["rule"] == "std/typescript/acquisition")
        .unwrap();
    assert_eq!(acquisition["category"], "language");
    assert_eq!(acquisition["severity"], "error");
    assert_eq!(acquisition["path"], "BP/manifest.json");

    let (output, report) = lint(root.path(), &["BP/scripts/other.ts"]);
    assert!(output.status.success(), "{report}");
    assert!(report["diagnostics"].as_array().unwrap().is_empty());

    write(
        root.path(),
        "config.json",
        r#"{"name":"script-types","packs":{},"salp":{"check":{"rules":{"std/typescript/check":"off","std/typescript/editor-config":"off","std/typescript/acquisition":"warning"}}}}"#,
    );
    let (output, report) = lint(root.path(), &[]);
    assert!(output.status.success(), "{report}");
    assert_eq!(report["warnings"], 1);
    let (output, report) = lint(root.path(), &["--deny-warnings"]);
    assert!(!output.status.success(), "{report}");
    write(
        root.path(),
        "config.json",
        r#"{"name":"script-types","packs":{},"salp":{"check":{"rules":{"std/typescript/*":"off"}}}}"#,
    );
    let (output, report) = lint(root.path(), &[]);
    assert!(output.status.success(), "{report}");
    assert!(report["diagnostics"].as_array().unwrap().is_empty());
}

#[test]
fn project_only_lint_does_not_run_type_checking() {
    let root = tempfile::tempdir().unwrap();
    write(
        root.path(),
        "config.json",
        r#"{"name":"script-types","packs":{},"namespace":"test","targetVersion":"1.21.90","salp":{"check":{"rules":{"std/doctor/*":"off"}}}}"#,
    );
    write(root.path(), "main.ts", "const wrong: number = 'text';\n");
    let output = isolated(Command::new(env!("CARGO_BIN_EXE_salp")))
        .args(["check", "--category", "project", "--format", "json"])
        .current_dir(root.path())
        .output()
        .unwrap();
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert!(output.status.success(), "{report}");
    assert!(report["diagnostics"]
        .as_array()
        .unwrap()
        .iter()
        .all(|finding| finding["category"] != "language"));
}
