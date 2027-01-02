use super::*;
use crate::TypeScriptProject;
use serde_json::{json, Value};

fn capture(files: &[(&str, &str)]) -> Sources {
    Sources {
        files: files
            .iter()
            .map(|(path, text)| ((*path).into(), (*text).into()))
            .collect(),
        config: None,
    }
}

fn manifest(version: &str) -> String {
    format!(
        r#"{{"modules":[{{"type":"data"}}],"dependencies":[{{"module_name":"@minecraft/server","version":"{version}"}}]}}"#
    )
}

/// Two packs with different versions, a shared helper, a generator and an
/// extension hook. Every script has one error.
fn two_packs() -> Vec<(&'static str, String)> {
    let package = |version| {
        format!(r#"{{"name":"@minecraft/server","version":"{version}","types":"index.d.ts"}}"#)
    };
    vec![
        ("BP/manifest.json", manifest("2.0.0")),
        ("Other/manifest.json", manifest("1.18.0")),
        ("BP/scripts/main.ts", "import { version } from '@minecraft/server';\nimport { shared } from '../../shared/helper';\nconst wrong: 'BP' = version;\nconsole.warn(shared, import.meta.glob('./*.ts', { eager: true }));".into()),
        ("Other/scripts/main.ts", "import { version } from '@minecraft/server';\nimport { shared } from '../../shared/helper';\nconst wrong: 'Other' = version;\nconsole.warn(shared);".into()),
        ("shared/helper.ts", "import { version } from '@minecraft/server';\nexport const shared: number = version;".into()),
        ("BP/entities/pig.gen.ts", "import { Collection } from '@salplabs/build';\nconst files = new Collection();\nfiles.add(1, {});\nexport default files;".into()),
        ("salp/extensions/demo/loaders/demo.ts", "import type { Loader } from '@salplabs/build';\nexport const load: Loader = (path) => path.nothing;".into()),
        ("salp/.local/types/BP/@minecraft/server/package.json", package("2.0.0")),
        ("salp/.local/types/BP/@minecraft/server/index.d.ts", "export const version: '2.0.0';".into()),
        ("salp/.local/types/Other/@minecraft/server/package.json", package("1.18.0")),
        ("salp/.local/types/Other/@minecraft/server/index.d.ts", "export const version: '1.18.0';".into()),
    ]
}

fn sources(files: &[(&str, String)]) -> Sources {
    let files = files.iter().map(|(path, text)| (*path, text.as_str()));
    capture(&files.collect::<Vec<_>>())
}

fn findings(sources: &Sources) -> Vec<String> {
    let report = TypeScriptProject::new(sources.clone()).check().unwrap();
    // Hints, such as unused names, are not findings of `tsc`.
    let errors = report.diagnostics.into_iter().filter(|finding| {
        finding.diagnostic.severity == Some(lsp_types::DiagnosticSeverity::ERROR)
    });
    let findings = errors.map(|finding| {
        let message = finding.diagnostic.message;
        format!("{}: {message}", finding.path.unwrap_or_default())
    });
    findings.collect()
}

const TWO_PACKS: [&str; 5] = [
    "BP/entities/pig.gen.ts: Argument of type 'number' is not assignable to parameter of type 'string'.",
    "BP/scripts/main.ts: Type '\"2.0.0\"' is not assignable to type '\"BP\"'.",
    "Other/scripts/main.ts: Type '\"1.18.0\"' is not assignable to type '\"Other\"'.",
    "salp/extensions/demo/loaders/demo.ts: Property 'nothing' does not exist on type 'string'.",
    "shared/helper.ts: Type 'string' is not assignable to type 'number'.",
];

#[test]
fn every_script_is_checked_with_the_types_of_its_environment() {
    let mut files = two_packs();
    // The references that other editors need don't change anything.
    for config in [
        None,
        Some(r#"{"files":[],"references":[{"path":"./salp/.local/types"}]}"#),
    ] {
        files.extend(config.map(|config| ("tsconfig.json", config.to_owned())));
        let found = findings(&sources(&files));
        assert_eq!(found, TWO_PACKS, "{config:?}");
    }
}

#[test]
fn completion_suggests_modules_of_the_manifest_before_their_first_import() {
    let mut files = two_packs();
    files.push(("BP/scripts/new.ts", "const a = versio".into()));
    let project = TypeScriptProject::new(sources(&files));
    let result = project
        .request(
            "textDocument/completion",
            json!({
                "textDocument": {"uri": "file:///BP/scripts/new.ts"},
                "position": {"line": 0, "character": 16},
            }),
        )
        .unwrap();
    let item = result["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["label"] == "version")
        .unwrap_or_else(|| panic!("{result}"))
        .clone();
    let resolved = project.request("completionItem/resolve", item).unwrap();
    assert!(
        resolved["additionalTextEdits"]
            .to_string()
            .contains("@minecraft/server"),
        "{resolved}"
    );
}

#[test]
fn references_include_every_pack_that_imports_a_script() {
    let project = TypeScriptProject::new(sources(&two_packs()));
    let request = |method: &str, extra: Value| {
        let mut params = json!({
            "textDocument": {"uri": "file:///shared/helper.ts"},
            "position": {"line": 1, "character": 15},
        });
        params
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        project.request(method, params).unwrap()
    };
    let references = request(
        "textDocument/references",
        json!({"context": {"includeDeclaration": true}}),
    );
    assert_eq!(references.as_array().unwrap().len(), 5, "{references}");
    let edits = request("textDocument/rename", json!({"newName": "renamed"}));
    for path in [
        "shared/helper.ts",
        "BP/scripts/main.ts",
        "Other/scripts/main.ts",
    ] {
        let count = edits
            .to_string()
            .matches(&format!("file:///{path}"))
            .count();
        assert_eq!(count, 1, "{path}: {edits}");
    }
}

#[test]
fn the_users_config_decides_about_options_paths_and_excludes() {
    let found = findings(&capture(&[
        (
            "configs/base.json",
            r#"{"compilerOptions":{"strict":false,"paths":{"@lib/*":["../lib/*"]}},"exclude":["../BP/scripts/vendor"]}"#,
        ),
        ("tsconfig.json", r#"{"extends":"./configs/base.json"}"#),
        ("BP/manifest.json", &manifest("2.0.0")),
        ("lib/n.ts", "export const n: string = null;"),
        ("BP/scripts/vendor/a.ts", "const wrong: number = '';"),
        (
            "BP/scripts/main.ts",
            "import { n } from '@lib/n';\nconst wrong: number = n;",
        ),
    ]));
    assert_eq!(
        found,
        ["BP/scripts/main.ts: Type 'string' is not assignable to type 'number'."]
    );
}

#[test]
fn scripts_outside_of_packs_use_the_configs_that_select_them() {
    let wrong = "const wrong: number = '';";
    let found = findings(&capture(&[
        (
            "tsconfig.json",
            r#"{"include":["tools"],"references":[{"path":"./site"},{"path":"./salp/.local/types"}]}"#,
        ),
        (
            "site/tsconfig.json",
            r#"{"compilerOptions":{"lib":["DOM","ES2022"]}}"#,
        ),
        ("site/main.ts", "document.title = 1;"),
        ("tools/a.ts", wrong),
        ("other/b.ts", wrong),
        ("globals.d.ts", "declare const global: string;"),
        ("BP/manifest.json", &manifest("2.0.0")),
        ("BP/scripts/main.ts", wrong),
    ]));
    let files = found
        .iter()
        .map(|finding| finding.split(':').next().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(files, ["BP/scripts/main.ts", "site/main.ts", "tools/a.ts"]);
}

#[test]
fn ambient_declarations_apply_to_every_pack() {
    let use_it = "const text: string = injected;";
    let found = findings(&capture(&[
        ("types/globals.d.ts", "declare const injected: string;"),
        ("BP/manifest.json", &manifest("2.0.0")),
        ("Other/manifest.json", &manifest("2.0.0")),
        ("BP/scripts/main.ts", use_it),
        ("Other/scripts/main.ts", use_it),
        ("BP/a.gen.ts", use_it),
    ]));
    assert_eq!(found, [""; 0]);
}

#[test]
fn packages_with_export_maps_resolve_their_subpaths() {
    let package = "salp/.local/types/npm/lib";
    let found = findings(&capture(&[
        ("main.ts", "import { a } from 'lib';\nimport { b } from 'lib/sub';\nimport { c } from 'typed';\nconst sum: number = a + b + c;"),
        (&format!("{package}/package.json"), r#"{"name":"lib","exports":{".":{"types":"./dist/a.d.ts"},"./sub":"./dist/b.js"}}"#),
        (&format!("{package}/dist/a.d.ts"), "export const a: number;"),
        (&format!("{package}/dist/b.d.ts"), "export const b: number;"),
        ("salp/.local/types/npm/@types/typed/index.d.ts", "export const c: number;"),
    ]));
    assert_eq!(found, [""; 0]);
}

/// TypeScript's own compiler agrees with Salp about the files on disk.
#[test]
#[cfg(not(target_arch = "wasm32"))]
fn tsc_reports_the_same_findings_for_the_written_configs() {
    let packages =
        camino::Utf8Path::new(env!("CARGO_MANIFEST_DIR")).join("../../apps/ide/node_modules");
    let compilers = ["typescript/bin/tsc6", "@typescript/native/bin/tsc"]
        .map(|path| packages.join(path))
        .into_iter()
        .filter(|path| path.exists())
        .collect::<Vec<_>>();
    if compilers.is_empty() {
        eprintln!("skipped: run `pnpm install` to compare with tsc");
    }
    let mut files = two_packs();
    let references = r#"{"files":[],"references":[{"path":"./salp/.local/types"}]}"#;
    files.push(("tsconfig.json", references.into()));
    let sources = sources(&files);
    let directory = tempfile::tempdir().unwrap();
    for (path, text) in sources.files.iter().chain(&type_files(&sources)) {
        let path = directory.path().join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text.as_ref()).unwrap();
    }
    for tsc in compilers {
        let output = std::process::Command::new("node")
            .arg(&tsc)
            .args(["-b", "--pretty", "false"])
            .current_dir(directory.path())
            .output()
            .unwrap();
        let output = String::from_utf8_lossy(&output.stdout).replace('\\', "/");
        let mut found = output
            .lines()
            .map(|line| {
                let (path, message) = line.split_once('(').unwrap_or((line, ""));
                let message = message.splitn(3, ": ").nth(2).unwrap_or_default();
                format!("{path}: {message}")
            })
            .collect::<Vec<_>>();
        found.sort_unstable();
        found.dedup();
        assert_eq!(found, TWO_PACKS, "{tsc}");
    }
}

#[test]
fn type_files_contain_configs_declarations_and_packages() {
    let files = type_files(&sources(&two_packs()));
    let expected = [
        "BP/@minecraft/server/index.d.ts",
        "BP/@minecraft/server/package.json",
        "BP/tsconfig.scripts.json",
        "Other/@minecraft/server/index.d.ts",
        "Other/@minecraft/server/package.json",
        "Other/tsconfig.scripts.json",
        "build.d.ts",
        "script.d.ts",
        "tsconfig.build.json",
        "tsconfig.json",
    ];
    let paths = files.keys().map(|path| types_path(path).unwrap());
    assert_eq!(paths.collect::<Vec<_>>(), expected);
    assert!(
        files["salp/.local/types/BP/tsconfig.scripts.json"].contains(r#""../../../../BP/**/*""#)
    );
}

#[tokio::test]
async fn written_type_files_replace_stale_ones() {
    use salp_fs::{MemFs, ProjectFs};
    let fs = MemFs::with_files([
        (
            "salp/.local/types/Old/tsconfig.scripts.json",
            b"{}".as_slice(),
        ),
        ("salp/.local/types/tsconfig.json", b"{}"),
        ("salp/.local/types/BP/tsconfig.scripts.tsbuildinfo", b"{}"),
    ]);
    let files = type_files(&sources(&two_packs()));
    write_type_files(&fs, &files, false).await.unwrap();
    for (path, text) in &files {
        assert_eq!(
            fs.read(path.as_str().into()).await.unwrap(),
            text.as_bytes()
        );
    }
    let paths = fs.walk_files(TYPES_DIR.into()).await.unwrap();
    assert_eq!(paths.len(), files.len() + 1, "{paths:?}");
    // Without a connection, types that could not be downloaded again stay.
    let without = two_packs()
        .into_iter()
        .filter(|(path, _)| !path.starts_with(TYPES_DIR))
        .collect::<Vec<_>>();
    let without = type_files(&sources(&without));
    write_type_files(&fs, &without, true).await.unwrap();
    assert_eq!(fs.walk_files(TYPES_DIR.into()).await.unwrap(), paths);
    // A project without scripts has no use for the folder.
    let none = type_files(&capture(&[("BP/manifest.json", "{}")]));
    assert!(none.is_empty());
}

#[test]
fn a_root_config_that_only_references_others_leaves_their_scripts_to_them() {
    let wrong = "const wrong: number = '';";
    let found = findings(&capture(&[
        (
            "tsconfig.json",
            r#"{"files":[],"references":[{"path":"./site"},{"path":"./tsconfig.tools.json"},{"path":"./salp/.local/types"}]}"#,
        ),
        (
            "site/tsconfig.json",
            r#"{"compilerOptions":{"lib":["DOM","ES2022"]}}"#,
        ),
        ("site/main.ts", "document.title = 1;"),
        (
            "tsconfig.tools.json",
            r#"{"compilerOptions":{"lib":["DOM","ES2022"]},"files":["tools/a.ts"]}"#,
        ),
        ("tools/a.ts", "document.title = 1;"),
        ("tools/b.ts", "export const wrong: number = '';"),
        ("BP/manifest.json", &manifest("2.0.0")),
        ("BP/scripts/main.ts", wrong),
    ]));
    let title = "Type 'number' is not assignable to type 'string'.";
    let number = "Type 'string' is not assignable to type 'number'.";
    assert_eq!(
        found,
        [
            format!("BP/scripts/main.ts: {number}"),
            format!("site/main.ts: {title}"),
            format!("tools/a.ts: {title}"),
            format!("tools/b.ts: {number}"),
        ]
    );
}

#[test]
fn an_extension_with_its_own_config_knows_the_build_module() {
    let hook = "import type { Loader } from '@salplabs/build';\nexport const load: Loader = (path) => path.nothing;";
    for config in [
        "{}",
        r#"{"include":["loaders"]}"#,
        r#"{"files":["loaders/a.ts"]}"#,
    ] {
        let found = findings(&capture(&[
            ("salp/extensions/demo/tsconfig.json", config),
            ("salp/extensions/demo/loaders/a.ts", hook),
        ]));
        assert_eq!(
            found,
            ["salp/extensions/demo/loaders/a.ts: Property 'nothing' does not exist on type 'string'."],
            "{config}"
        );
    }
}

#[test]
fn a_project_follows_edits_of_an_extended_config_with_any_name() {
    let files = |strict: bool| {
        let base = format!(r#"{{"compilerOptions":{{"strict":{strict}}}}}"#);
        capture(&[
            ("tsconfig.json", r#"{"extends":"./configs/base.json"}"#),
            ("configs/base.json", &base),
            ("BP/manifest.json", &manifest("2.0.0")),
            ("BP/scripts/main.ts", "export const n: string = null;"),
        ])
    };
    let mut project = TypeScriptProject::new(files(false));
    let count = |project: &TypeScriptProject| project.check().unwrap().diagnostics.len();
    assert_eq!(count(&project), 0);
    let removed = |strict: bool| {
        let mut sources = files(strict);
        sources
            .files
            .insert("configs/base.json".into(), "{}".into());
        sources
    };
    // Without the option, scripts are checked strictly.
    project.update(std::sync::Arc::new(removed(true)));
    assert_eq!(count(&project), 1);
}

#[test]
fn acquired_types_that_a_config_lists_are_found() {
    let found = findings(&capture(&[
        (
            "tsconfig.json",
            r#"{"compilerOptions":{"types":["lib"],"emitDeclarationOnly":true,"declaration":true}}"#,
        ),
        ("BP/manifest.json", &manifest("2.0.0")),
        ("BP/scripts/main.ts", "export const n: number = fromLib;"),
        (
            "salp/.local/types/npm/@types/lib/package.json",
            r#"{"name":"@types/lib","version":"1.0.0","types":"index.d.ts"}"#,
        ),
        (
            "salp/.local/types/npm/@types/lib/index.d.ts",
            "declare const fromLib: string;",
        ),
    ]));
    assert_eq!(
        found,
        ["BP/scripts/main.ts: Type 'string' is not assignable to type 'number'."]
    );
}

#[test]
fn exports_stay_inside_of_their_package() {
    let mount = "salp/.local/types/npm/lib";
    let package = |exports: &str| {
        capture(&[
            (
                "salp/.local/types/npm/lib/package.json",
                &format!(r#"{{"types":"../../../../../a.d.ts","exports":{exports}}}"#),
            ),
            ("salp/.local/types/npm/lib/dist/sub.d.ts", "export {};"),
            ("a.d.ts", "export {};"),
        ])
    };
    let outside = package(r#"{".":"../../../../../a.d.ts","./*":"../../../../../*"}"#);
    let own = [
        ("lib".to_owned(), mount.to_owned()),
        ("lib/*".to_owned(), format!("{mount}/*")),
    ];
    assert_eq!(package_exports(&outside, "lib", mount), own);
    assert_eq!(types_entry(&outside, mount), None);
    let bare = package(r#"{"./*":"./dist/*","./sub":"./dist/sub"}"#);
    assert_eq!(
        package_exports(&bare, "lib", mount),
        [
            own[0].clone(),
            ("lib/*".to_owned(), format!("{mount}/dist/*")),
            ("lib/sub".to_owned(), format!("{mount}/dist/sub.d.ts")),
        ]
    );
}

#[test]
fn config_dir_is_the_folder_of_the_config_that_extends() {
    let found = findings(&capture(&[
        (
            "configs/base.json",
            r#"{"compilerOptions":{"paths":{"@lib/*":["${configDir}/lib/*"]}},"exclude":["${configDir}/BP/scripts/vendor"]}"#,
        ),
        ("tsconfig.json", r#"{"extends":"./configs/base.json"}"#),
        ("BP/manifest.json", &manifest("2.0.0")),
        ("lib/n.ts", "export const n = '';"),
        ("BP/scripts/vendor/a.ts", "const wrong: number = '';"),
        (
            "BP/scripts/main.ts",
            "import { n } from '@lib/n';\nconst wrong: number = n;",
        ),
    ]));
    assert_eq!(
        found,
        ["BP/scripts/main.ts: Type 'string' is not assignable to type 'number'."]
    );
}
