use std::path::{Path, PathBuf};
use std::process::Command;
use std::{env, fs, io};

mod support;
use support::isolated;

fn closed() -> io::PipeWriter {
    let (reader, writer) = io::pipe().unwrap();
    drop(reader);
    writer
}

/// Builds the project in `root` for production and returns the files of its packs.
fn built_files(root: &std::path::Path) -> std::collections::BTreeMap<String, String> {
    let build = isolated(Command::new(binary_path()))
        .args(["build", "--target", "out", "--mode", "production"])
        .current_dir(root)
        .output()
        .unwrap();
    assert!(
        build.status.success(),
        "{}",
        String::from_utf8_lossy(&build.stderr)
    );
    let mut files = Vec::new();
    collect_files(&root.join("out"), &root.join("out"), &mut files);
    files.into_iter().collect()
}

/// Every way an extension's loaders and transformers can change a file, in one
/// project: what they aren't asked to touch comes out as it went in.
#[test]
fn project_extensions_decide_what_a_build_writes() {
    let project = tempfile::tempdir().unwrap();
    let write = |path: &str, source: &str| support::write(project.path(), path, source);
    write(
        "config.json",
        r#"{"name":"garden","namespace":"demo","targetVersion":"1.21.90",
            "packs":{"behaviorPack":"BP","resourcePack":"RP"},
            "salp":{"build":{"loaders":[
                {"name":"seed","include":["BP/**/*.seed"]},
                {"name":"words","include":["RP/**/*.words"]},
                {"name":"plant","include":["BP/plants/*.json"],
                 "options":{"transformers":["@water","@prune","@pair"]}}]}}}"#,
    );
    write(
        "salp/extensions/garden/manifest.json",
        r#"{"id":"garden","name":"Garden","version":"1.0.0","contributes":{
            "loaders":[
                {"name":"seed","format":"seed","path":"./seed.js"},
                {"name":"words","format":"words","path":"./words.js"},
                {"name":"plant","format":"plant","path":"./plant.js"},
                {"name":"weed","format":"plant","path":"./weed.js"}],
            "transformers":[
                {"name":"water","formats":["plant"],"path":"./water.js"},
                {"name":"prune","formats":["plant"],"path":"./prune.js"},
                {"name":"pair","formats":["plant"],"path":"./pair.js"},
                {"name":"weed","formats":["plant"],"path":"./weed.js"}]}}"#,
    );
    let extension = |file: &str, source: &str| {
        write(&format!("salp/extensions/garden/{file}"), source);
    };
    extension(
        "seed.js",
        "export const outputPath = path => path.replace('.seed', '.json');
        export const load = (path, source) => ({ grows: source.trim(), days: 3, wild: [true, null] });",
    );
    extension(
        "words.js",
        "export const load = (path, source) => source.trim().split(' ');",
    );
    extension(
        "plant.js",
        "import { omitFile, passthrough, setTransformers } from '@salp/build';
        export function load(path, source, options) {
            if (path.endsWith('/stone.json')) { passthrough(); return source; }
            if (path.endsWith('/compost.json')) { omitFile(); return {}; }
            setTransformers(options.transformers);
            return JSON.parse(source);
        }",
    );
    // Reaches a helper through another folder.
    extension(
        "water.js",
        "import { pour } from './tools/can.js';
        export const apply = (path, plant) => pour(plant);",
    );
    extension(
        "tools/can.js",
        "import { LITERS } from './sizes/small.js';
        export const pour = plant => ({ ...plant, water: LITERS });",
    );
    extension("tools/sizes/small.js", "export const LITERS = 2;");
    extension(
        "prune.js",
        "import { omitFile } from '@salp/build';
        export function apply(path, plant) {
            if (plant.dead) omitFile();
            return plant;
        }",
    );
    // Sees what `water` added before it.
    extension(
        "pair.js",
        "export const apply = (path, plant) =>
            plant.pairs ? [plant, { water: plant.water * 2 }] : plant;",
    );
    // Neither listed as a loader nor named as a transformer.
    extension(
        "weed.js",
        "const grow = () => { throw new Error('weeds'); };
        export { grow as load, grow as apply };",
    );
    write("BP/loot.seed", "moonflower\n");
    write("RP/notes.words", "one two\n");
    write("BP/plants/fern.json", r#"{ "height": 1 }"#);
    write("BP/plants/ivy.json", r#"{ "pairs": true }"#);
    write("BP/plants/thistle.json", r#"{ "dead": true }"#);
    write("BP/plants/stone.json", "{ \"left\" :  \"alone\" }\n");
    write("BP/plants/compost.json", "{}");
    write("BP/functions/rain.mcfunction", "weather rain\n");
    write("RP/scripts/unlisted.ts", "let wet: boolean;\n");

    let expected = [
        ("BP/functions/rain.mcfunction", "weather rain\n"),
        (
            "BP/loot.json",
            r#"{"grows":"moonflower","days":3,"wild":[true,null]}"#,
        ),
        ("BP/plants/fern.json", r#"{"height":1,"water":2}"#),
        (
            "BP/plants/ivy.json",
            r#"[{"pairs":true,"water":2},{"water":4}]"#,
        ),
        ("BP/plants/stone.json", "{ \"left\" :  \"alone\" }\n"),
        ("RP/notes.words", r#"["one","two"]"#),
        ("RP/scripts/unlisted.ts", "let wet: boolean;\n"),
    ];
    let expected = expected.map(|(path, content)| (path.to_owned(), content.to_owned()));
    assert_eq!(built_files(project.path()), expected.into());
}

/// Files no loader reads are copied, with or without `salp` in config.json.
#[test]
fn builds_copy_files_without_a_loader() {
    for (fixture, scripts) in [
        ("no_salp", &[][..]),
        (
            "builtins",
            &[("flight.ts", "flight.js"), ("greeting.js", "greeting.js")],
        ),
    ] {
        let project = tempfile::tempdir().unwrap();
        let root = project.path();
        copy_tree(
            &PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("tests/testdata")
                .join(fixture),
            root,
        );
        let mut sources = Vec::new();
        collect_files(root, &root.join("packs"), &mut sources);
        let mut expected: std::collections::BTreeMap<_, _> = sources.into_iter().collect();
        let mut built = built_files(root);
        for (source, output) in scripts {
            let source = expected
                .remove(&format!("packs/BP/scripts/{source}"))
                .unwrap();
            let script = built.remove(&format!("packs/BP/scripts/{output}")).unwrap();
            assert!(script.len() < source.len(), "{script}");
            assert!(!script.contains("interface"), "{script}");
        }
        assert_eq!(built, expected, "{fixture}");
    }
}

#[test]
fn check_preserves_reports_and_exit_status() {
    let cwd = unique_test_dir("check-reports");
    copy_tree(
        &PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/testdata/builtins"),
        &cwd,
    );
    let output = isolated(Command::new(binary_path()))
        .args(["check", "--category", "project", "--json", "--no-cache"])
        .current_dir(&cwd)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(report["errors"], 0);
    assert!(report["diagnostics"].is_array());

    let output = isolated(Command::new(binary_path()))
        .args(["check", "--config", "missing.json", "--json"])
        .current_dir(&cwd)
        .output()
        .unwrap();
    assert!(!output.status.success());
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(report["version"], 1);
    assert_eq!(report["command"], "check");
    assert_eq!(report["success"], false);
    fs::remove_dir_all(cwd).unwrap();
}

#[test]
fn lint_fix_adds_project_ignores() {
    let path_to_salp = binary_path();
    let cwd = unique_test_dir("lint-fix");
    copy_tree(
        &PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/testdata/builtins"),
        &cwd,
    );
    let output = Command::new(path_to_salp)
        .args(["check", "--fix", "--category", "project"])
        .current_dir(&cwd)
        .output()
        .expect("could not run salp check");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let ignore = fs::read_to_string(cwd.join(".gitignore")).unwrap();
    assert!(ignore.lines().any(|line| line == "/target/"));
    fs::remove_dir_all(cwd).unwrap();
}

/// `salp check` knows what generators write, without writing it.
#[test]
fn check_builds_the_project_before_it_looks_up_names() {
    let project = unique_test_dir("check-build");
    let write = |path: &str, source: &str| support::write(&project, path, source);
    write(
        "config.json",
        r#"{"name":"demo","namespace":"demo","authors":["Salp"],"targetVersion":"1.21.60",
            "packs":{"behaviorPack":"BP","resourcePack":"RP"},
            "salp":{"build":{"loaders":[{"name":"generator","include":["**/*.gen.js"]},
                               {"name":"json","include":["**/*.json"]}]}}}"#,
    );
    write("RP/texts/languages.json", r#"["en_US"]"#);
    write(
        "RP/texts/en_US.lang",
        "item.demo:ruby.name=Ruby\nitem.demo:rubby.name=Ruby\n",
    );
    let generator = r#"import { Collection } from "@salp/generator-scripts";
const files = new Collection();
files.add("./ruby.json", {format_version:"1.21.40","minecraft:item":{description:{identifier:"demo:ruby"},components:{}}});
export default files;"#;
    write("BP/items/gems.gen.js", generator);
    let recipe = |item: &str| {
        format!(
            r#"{{"format_version":"1.20.10","minecraft:recipe_shapeless":{{"description":{{"identifier":"demo:mix"}},"tags":["crafting_table"],"ingredients":[{{"item":"{item}"}}],"unlock":[{{"item":"minecraft:stick"}}],"result":{{"item":"minecraft:stick"}}}}}}"#
        )
    };
    write("BP/recipes/good.json", &recipe("demo:ruby"));
    write("BP/recipes/bad.json", &recipe("demo:rubby"));
    let found = || {
        let output = isolated(Command::new(binary_path()))
            .args(["check", "--json"])
            .current_dir(&project)
            .output()
            .unwrap();
        let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        report["diagnostics"]
            .as_array()
            .unwrap()
            .iter()
            .map(|finding| {
                let text = |key: &str| finding[key].as_str().unwrap_or_default().to_owned();
                let line = finding["range"]["start"]["line"].as_u64();
                (text("rule"), text("path"), text("message"), line)
            })
            .filter(|(rule, ..)| {
                [
                    "std/schema/unknown-reference",
                    "std/lang/unreferenced-key",
                    "std/build/failed",
                ]
                .contains(&rule.as_str())
            })
            .collect::<Vec<_>>()
    };
    // The second run answers from the cache.
    for _ in 0..2 {
        let findings = found();
        let paths = findings.iter().map(|(_, path, ..)| path.as_str());
        assert_eq!(
            paths.collect::<Vec<_>>(),
            ["BP/recipes/bad.json", "RP/texts/en_US.lang"],
            "{findings:#?}"
        );
        for (.., message, _) in &findings {
            assert!(message.contains("demo:rubby"), "{findings:#?}");
        }
    }
    assert!(!project.join("target").exists());

    // Without a build, its error is the finding, not the names it leaves out.
    write(
        "BP/items/gems.gen.js",
        "import { ids } from './ids.js';\n\nids();\nexport default [];",
    );
    write(
        "BP/items/ids.js",
        "// Every gem.\nexport function ids() {\n\tthrow new Error('no gems');\n}",
    );
    let findings = found();
    assert_eq!(findings.len(), 1, "{findings:#?}");
    assert_eq!(
        findings[0],
        (
            "std/build/failed".to_owned(),
            "BP/items/ids.js".to_owned(),
            "The project does not build: Error: no gems".to_owned(),
            Some(2)
        )
    );
    fs::remove_dir_all(project).unwrap();
}

/// An extension that only contributes a language takes no part in a build, but
/// a broken one is still reported, not only in the editor.
#[test]
fn check_and_build_report_a_broken_language_extension() {
    let project = tempfile::tempdir().unwrap();
    let extension = project.path().join("salp/extensions/notes");
    fs::create_dir_all(&extension).unwrap();
    fs::create_dir(project.path().join("BP")).unwrap();
    fs::write(
        project.path().join("config.json"),
        r#"{"name":"demo","namespace":"demo","authors":["Salp"],"targetVersion":"1.21.60",
            "packs":{"behaviorPack":"BP"},"salp":{}}"#,
    )
    .unwrap();
    // A WebAssembly component, which Salp refuses.
    fs::write(extension.join("notes.wasm"), b"\0asm\x0d\0\x01\0").unwrap();
    let run = |args: &[&str]| {
        isolated(Command::new(binary_path()))
            .args(args)
            .current_dir(project.path())
            .output()
            .unwrap()
    };
    let language = r#""contributes":{"languages":[{"id":"notes","extensions":[".notes"],"path":"notes.wasm"}]}"#;
    for (manifest, problem) in [
        (
            format!(r#"{{"id":"notes","name":"Notes","version":"1",{language}}}"#),
            "extension `notes`: salp/extensions/notes/notes.wasm: ",
        ),
        (
            format!(r#"{{"id":"notes","name":"Notes","version":"1","author":"me",{language}}}"#),
            "invalid salp/extensions/notes/manifest.json: unknown field `author`",
        ),
    ] {
        fs::write(extension.join("manifest.json"), manifest).unwrap();

        let check = run(&["check", "--json"]);
        assert!(!check.status.success());
        let report: serde_json::Value = serde_json::from_slice(&check.stdout).unwrap();
        let findings = report["diagnostics"].as_array().unwrap();
        let errors: Vec<_> = findings
            .iter()
            .filter(|finding| finding["severity"] == "error")
            .collect();
        assert_eq!(errors.len(), 1, "{findings:#?}");
        assert_eq!(errors[0]["rule"], "std/plugin/load");
        let message = errors[0]["message"].as_str().unwrap();
        assert!(message.contains(problem), "{message}");

        let build = run(&["build"]);
        assert!(!build.status.success());
        let stderr = String::from_utf8_lossy(&build.stderr);
        assert!(stderr.contains(problem), "{stderr}");
    }
}

/// Without Minecraft, a new project checks clean; the commands that need the
/// game's folder name the variable that sets it.
#[test]
fn missing_minecraft_is_reported_only_where_it_is_needed() {
    let cwd = unique_test_dir("missing-minecraft");
    fs::create_dir_all(&cwd).unwrap();
    let run = |dir: &std::path::Path, args: &[&str]| {
        isolated(Command::new(binary_path()))
            .env_remove("CI")
            .args(args)
            .current_dir(dir)
            .output()
            .unwrap()
    };
    let created = run(&cwd, &["create", "my-addon", "--non-interactive"]);
    assert!(
        created.status.success(),
        "{}",
        String::from_utf8_lossy(&created.stderr)
    );
    let project = cwd.join("my-addon");

    let check = run(&project, &["check", "--json"]);
    let report: serde_json::Value = serde_json::from_slice(&check.stdout).unwrap();
    assert_eq!(report["diagnostics"], serde_json::json!([]), "{report:#}");

    fs::create_dir_all(project.join("worlds/lobby")).unwrap();
    let push = run(&project, &["world", "push", "--world", "lobby"]);
    assert!(!push.status.success());
    let stderr = String::from_utf8_lossy(&push.stderr);
    assert!(stderr.contains("SALP_COM_MOJANG_PATH"), "{stderr}");

    let build = run(&project, &["build", "--target", "minecraft"]);
    let stderr = String::from_utf8_lossy(&build.stderr);
    assert!(build.status.success(), "{stderr}");
    assert!(stderr.contains("set SALP_COM_MOJANG_PATH"), "{stderr}");

    // A variable that is already set but wrong isn't told to be set.
    let build = isolated(Command::new(binary_path()))
        .env("SALP_COM_MOJANG_PATH", cwd.join("gone"))
        .args(["build", "--target", "minecraft"])
        .current_dir(&project)
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&build.stderr);
    assert!(build.status.success(), "{stderr}");
    assert!(
        stderr.contains("SALP_COM_MOJANG_PATH doesn't name an existing folder"),
        "{stderr}"
    );
    fs::remove_dir_all(cwd).unwrap();
}

#[test]
fn check_fixes_wasm_lint_findings_after_emoji() {
    let Some(guest) = salp_extension_host::testing::shout_guest() else {
        return;
    };
    let project = tempfile::tempdir().unwrap();
    let root = project.path();
    let extension = root.join("salp/extensions/fixture");
    fs::create_dir_all(&extension).unwrap();
    fs::create_dir(root.join("BP")).unwrap();
    fs::write(
        root.join("config.json"),
        r#"{"name":"lint-fixture","packs":{"behaviorPack":"BP"}}"#,
    )
    .unwrap();
    fs::write(
        extension.join("manifest.json"),
        r#"{"id":"fixture","name":"Fixture","version":"1.0.0","contributes":{
            "rules":[{"name":"no-todo","path":"shout.wasm","severity":"error","files":["BP/*.txt"]}]
        }}"#,
    )
    .unwrap();
    fs::write(extension.join("shout.wasm"), guest).unwrap();
    let notes = root.join("BP/notes.txt");
    let excluded = root.join("BP/excluded.md");
    fs::write(&notes, "é😀 TODO here").unwrap();
    fs::write(&excluded, "TODO").unwrap();

    let check = |args: &[&str]| {
        isolated(Command::new(binary_path()))
            .args(["check", "--category", "plugin", "--json"])
            .args(args)
            .current_dir(root)
            .output()
            .unwrap()
    };
    let output = check(&[]);
    assert!(!output.status.success());
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(report["errors"], 1, "{report}");
    let finding = &report["diagnostics"][0];
    assert_eq!(finding["rule"], "fixture/no-todo");
    assert_eq!(finding["range"]["start"]["character"], 4);
    assert_eq!(finding["range"]["start"]["offset"], 7);
    assert_eq!(finding["fixes"][0]["safe"], true);

    let output = check(&["--fix"]);
    assert!(output.status.success(), "{output:?}");
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(report["fixesApplied"], 1, "{report}");
    assert_eq!(fs::read_to_string(notes).unwrap(), "é😀 DONE here");
    assert_eq!(fs::read_to_string(excluded).unwrap(), "TODO");
}

#[test]
fn lint_accepts_project_config_without_salp() {
    let path_to_salp = binary_path();
    let cwd = unique_test_dir("lint-no-salp");
    copy_tree(
        &PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/testdata/no_salp"),
        &cwd,
    );
    let output = Command::new(path_to_salp)
        .args(["check", "--no-cache"])
        .current_dir(&cwd)
        .output()
        .expect("could not run salp check");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("Check "), "{stdout}");
    assert!(stdout.contains("Checked  5 file(s)"), "{stdout}");
    fs::remove_dir_all(cwd).unwrap();
}

#[test]
fn lint_reuses_persistent_results_on_an_unchanged_run() {
    let path_to_salp = binary_path();
    let cwd = unique_test_dir("lint-cache");
    copy_tree(
        &PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/testdata/builtins"),
        &cwd,
    );
    fs::create_dir_all(cwd.join("packs/BP/functions")).unwrap();
    fs::write(
        cwd.join("packs/BP/functions/example.mcfunction"),
        "say example",
    )
    .unwrap();
    // The fixture's client entity uses a model and texture it does not define.
    fs::create_dir_all(cwd.join("packs/RP/textures/entity")).unwrap();
    fs::write(cwd.join("packs/RP/textures/entity/moth.png"), []).unwrap();
    fs::create_dir_all(cwd.join("packs/RP/models/entity")).unwrap();
    fs::write(
        cwd.join("packs/RP/models/entity/moth.geo.json"),
        r#"{"format_version":"1.12.0","minecraft:geometry":[
            {"description":{"identifier":"geometry.moth","texture_width":16,"texture_height":16}}
        ]}"#,
    )
    .unwrap();
    let first = Command::new(&path_to_salp)
        .args(["check", "--timings"])
        .current_dir(&cwd)
        .output()
        .expect("could not run first lint");
    assert!(
        first.status.success(),
        "{}",
        String::from_utf8_lossy(&first.stderr)
    );
    let second = Command::new(&path_to_salp)
        .args(["check", "--timings"])
        .current_dir(&cwd)
        .output()
        .expect("could not run second lint");
    assert!(
        second.status.success(),
        "{}",
        String::from_utf8_lossy(&second.stderr)
    );
    let stdout = String::from_utf8_lossy(&second.stdout);
    assert!(stdout.contains("cache hits"), "{stdout}");
    assert!(!stdout.contains("cache hits 0"), "{stdout}");
    // A fully cached run never installs a language analysis.
    assert!(stdout.contains("misses 0"), "{stdout}");
    let cold = Command::new(&path_to_salp)
        .args(["check", "--timings", "--no-cache"])
        .current_dir(&cwd)
        .output()
        .expect("could not run uncached lint");
    assert!(
        cold.status.success(),
        "{}",
        String::from_utf8_lossy(&cold.stderr)
    );
    let cold_stdout = String::from_utf8_lossy(&cold.stdout);
    assert!(cold_stdout.contains("cache hits 0"), "{cold_stdout}");
    assert!(!cold_stdout.contains("misses 0"), "{cold_stdout}");
    fs::write(
        cwd.join("packs/BP/functions/example.mcfunction"),
        "say changed",
    )
    .unwrap();
    let changed = Command::new(&path_to_salp)
        .args(["check", "--timings"])
        .current_dir(&cwd)
        .output()
        .expect("could not run changed lint");
    assert!(
        changed.status.success(),
        "{}",
        String::from_utf8_lossy(&changed.stderr)
    );
    assert!(
        String::from_utf8_lossy(&changed.stdout).contains("misses 1"),
        "{}",
        String::from_utf8_lossy(&changed.stdout)
    );
    fs::remove_dir_all(cwd).unwrap();
}

#[test]
fn lint_fails_on_schema_findings() {
    let path_to_salp = binary_path();
    let cwd = unique_test_dir("lint-schema-errors");
    copy_tree(
        &PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/testdata/builtins"),
        &cwd,
    );
    fs::write(cwd.join("packs/BP/manifest.json"), "{}").unwrap();
    fs::write(cwd.join("packs/RP/manifest.json"), "{}").unwrap();

    let output = Command::new(path_to_salp)
        .args(["check"])
        .current_dir(&cwd)
        .output()
        .expect("could not run salp check");
    assert!(
        !output.status.success(),
        "schema findings must fail lint: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.matches("× Missing required property").count() >= 2,
        "expected fancy miette diagnostics with × prefix:\n{stderr}"
    );
    assert!(
        stderr.contains("╭─[") || stderr.contains("┌─["),
        "expected source-spanned miette snippet markers:\n{stderr}"
    );
    assert!(
        stderr.contains("help:"),
        "expected actionable miette help text:\n{stderr}"
    );
    assert!(
        stderr.contains("⚠ std/json/") || stderr.contains("⚠ std/doctor/"),
        "{stderr}"
    );
    fs::remove_dir_all(cwd).unwrap();
}

#[test]
fn lint_finishes_after_json_errors_then_fails() {
    let path_to_salp = binary_path();
    let cwd = unique_test_dir("lint-json-errors");
    copy_tree(
        &PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/testdata/builtins"),
        &cwd,
    );
    fs::write(cwd.join("packs/BP/entities/invalid.json"), "{\"broken\":").unwrap();
    fs::write(cwd.join("packs/RP/entity/invalid.json"), "{\"broken\":").unwrap();

    let output = Command::new(path_to_salp)
        .args(["check"])
        .current_dir(&cwd)
        .output()
        .expect("could not run salp check");
    assert!(!output.status.success());
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("×") && (stderr.contains("╭─[") || stderr.contains("┌─[")),
        "expected fancy miette JSON parse diagnostics:\n{stderr}"
    );
    assert!(stdout.contains("Check failed"), "{stdout}");
    assert!(stdout.contains("Checked  8 file(s)"), "{stdout}");
    fs::remove_dir_all(cwd).unwrap();
}

#[test]
fn build_resolves_relative_paths_from_config_directory() {
    let path_to_salp = binary_path();
    let cwd = unique_test_dir("config-root");
    let project = cwd.join("nested-project");
    copy_tree(
        &PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/testdata/builtins"),
        &project,
    );

    let output = Command::new(path_to_salp)
        .args([
            "build",
            "--config",
            "nested-project/config.json",
            "--mode",
            "production",
        ])
        .current_dir(&cwd)
        .output()
        .expect("could not run Salp with a nested config");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(project
        .join("target/release/packs/BP/entities/moth.json")
        .is_file());
    assert!(!cwd.join("target").exists());
    fs::remove_dir_all(cwd).unwrap();
}

#[test]
fn doctor_is_not_a_cli_command() {
    let output = isolated(Command::new(binary_path()))
        .args(["doctor"])
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("unrecognized subcommand"));
}

#[test]
fn clean_removes_target_directory() {
    let path_to_salp = binary_path();
    let cwd = unique_test_dir("clean-target");
    copy_tree(
        &PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/testdata/no_salp"),
        &cwd,
    );
    fs::create_dir_all(cwd.join("target/release")).unwrap();
    fs::write(cwd.join("target/release/marker.txt"), "x").unwrap();
    let output = Command::new(path_to_salp)
        .args(["clean"])
        .current_dir(&cwd)
        .output()
        .expect("could not run salp clean");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(!cwd.join("target").exists());
    fs::remove_dir_all(cwd).unwrap();
}

#[test]
fn lint_emits_doctor_findings_for_missing_namespace() {
    let path_to_salp = binary_path();
    let cwd = unique_test_dir("lint-doctor");
    copy_tree(
        &PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/testdata/no_salp"),
        &cwd,
    );
    let mut config: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(cwd.join("config.json")).unwrap()).unwrap();
    config.as_object_mut().unwrap().remove("namespace");
    fs::write(
        cwd.join("config.json"),
        serde_json::to_string_pretty(&config).unwrap(),
    )
    .unwrap();
    let output = Command::new(path_to_salp)
        .args(["check", "--json"])
        .current_dir(&cwd)
        .output()
        .expect("could not run salp check");
    assert!(!output.status.success());
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("std/doctor/missing-namespace"), "{stdout}");
    fs::remove_dir_all(cwd).unwrap();
}

fn binary_path() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_salp"))
}

fn unique_test_dir(name: &str) -> PathBuf {
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    env::temp_dir().join(format!("salp-{name}-{}-{nonce}", std::process::id()))
}

fn copy_tree(source: &std::path::Path, destination: &std::path::Path) {
    fs::create_dir_all(destination).unwrap();
    for entry in fs::read_dir(source).unwrap() {
        let entry = entry.unwrap();
        let name = entry.file_name();
        if name == "target"
            || (name == "cache" && source.file_name() == Some(std::ffi::OsStr::new("salp")))
        {
            continue;
        }
        let target = destination.join(name);
        let file_type = entry.file_type().unwrap();
        if file_type.is_dir() {
            copy_tree(&entry.path(), &target);
        } else if file_type.is_symlink() {
            let resolved = fs::canonicalize(entry.path()).unwrap();
            if resolved.is_dir() {
                copy_tree(&resolved, &target);
            } else {
                fs::copy(resolved, target).unwrap();
            }
        } else {
            fs::copy(entry.path(), target).unwrap();
        }
    }
}

fn collect_files(root: &std::path::Path, dir: &std::path::Path, out: &mut Vec<(String, String)>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_files(root, &path, out);
        } else if path.is_file() {
            let rel = path.strip_prefix(root).unwrap().to_string_lossy();
            let rel = salp_fs::normalize_slashes(&rel);
            if let Ok(content) = fs::read_to_string(&path) {
                out.push((rel, content));
            }
        }
    }
}

#[test]
fn project_utilities_work_without_bedrock_resources() {
    let cwd = unique_test_dir("utilities-without-bedrock-data");
    copy_tree(
        &PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/testdata/no_salp"),
        &cwd,
    );
    fs::create_dir_all(cwd.join("target/release")).unwrap();
    fs::write(cwd.join("target/release/marker.txt"), "output").unwrap();
    fs::create_dir_all(cwd.join("salp/.local/cache/db")).unwrap();
    fs::write(cwd.join("salp/.local/cache/db/lint.json"), "cache").unwrap();
    fs::create_dir_all(cwd.join("salp/.local/cache/build")).unwrap();
    fs::write(cwd.join("salp/.local/cache/build/marker.txt"), "ownership").unwrap();

    let missing = cwd.join("missing-bedrock.bin");
    for (args, expected) in [
        (vec!["extension", "create", "example"], "Created"),
        (vec!["extension", "list"], "example"),
        (vec!["clean", "--cache"], "Removed"),
    ] {
        let output = isolated(Command::new(binary_path()))
            .args(&args)
            .env("SALP_BEDROCK_DATA", &missing)
            .current_dir(&cwd)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "salp {} must not load Bedrock resources: {}",
            args.join(" "),
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(String::from_utf8_lossy(&output.stdout).contains(expected));
    }
    assert!(cwd.join("salp/extensions/example/manifest.json").is_file());
    assert!(cwd
        .join("salp/extensions/example/loaders/hello.ts")
        .is_file());
    assert!(!cwd.join("target").exists());
    assert!(!cwd.join("salp/.local/cache/db").exists());
    assert!(cwd.join("salp/.local/cache/build/marker.txt").is_file());
    fs::remove_dir_all(cwd).unwrap();
}

#[test]
fn external_bedrock_data_is_required_and_independent_of_working_directory() {
    let cwd = unique_test_dir("external-bedrock-data");
    fs::create_dir_all(&cwd).unwrap();
    let missing = cwd.join("missing.bin");
    for args in [
        vec!["--help"],
        vec!["--version"],
        vec!["completions", "zsh"],
    ] {
        let output = isolated(Command::new(binary_path()))
            .args(args)
            .env("SALP_BEDROCK_DATA", &missing)
            .current_dir(&cwd)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    let failed = isolated(Command::new(binary_path()))
        .arg("check-data")
        .env("SALP_BEDROCK_DATA", &missing)
        .current_dir(&cwd)
        .output()
        .unwrap();
    assert!(!failed.status.success());
    let message = String::from_utf8_lossy(&failed.stderr);
    assert!(
        message.contains("missing.bin") && message.contains("SALP_BEDROCK_DATA"),
        "{message}"
    );
    let bundle = salp_bedrock_data::checkout::default_bundle_directory()
        .join(salp_bedrock_data::BEDROCK_BUNDLE_NAME);
    let recovered = isolated(Command::new(binary_path()))
        .arg("check-data")
        .env("SALP_BEDROCK_DATA", bundle)
        .current_dir(&cwd)
        .output()
        .unwrap();
    assert!(
        recovered.status.success(),
        "{}",
        String::from_utf8_lossy(&recovered.stderr)
    );
    fs::remove_dir_all(cwd).unwrap();
}

#[test]
fn check_data_rejects_invalid_artifacts_and_voxel_catalogs() {
    let cwd = unique_test_dir("check-data-invalid");
    fs::create_dir_all(&cwd).unwrap();
    let data = salp_bedrock_data::checkout::bundle().unwrap();
    let files: std::collections::BTreeMap<_, _> = data
        .files("")
        .unwrap()
        .into_iter()
        .map(|file| {
            (
                file.path().to_string_lossy().replace('\\', "/"),
                file.contents().to_vec(),
            )
        })
        .collect();
    // Embedded languages whose one automaton names a rule the header lacks.
    let unknown_rule = {
        let automaton = salp_json::pointer_automaton::compile_pointers(&["/a"]);
        let header = format!(
            r#"{{"contexts":[],"rules":[],"definitions":[["entity",0,{}]]}}"#,
            automaton.len()
        );
        let mut bytes = b"SEL1".to_vec();
        bytes.extend((header.len() as u32).to_le_bytes());
        bytes.extend(header.as_bytes());
        bytes.resize(bytes.len().div_ceil(4) * 4, 0);
        bytes.extend(automaton);
        bytes
    };
    // Index graphs whose first definition starts in the middle of the header.
    let unknown_root = {
        let mut bytes = files["compiled/schema/indexGraphs.bin"].clone();
        // Two lengths and four words come first, then its name and root.
        bytes[20..22].copy_from_slice(&1_u16.to_le_bytes());
        bytes
    };
    for (path, replacement, expected) in [
        (
            "compiled/catalog/fileDefinitions.json",
            None,
            "fileDefinitions.json",
        ),
        (
            "compiled/embeddedLanguages.bin",
            Some(unknown_rule.as_slice()),
            "an unknown embedded-language rule",
        ),
        (
            "compiled/schema/indexGraphs.bin",
            Some(unknown_root.as_slice()),
            "invalid node",
        ),
        (
            "compiled/schema/ir/index.bin",
            Some("SIX2".as_bytes()),
            "the index ends early",
        ),
        (
            "compiled/schema/ir/entity.bin",
            Some("SIR3".as_bytes()),
            "not a schema IR chunk",
        ),
        (
            "compiled/packSpider/symbolGroups.json",
            Some(r#"{"version":2,"value":{"file_types":["entity"],"cache_keys":["id"],"declarations":[true],"group":[0],"group_offs":[0,3],"group_nodes":[0],"ownership_offs":[0,0],"ownership_nodes":[]}}"#.as_bytes()),
            "invalid group table",
        ),
        (
            "bedrock/studio/voxel/blockModels.json",
            Some("[]".as_bytes()),
            "blockModels.json",
        ),
    ] {
        let mut files = files.clone();
        assert!(files.remove(path).is_some(), "{path}");
        if let Some(replacement) = replacement {
            files.insert(path.into(), replacement.to_vec());
        }
        let bundle = cwd.join("invalid.bin");
        let data = salp_bedrock_data::BedrockData::from_sources(files).unwrap();
        fs::write(&bundle, data.encode(env!("CARGO_PKG_VERSION"))).unwrap();
        let output = isolated(Command::new(binary_path()))
            .arg("check-data")
            .env("SALP_BEDROCK_DATA", &bundle)
            .current_dir(&cwd)
            .output()
            .unwrap();
        assert!(!output.status.success(), "{path}");
        let error = String::from_utf8_lossy(&output.stderr);
        assert!(error.contains(expected), "{error}");
        assert!(!error.contains("panicked"), "{error}");
    }
    fs::remove_dir_all(cwd).unwrap();
}

#[test]
fn build_uses_the_explicit_configuration_file() {
    let cwd = unique_test_dir("alternate_config");
    fs::create_dir_all(cwd.join("BP")).unwrap();
    fs::write(cwd.join("custom.json"), r#"{"name":"custom","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}}"#).unwrap();
    fs::write(cwd.join("BP/a.json"), r#"{"a":1}"#).unwrap();
    let output = isolated(Command::new(env!("CARGO_BIN_EXE_salp")))
        .args([
            "build",
            "--config",
            "custom.json",
            "--target",
            "out",
            "--mode",
            "production",
        ])
        .current_dir(&cwd)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        fs::read_to_string(cwd.join("out/BP/a.json")).unwrap(),
        r#"{"a":1}"#
    );
    fs::remove_dir_all(cwd).unwrap();
}

#[test]
fn new_projects_build_generators_and_typescript_without_loader_conflicts() {
    let cwd = unique_test_dir("create-generators");
    fs::create_dir_all(&cwd).unwrap();
    let created = isolated(Command::new(binary_path()))
        .args(["create", "demo", "--non-interactive"])
        .current_dir(&cwd)
        .output()
        .unwrap();
    assert!(
        created.status.success(),
        "{}",
        String::from_utf8_lossy(&created.stderr)
    );
    let project = cwd.join("demo");
    fs::write(
        project.join("BP/smoke.gen.js"),
        r#"export default { generated: true };"#,
    )
    .unwrap();
    fs::write(
        project.join("BP/typed.gen.ts"),
        r#"const value: boolean = true; export default { typed: value };"#,
    )
    .unwrap();
    fs::create_dir_all(project.join("BP/scripts")).unwrap();
    fs::write(
        project.join("BP/scripts/smoke.ts"),
        r#"const value: string = "hello"; console.log(value);"#,
    )
    .unwrap();
    let build = || {
        isolated(Command::new(binary_path()))
            .args(["build", "--strict"])
            .current_dir(&project)
            .output()
            .unwrap()
    };
    let left_out = build();
    assert!(!left_out.status.success());
    let stderr = String::from_utf8_lossy(&left_out.stderr);
    assert!(
        stderr.contains("`BP/scripts/smoke.ts` is not in the build"),
        "{stderr}"
    );

    let manifest_path = project.join("BP/manifest.json");
    let mut manifest: serde_json::Value =
        serde_json::from_slice(&fs::read(&manifest_path).unwrap()).unwrap();
    manifest["modules"]
        .as_array_mut()
        .unwrap()
        .push(serde_json::json!({
            "type": "script",
            "uuid": "11111111-1111-4111-8111-111111111111",
            "version": [1, 0, 0],
            "entry": "scripts/smoke.js"
        }));
    fs::write(&manifest_path, manifest.to_string()).unwrap();
    let built = build();
    assert!(
        built.status.success(),
        "{}",
        String::from_utf8_lossy(&built.stderr)
    );
    for (name, expected) in [
        ("smoke.gen.js.json", serde_json::json!({"generated": true})),
        ("typed.gen.ts.json", serde_json::json!({"typed": true})),
    ] {
        let value: serde_json::Value = serde_json::from_slice(
            &fs::read(project.join("target/release/BP").join(name)).unwrap(),
        )
        .unwrap();
        assert_eq!(value, expected);
    }
    assert!(project.join("target/release/BP/scripts/smoke.js").is_file());
    fs::remove_dir_all(cwd).unwrap();
}

#[test]
fn create_type_selects_catalog_packs_and_rejects_unknown_ids() {
    let cwd = unique_test_dir("create-type");
    fs::create_dir_all(&cwd).unwrap();
    let create = |args: &[&str]| {
        isolated(Command::new(binary_path()))
            .args(["create", "--non-interactive"])
            .args(args)
            .current_dir(&cwd)
            .output()
            .unwrap()
    };

    let combined = create(&["combined", "--type", "behavior,skins"]);
    assert!(
        combined.status.success(),
        "{}",
        String::from_utf8_lossy(&combined.stderr)
    );
    assert!(cwd.join("combined/BP/manifest.json").is_file());
    assert!(!cwd.join("combined/RP").exists());

    let unknown = create(&["unknown", "--type", "texture"]);
    assert!(!unknown.status.success());
    let stderr = String::from_utf8_lossy(&unknown.stderr);
    assert!(
        stderr.contains("invalid value 'texture' for '--type <ID>'"),
        "{stderr}"
    );
    for id in ["addon", "resources", "behavior", "skins", "world"] {
        assert!(stderr.contains(id), "{stderr}");
    }
    assert!(!cwd.join("unknown").exists());
    fs::remove_dir_all(cwd).unwrap();
}

#[test]
fn new_projects_of_every_type_are_formatted_and_pass_their_checks() {
    /// What the workflow of a new project runs, also without warnings.
    const CI: &[&str] = &["ci", "--no-exports", "--deny-warnings"];
    let cwd = unique_test_dir("create-formatted");
    fs::create_dir_all(&cwd).unwrap();
    let run = |directory: &std::path::Path, args: &[&str]| {
        let output = isolated(Command::new(binary_path()))
            .args(args)
            .current_dir(directory)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{args:?}: {}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    };
    for kind in ["addon", "resources", "behavior", "skins", "world"] {
        run(&cwd, &["create", kind, "--non-interactive", "--type", kind]);
        run(&cwd.join(kind), &["fmt", "--check"]);
        run(&cwd.join(kind), CI);
    }
    let mut every_option = vec![
        "create",
        "options",
        "--non-interactive",
        "--type",
        "addon,skins,world",
        "--behavior-depends-on-resource",
        "--resource-depends-on-behavior",
        "--author",
        "Somebody",
        "--bds-project",
    ];
    for preset in ["sounds", "terrainTextures", "itemTextures"] {
        every_option.extend(["--individual-file", preset]);
    }
    run(&cwd, &every_option);
    run(&cwd.join("options"), &["fmt", "--check"]);
    run(&cwd.join("options"), CI);
    fs::remove_dir_all(cwd).unwrap();
}

fn git(directory: &std::path::Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .args([
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "-c",
            "commit.gpgsign=false",
        ])
        .args(args)
        .current_dir(directory)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

#[test]
fn ci_compares_a_pull_request_with_its_base() {
    let repository = unique_test_dir("ci-changes");
    fs::create_dir_all(&repository).unwrap();
    let salp = |directory: &std::path::Path, args: &[&str]| {
        let mut command = isolated(Command::new(binary_path()));
        command.args(args).current_dir(directory);
        command
    };
    let run = |mut command: Command| {
        let output = command.output().unwrap();
        let errors = String::from_utf8_lossy(&output.stderr).into_owned();
        assert!(output.status.success(), "{errors}");
        errors
    };
    // A project in a folder of its repository.
    run(salp(
        &repository,
        &["create", "addon", "--non-interactive", "--type", "addon"],
    ));
    let project = repository.join("addon");
    git(&repository, &["init", "-b", "main"]);
    git(&repository, &["add", "."]);
    git(&repository, &["commit", "-m", "base"]);
    let base = git(&repository, &["rev-parse", "HEAD"]);
    git(&repository, &["checkout", "-b", "feature"]);
    fs::create_dir_all(project.join("BP/functions")).unwrap();
    fs::write(project.join("BP/functions/hi.mcfunction"), "say hi\n").unwrap();
    fs::create_dir_all(project.join("RP/textures/blocks")).unwrap();
    fs::write(project.join("RP/textures/blocks/hi.png"), "png").unwrap();

    let report = || -> serde_json::Value {
        serde_json::from_slice(&fs::read(project.join("target/ci/salp-ci.json")).unwrap()).unwrap()
    };
    // On a computer, files that aren't committed count.
    run(salp(&project, &["ci", "--base", "main"]));
    let kinds = serde_json::json!([
        { "kind": "Functions", "added": 1, "modified": 0, "removed": 0 },
        { "kind": "Textures", "added": 1, "modified": 0, "removed": 0 }
    ]);
    assert_eq!(report()["changes"]["kinds"], kinds);
    let visuals = project.join("target/ci/salp-visuals.json");
    let texture = || -> serde_json::Value {
        serde_json::from_slice::<serde_json::Value>(&fs::read(&visuals).unwrap()).unwrap()["items"]
            .clone()
    };
    let added = serde_json::json!([
        { "kind": "texture", "name": "RP/textures/blocks/hi.png", "before": null, "after": 0 }
    ]);
    assert_eq!(texture(), added);
    assert_eq!(report()["changes"]["base"], base);
    let export = &report()["exports"][0];
    assert!(export["bytes"].as_u64() > export["baseBytes"].as_u64());
    run(salp(&project, &["ci"]));
    assert_eq!(report()["changes"], serde_json::Value::Null);
    assert!(!visuals.exists());
    let output = salp(&project, &["ci", "--base", "--output=x"])
        .output()
        .unwrap();
    assert!(!output.status.success());

    git(&repository, &["add", "."]);
    git(&repository, &["commit", "-m", "feature"]);
    git(&repository, &["checkout", "main"]);
    git(&repository, &["merge", "--no-ff", "-m", "merge", "feature"]);
    let merge = git(&repository, &["rev-parse", "HEAD"]);
    let outputs = repository.join("outputs");
    let pull = |sha: &str| {
        let mut command = salp(&project, &["ci"]);
        command.envs([
            ("GITHUB_ACTIONS", "true"),
            ("GITHUB_EVENT_NAME", "pull_request"),
            ("GITHUB_REPOSITORY_ID", "1"),
            (
                "GITHUB_WORKFLOW_REF",
                "a/b/.github/workflows/salp-build.yml@refs/pull/4/merge",
            ),
            ("GITHUB_RUN_NUMBER", "9"),
            ("GITHUB_REF", "refs/pull/4/merge"),
            ("GITHUB_SHA", sha),
            ("GITHUB_OUTPUT", outputs.to_str().unwrap()),
        ]);
        run(command)
    };
    pull(&merge);
    assert_eq!(report()["changes"]["kinds"], kinds);
    assert_eq!(texture(), added);
    let written = fs::read_to_string(&outputs).unwrap();
    assert!(
        written
            .lines()
            .any(|line| line.starts_with("visuals=") && line.ends_with("salp-visuals.json")),
        "{written}"
    );
    assert_eq!(report()["changes"]["base"], base);
    assert!(report()["exports"][0]["baseBytes"].is_u64());
    // Without the base commit the run still passes, and says why.
    let errors = pull(&base);
    assert!(errors.contains("No comparison with the base"), "{errors}");
    assert_eq!(report()["changes"], serde_json::Value::Null);

    // The workflows go to the repository's root and point at the project.
    fs::remove_dir_all(project.join(".github")).unwrap();
    for state in ["created", "current"] {
        let output = salp(&project, &["ci", "init", "--json"]).output().unwrap();
        assert!(output.status.success());
        let result: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        for file in result["result"]["files"].as_array().unwrap() {
            assert_eq!(file["state"], state, "{result}");
        }
    }
    let workflow = fs::read_to_string(repository.join(".github/workflows/salp-build.yml")).unwrap();
    assert!(workflow.contains("working-directory: addon"), "{workflow}");
    fs::remove_dir_all(repository).unwrap();
}

#[test]
fn build_and_export_preserve_crlf_passthrough_bytes() {
    let cwd = unique_test_dir("crlf-passthrough");
    copy_tree(
        &PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/testdata/no_salp"),
        &cwd,
    );
    let contents = b"say first\r\nsay second\r\n";
    fs::write(cwd.join("packs/BP/functions/main.mcfunction"), contents).unwrap();
    for args in [
        vec!["build", "--mode", "production"],
        vec!["export", "--output", "target/crlf.mcaddon"],
    ] {
        let output = isolated(Command::new(binary_path()))
            .args(args)
            .current_dir(&cwd)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    assert_eq!(
        fs::read(cwd.join("target/release/packs/BP/functions/main.mcfunction")).unwrap(),
        contents
    );
    let entries =
        salp_export::extract_zip_entries(&fs::read(cwd.join("target/crlf.mcaddon")).unwrap())
            .unwrap();
    let (_, archived) = entries
        .iter()
        .find(|(path, _)| path.as_str() == "packs/BP/functions/main.mcfunction")
        .unwrap();
    assert_eq!(archived, contents);
    fs::remove_dir_all(cwd).unwrap();
}

/// Set every file under `dir` to a modification time a minute ago, as sources
/// last edited well before an export.
fn age_tree(dir: &std::path::Path) {
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            age_tree(&path);
        } else {
            fs::File::options()
                .write(true)
                .open(&path)
                .unwrap()
                .set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(60))
                .unwrap();
        }
    }
}

#[test]
fn ci_preserves_unrelated_files_beside_a_previous_report() {
    let project = export_fixture();
    let cwd = project.path();
    let run = || {
        isolated(Command::new(binary_path()))
            .args(["ci", "--no-check"])
            .env_remove("GITHUB_ACTIONS")
            .current_dir(cwd)
            .output()
            .unwrap()
    };
    let first = run();
    assert!(
        first.status.success(),
        "{}",
        String::from_utf8_lossy(&first.stderr)
    );
    let notes = cwd.join("target/ci/notes.txt");
    fs::write(&notes, "mine").unwrap();
    let second = run();
    assert_eq!(fs::read(&notes).expect("CI deleted notes.txt"), b"mine");
    assert!(!second.status.success());
}

fn export_fixture() -> tempfile::TempDir {
    let project = tempfile::tempdir().unwrap();
    copy_tree(
        &PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/testdata/no_salp"),
        project.path(),
    );
    project
}

fn export_json(cwd: &std::path::Path, args: &[&str]) -> serde_json::Value {
    let output = isolated(Command::new(binary_path()))
        .args(["export", "--json"])
        .args(args)
        .current_dir(cwd)
        .output()
        .unwrap();
    assert!(output.status.success(), "{output:?}");
    let result: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    result["result"]["exports"][0].clone()
}

#[test]
fn export_reuse_respects_an_explicit_unversioned_destination() {
    let project = export_fixture();
    let cwd = project.path();
    age_tree(&cwd.join("packs"));
    let first = export_json(cwd, &[]);
    let path = "target/no-salp.mcaddon";
    assert_ne!(first["outputs"][0], path);
    let second = export_json(cwd, &["--output", path]);
    assert!(cwd.join(path).is_file(), "{}", second["outputs"]);
}

#[test]
fn export_size_report_names_the_written_archive() {
    let project = export_fixture();
    let cwd = project.path();
    let archive = export_json(cwd, &["--no-cache", "--output", "dist/custom.mcaddon"]);
    assert!(cwd.join("dist/custom.mcaddon").is_file());
    assert_eq!(archive["report"]["archives"][0]["name"], "custom.mcaddon");
}

#[test]
fn export_discovers_worlds_from_the_selected_configuration() {
    let project = export_fixture();
    let cwd = project.path();
    let mut config: serde_json::Value =
        serde_json::from_slice(&fs::read(cwd.join("config.json")).unwrap()).unwrap();
    config["worlds"] = serde_json::json!(["./maps/*"]);
    fs::write(cwd.join("custom.json"), config.to_string()).unwrap();
    fs::create_dir_all(cwd.join("maps/demo")).unwrap();
    fs::write(cwd.join("maps/demo/level.dat"), "selected").unwrap();
    let archive = export_json(
        cwd,
        &[
            "--config",
            "custom.json",
            "--format",
            "mcworld",
            "--world",
            "demo",
        ],
    );
    let bytes = fs::read(cwd.join(archive["outputs"][0].as_str().unwrap())).unwrap();
    assert!(salp_export::extract_zip_entries(&bytes)
        .unwrap()
        .iter()
        .any(|(path, bytes)| path == "level.dat" && bytes == b"selected"));
}

#[test]
fn an_unchanged_export_keeps_its_archive_and_version() {
    let cwd = unique_test_dir("export-reuse");
    copy_tree(
        &PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/testdata/no_salp"),
        &cwd,
    );
    age_tree(&cwd.join("packs"));
    let state = cwd.join("state/export_authority_v1.json");
    let archive = cwd.join("target/reuse.mcaddon");
    let export_to = |path: &str| {
        let output = isolated(Command::new(binary_path()))
            .args([
                "export",
                "--json",
                "--output",
                path,
                "--channel",
                "test",
                "--state",
            ])
            .arg(&state)
            .current_dir(&cwd)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let result: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        let version = result["result"]["exports"][0]["exportIdentity"]["version"].clone();
        let modified = fs::metadata(cwd.join(path)).unwrap().modified().unwrap();
        (
            version,
            result["result"]["stats"]["filesRebuilt"].clone(),
            modified,
        )
    };
    let export = || export_to("target/reuse.mcaddon");
    let (first, rebuilt, written) = export();
    assert_ne!(rebuilt, 0);
    let (second, rebuilt, kept) = export();
    assert_eq!(second, first);
    assert_eq!(rebuilt, 0);
    assert_eq!(
        kept, written,
        "an unchanged export must not rewrite its archive"
    );

    // Files that only look changed are recorded again, so they are read once.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let records = || fs::read(cwd.join("salp/.local/cache/export/archives.json")).unwrap();
        let before = records();
        let source = cwd.join("packs/BP/functions/main.mcfunction");
        fs::set_permissions(source, fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(export(), (first.clone(), 0.into(), written));
        let renewed = records();
        assert_ne!(renewed, before);
        assert_eq!(export(), (first.clone(), 0.into(), written));
        assert_eq!(records(), renewed);
    }

    // An edit builds and publishes the next version.
    let edit = |text: &str| {
        fs::write(cwd.join("packs/BP/functions/main.mcfunction"), text).unwrap();
        age_tree(&cwd.join("packs"));
    };
    edit("say edited\n");
    let (edited, _, _) = export();
    assert_ne!(edited, first);
    let entries = salp_export::extract_zip_entries(&fs::read(&archive).unwrap()).unwrap();
    assert!(entries
        .iter()
        .any(|(path, bytes)| path.ends_with("main.mcfunction") && bytes == b"say edited\n"));

    // A removed archive is published again at the same version.
    fs::remove_file(&archive).unwrap();
    let (restored, _, _) = export();
    assert_eq!(restored, edited);
    assert!(archive.is_file());

    // The same packs keep it in another archive, too.
    assert_eq!(export_to("target/other.mcaddon").0, edited);
    assert_eq!(export().1, 0);

    // Once the packs have a newer version, this archive isn't the newest.
    edit("say other\n");
    let (other, _, _) = export_to("target/other.mcaddon");
    assert_ne!(other, edited);
    edit("say edited\n");
    let (after, rebuilt, _) = export();
    assert_ne!(rebuilt, 0);
    assert!(after != edited && after != other);
    fs::remove_dir_all(cwd).unwrap();
}

#[test]
fn exporting_a_project_again_right_after_creating_it_builds_nothing() {
    let cwd = unique_test_dir("export-fresh");
    let project = cwd.join("fresh");
    fs::create_dir_all(&cwd).unwrap();
    let created = isolated(Command::new(binary_path()))
        .args(["create", "fresh", "--non-interactive"])
        .current_dir(&cwd)
        .output()
        .unwrap();
    assert!(
        created.status.success(),
        "{}",
        String::from_utf8_lossy(&created.stderr)
    );
    let export = || {
        let output = isolated(Command::new(binary_path()))
            .args(["export", "--json"])
            .current_dir(&project)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let result: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        result["result"]["stats"]["filesRebuilt"].as_u64().unwrap()
    };
    assert_ne!(export(), 0);
    assert_eq!(export(), 0);

    // An edit of the same length, just as recent, is still found.
    let names = project.join("BP/texts/en_US.lang");
    let text = fs::read_to_string(&names).unwrap();
    fs::write(&names, text.replacen("fresh", "Fresh", 1)).unwrap();
    assert_ne!(export(), 0);
    fs::remove_dir_all(cwd).unwrap();
}

#[test]
fn a_profile_with_several_exports_builds_once_and_keeps_the_archives_that_are_current() {
    let cwd = unique_test_dir("export-several");
    copy_tree(
        &PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/testdata/no_salp"),
        &cwd,
    );
    let config = cwd.join("config.json");
    let source = fs::read_to_string(&config).unwrap();
    let end = source.rfind('}').unwrap();
    fs::write(
        &config,
        format!(
            r#"{}, "salp": {{ "profiles": {{ "pair": {{ "extends": "release", "export": [
                {{ "format": "mcaddon" }},
                {{ "format": "mcpack", "packs": ["resourcePack"], "channel": "other" }}
            ] }} }} }} }}"#,
            &source[..end]
        ),
    )
    .unwrap();
    age_tree(&cwd.join("packs"));
    let state = cwd.join("state/export_authority_v1.json");
    let export = || {
        let output = isolated(Command::new(binary_path()))
            .args(["export", "--profile", "pair", "--json", "--state"])
            .arg(&state)
            .current_dir(&cwd)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let result: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        result["result"].clone()
    };
    let archives = |result: &serde_json::Value| -> Vec<PathBuf> {
        result["exports"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|export| export["outputs"].as_array().unwrap())
            .map(|path| cwd.join(path.as_str().unwrap()))
            .collect()
    };
    let modified = |paths: &[PathBuf]| -> Vec<_> {
        paths
            .iter()
            .map(|path| fs::metadata(path).unwrap().modified().unwrap())
            .collect()
    };

    // One build serves both exports.
    let first = export();
    assert_eq!(first["exports"].as_array().unwrap().len(), 2, "{first}");
    assert_ne!(first["stats"]["filesRebuilt"], 0);
    let paths = archives(&first);
    assert_eq!(paths.len(), 2);
    assert!(paths.iter().all(|path| path.is_file()));
    let written = modified(&paths);

    // Unchanged, nothing is built or written.
    let second = export();
    assert_eq!(second["stats"]["filesRebuilt"], 0);
    assert_eq!(modified(&paths), written);
    assert_eq!(
        second["exports"][0]["exportIdentity"],
        first["exports"][0]["exportIdentity"]
    );

    // Losing one archive builds once and makes just that one.
    fs::remove_file(&paths[0]).unwrap();
    let third = export();
    assert_ne!(third["stats"]["filesRebuilt"], 0);
    assert!(paths[0].is_file());
    assert_eq!(modified(&paths)[1], written[1]);
    assert_eq!(
        third["exports"][0]["exportIdentity"]["version"],
        first["exports"][0]["exportIdentity"]["version"]
    );
    fs::remove_dir_all(cwd).unwrap();
}

#[test]
fn exports_on_one_channel_share_a_version_and_are_kept_or_made_together() {
    let cwd = unique_test_dir("export-one-version");
    copy_tree(
        &PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/testdata/no_salp"),
        &cwd,
    );
    // World archives embed packs from top-level folders.
    for pack in ["BP", "RP"] {
        fs::rename(cwd.join("packs").join(pack), cwd.join(pack)).unwrap();
    }
    let mut config: serde_json::Value =
        serde_json::from_slice(&fs::read(cwd.join("config.json")).unwrap()).unwrap();
    config["packs"] = serde_json::json!({"behaviorPack": "BP", "resourcePack": "RP"});
    config["salp"] = serde_json::json!({"profiles": {"share": {"extends": "release", "export": [
        {"format": "mcaddon"},
        {"format": "mcpack", "packs": ["resourcePack"]},
        {"format": "mcworld", "world": "worlds/lobby"},
        {"format": "mctemplate", "world": "worlds/lobby"}
    ]}}});
    fs::write(
        cwd.join("config.json"),
        serde_json::to_vec(&config).unwrap(),
    )
    .unwrap();
    fs::create_dir_all(cwd.join("worlds/lobby/db")).unwrap();
    fs::write(cwd.join("worlds/lobby/level.dat"), "level").unwrap();
    fs::write(cwd.join("worlds/lobby/db/CURRENT"), "db").unwrap();
    age_tree(&cwd.join("BP"));
    age_tree(&cwd.join("RP"));
    age_tree(&cwd.join("worlds"));
    let export = |args: &[&str]| -> serde_json::Value {
        let output = isolated(Command::new(binary_path()))
            .args([
                "export",
                "--profile",
                "share",
                "--json",
                "--channel",
                "test",
                "--state",
            ])
            .arg(cwd.join("state/authority.json"))
            .args(args)
            .current_dir(&cwd)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        serde_json::from_slice::<serde_json::Value>(&output.stdout).unwrap()["result"].clone()
    };
    let versions = |result: &serde_json::Value| -> Vec<String> {
        result["exports"]
            .as_array()
            .unwrap()
            .iter()
            .map(|export| export["packVersion"].to_string())
            .collect()
    };
    let built = |result: &serde_json::Value| result["stats"]["filesRebuilt"] != 0;

    let first = export(&[]);
    assert!(built(&first));
    assert_eq!(versions(&first), ["[1,0,1]"; 4]);
    // Nothing changed, the worlds included.
    let second = export(&[]);
    assert!(!built(&second), "{second}");
    assert_eq!(versions(&second), ["[1,0,1]"; 4]);
    assert_eq!(second["exports"][2]["world"], "lobby");
    assert_eq!(second["exports"][2]["packs"], first["exports"][2]["packs"]);

    // A lost archive is made again; its content is the same, so is the version.
    fs::remove_file(cwd.join(first["exports"][1]["outputs"][0].as_str().unwrap())).unwrap();
    let restored = export(&[]);
    assert!(built(&restored));
    assert_eq!(versions(&restored), ["[1,0,1]"; 4]);

    // A change to one export gives all of them the next version.
    fs::write(cwd.join("worlds/lobby/db/CURRENT"), "changed").unwrap();
    age_tree(&cwd.join("worlds"));
    let world = export(&[]);
    assert_eq!(versions(&world), ["[1,0,2]"; 4]);
    assert!(!built(&export(&[])));

    // One of them alone keeps its version while nothing changed, also made anew.
    let kept = export(&["--format", "mcpack"]);
    assert!(!built(&kept));
    assert_eq!(versions(&kept), ["[1,0,2]"]);
    let alone = export(&["--format", "mcpack", "--no-cache"]);
    assert!(built(&alone));
    assert_eq!(versions(&alone), ["[1,0,2]"]);
    // Changed, it is newer than the others, so the next full run brings all to
    // one version again.
    fs::write(cwd.join("RP/textures/readme.txt"), "changed").unwrap();
    age_tree(&cwd.join("RP"));
    let alone = export(&["--format", "mcpack"]);
    assert_eq!(versions(&alone), ["[1,0,3]"]);
    assert_eq!(versions(&export(&[])), ["[1,0,4]"; 4]);
    assert!(!built(&export(&[])));
    fs::remove_dir_all(cwd).unwrap();
}

#[test]
fn mcpack_exports_one_archive_per_selected_pack_at_one_version() {
    let cwd = unique_test_dir("export-mcpack");
    copy_tree(
        &PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/testdata/no_salp"),
        &cwd,
    );
    age_tree(&cwd.join("packs"));
    let state = cwd.join("state/export_authority_v1.json");
    let export = |args: &[&str]| {
        let output = isolated(Command::new(binary_path()))
            .args([
                "export",
                "--json",
                "--format",
                "mcpack",
                "--channel",
                "test",
                "--state",
            ])
            .arg(&state)
            .args(args)
            .current_dir(&cwd)
            .output()
            .unwrap();
        let result: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        (output.status.success(), result)
    };
    let entries = |path: &str| -> std::collections::BTreeMap<String, Vec<u8>> {
        salp_export::extract_zip_entries(&fs::read(cwd.join(path)).unwrap())
            .unwrap()
            .into_iter()
            .map(|(path, bytes)| (path.to_string(), bytes))
            .collect()
    };
    let header = |files: &std::collections::BTreeMap<String, Vec<u8>>| {
        serde_json::from_slice::<serde_json::Value>(&files["manifest.json"]).unwrap()["header"]
            .clone()
    };

    // Salp's own names carry the version.
    let named = |result: &serde_json::Value, pack: &str| {
        let version = &result["result"]["exports"][0]["exportIdentity"]["version"];
        format!(
            "target/no-salp-{pack}-v{}_{}_{}.mcpack",
            version[0], version[1], version[2]
        )
    };
    let (ok, all) = export(&[]);
    assert!(ok, "{all}");
    let (behavior_path, resource_path) = (named(&all, "bp"), named(&all, "rp"));
    assert_eq!(
        all["result"]["exports"][0]["outputs"],
        serde_json::json!([behavior_path, resource_path])
    );
    let behavior = entries(&behavior_path);
    let resource = entries(&resource_path);
    assert!(behavior.contains_key("functions/main.mcfunction"));
    assert!(!resource.contains_key("functions/main.mcfunction"));
    assert!(resource.contains_key("textures/readme.txt"));
    assert!(!behavior.contains_key("salp-export.json"));
    let version = all["result"]["exports"][0]["exportIdentity"]["version"].clone();
    assert_eq!(header(&behavior)["version"], version);
    assert_eq!(header(&resource)["version"], version);
    assert_ne!(
        header(&behavior)["uuid"],
        "11111111-1111-1111-1111-111111111111"
    );

    // Unchanged, both archives stay as they are.
    let (ok, again) = export(&[]);
    assert!(ok, "{again}");
    assert_eq!(again["result"]["stats"]["filesRebuilt"], 0);
    assert_eq!(
        again["result"]["exports"][0]["exportIdentity"]["version"],
        version
    );

    let (ok, single) = export(&["--packs", "resourcePack", "--output", "dist/rp.mcpack"]);
    assert!(ok, "{single}");
    assert_eq!(
        single["result"]["exports"][0]["outputs"],
        serde_json::json!(["dist/rp.mcpack"])
    );
    assert!(entries("dist/rp.mcpack").contains_key("textures/readme.txt"));

    let (ok, both) = export(&["--output", "dist/both.mcpack"]);
    assert!(!ok);
    assert!(both.to_string().contains("one .mcpack"), "{both}");

    // A behavior pack that needs the resource pack can't leave it behind.
    let manifest = cwd.join("packs/BP/manifest.json");
    let mut value: serde_json::Value =
        serde_json::from_slice(&fs::read(&manifest).unwrap()).unwrap();
    value["dependencies"] =
        serde_json::json!([{"uuid": "33333333-3333-3333-3333-333333333333", "version": [1, 0, 0]}]);
    fs::write(&manifest, serde_json::to_vec(&value).unwrap()).unwrap();
    let (ok, missing) = export(&["--packs", "behaviorPack"]);
    assert!(!ok);
    assert!(
        missing.to_string().contains("depends on `resourcePack`"),
        "{missing}"
    );
    let (ok, paired) = export(&[]);
    assert!(ok, "{paired}");
    let behavior = entries(&named(&paired, "bp"));
    let resource = entries(&named(&paired, "rp"));
    // The new version replaces the archives of the last one.
    assert_ne!(named(&paired, "bp"), behavior_path);
    assert!(!cwd.join(&behavior_path).exists());
    let dependency = serde_json::from_slice::<serde_json::Value>(&behavior["manifest.json"])
        .unwrap()["dependencies"][0]["uuid"]
        .clone();
    assert_eq!(dependency, header(&resource)["uuid"]);
    fs::remove_dir_all(cwd).unwrap();
}

#[test]
fn the_bds_target_publishes_into_the_server_instance_with_its_own_identity() {
    let cwd = unique_test_dir("bds-target");
    copy_tree(
        &PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/testdata/no_salp"),
        &cwd,
    );
    let data = cwd.join("data");
    let build = || {
        let output = isolated(Command::new(binary_path()))
            .args(["build", "--target", "server", "-q"])
            .env("SALP_DATA_HOME", &data)
            .current_dir(&cwd)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    };
    let manifest = |kind: &str| -> serde_json::Value {
        let instances = data.join("servers/instances");
        let instance = fs::read_dir(&instances)
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        let packs = instance.join(format!("development_{kind}_packs"));
        let pack = fs::read_dir(&packs)
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        serde_json::from_slice(&fs::read(pack.join("manifest.json")).unwrap()).unwrap()
    };
    build();
    let resource = manifest("resource");
    assert_ne!(
        resource["header"]["uuid"],
        "33333333-3333-3333-3333-333333333333"
    );
    let first = resource["header"]["version"].clone();
    fs::write(cwd.join("packs/RP/textures/readme.txt"), "changed").unwrap();
    build();
    assert_ne!(manifest("resource")["header"]["version"], first);
    assert!(!cwd.join("target/packs").exists());
    fs::remove_dir_all(cwd).unwrap();
}

#[test]
fn a_new_version_replaces_the_archives_named_for_the_last_one() {
    let cwd = unique_test_dir("export-replace");
    copy_tree(
        &PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/testdata/no_salp"),
        &cwd,
    );
    // `--no-cache` exports are never reused, and still replace their archives.
    let export = || {
        let output = isolated(Command::new(binary_path()))
            .args(["export", "--no-cache", "-q", "--channel", "test", "--state"])
            .arg(cwd.join("state/authority.json"))
            .current_dir(&cwd)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let mut names = fs::read_dir(cwd.join("target"))
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .filter(|name| name.ends_with(".mcaddon"))
            .collect::<Vec<_>>();
        names.sort();
        names
    };
    assert_eq!(export(), ["no-salp-v1_0_1.mcaddon"]);
    fs::write(
        cwd.join("packs/BP/functions/main.mcfunction"),
        "say changed\n",
    )
    .unwrap();
    assert_eq!(export(), ["no-salp-v1_0_2.mcaddon"]);

    // One that only looks changed is still the one Salp wrote.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let marked = cwd.join("target/no-salp-v1_0_2.mcaddon");
        fs::set_permissions(marked, fs::Permissions::from_mode(0o600)).unwrap();
    }
    fs::write(
        cwd.join("packs/BP/functions/main.mcfunction"),
        "say again\n",
    )
    .unwrap();
    assert_eq!(export(), ["no-salp-v1_0_3.mcaddon"]);

    // Somebody else's file stays, also with the size and the time of ours.
    let other = cwd.join("target/no-salp-v1_0_3.mcaddon");
    let written = fs::metadata(&other).unwrap();
    let bytes = vec![b'x'; written.len() as usize];
    fs::write(&other, &bytes).unwrap();
    let file = fs::File::options().write(true).open(&other).unwrap();
    file.set_modified(written.modified().unwrap()).unwrap();
    fs::write(
        cwd.join("packs/BP/functions/main.mcfunction"),
        "say once more\n",
    )
    .unwrap();
    assert_eq!(
        export(),
        ["no-salp-v1_0_3.mcaddon", "no-salp-v1_0_4.mcaddon"]
    );
    assert_eq!(fs::read(other).unwrap(), bytes);
    fs::remove_dir_all(cwd).unwrap();
}

#[test]
fn a_profile_listing_several_exports_makes_them_all() {
    let cwd = unique_test_dir("export-list");
    copy_tree(
        &PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/testdata/no_salp"),
        &cwd,
    );
    let mut config: serde_json::Value =
        serde_json::from_slice(&fs::read(cwd.join("config.json")).unwrap()).unwrap();
    config["salp"] = serde_json::json!({"profiles": {"share": {"extends": "release", "export": [
        {"format": "mcaddon"},
        {"format": "mcpack", "packs": ["resourcePack"], "label": "beta"}
    ]}}});
    fs::write(
        cwd.join("config.json"),
        serde_json::to_vec(&config).unwrap(),
    )
    .unwrap();
    let output = isolated(Command::new(binary_path()))
        .args(["export", "--profile", "share", "-q"])
        .current_dir(&cwd)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    // Names carry the export's label, its pack and its version.
    let mut target = fs::read_dir(cwd.join("target"))
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .filter(|name| name.starts_with("no-salp"))
        .collect::<Vec<_>>();
    target.sort();
    assert_eq!(
        target,
        ["no-salp-beta-rp-v1_0_0.mcpack", "no-salp-v1_0_0.mcaddon"]
    );
    let pack = salp_export::extract_zip_entries(
        &fs::read(cwd.join("target/no-salp-beta-rp-v1_0_0.mcpack")).unwrap(),
    )
    .unwrap();
    let manifest = pack
        .iter()
        .find(|(path, _)| path.as_str() == "manifest.json")
        .map(|(_, bytes)| serde_json::from_slice::<serde_json::Value>(bytes).unwrap())
        .unwrap();
    assert_eq!(manifest["header"]["name"], "no_salp RP [beta]");
    fs::remove_dir_all(cwd).unwrap();
}

#[test]
fn formatting_embedded_scripts_and_animation_strings() {
    let cwd = unique_test_dir("format-embedded");
    support::write(
        &cwd,
        "config.json",
        r#"{"name":"format","packs":{"behaviorPack":"BP","resourcePack":"assets"}}"#,
    );
    support::write(
        &cwd,
        "BP/scripts/main.ts",
        "player.runCommand('tag  @s  add test');",
    );
    support::write(
        &cwd,
        "BP/animations/demo.json",
        r#"{"animations":{"animation.demo":{"timeline":{"0":"v.demo=1+2;"}}}}"#,
    );
    let run = |args: &[&str]| {
        let output = isolated(Command::new(binary_path()))
            .args(args)
            .current_dir(&cwd)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    };
    support::write(
        &cwd,
        "assets/animations/a.json",
        r#"{"animations":{"animation.a":{"blend_weight":"q.life_time>0"}}}"#,
    );
    run(&["fmt", "BP", "assets"]);
    assert!(fs::read_to_string(cwd.join("assets/animations/a.json"))
        .unwrap()
        .contains("q.life_time > 0"));
    let animation = cwd.join("BP/animations/demo.json");
    assert!(fs::read_to_string(&animation)
        .unwrap()
        .contains("v.demo = 1 + 2;"));
    assert_eq!(
        fs::read_to_string(cwd.join("BP/scripts/main.ts")).unwrap(),
        "player.runCommand(\"tag @s add test\");\n"
    );
    run(&["fmt", "--check", "BP"]);
    fs::remove_dir_all(cwd).unwrap();
}

#[test]
fn formatting_scripts_checks_before_writing_and_reports_invalid_input() {
    let cwd = unique_test_dir("format-scripts");
    support::write(
        &cwd,
        "config.json",
        r#"{"name":"format","packs":{"behaviorPack":"BP"},"salp":{"format":{"indent":2}}}"#,
    );
    let js = "function tick(){return 1}";
    support::write(&cwd, "BP/a.js", js);
    support::write(&cwd, "BP/b.ts", "const n:number=1");
    let run = |args: &[&str]| {
        let output = isolated(Command::new(binary_path()))
            .args(["fmt", "BP", "--json"])
            .args(args)
            .current_dir(&cwd)
            .output()
            .unwrap();
        let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(output.status.success(), report["success"], "{report}");
        report
    };
    let report = run(&["--check"]);
    assert_eq!(report["success"], false);
    assert_eq!(
        report["result"]["changedFiles"],
        serde_json::json!(["BP/a.js", "BP/b.ts"])
    );
    assert_eq!(fs::read_to_string(cwd.join("BP/a.js")).unwrap(), js);
    support::write(&cwd, "BP/b.ts", "const n: = 1");
    let report = run(&[]);
    assert_eq!(report["success"], false);
    assert!(report["error"]["message"]
        .as_str()
        .unwrap()
        .contains("BP/b.ts"));
    assert_eq!(fs::read_to_string(cwd.join("BP/a.js")).unwrap(), js);
    support::write(&cwd, "BP/b.ts", "const n:number=1");
    assert_eq!(run(&[])["success"], true);
    assert_eq!(
        fs::read_to_string(cwd.join("BP/a.js")).unwrap(),
        "function tick() {\n  return 1;\n}\n"
    );
    assert_eq!(
        fs::read_to_string(cwd.join("BP/b.ts")).unwrap(),
        "const n: number = 1;\n"
    );
    assert_eq!(run(&["--check"])["success"], true);
    fs::remove_dir_all(cwd).unwrap();
}

#[test]
fn formatting_checks_without_writing_and_preserves_comments() {
    let cwd = unique_test_dir("format-check");
    fs::create_dir_all(cwd.join("BP")).unwrap();
    fs::create_dir_all(cwd.join("target/release")).unwrap();
    fs::create_dir_all(cwd.join("custom-output")).unwrap();
    fs::write(cwd.join("config.json"), r#"{"name":"format","packs":{"behaviorPack":"BP"},"salp":{"profiles":{"release":{"target":"custom-output"}}}}"#).unwrap();
    fs::create_dir_all(cwd.join("salp/.local/cache/build")).unwrap();
    let outputs = [
        "target/release/output.json",
        "custom-output/output.json",
        "salp/.local/cache/build/production_stamp.json",
    ];
    let source = "{\n// Keep this comment\n\"nested\":{\"value\":1}}";
    fs::write(cwd.join("BP/source.jsonc"), source).unwrap();
    fs::write(cwd.join("BP/main.mcfunction"), "  say hello   \r\n").unwrap();
    fs::write(cwd.join("BP/ghost.material"), source).unwrap();
    for output in outputs {
        fs::write(cwd.join(output), source).unwrap();
    }
    let command = |args: &[&str]| {
        isolated(Command::new(binary_path()))
            .args(args)
            .env("SALP_BEDROCK_DATA", cwd.join("missing.bin"))
            .current_dir(&cwd)
            .output()
            .unwrap()
    };
    let checked = command(&["fmt", "--check", "--json"]);
    assert!(!checked.status.success());
    let report: serde_json::Value = serde_json::from_slice(&checked.stdout).unwrap();
    assert_eq!(report["command"], "fmt");
    assert_eq!(report["success"], false);
    assert!(report["result"]["changedFiles"]
        .as_array()
        .unwrap()
        .iter()
        .any(|path| path == "BP/source.jsonc"));
    assert_eq!(
        fs::read_to_string(cwd.join("BP/source.jsonc")).unwrap(),
        source
    );
    let formatted = command(&["fmt", "--json"]);
    assert!(
        formatted.status.success(),
        "{}",
        String::from_utf8_lossy(&formatted.stderr)
    );
    assert!(fs::read_to_string(cwd.join("BP/source.jsonc"))
        .unwrap()
        .contains("// Keep this comment"));
    assert_eq!(
        fs::read_to_string(cwd.join("BP/ghost.material")).unwrap(),
        fs::read_to_string(cwd.join("BP/source.jsonc")).unwrap()
    );
    assert_eq!(
        fs::read_to_string(cwd.join("BP/main.mcfunction")).unwrap(),
        "  say hello\n"
    );
    for output in outputs {
        assert_eq!(fs::read_to_string(cwd.join(output)).unwrap(), source);
    }
    let checked = command(&["fmt", "--check", "--json"]);
    assert!(
        checked.status.success(),
        "{}",
        String::from_utf8_lossy(&checked.stderr)
    );
    let report: serde_json::Value = serde_json::from_slice(&checked.stdout).unwrap();
    assert_eq!(report["result"]["changedFiles"], serde_json::json!([]));

    // Tabs, until the project's config asks for spaces.
    let nested = || fs::read_to_string(cwd.join("BP/source.jsonc")).unwrap();
    assert!(nested().contains("\n\t\"nested\""), "{}", nested());
    let config = |indent: &str| {
        let source = format!(
            r#"{{"name":"format","packs":{{"behaviorPack":"BP"}},"salp":{{"format":{{"indent":{indent}}}}}}}"#
        );
        fs::write(cwd.join("config.json"), source).unwrap();
    };
    config("2");
    assert!(command(&["fmt"]).status.success());
    assert!(nested().contains("\n  \"nested\""), "{}", nested());
    config("99");
    let before = nested();
    let invalid = command(&["fmt"]);
    assert!(!invalid.status.success());
    assert!(String::from_utf8_lossy(&invalid.stderr).contains("salp.format.indent"));
    assert_eq!(nested(), before);
    fs::remove_dir_all(cwd).unwrap();
}

#[test]
fn formatting_rejects_malformed_unicode_before_writing_any_source() {
    let cwd = unique_test_dir("format-invalid-unicode");
    fs::create_dir_all(cwd.join("BP")).unwrap();
    let config = r#"{"name":"format","packs":{"behaviorPack":"BP"}}"#;
    let valid = r#"{"value":{"nested":1}}"#;
    let invalid = "{😀:1}";
    fs::write(cwd.join("config.json"), config).unwrap();
    fs::write(cwd.join("BP/a-valid.json"), valid).unwrap();
    fs::write(cwd.join("BP/z-invalid.jsonc"), invalid).unwrap();
    let run = || {
        isolated(Command::new(binary_path()))
            .args(["fmt", "--json"])
            .current_dir(&cwd)
            .output()
            .unwrap()
    };
    let output = run();
    assert!(!output.status.success());
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(report["command"], "fmt");
    assert_eq!(report["success"], false);
    assert!(report["error"]["message"]
        .as_str()
        .unwrap()
        .contains("z-invalid.jsonc"));
    assert_eq!(
        fs::read_to_string(cwd.join("BP/z-invalid.jsonc")).unwrap(),
        invalid
    );
    assert_eq!(
        fs::read_to_string(cwd.join("BP/a-valid.json")).unwrap(),
        valid
    );
    assert_eq!(fs::read_to_string(cwd.join("config.json")).unwrap(), config);

    // Legacy JSONC comments and trailing commas remain supported.
    let repaired = "// Keep me\n{\"value\":1,}";
    fs::write(cwd.join("BP/z-invalid.jsonc"), repaired).unwrap();
    let output = run();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let formatted = fs::read_to_string(cwd.join("BP/z-invalid.jsonc")).unwrap();
    assert!(formatted.contains("// Keep me"));
    let value = |source: &str| {
        salp_json::JsonDocument::parse_tolerant(source, None)
            .unwrap()
            .root_value()
            .unwrap()
    };
    assert_eq!(value(&formatted), value(repaired));
    fs::remove_dir_all(cwd).unwrap();
}

#[cfg(unix)]
#[test]
fn formatting_skips_discovered_links_and_canonical_output_destinations() {
    use std::os::unix::fs::symlink;
    let cwd = unique_test_dir("format-links");
    let outside = unique_test_dir("format-external-source");
    fs::create_dir_all(cwd.join("BP")).unwrap();
    fs::create_dir_all(cwd.join("generated")).unwrap();
    fs::create_dir_all(&outside).unwrap();
    fs::write(cwd.join("config.json"), r#"{"name":"format","packs":{"behaviorPack":"BP"},"salp":{"profiles":{"release":{"target":"custom-output"}}}}"#).unwrap();
    let source = r#"{"value":{"nested":1}}"#;
    fs::write(cwd.join("BP/source.json"), source).unwrap();
    fs::write(cwd.join("generated/output.json"), source).unwrap();
    fs::write(outside.join("external.json"), source).unwrap();
    symlink(cwd.join("generated"), cwd.join("custom-output")).unwrap();
    symlink(
        cwd.join("generated/output.json"),
        cwd.join("BP/output-alias.json"),
    )
    .unwrap();
    symlink(outside.join("external.json"), cwd.join("BP/external.json")).unwrap();
    symlink(&outside, cwd.join("BP/external-directory")).unwrap();
    let output = isolated(Command::new(binary_path()))
        .args(["fmt", "--json"])
        .current_dir(&cwd)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_ne!(
        fs::read_to_string(cwd.join("BP/source.json")).unwrap(),
        source
    );
    assert_eq!(
        fs::read_to_string(outside.join("external.json")).unwrap(),
        source
    );
    assert_eq!(
        fs::read_to_string(cwd.join("generated/output.json")).unwrap(),
        source
    );
    // The explicitly selected project root itself may be a directory link.
    symlink(&cwd, outside.join("project")).unwrap();
    let output = isolated(Command::new(binary_path()))
        .args(["fmt", "--check", "--json", "--config"])
        .arg(outside.join("project/config.json"))
        .current_dir(&cwd)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(report["result"]["filesChecked"], 2);
    fs::remove_dir_all(cwd).unwrap();
    fs::remove_dir_all(outside).unwrap();
}

#[cfg(unix)]
#[test]
fn formatting_skips_directory_link_cycles() {
    use std::os::unix::fs::symlink;
    use std::process::Stdio;
    use std::time::{Duration, Instant};
    let cwd = unique_test_dir("format-cycle");
    fs::create_dir_all(cwd.join("BP")).unwrap();
    fs::write(
        cwd.join("config.json"),
        r#"{"name":"format","packs":{"behaviorPack":"BP"}}"#,
    )
    .unwrap();
    fs::write(cwd.join("BP/source.json"), r#"{"value":1}"#).unwrap();
    symlink(&cwd, cwd.join("BP/back-to-root")).unwrap();
    let mut child = isolated(Command::new(binary_path()))
        .args(["fmt", "--json"])
        .current_dir(&cwd)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let started = Instant::now();
    while child.try_wait().unwrap().is_none() {
        if started.elapsed() > Duration::from_secs(5) {
            let _ = child.kill();
            let _ = child.wait();
            fs::remove_dir_all(cwd).unwrap();
            panic!("formatter followed a directory symlink cycle");
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(report["result"]["filesChecked"], 2);
    fs::remove_dir_all(cwd).unwrap();
}

fn world_project() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    for root in ["one", "two", "minecraftWorlds"] {
        let world = dir.path().join(root).join("lobby");
        fs::create_dir_all(&world).unwrap();
        fs::write(world.join("level.dat"), root).unwrap();
    }
    for (name, root) in [("config.json", "one"), ("custom.json", "two")] {
        fs::write(
            dir.path().join(name),
            format!(r#"{{"name":"test","packs":{{}},"worlds":["{root}/*"]}}"#),
        )
        .unwrap();
    }
    dir
}

#[test]
fn world_list_marks_only_project_and_copied_worlds_and_preserves_every_entry() {
    let dir = world_project();
    let cwd = dir.path();
    let write = |path, text| support::write(cwd, path, text);
    write(
        "custom.json",
        r#"{"name":"test","packs":{"behaviorPack":"BP","resourcePack":"RP"},"worlds":["two/*"]}"#,
    );
    write(
        "BP/manifest.json",
        r#"{"header":{"uuid":"aaaaaaaa-0000-0000-0000-000000000001"},"dependencies":[{"uuid":"cccccccc-0000-0000-0000-000000000001"}]}"#,
    );
    write(
        "RP/manifest.json",
        r#"{"header":{"uuid":"bbbbbbbb-0000-0000-0000-000000000001"}}"#,
    );
    write(
        "minecraftWorlds/b/world_behavior_packs.json",
        r#"[{"pack_id":"AAAAAAAA-0000-0000-0000-000000000001"}]"#,
    );
    write(
        "minecraftWorlds/c/world_resource_packs.json",
        r#"[{"pack_id":"bbbbbbbb-0000-0000-0000-000000000001"}]"#,
    );
    write(
        "minecraftWorlds/a/world_behavior_packs.json",
        r#"[{"pack_id":"cccccccc-0000-0000-0000-000000000001"}]"#,
    );
    write("minecraftWorlds/a/world_resource_packs.json", "{");
    let run = |args: &[&str]| {
        let output = isolated(Command::new(binary_path()))
            .current_dir(cwd)
            .env("SALP_DATA_HOME", cwd.join("state"))
            .env("SALP_COM_MOJANG_PATH", cwd.join("minecraftWorlds"))
            .arg("world")
            .args(args)
            .args(["--config", "custom.json", "--json"])
            .output()
            .unwrap();
        assert!(output.status.success(), "{output:?}");
        serde_json::from_slice::<serde_json::Value>(&output.stdout).unwrap()
    };
    let list = || {
        run(&["list"])["result"]["worlds"]["minecraftWorlds"]
            .as_array()
            .unwrap()
            .iter()
            .map(|world| {
                (
                    world["name"].as_str().unwrap().to_string(),
                    world["belongsToProject"].as_bool().unwrap(),
                )
            })
            .collect::<Vec<_>>()
    };
    run(&["pull", "--world", "lobby", "--dry-run"]);
    assert_eq!(
        list(),
        [
            ("b".into(), true),
            ("c".into(), true),
            ("a".into(), false),
            ("lobby".into(), false)
        ]
    );
    run(&["pull", "--world", "lobby", "--force"]);
    write("minecraftWorlds/lobby/levelname.txt", "Renamed");
    assert_eq!(list()[2], ("lobby".into(), true));
}

#[test]
fn world_sync_uses_the_selected_configuration() {
    let dir = world_project();
    let cwd = dir.path().canonicalize().unwrap();
    for (direction, field, option) in [
        ("pull", "destination", "--force"),
        ("push", "source", "--dry-run"),
    ] {
        let output = isolated(Command::new(binary_path()))
            .current_dir(&cwd)
            .env("SALP_COM_MOJANG_PATH", cwd.join("minecraftWorlds"))
            .args([
                "world",
                direction,
                "--world",
                "lobby",
                "--config",
                "custom.json",
                option,
                "--json",
            ])
            .output()
            .unwrap();
        assert!(output.status.success(), "{output:?}");
        if direction == "pull" {
            assert_eq!(fs::read(cwd.join("one/lobby/level.dat")).unwrap(), b"one");
            assert_eq!(
                fs::read(cwd.join("two/lobby/level.dat")).unwrap(),
                b"minecraftWorlds"
            );
        }
        let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        let world = Path::new(report["result"]["plan"][field].as_str().unwrap());
        assert_eq!(
            world.canonicalize().unwrap(),
            cwd.join("two/lobby").canonicalize().unwrap(),
            "{direction}"
        );
    }
}

// The macOS script utility gives the real CLI an interactive terminal.
#[cfg(target_os = "macos")]
#[test]
fn world_pull_cannot_transfer_consent_to_a_different_destination() {
    use std::io::Write;
    use std::process::Stdio;
    use std::time::{Duration, Instant};

    let dir = world_project();
    let cwd = dir.path();
    let log = cwd.join("terminal.log");
    let mut child = isolated(Command::new("/usr/bin/script"))
        .current_dir(cwd)
        .env("SALP_COM_MOJANG_PATH", cwd.join("minecraftWorlds"))
        .args(["-q", "/dev/null"])
        .arg(binary_path())
        .args(["world", "pull", "--world", "lobby"])
        .stdin(Stdio::piped())
        .stdout(fs::File::create(&log).unwrap())
        .spawn()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut answered = false;
    while child.try_wait().unwrap().is_none() {
        let output = fs::read_to_string(&log).unwrap();
        if Instant::now() > deadline {
            let _ = child.kill();
            let _ = child.wait();
            panic!("world pull timed out: {output}");
        }
        if !answered && output.contains("one/lobby") {
            fs::copy(cwd.join("custom.json"), cwd.join("config.json")).unwrap();
            child.stdin.as_mut().unwrap().write_all(b"y\nn\n").unwrap();
            answered = true;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(answered, "{}", fs::read_to_string(log).unwrap());
    assert!(child.wait().unwrap().success());
    assert_eq!(
        fs::read(cwd.join("one/lobby/level.dat")).unwrap(),
        b"minecraftWorlds"
    );
    assert_eq!(fs::read(cwd.join("two/lobby/level.dat")).unwrap(), b"two");
}

fn draft_command(cwd: &std::path::Path, args: &[&str]) -> std::process::Output {
    isolated(Command::new(binary_path()))
        .current_dir(cwd)
        .args(["draft", "--json"])
        .args(args)
        .output()
        .unwrap()
}

fn draft_result(cwd: &std::path::Path, args: &[&str]) -> serde_json::Value {
    let output = draft_command(cwd, args);
    assert!(output.status.success(), "{output:?}");
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    report["result"].clone()
}

fn draft_project() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path();
    fs::create_dir(cwd.join("BP")).unwrap();
    fs::write(
        cwd.join("config.json"),
        r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#,
    )
    .unwrap();
    draft_result(cwd, &["new", "moth"]);
    dir
}

fn write_draft_file(cwd: &std::path::Path, contents: &str) {
    let folder = draft_result(cwd, &["path", "moth"]);
    let entities = PathBuf::from(folder["path"].as_str().unwrap()).join("BP/entities");
    fs::create_dir_all(&entities).unwrap();
    fs::write(entities.join("new.json"), contents).unwrap();
}

#[test]
fn draft_check_reports_failure_in_json_when_it_finds_errors() {
    let dir = draft_project();
    write_draft_file(dir.path(), "{");
    let output = draft_command(dir.path(), &["show", "moth", "--check"]);
    assert!(!output.status.success());
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(
        report["result"]["check"]["introduced"][0]["severity"],
        "error"
    );
    assert_eq!(report["success"], false);
}

#[test]
fn rejecting_a_file_in_the_draft_folder_survives_the_next_sync() {
    let dir = draft_project();
    write_draft_file(dir.path(), "{}");
    draft_result(dir.path(), &["reject", "moth", "BP/entities/new.json"]);
    let shown = draft_result(dir.path(), &["show", "moth"]);
    assert_eq!(shown["changes"], serde_json::json!([]));
}

#[tokio::test]
async fn rejecting_a_parent_draft_reports_that_it_remains_for_its_child() {
    let dir = draft_project();
    let fs = std::sync::Arc::new(salp_fs::NativeFs::new(dir.path()));
    salp_workspace::DraftFs::new(fs, "child")
        .create("Child", Some("moth"))
        .await
        .unwrap();
    let result = draft_result(dir.path(), &["reject", "moth"]);
    let drafts = draft_result(dir.path(), &["list"]);
    assert!(drafts
        .as_array()
        .unwrap()
        .iter()
        .any(|draft| draft["id"] == "moth"));
    assert_eq!(result["removed"], false);
}

#[test]
fn world_list_uses_and_validates_the_selected_configuration_in_both_formats() {
    let cwd = unique_test_dir("world-list-config");
    fs::create_dir_all(cwd.join("custom-worlds/selected-world")).unwrap();
    fs::create_dir_all(cwd.join("default-worlds/default-world")).unwrap();
    fs::write(cwd.join("config.json"), "{").unwrap();
    fs::write(
        cwd.join("custom.json"),
        r#"{"name":"selected","packs":{},"worlds":["./custom-worlds/*"]}"#,
    )
    .unwrap();
    let output = isolated(Command::new(binary_path()))
        .args(["world", "list", "--config", "custom.json", "--json"])
        .current_dir(&cwd)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(
        report["result"]["worlds"]["projectWorlds"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        report["result"]["worlds"]["projectWorlds"][0]["name"],
        "selected-world"
    );
    fs::write(
        cwd.join("config.json"),
        r#"{"name":"default","packs":{},"worlds":["./default-worlds/*"]}"#,
    )
    .unwrap();
    fs::write(cwd.join("custom.json"), "{").unwrap();
    for json in [false, true] {
        let mut command = isolated(Command::new(binary_path()));
        command
            .args(["world", "list", "--config", "custom.json"])
            .current_dir(&cwd);
        if json {
            command.arg("--json");
        }
        let output = command.output().unwrap();
        assert!(!output.status.success());
        if json {
            let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
            assert_eq!(report["success"], false);
            assert!(report["error"]["message"].is_string());
        }
    }
    fs::remove_dir_all(cwd).unwrap();
}

#[test]
fn automation_commands_emit_one_json_envelope_and_keep_exit_status() {
    let cwd = unique_test_dir("automation-reports");
    copy_tree(
        &PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/testdata/no_salp"),
        &cwd,
    );
    for (args, command) in [
        (vec!["build", "--json", "--quiet", "--timings"], "build"),
        (vec!["dev", "--once", "--json"], "dev"),
        (vec!["export", "--json"], "export"),
        (vec!["world", "list", "--json"], "world"),
    ] {
        let output = isolated(Command::new(binary_path()))
            .args(args)
            .current_dir(&cwd)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{command}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(report["version"], 1);
        assert_eq!(report["command"], command);
        assert_eq!(report["success"], true);
        assert!(report["result"].is_object());
        if command == "build" {
            assert!(report["result"]["stats"]["profile"]["cacheMs"].is_u64());
        }
    }
    fs::write(cwd.join("config.json"), "{").unwrap();
    let output = isolated(Command::new(binary_path()))
        .args(["build", "--json"])
        .current_dir(&cwd)
        .output()
        .unwrap();
    assert!(!output.status.success());
    let report: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(report["command"], "build");
    assert_eq!(report["success"], false);
    assert!(report["error"]["message"].is_string());
    fs::remove_dir_all(cwd).unwrap();
}

#[test]
fn build_errors_render_source_context_and_strict_warning_details() {
    let cwd = unique_test_dir("build-diagnostics");
    fs::create_dir_all(cwd.join("BP")).unwrap();
    let config = serde_json::json!({"name":"diagnostics","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}});
    fs::write(
        cwd.join("config.json"),
        serde_json::to_string(&config).unwrap(),
    )
    .unwrap();
    fs::write(cwd.join("BP/broken.json"), "{\n  \"value\": 1,\n}\n").unwrap();
    for args in [vec!["build"], vec!["dev", "--once"], vec!["export"]] {
        let output = isolated(Command::new(binary_path()))
            .args(args)
            .current_dir(&cwd)
            .output()
            .unwrap();
        assert!(!output.status.success());
        let stderr = String::from_utf8_lossy(&output.stderr).replace('\\', "/");
        for expected in ["BP/broken.json", "value", "help:", "trailing commas"] {
            assert!(stderr.contains(expected), "missing {expected}: {stderr}");
        }
    }
    fs::write(cwd.join("BP/broken.json"), "{\r\n  \"é\": ").unwrap();
    let output = isolated(Command::new(binary_path()))
        .arg("build")
        .current_dir(&cwd)
        .output()
        .unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr).replace('\\', "/");
    for expected in [
        "salp.json.syntax.incomplete",
        "BP/broken.json",
        "document ended here",
        "Finish the current",
    ] {
        assert!(stderr.contains(expected), "missing {expected}: {stderr}");
    }
    fs::write(cwd.join("BP/broken.json"), r#"{"value":1}"#).unwrap();
    let mut config = config;
    config["salp"]["build"]["loaders"]
        .as_array_mut()
        .unwrap()
        .push(serde_json::json!({"name":"json","include":["**/*.json"]}));
    fs::write(
        cwd.join("config.json"),
        serde_json::to_string(&config).unwrap(),
    )
    .unwrap();
    let output = isolated(Command::new(binary_path()))
        .args(["build", "--strict"])
        .current_dir(&cwd)
        .output()
        .unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr).replace('\\', "/");
    for expected in [
        "strict mode",
        "Multiple loaders",
        "BP/broken.json",
        "--strict",
    ] {
        assert!(stderr.contains(expected), "missing {expected}: {stderr}");
    }
    fs::write(cwd.join("config.json"), r#"{"name": }"#).unwrap();
    let output = isolated(Command::new(binary_path()))
        .arg("build")
        .current_dir(&cwd)
        .output()
        .unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr).replace('\\', "/");
    for expected in [
        "config.json",
        "config context",
        "salp.app/docs/configuration/config-json",
    ] {
        assert!(stderr.contains(expected), "missing {expected}: {stderr}");
    }
    fs::remove_dir_all(cwd).unwrap();
}

#[test]
fn create_shares_defaults_in_place_and_generated_projects_pass_lint_and_strict_build() {
    let cwd = unique_test_dir("scaffold-defaults");
    fs::create_dir_all(&cwd).unwrap();
    let expected = salp_project::ScaffoldOptions::new("defaults").target_version;
    assert!(salp_project::scaffold_catalog()
        .unwrap()
        .target_versions
        .contains(&expected));
    for (name, args) in [
        ("created", vec!["create", "created", "--non-interactive"]),
        ("existing", vec!["create", ".", "--non-interactive"]),
    ] {
        let project = cwd.join(name);
        let current = if name == "existing" {
            fs::create_dir_all(&project).unwrap();
            &project
        } else {
            &cwd
        };
        let created = isolated(Command::new(binary_path()))
            .args(args)
            .current_dir(current)
            .output()
            .unwrap();
        assert!(
            created.status.success(),
            "{}",
            String::from_utf8_lossy(&created.stderr)
        );
        let config = salp_project_config::parse_project_config(
            &fs::read_to_string(project.join("config.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(config.target_version.as_deref(), Some(expected.as_str()));
        for args in [vec!["check"], vec!["build", "--strict"]] {
            let output = isolated(Command::new(binary_path()))
                .args(args)
                .current_dir(&project)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{name}: {}",
                String::from_utf8_lossy(&output.stderr)
            );
        }
    }
    for (args, expected) in [
        (
            vec!["create", ".", "--non-interactive"],
            "already has a config.json",
        ),
        (vec!["create", ".", "--force"], "can't be used with `.`"),
    ] {
        let refused = isolated(Command::new(binary_path()))
            .args(args)
            .current_dir(cwd.join("existing"))
            .output()
            .unwrap();
        assert!(!refused.status.success());
        let stderr = String::from_utf8_lossy(&refused.stderr);
        assert!(stderr.contains(expected), "{stderr}");
    }
    let created = isolated(Command::new(binary_path()))
        .args([
            "create",
            "override",
            "--non-interactive",
            "--target-version",
            "1.21.90",
        ])
        .current_dir(&cwd)
        .output()
        .unwrap();
    assert!(
        created.status.success(),
        "{}",
        String::from_utf8_lossy(&created.stderr)
    );
    let config = salp_project_config::parse_project_config(
        &fs::read_to_string(cwd.join("override/config.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(config.target_version.as_deref(), Some("1.21.90"));
    fs::remove_dir_all(cwd).unwrap();
}

#[test]
fn new_project_opens_without_initial_language_server_diagnostics() {
    use camino::Utf8Path;
    use salp_fs::ProjectFs;
    use salp_project::{scaffold_project, ScaffoldOptions};
    use serde_json::json;

    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let (snapshot, sources) = runtime.block_on(async {
        let fs = salp_fs::MemFs::new();
        scaffold_project(&fs, &ScaffoldOptions::new("New project diagnostics"))
            .await
            .unwrap();
        let mut sources = Vec::new();
        for path in ["config.json", "BP/manifest.json"] {
            let source = String::from_utf8(fs.read(Utf8Path::new(path)).await.unwrap()).unwrap();
            sources.push((path, source));
        }
        let snapshot = salp_analysis::capture(
            &salp_workspace::WorkspaceSources::default(),
            &fs,
            "file:///new-project-diagnostics",
            salp_analysis::CapturePolicy::packs(Utf8Path::new("config.json"), true),
            &|_, _| {},
        )
        .await
        .unwrap();
        (snapshot, sources)
    });
    let mut server = salp_lsp::Dispatcher::with_workspace(snapshot.clone()).unwrap();
    for (path, source) in sources {
        let uri = salp_lsp::join_workspace_uri(&snapshot.root_uri, path);
        let replies = server.handle(json!({
            "jsonrpc": "2.0", "method": "textDocument/didOpen",
            "params": { "textDocument": { "uri": uri, "languageId": "jsonc", "version": 1, "text": source } }
        }));
        let diagnostics = replies
            .iter()
            .find(|reply| {
                reply["method"] == "textDocument/publishDiagnostics"
                    && reply["params"]["uri"] == uri
            })
            .expect("initial document diagnostics")["params"]["diagnostics"]
            .as_array()
            .unwrap();
        assert!(
            diagnostics.is_empty(),
            "{path} diagnostics: {diagnostics:?}"
        );
    }
}

#[test]
fn mcp_edits_a_draft_and_reports_only_what_the_edits_add() {
    use std::io::Write;
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path();
    std::fs::create_dir_all(root.join("BP")).unwrap();
    std::fs::write(
        root.join("config.json"),
        r#"{"name":"mcp","namespace":"t","targetVersion":"1.21.44","packs":{"behaviorPack":"BP"}}"#,
    )
    .unwrap();
    std::fs::write(root.join("BP/old.json"), "{ broken").unwrap();
    let mut child = isolated(Command::new(env!("CARGO_BIN_EXE_salp")))
        .args(["mcp", "--draft", "moth"])
        .current_dir(root)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let call = |id: u32, name: &str, arguments: serde_json::Value| {
        serde_json::json!({
            "jsonrpc": "2.0", "id": id, "method": "tools/call",
            "params": { "name": name, "arguments": arguments },
        })
    };
    let search = |id| {
        let query = serde_json::json!({ "pattern": "broken", "caseSensitive": true });
        call(id, "search_files", query)
    };
    let mut stdin = child.stdin.take().unwrap();
    for message in [
        serde_json::json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} }),
        serde_json::json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
        // Reading needs no draft.
        call(
            5,
            "read_files",
            serde_json::json!({ "paths": ["BP/old.json"] }),
        ),
        call(
            2,
            "edit_files",
            serde_json::json!({ "edits": [{ "path": "BP/new.json", "text": "{ also broken" }] }),
        ),
        call(
            3,
            "read_files",
            serde_json::json!({ "paths": ["BP/new.json", "BP/none.json"] }),
        ),
        call(4, "nothing", serde_json::json!({})),
        // Searches keep files in memory, and still see every edit.
        search(6),
        call(
            7,
            "edit_files",
            serde_json::json!({ "edits": [{ "path": "BP/new.json", "text": "{ also Broken" }] }),
        ),
        search(8),
    ] {
        writeln!(stdin, "{message}").unwrap();
    }
    drop(stdin);
    let output = child.wait_with_output().unwrap();
    let answers = String::from_utf8(output.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str::<serde_json::Value>(line).unwrap())
        .collect::<Vec<_>>();
    let text = |index: usize| {
        answers[index]["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    assert_eq!(answers.len(), 8, "a notification has no answer");
    assert!(answers[0]["result"]["capabilities"]["tools"].is_object());
    assert!(text(1).contains("{ broken"), "{}", text(1));
    assert!(text(2).contains("error BP/new.json"), "{}", text(2));
    assert!(!text(2).contains("BP/old.json"), "{}", text(2));
    assert!(text(3).contains("{ also broken") && text(3).contains("not read"));
    assert_eq!(answers[4]["result"]["isError"], true);
    let old = "BP/old.json:1: { broken\n";
    assert_eq!(text(5), format!("BP/new.json:1: {{ also broken\n{old}"));
    assert_eq!(text(7), old);
    assert!(!root.join("BP/new.json").exists());
}

/// The version `salp version` writes is the one `salp export` releases.
#[test]
fn exports_release_the_version_of_the_manifests() {
    let project = std::env::temp_dir().join(format!("salp-version-{}", std::process::id()));
    let _ = fs::remove_dir_all(&project);
    let manifest = |uuid: &str, module: &str, kind: &str, version: &str| {
        format!(
            "{{\n  // Mine\n  \"format_version\": 2,\n  \"header\": {{ \"name\": \"P\", \"description\": \"P\", \"uuid\": \"{uuid}\", \"version\": {version}, \"min_engine_version\": [1, 21, 0] }},\n  \"modules\": [{{ \"type\": \"{kind}\", \"uuid\": \"{module}\", \"version\": {version} }}]\n}}\n"
        )
    };
    let behavior = "11111111-1111-4111-8111-111111111111";
    for (folder, source) in [
        (
            "BP",
            manifest(
                behavior,
                "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
                "data",
                "[1, 0, 0]",
            ),
        ),
        (
            "RP",
            manifest(
                "22222222-2222-4222-8222-222222222222",
                "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
                "resources",
                "[1, 1, 4]",
            ),
        ),
    ] {
        fs::create_dir_all(project.join(folder)).unwrap();
        fs::write(project.join(folder).join("manifest.json"), source).unwrap();
    }
    fs::write(
        project.join("config.json"),
        r#"{"name":"demo","packs":{"behaviorPack":"BP","resourcePack":"./RP"}}"#,
    )
    .unwrap();
    let state = project.join("state.json");
    let run = |args: &[&str]| {
        let output = isolated(Command::new(binary_path()))
            .args(args)
            .current_dir(&project)
            .output()
            .unwrap();
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(output.status.success(), "{stderr}");
        serde_json::from_slice::<serde_json::Value>(&output.stdout).unwrap()["result"].clone()
    };
    let read = |folder: &str| fs::read_to_string(project.join(folder).join("manifest.json"));

    let before = read("BP").unwrap();
    let shown = run(&["version", "--json"]);
    assert_eq!(shown["version"], "1.1.4");
    assert_eq!(shown["packs"][0]["version"], "1.0.0");
    assert_eq!(read("BP").unwrap(), before);

    let changed = run(&["version", "minor", "--json"]);
    assert_eq!(changed["previous"], "1.1.4");
    assert_eq!(changed["version"], "1.2.0");
    // Every pack gets the one version, and nothing else changes.
    assert_eq!(
        read("BP").unwrap(),
        before.replace("[1, 0, 0]", "[1, 2, 0]")
    );
    assert!(read("RP").unwrap().contains("[1, 2, 0]"));

    let exported = run(&["export", "--json"]);
    assert_eq!(
        exported["exports"][0]["outputs"],
        serde_json::json!(["target/demo-v1_2_0.mcaddon"])
    );
    assert!(exported["exports"][0]["exportIdentity"].is_null());
    assert_eq!(exported["exports"][0]["versionReused"], false);
    // Changed packs at a version already exported get a hint to raise it.
    fs::create_dir_all(project.join("BP/functions")).unwrap();
    fs::write(project.join("BP/functions/a.mcfunction"), "say hi\n").unwrap();
    let changed = run(&["export", "--json"]);
    assert_eq!(changed["exports"][0]["versionReused"], true);
    run(&["version", "patch", "--json"]);
    let raised = run(&["export", "--json"]);
    assert_eq!(raised["exports"][0]["versionReused"], false);

    // Options for channel versions never switch a release to other UUIDs.
    for option in [
        &["--state", state.to_str().unwrap()][..],
        &["--build-number", "5", "--build-scope", "x"],
        &["--min-version", "3.0.0"],
    ] {
        let output = isolated(Command::new(binary_path()))
            .args(["export", "--json"])
            .args(option)
            .current_dir(&project)
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            !output.status.success() && stdout.contains("has no effect"),
            "{stdout}"
        );
    }
    let tested = run(&[
        "export",
        "--json",
        "--channel",
        "beta",
        "--state",
        state.to_str().unwrap(),
    ]);
    assert_eq!(
        tested["exports"][0]["packVersion"],
        serde_json::json!([1, 2, 2])
    );
    fs::remove_dir_all(project).unwrap();
}

/// As in `salp … | head`, once `head` has all it wants.
#[test]
fn commands_nobody_reads_end_with_an_ordinary_error() {
    let cwd = unique_test_dir("closed-output");
    copy_tree(
        &PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/testdata/builtins"),
        &cwd,
    );
    for args in [
        &["completions", "zsh"][..],
        &["check", "--no-cache", "--json"],
        &["check", "--no-cache"],
        // It would run until someone stops it.
        &["check", "--no-cache", "--watch"],
        &["build", "--target", "target"],
    ] {
        let output = isolated(Command::new(binary_path()))
            .args(args)
            .current_dir(&cwd)
            .stdout(closed())
            .output()
            .unwrap();
        let errors = String::from_utf8_lossy(&output.stderr);
        assert_eq!(output.status.code(), Some(1), "{args:?}: {errors}");
        assert!(!errors.contains("panicked"), "{args:?}: {errors}");
        assert!(errors.contains("standard output"), "{args:?}: {errors}");

        // With `2>&1`, nobody hears of the error either.
        let status = isolated(Command::new(binary_path()))
            .args(args)
            .current_dir(&cwd)
            .stdout(closed())
            .stderr(closed())
            .status()
            .unwrap();
        assert_eq!(status.code(), Some(1), "{args:?}");
    }
    fs::remove_dir_all(cwd).unwrap();
}

/// What `salp ci` writes is for the steps after it, which read the files.
#[test]
fn ci_without_a_reader_finishes_its_exports_and_the_report() {
    let cwd = unique_test_dir("closed-ci");
    fs::create_dir_all(&cwd).unwrap();
    let run = |directory: &std::path::Path, args: &[&str]| {
        let mut command = isolated(Command::new(binary_path()));
        command
            .args(args)
            .current_dir(directory)
            .env_remove("GITHUB_ACTIONS");
        command
    };
    let create = ["create", "addon", "--non-interactive", "--type", "addon"];
    assert!(run(&cwd, &create).output().unwrap().status.success());
    let project = cwd.join("addon");
    // The build warns about scripts that the manifest doesn't name.
    fs::create_dir_all(project.join("BP/scripts")).unwrap();
    fs::write(project.join("BP/scripts/main.js"), "").unwrap();
    let finished = |args: &[&str]| {
        let folder = project.join("target/ci");
        let report = fs::read(folder.join("salp-ci.json")).unwrap();
        let report: serde_json::Value = serde_json::from_slice(&report).unwrap();
        assert!(report["error"].is_null(), "{args:?}: {report}");
        let exports = report["exports"].as_array().expect("a finished report");
        assert!(!exports.is_empty(), "{args:?}");
        for export in exports {
            assert!(folder.join(export["file"].as_str().unwrap()).is_file());
        }
        assert!(folder.join("summary.md").is_file());
        fs::remove_dir_all(project.join("target")).unwrap();
    };
    for args in [&["ci"][..], &["ci", "--no-check"], &["ci", "--json"]] {
        let output = run(&project, args).stdout(closed()).output().unwrap();
        let errors = String::from_utf8_lossy(&output.stderr);
        assert_eq!(output.status.code(), Some(1), "{args:?}: {errors}");
        assert!(errors.contains("standard output"), "{args:?}: {errors}");
        assert!(errors.contains("warning: "), "{args:?}: {errors}");
        finished(args);

        // With `2>&1`, nobody hears of the warnings either.
        let status = run(&project, args)
            .stdout(closed())
            .stderr(closed())
            .status()
            .unwrap();
        assert_eq!(status.code(), Some(1), "{args:?}");
        finished(args);
    }
    // Its own failure says more than the missing reader.
    fs::write(project.join("BP/broken.json"), "{ \"a\": ").unwrap();
    let output = run(&project, &["ci"]).stdout(closed()).output().unwrap();
    let errors = String::from_utf8_lossy(&output.stderr);
    assert!(errors.contains("check found 1 error(s)"), "{errors}");
    fs::remove_dir_all(cwd).unwrap();
}

#[test]
fn check_validates_ui_texture_metadata_in_custom_resource_packs() {
    let root = tempfile::tempdir().unwrap();
    support::write(
        root.path(),
        "config.json",
        r#"{"name":"test","packs":{"resourcePack":"art"}}"#,
    );
    let path = "art/textures/ui/panel.json";
    let check = |source| {
        support::write(root.path(), path, source);
        isolated(Command::new(binary_path()))
            .args(["check", "--category", "language", "--format", "json"])
            .current_dir(root.path())
            .output()
            .unwrap()
    };
    let valid = check(r#"{"nineslice_size":[1,2,3,4],"base_size":[16,20]}"#);
    assert!(valid.status.success(), "{valid:?}");
    let invalid = check(r#"{"nineslice_size":[1,2],"base_size":[16,20]}"#);
    assert!(!invalid.status.success(), "{invalid:?}");
    assert!(
        String::from_utf8_lossy(&invalid.stdout).contains(path),
        "{invalid:?}"
    );
}
