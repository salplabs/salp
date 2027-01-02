use std::fs;
use std::path::Path;

use salp_fs::NativeFs;
use salp_lint::{run, LintEnvironment};
use salp_protocol::{
    LintCategory, LintDiagnostic, LintFixMode, LintOverlay, LintReport, LintRunRequest,
    LintSeverity,
};

fn write(root: &Path, path: &str, text: &str) {
    let path = root.join(path);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

fn project(config_extra: &str) -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(
        root,
        "config.json",
        &format!(
            r#"{{
  "name": "lint",
  "namespace": "demo",
  "targetVersion": "1.21.90",
  "packs": {{ "behaviorPack": "BP", "resourcePack": "RP" }}{config_extra}
}}"#
        ),
    );
    write(root, ".gitignore", "target/\n");
    write(
        root,
        "BP/manifest.json",
        r#"{"format_version": 2, "header": {"name": "BP", "description": "", "uuid": "8f6e2b0c-3a51-4d2f-9a64-2b1f6c7d8e90", "version": [1, 0, 0], "min_engine_version": [1, 21, 90]}, "modules": [{"type": "data", "uuid": "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f", "version": [1, 0, 0]}]}"#,
    );
    write(
        root,
        "RP/manifest.json",
        r#"{"format_version": 2, "header": {"name": "RP", "description": "", "uuid": "2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d", "version": [1, 0, 0], "min_engine_version": [1, 21, 90]}, "modules": [{"type": "resources", "uuid": "3b4c5d6e-7f8a-4b9c-8d0e-1f2a3b4c5d6e", "version": [1, 0, 0]}]}"#,
    );
    dir
}

async fn lint(root: &Path, request: LintRunRequest) -> LintReport {
    let fs = NativeFs::new(root);
    let environment = LintEnvironment {
        root_uri: salp_analysis::file_uri(root),
    };
    run(&fs, &request, &environment, None, None).await.unwrap()
}

fn request(root: &Path) -> LintRunRequest {
    LintRunRequest::new(root.to_string_lossy())
}

fn rules(report: &LintReport) -> Vec<&str> {
    report
        .diagnostics
        .iter()
        .map(|diagnostic| diagnostic.rule.as_str())
        .collect()
}

fn find<'a>(report: &'a LintReport, rule: &str) -> &'a LintDiagnostic {
    report
        .diagnostics
        .iter()
        .find(|diagnostic| diagnostic.rule == rule)
        .unwrap_or_else(|| panic!("no `{rule}` in {:#?}", report.diagnostics))
}

#[tokio::test]
async fn clean_project_has_no_findings() {
    let dir = project("");
    let report = lint(dir.path(), request(dir.path())).await;
    assert!(report.diagnostics.is_empty(), "{:#?}", report.diagnostics);
    assert_eq!(report.files_checked, 3);
}

#[tokio::test]
async fn per_block_state_domains_refresh_cold_and_warm_lint_results() {
    let dir = project("");
    let root = dir.path();
    write(
        root,
        "config.json",
        r#"{"name":"states","targetVersion":"1.26.50","packs":{"behaviorPack":"BP","resourcePack":"RP"}}"#,
    );
    let path = "BP/functions/domains.mcfunction";
    write(
        root,
        path,
        "setblock ~ ~ ~ minecraft:oak_log[\"open_bit\"=true]\n",
    );
    let has_state_finding = |report: &LintReport| {
        report.diagnostics.iter().any(|finding| {
            finding.path.as_deref() == Some(path) && finding.message.contains("Unknown block state")
        })
    };
    let cold = lint(root, request(root)).await;
    assert!(has_state_finding(&cold), "{:?}", cold.diagnostics);
    let warm = lint(root, request(root)).await;
    assert!(has_state_finding(&warm));
    assert_eq!(cold.diagnostics, warm.diagnostics);
    assert!(warm.profile.cache_hits > 0);
    write(
        root,
        path,
        "setblock ~ ~ ~ oak_log [\"pillar_axis\"=\"x\"]\n",
    );
    for _ in 0..2 {
        assert!(!has_state_finding(&lint(root, request(root)).await));
    }
    // Changing the release alone can make a state valid.
    write(
        root,
        path,
        r#"setblock ~ ~ ~ chorus_plant["minecraft:connection_up"=true]"#,
    );
    assert!(has_state_finding(&lint(root, request(root)).await));
    let config = fs::read_to_string(root.join("config.json")).unwrap();
    write(root, "config.json", &config.replace("1.26.50", "1.26.60"));
    assert!(!has_state_finding(&lint(root, request(root)).await));

    write(root, path, r#"setblock ~ ~ ~ oak_log["open_bit"=true]"#);
    assert!(has_state_finding(&lint(root, request(root)).await));
    write(root, "config.json", &config.replace("1.26.50", "1.21.90"));
    assert!(!has_state_finding(&lint(root, request(root)).await));
}

#[tokio::test]
async fn language_rules_match_the_editor() {
    let dir = project("");
    write(dir.path(), "BP/entities/broken.json", "{\"broken\":");
    write(dir.path(), "BP/functions/bad.mcfunction", "notacommand\n");
    let report = lint(dir.path(), request(dir.path())).await;
    let syntax = find(&report, "std/json/syntax");
    assert_eq!(syntax.category, LintCategory::Language);
    assert_eq!(syntax.path.as_deref(), Some("BP/entities/broken.json"));
    assert_eq!(syntax.severity, LintSeverity::Error);
    assert!(syntax.range.is_some());
    assert!(
        rules(&report)
            .iter()
            .any(|rule| rule.starts_with("std/mcfunction/")),
        "{:#?}",
        report.diagnostics
    );
    assert!(report.errors >= 2);
}

#[tokio::test]
async fn rule_overrides_apply_to_every_family() {
    let dir = project(
        r#",
  "salp": { "check": { "rules": { "std/json/*": "warning", "std/mcfunction/*": "off", "std/doctor/*": "off" } } }"#,
    );
    fs::remove_file(dir.path().join(".gitignore")).unwrap();
    write(dir.path(), "BP/entities/broken.json", "{\"broken\":");
    write(dir.path(), "BP/functions/bad.mcfunction", "notacommand\n");
    let report = lint(dir.path(), request(dir.path())).await;
    assert_eq!(
        find(&report, "std/json/syntax").severity,
        LintSeverity::Warning
    );
    assert!(!rules(&report)
        .iter()
        .any(|rule| rule.starts_with("std/mcfunction/")));
    assert!(!rules(&report)
        .iter()
        .any(|rule| rule.starts_with("std/doctor/")));
    assert_eq!(report.errors, 0);
}

#[tokio::test]
async fn schema_rules_are_configured_one_by_one_or_together() {
    let found = async |setting: &str| {
        let dir = project(&format!(
            r#", "salp": {{ "check": {{ "rules": {{ {setting} }} }} }}"#
        ));
        write(
            dir.path(),
            "BP/entities/pig.json",
            r#"{"format_version": "1.16.0", "minecraft:entity": {
  "description": {"identifier": "demo:pig"},
  "components": {
    "minecraft:addrider": {"entity_type": "minecraft:pig", "spawn_event": "demo:gro"},
    "minecraft:foot_size": {"value": 1},
    "minecraft:made_up": {},
    "minecraft:projectile": {"power": 1, "lifetime": {"min": 1}}
  },
  "events": {"demo:grow": {}}
}}"#,
        );
        write(
            dir.path(),
            "BP/functions/title.mcfunction",
            "titleraw @a title {\"rawtext\":[{\"text\":42}]}\n",
        );
        let report = lint(dir.path(), request(dir.path())).await;
        report
            .diagnostics
            .into_iter()
            .filter(|diagnostic| diagnostic.rule.starts_with("std/schema/"))
            .map(|diagnostic| (diagnostic.rule, diagnostic.severity))
            .collect::<std::collections::BTreeMap<_, _>>()
    };
    let all = [
        ("std/schema/deprecated", LintSeverity::Warning),
        // The JSON inside the command.
        ("std/schema/invalid-value", LintSeverity::Error),
        ("std/schema/unknown-property", LintSeverity::Warning),
        ("std/schema/unknown-reference", LintSeverity::Error),
        ("std/schema/version-mismatch", LintSeverity::Error),
    ]
    .map(|(rule, severity)| (rule.to_owned(), severity));
    assert_eq!(found("").await, all.clone().into());
    for (rule, _) in &all {
        let mut others = std::collections::BTreeMap::from(all.clone());
        others.remove(rule);
        assert_eq!(found(&format!(r#""{rule}": "off""#)).await, others);
    }
    assert_eq!(found(r#""std/schema/*": "off""#).await, [].into());
    let errors = found(r#""std/schema/*": "error", "std/schema/deprecated": "warning""#).await;
    for (rule, severity) in errors {
        let expected = if rule == "std/schema/deprecated" {
            LintSeverity::Warning
        } else {
            LintSeverity::Error
        };
        assert_eq!(severity, expected, "{rule}");
    }
}

/// Fields `cargo vanilla-fields` found, which were plain strings.
fn write_event_entities(root: &std::path::Path) {
    for (name, event) in [("pig", "demo:grow"), ("cow", "demo:moo")] {
        let entity = format!(
            r#"{{"format_version": "1.21.60", "minecraft:entity": {{
  "description": {{"identifier": "demo:{name}"}}, "components": {{}},
  "events": {{"{event}": {{}}}}
}}}}"#
        );
        write(root, &format!("BP/entities/{name}.json"), &entity);
    }
}

#[tokio::test]
async fn names_in_nested_fields_are_looked_up() {
    let found = async |event: &str, table: &str, sound: &str, parent: &str| {
        let dir = project("");
        let root = dir.path();
        write_event_entities(root);
        let rule = format!(
            r#"{{"format_version": "1.8.0", "minecraft:spawn_rules": {{
  "description": {{"identifier": "demo:pig", "population_control": "animal"}},
  "conditions": [{{"minecraft:spawn_event": {{"event": "{event}"}}}}]
}}}}"#
        );
        write(root, "BP/spawn_rules/pig.json", &rule);
        let loot = format!(
            r#"{{"pools": [{{"rolls": 1, "entries": [{{"type": "loot_table", "name": "{table}", "weight": 1}}]}}]}}"#
        );
        write(root, "BP/loot_tables/pig.json", &loot);
        let summoner = format!(
            r#"{{"format_version": "1.21.60", "minecraft:entity": {{
  "description": {{"identifier": "demo:summoner"}},
  "components": {{"minecraft:behavior.summon_entity": {{"priority": 1, "summon_choices": [
    {{"sequence": [{{"entity_type": "demo:pig", "summon_event": "{event}"}}]}}
  ]}}}}
}}}}"#
        );
        write(root, "BP/entities/summoner.json", &summoner);
        let ui = format!(
            r#"{{"namespace": "demo", "ok": {{"type": "button", "sound_name": "{sound}"}}}}"#
        );
        write(root, "RP/ui/demo.json", &ui);
        let geometry = format!(
            r#"{{"format_version": "1.12.0", "minecraft:geometry": [{{
  "description": {{"identifier": "geometry.demo"}},
  "bones": [{{"name": "body"}}, {{"name": "head", "parent": "{parent}"}}]
}}]}}"#
        );
        write(root, "RP/models/entity/demo.geo.json", &geometry);
        let report = lint(root, request(root)).await;
        let mut paths: Vec<_> = report
            .diagnostics
            .into_iter()
            .filter(|diagnostic| diagnostic.rule == "std/schema/unknown-reference")
            .filter_map(|diagnostic| diagnostic.path)
            .collect();
        paths.sort();
        paths
    };
    let none: [&str; 0] = [];
    let table = "loot_tables/entities/pig.json";
    assert_eq!(
        found("demo:grow", table, "random.click", "body").await,
        none
    );
    // A variable has no name to look up, and a bone may be in the geometry
    // this one extends.
    assert_eq!(found("demo:grow", table, "$sound", "elsewhere").await, none);
    // The event is another entity's.
    assert_eq!(
        found("demo:moo", "loot_tables/pgi.json", "random.clik", "body").await,
        [
            "BP/entities/summoner.json",
            "BP/loot_tables/pig.json",
            "BP/spawn_rules/pig.json",
            "RP/ui/demo.json"
        ]
    );
}

#[tokio::test]
async fn a_spawn_rules_events_are_those_of_the_entity_it_spawns() {
    let found = async |identifier: &str, condition: &str| {
        let dir = project("");
        let root = dir.path();
        write_event_entities(root);
        let rule = format!(
            r#"{{"format_version": "1.8.0", "minecraft:spawn_rules": {{
  "description": {{"identifier": "{identifier}", "population_control": "animal"}},
  "conditions": [{{{condition}}}]
}}}}"#
        );
        write(root, "BP/spawn_rules/pig.json", &rule);
        let report = lint(root, request(root)).await;
        rules(&report)
            .iter()
            .filter(|rule| **rule == "std/schema/unknown-reference")
            .count()
    };
    let permute = r#""minecraft:permute_type": [{"weight": 1, "entity_type": "demo:cow"}], "#;
    for (own, other, nobodys) in [
        (
            r#""minecraft:herd": {"min_size": 1, "max_size": 2, "event": "demo:grow"}"#,
            r#""minecraft:herd": {"min_size": 1, "max_size": 2, "event": "demo:moo"}"#,
            r#""minecraft:herd": {"min_size": 1, "max_size": 2, "event": "demo:mu"}"#,
        ),
        (
            r#""minecraft:herd": [{"initial_event_count": 1, "initial_event": "demo:grow"}]"#,
            r#""minecraft:herd": [{"initial_event_count": 1, "initial_event": "demo:moo"}]"#,
            r#""minecraft:herd": [{"initial_event_count": 1, "initial_event": "demo:mu"}]"#,
        ),
    ] {
        assert_eq!(found("demo:pig", own).await, 0, "{own}");
        assert_eq!(found("demo:pig", other).await, 1, "{other}");
        // Something else spawns, or Salp doesn't know what does.
        let permuted = format!("{permute}{other}");
        assert_eq!(found("demo:pig", &permuted).await, 0, "{permuted}");
        let patrol = "minecraft:pillager_patrol";
        assert_eq!(found(patrol, other).await, 0, "{other}");
        assert_eq!(found(patrol, nobodys).await, 1, "{nobodys}");
    }
}

#[tokio::test]
async fn invalid_config_is_a_diagnostic() {
    let dir = project("");
    write(dir.path(), "config.json", "{ \"name\": ");
    let report = lint(dir.path(), request(dir.path())).await;
    let invalid = find(&report, "std/config/invalid");
    assert_eq!(invalid.path.as_deref(), Some("config.json"));
    assert_eq!(report.errors, 1);
}

#[tokio::test]
async fn doctor_rules_point_into_config() {
    let dir = project("");
    write(
        dir.path(),
        "config.json",
        r#"{ "name": "lint", "packs": { "behaviorPack": "BP", "resourcePack": "Missing" } }"#,
    );
    let report = lint(dir.path(), request(dir.path())).await;
    let missing = find(&report, "std/doctor/missing-pack");
    let range = missing.range.expect("range of the pack entry");
    assert_eq!(range.start.line, 0);
    assert!(range.start.offset > 0);
    find(&report, "std/doctor/missing-namespace");
    find(&report, "std/doctor/missing-target-version");

    write(
        dir.path(),
        "config.json",
        r#"{ "name": "lint", "targetVersion": "", "packs": { "behaviorPack": "BP" } }"#,
    );
    let report = lint(dir.path(), request(dir.path())).await;
    find(&report, "std/doctor/missing-target-version");
}

#[tokio::test]
async fn doctor_warns_when_bytes_loader_copies_a_script_without_an_entry() {
    let dir =
        project(r#", "salp":{"build":{"loaders":[{"name":"bytes","include":["BP/scripts/**"]}]}}"#);
    let root = dir.path();
    write(root, "BP/scripts/main.js", "export {}");
    let mut req = request(root);
    req.categories = vec![LintCategory::Project];
    let report = lint(root, req).await;
    assert!(find(&report, "std/doctor/missing-script-module")
        .message
        .starts_with("`BP/scripts/main.js` never runs"));
}

#[tokio::test]
async fn explicit_entry_imports_bundled_scripts() {
    let dir = project(
        r#", "salp":{"build":{"loaders":["script",
        {"name":"script","include":["BP/scripts/main.ts"],"options":{"entry":true}}
    ]}}"#,
    );
    let root = dir.path();
    write(root, "BP/scripts/main.ts", "import './helper.js'");
    write(root, "BP/scripts/helper.ts", "export {}");
    let mut req = request(root);
    req.categories = vec![LintCategory::Project];
    assert!(!rules(&lint(root, req).await).contains(&"std/doctor/missing-script-module"));
}

#[tokio::test]
async fn unbundled_loader_only_covers_matching_scripts() {
    let dir = project(
        r#", "salp":{"build":{"loaders":["script",
        {"name":"script","include":["BP/scripts/**"],"exclude":["**/unused.ts"],"options":{"bundle":false}}
    ]}}"#,
    );
    let root = dir.path();
    write(root, "BP/scripts/main.ts", "import './helper.js'");
    write(root, "BP/scripts/helper.ts", "export {}");
    write(root, "BP/scripts/unused.ts", "export {}");
    let mut req = request(root);
    req.categories = vec![LintCategory::Project];
    let report = lint(root, req).await;
    assert!(find(&report, "std/doctor/missing-script-module")
        .message
        .starts_with("`BP/scripts/unused.ts` never runs"));
}

#[tokio::test]
async fn scripts_that_never_run_are_reported_once_per_pack() {
    const RULE: &str = "std/doctor/missing-script-module";
    let dir = project("");
    let root = dir.path();
    let count = |report: &LintReport| rules(report).iter().filter(|rule| **rule == RULE).count();

    // Nothing that runs in the game: declarations, generators, other folders.
    write(root, "BP/scripts/types.d.ts", "export type A = 1\n");
    write(root, "BP/items/pig.gen.js", "export default {}\n");
    write(root, "RP/scripts/tool.js", "1\n");
    assert_eq!(count(&lint(root, request(root)).await), 0);

    // A generator, which runs in builds, may use a script of the pack.
    write(root, "BP/scripts/lib/names.ts", "import './words.js'\n");
    write(root, "BP/scripts/lib/words.ts", "export {}\n");
    write(
        root,
        "BP/items/pig.gen.js",
        "import { a } from '../scripts/lib/names'\nexport default {}\n",
    );
    assert_eq!(count(&lint(root, request(root)).await), 0);
    // However it names an `index`.
    write(root, "BP/scripts/util/index.ts", "export {}\n");
    for import in ["util", "util/index", "util/index.js"] {
        write(
            root,
            "BP/items/cow.gen.js",
            &format!("import '../scripts/{import}'\nexport default {{}}\n"),
        );
        assert_eq!(
            count(&lint(root, request(root)).await),
            0,
            "import of {import}"
        );
    }

    write(root, "BP/scripts/main.ts", "import './other'\n");
    write(root, "BP/scripts/other.js", "export {}\n");
    let report = lint(root, request(root)).await;
    assert_eq!(count(&report), 1);
    let found = find(&report, RULE);
    assert_eq!(found.severity, LintSeverity::Warning);
    assert_eq!(found.path.as_deref(), Some("BP/manifest.json"));
    assert!(
        found
            .message
            .starts_with("`BP/scripts/main.ts` and 1 other script never run"),
        "{}",
        found.message
    );
    assert!(found.help.as_deref().unwrap().contains("the `data` module"));

    let manifest = fs::read_to_string(root.join("BP/manifest.json")).unwrap();
    write(
        root,
        "BP/manifest.json",
        &manifest.replace(
            r#""modules": ["#,
            r#""modules": [{"type": "script", "language": "javascript", "entry": "scripts/main.js", "uuid": "4c5d6e7f-8a9b-4c0d-8e1f-2a3b4c5d6e7f", "version": [1, 0, 0]}, "#,
        ),
    );
    assert_eq!(count(&lint(root, request(root)).await), 0);
}

#[tokio::test]
async fn safe_fixes_preserve_non_utf8_gitignore_entries() {
    let dir = project("");
    let path = dir.path().join(".gitignore");
    let existing = b"# \xff\nprivate/\n";
    fs::write(&path, existing).unwrap();
    let mut req = request(dir.path());
    req.categories = vec![LintCategory::Project];
    req.fix = LintFixMode::Safe;
    let _ = run(
        &NativeFs::new(dir.path()),
        &req,
        &LintEnvironment::default(),
        None,
        None,
    )
    .await;
    let after = fs::read(path).unwrap();
    assert!(
        after.windows(existing.len()).any(|part| part == existing),
        "{after:?}"
    );
}

#[cfg(all(feature = "native", feature = "plugins"))]
fn todo_project(replacement: &str) -> tempfile::TempDir {
    let dir = project("");
    write(
        dir.path(),
        "salp/extensions/todo/manifest.json",
        r#"{"id":"todo","name":"todo","version":"1.0.0","contributes":{"rules":[{"name":"no-todo","path":"./rules/no-todo.js","severity":"error","files":["**/*.txt"]}]}}"#,
    );
    write(
        dir.path(),
        "salp/extensions/todo/rules/no-todo.js",
        &format!(
            r#"export function check(_path, source) {{
  if (!source.startsWith("TODO")) return null;
  return {{ message: "Remove TODO", start: 0, end: 4, replacement: "{replacement}" }};
}}"#
        ),
    );
    write(dir.path(), "BP/texts/notes.txt", "TODO");
    dir
}

#[cfg(all(feature = "native", feature = "language", feature = "plugins"))]
#[tokio::test]
async fn safe_fixes_preserve_text_saved_during_analysis() {
    use salp_lint::{BoxFuture, BuildOutputs, ProjectBuilder};
    use salp_revision::Revision;
    use std::collections::BTreeMap;

    struct SaveDuringBuild<'a>(&'a Path);
    impl ProjectBuilder for SaveDuringBuild<'_> {
        fn build<'a>(
            &'a self,
            _: &'a str,
            texts: &'a BTreeMap<String, Option<Revision>>,
            _: &'a salp_lint::BinaryInputs,
        ) -> BoxFuture<'a, Result<BuildOutputs, salp_protocol::HostError>> {
            Box::pin(async move {
                if texts["BP/texts/notes.txt"].as_deref() == Some("TODO") {
                    write(self.0, "BP/texts/notes.txt", "KEEP");
                }
                Ok(BuildOutputs::default())
            })
        }
    }

    let dir = todo_project("DONE");
    let mut req = request(dir.path());
    req.fix = LintFixMode::Safe;
    let _ = run(
        &NativeFs::new(dir.path()),
        &req,
        &LintEnvironment::default(),
        None,
        Some(&SaveDuringBuild(dir.path())),
    )
    .await;
    assert_eq!(
        fs::read_to_string(dir.path().join("BP/texts/notes.txt")).unwrap(),
        "KEEP"
    );
}

#[cfg(all(feature = "native", feature = "plugins"))]
#[tokio::test]
async fn safe_fixes_keep_an_error_when_its_replacement_changes_nothing() {
    let dir = todo_project("TODO");
    let mut req = request(dir.path());
    req.categories = vec![LintCategory::Plugin];
    req.fix = LintFixMode::Safe;
    let report = lint(dir.path(), req).await;
    assert_eq!(report.errors, 1, "{report:?}");
    assert_eq!(report.fixes_applied, 0);
    assert_eq!(find(&report, "todo/no-todo").message, "Remove TODO");
}

#[cfg(all(unix, feature = "native", feature = "plugins"))]
#[tokio::test]
async fn plugin_checks_do_not_pass_when_the_selected_file_is_unreadable() {
    use std::os::unix::fs::PermissionsExt;
    let dir = todo_project("DONE");
    let path = dir.path().join("BP/texts/notes.txt");
    fs::set_permissions(&path, fs::Permissions::from_mode(0o000)).unwrap();
    if fs::read(&path).is_ok() {
        return; // A privileged process can still read the file.
    }
    let mut req = request(dir.path());
    req.categories = vec![LintCategory::Plugin];
    req.paths = vec!["BP/texts/notes.txt".into()];
    if let Ok(report) = run(
        &NativeFs::new(dir.path()),
        &req,
        &LintEnvironment::default(),
        None,
        None,
    )
    .await
    {
        assert!(report.errors > 0, "{report:?}");
    }
}

#[tokio::test]
async fn safe_fixes_are_applied_and_suggestions_are_reported() {
    let dir = project("");
    write(dir.path(), ".gitignore", "node_modules/");
    write(dir.path(), "BP/entities/comma.json", "{ \"a\": 1, }");
    let mut req = request(dir.path());
    req.fix = LintFixMode::Safe;
    let report = lint(dir.path(), req).await;
    assert_eq!(report.fixed_files, vec![".gitignore".to_owned()]);
    assert_eq!(
        fs::read_to_string(dir.path().join(".gitignore")).unwrap(),
        "node_modules/\n/target/\n"
    );
    assert!(!rules(&report).contains(&"std/doctor/gitignore"));
    let comma = find(&report, "std/json/syntax");
    assert!(comma.fixes.iter().all(|fix| !fix.safe));
    assert_eq!(
        fs::read_to_string(dir.path().join("BP/entities/comma.json")).unwrap(),
        "{ \"a\": 1, }"
    );
}

#[tokio::test]
async fn two_misspellings_of_one_name_are_not_both_corrected() {
    let dir = project("");
    let path = "BP/entities/pig.json";
    write(
        dir.path(),
        path,
        r#"{"format_version": "1.21.0", "minecraft:entity": {"description": {"identifier": "demo:pig"}, "components": {"minecraft:helath": {"value": 1}, "minecraft:healht": {"value": 2}}}}"#,
    );
    let mut req = request(dir.path());
    req.fix = LintFixMode::All;
    lint(dir.path(), req).await;
    let fixed = fs::read_to_string(dir.path().join(path)).unwrap();
    assert_eq!(fixed.matches("minecraft:health").count(), 1, "{fixed}");
}

#[tokio::test]
async fn overlays_are_linted_but_never_written() {
    let dir = project("");
    write(dir.path(), "BP/entities/a.json", "{}");
    let mut req = request(dir.path());
    req.overlays = vec![LintOverlay {
        path: "BP/entities/a.json".into(),
        text: "{\"broken\":".into(),
    }];
    req.fix = LintFixMode::All;
    let report = lint(dir.path(), req).await;
    find(&report, "std/json/syntax");
    assert_eq!(
        fs::read_to_string(dir.path().join("BP/entities/a.json")).unwrap(),
        "{}"
    );
}

#[tokio::test]
async fn paths_and_categories_narrow_the_run() {
    let dir = project("");
    write(dir.path(), "BP/entities/one.json", "{\"broken\":");
    write(dir.path(), "BP/functions/two.mcfunction", "notacommand\n");
    let mut req = request(dir.path());
    req.paths = vec!["./BP/entities/".into()];
    req.categories = vec![LintCategory::Language];
    let report = lint(dir.path(), req).await;
    assert!(report
        .diagnostics
        .iter()
        .all(|diagnostic| diagnostic.path.as_deref() == Some("BP/entities/one.json")));
    assert!(!report.diagnostics.is_empty());
}

#[tokio::test]
async fn unchanged_files_reuse_persisted_results() {
    let dir = project("");
    write(dir.path(), "BP/entities/one.json", "{\"broken\":");
    write(dir.path(), "BP/functions/two.mcfunction", "say hi\n");
    let cold = lint(dir.path(), request(dir.path())).await;
    assert!(cold.profile.cache_misses > 0);
    // Trailing whitespace survives loading but would be lost on serialization.
    let memo = dir.path().join("salp/.local/cache/db/lint.json");
    let marked = fs::read_to_string(&memo).unwrap() + "\n ";
    fs::write(&memo, &marked).unwrap();
    let warm = lint(dir.path(), request(dir.path())).await;
    assert_eq!(fs::read_to_string(&memo).unwrap(), marked);
    assert_eq!(warm.profile.cache_misses, 0, "{:?}", warm.profile);
    assert!(warm.profile.cache_hits > 0);
    assert_eq!(cold.diagnostics, warm.diagnostics);

    write(dir.path(), "BP/functions/two.mcfunction", "say changed\n");
    let changed = lint(dir.path(), request(dir.path())).await;
    assert!(changed.profile.cache_misses >= 1, "{:?}", changed.profile);
    assert_eq!(cold.diagnostics, changed.diagnostics);

    let mut uncached = request(dir.path());
    uncached.no_cache = true;
    let uncached = lint(dir.path(), uncached).await;
    assert_eq!(uncached.profile.cache_hits, 0);
}

/// A project whose files refer to each other in every direction, with a script
/// that imports one of them.
#[cfg(feature = "language")]
fn linked_project() -> tempfile::TempDir {
    let dir = project("");
    let root = dir.path();
    write_event_entities(root);
    for (path, text) in [
        (
            "BP/spawn_rules/pig.json",
            r#"{"format_version":"1.8.0","minecraft:spawn_rules":{"description":{"identifier":"demo:pig","population_control":"animal"},"conditions":[{"minecraft:spawn_event":{"event":"demo:grow"}}]}}"#,
        ),
        (
            "BP/loot_tables/pig.json",
            r#"{"pools":[{"rolls":1,"entries":[{"type":"loot_table","name":"loot_tables/extra.json","weight":1}]}]}"#,
        ),
        ("BP/loot_tables/extra.json", r#"{"pools":[]}"#),
        (
            "BP/items/sword.json",
            r#"{"format_version":"1.21.90","minecraft:item":{"description":{"identifier":"demo:sword"},"components":{}}}"#,
        ),
        (
            "BP/functions/give.mcfunction",
            "summon demo:pig\nfunction helper\n",
        ),
        ("BP/functions/helper.mcfunction", "say hi\n"),
        (
            "RP/texts/en_US.lang",
            "item.demo:sword.name=Sword\nitem.demo:orphan.name=Orphan\n",
        ),
        ("RP/texts/languages.json", r#"["en_US"]"#),
        (
            "tsconfig.json",
            r#"{"compilerOptions":{"strict":true,"resolveJsonModule":true,"module":"es2022","moduleResolution":"bundler"},"include":["BP/scripts"]}"#,
        ),
        ("BP/scripts/data.json", r#"{"health":1}"#),
        ("BP/scripts/util.ts", "export const limit: number = 1;\n"),
        (
            "BP/scripts/main.ts",
            "import data from \"./data.json\";\nimport { limit } from \"./util\";\nexport const health: number = data.health + limit;\n",
        ),
    ] {
        write(root, path, text);
    }
    dir
}

/// One thing that happens to a project between two runs.
#[cfg(feature = "language")]
type Change = (&'static str, fn(&Path));

#[cfg(feature = "language")]
const CHANGES: &[Change] = &[
    ("a value in JSON", |root| {
        write(root, "BP/loot_tables/extra.json", r#"{"pools":[ ]}"#)
    }),
    ("a value in JSON a script imports", |root| {
        write(root, "BP/scripts/data.json", r#"{"health":"many"}"#)
    }),
    ("another JSON of that name", |root| {
        write(root, "BP/data.json", r#"{"health":"many"}"#)
    }),
    ("that value put back", |root| {
        write(root, "BP/scripts/data.json", r#"{"health":2}"#)
    }),
    ("a definition removed", |root| {
        let path = "BP/entities/pig.json";
        let text = fs::read_to_string(root.join(path)).unwrap();
        write(root, path, &text.replace("demo:grow", "demo:shrink"))
    }),
    ("a definition added", |root| {
        let path = "BP/entities/pig.json";
        let text = fs::read_to_string(root.join(path)).unwrap();
        write(root, path, &text.replace("demo:shrink", "demo:grow"))
    }),
    ("a file renamed", |root| {
        let folder = root.join("BP/loot_tables");
        fs::rename(folder.join("extra.json"), folder.join("other.json")).unwrap()
    }),
    ("a file added", |root| {
        write(root, "BP/loot_tables/extra.json", r#"{"pools":[]}"#)
    }),
    ("a file deleted", |root| {
        fs::remove_file(root.join("BP/entities/pig.json")).unwrap()
    }),
    ("a script edited", |root| {
        write(root, "BP/scripts/util.ts", "export const limit = \"1\";\n")
    }),
    ("a script added", |root| {
        write(
            root,
            "BP/scripts/more.ts",
            "import { health } from \"./main\";\nexport const text: string = health;\n",
        )
    }),
    ("a script deleted", |root| {
        fs::remove_file(root.join("BP/scripts/util.ts")).unwrap()
    }),
    ("a generator added", |root| {
        write(root, "BP/items/more.gen.ts", "export default [];\n")
    }),
    ("the generator deleted", |root| {
        let _ = fs::remove_file(root.join("BP/items/more.gen.ts"));
    }),
    ("a function edited", |root| {
        write(root, "BP/functions/helper.mcfunction", "notacommand\n")
    }),
    ("a function deleted", |root| {
        fs::remove_file(root.join("BP/functions/helper.mcfunction")).unwrap()
    }),
    ("a language file edited", |root| {
        write(root, "RP/texts/en_US.lang", "item.demo:other.name=Other\n")
    }),
    ("the item it names added", |root| {
        write(
            root,
            "BP/items/other.json",
            r#"{"format_version":"1.21.90","minecraft:item":{"description":{"identifier":"demo:other"},"components":{}}}"#,
        )
    }),
    ("a rule turned off", |root| {
        let text = fs::read_to_string(root.join("config.json")).unwrap();
        let mut config: serde_json::Value = serde_json::from_str(&text).unwrap();
        config["salp"]["check"]["rules"]["std/schema/unknown-reference"] = "off".into();
        write(root, "config.json", &config.to_string())
    }),
    ("compiler settings loosened", |root| {
        write(
            root,
            "tsconfig.json",
            r#"{"compilerOptions":{"noCheck":true},"include":["BP/scripts"]}"#,
        )
    }),
    ("every script deleted", |root| {
        fs::remove_dir_all(root.join("BP/scripts")).unwrap()
    }),
];

/// Lint with stored results and without; both must report the same.
#[cfg(feature = "language")]
async fn lint_both(root: &Path, change: &str) -> LintReport {
    let stored = lint(root, request(root)).await;
    let mut request = request(root);
    request.no_cache = true;
    let fresh = lint(root, request).await;
    assert_eq!(stored.diagnostics, fresh.diagnostics, "after {change}");
    assert_eq!(stored.files_checked, fresh.files_checked, "after {change}");
    stored
}

#[cfg(feature = "language")]
#[tokio::test]
async fn stored_results_never_outlive_a_change_they_depend_on() {
    // Each change on its own, then all of them one after another.
    let mut silent = Vec::new();
    let chained = linked_project();
    let mut last = lint_both(chained.path(), "nothing").await.diagnostics;
    for (change, apply) in CHANGES {
        let single = linked_project();
        let root = single.path();
        lint(root, request(root)).await;
        apply(root);
        lint_both(root, change).await;
        apply(chained.path());
        let found = lint_both(chained.path(), change).await.diagnostics;
        if found == last {
            silent.push(*change);
        }
        last = found;
    }
    // The other changes do change what is found, so results that depend on
    // them were not taken from the store.
    assert_eq!(silent, ["a value in JSON", "another JSON of that name"]);
}

#[cfg(feature = "language")]
#[tokio::test]
async fn saving_json_keeps_the_stored_results_of_files_that_do_not_read_it() {
    let dir = linked_project();
    let root = dir.path();
    let cold = lint(root, request(root)).await;
    let warm = lint(root, request(root)).await;
    assert_eq!(warm.profile.cache_misses, 0);
    write(root, "BP/loot_tables/extra.json", r#"{"pools":[ ]}"#);
    let saved = lint_both(root, "a value in JSON").await;
    assert_eq!(saved.profile.cache_misses, 1, "{:?}", saved.profile);
    assert_eq!(saved.profile.cache_hits, cold.profile.cache_misses - 1);

    // A script imports this one, so both scripts are checked again, and with
    // them the manifests and compiler settings the script checker reports on.
    write(root, "BP/scripts/data.json", r#"{"health":3}"#);
    let imported = lint_both(root, "a value a script imports").await;
    assert_eq!(imported.profile.cache_misses, 6, "{:?}", imported.profile);
}

#[cfg(feature = "language")]
#[tokio::test]
async fn checker_upgrade_discards_persisted_javascript_type_errors() {
    let dir = project("");
    write(
        dir.path(),
        "BP/scripts/main.js",
        "/** @type {number} */\nconst value = 'wrong';\n",
    );
    let cold = lint(dir.path(), request(dir.path())).await;
    assert!(!rules(&cold).contains(&"std/typescript/check"));

    // Recreate the memo envelope written before the checker version became
    // part of the lint key, including its stale project sweep fingerprint.
    let memo_path = dir.path().join("salp/.local/cache/db/lint.json");
    let mut memo: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(&memo_path).unwrap()).unwrap();
    memo["key"] = salp_cache::PersistKey::for_lint(
        salp_lint::ENGINE_VERSION,
        &salp_project_config::RuleSet::default().cache_key(),
        "",
    )
    .input_hash
    .into();
    for fingerprint in memo["value"]["fingerprints"]
        .as_object_mut()
        .unwrap()
        .values_mut()
    {
        *fingerprint = 42.into();
    }
    for entry in memo["value"]["language"]
        .as_object_mut()
        .unwrap()
        .values_mut()
    {
        entry["fingerprint"] = 42.into();
    }
    memo["value"]["language"]["BP/scripts/main.js"]["diagnostics"] = serde_json::json!([{
        "rule": "std/typescript/check", "category": "language", "severity": "error",
        "path": "BP/scripts/main.js", "message": "Type 'string' is not assignable to type 'number'.",
        "help": null, "range": null, "fixes": []
    }]);
    fs::write(&memo_path, serde_json::to_vec(&memo).unwrap()).unwrap();

    let upgraded = lint(dir.path(), request(dir.path())).await;
    assert!(
        !rules(&upgraded).contains(&"std/typescript/check"),
        "{:?}",
        upgraded.diagnostics
    );
    assert!(upgraded.profile.cache_misses > 0, "{:?}", upgraded.profile);
    let warm = lint(dir.path(), request(dir.path())).await;
    assert_eq!(warm.profile.cache_misses, 0, "{:?}", warm.profile);
    assert_eq!(warm.diagnostics, upgraded.diagnostics);
}

#[cfg(feature = "language")]
#[tokio::test]
async fn script_configs_and_config_overlays_outside_pack_roots_control_lint() {
    let dir = project("");
    write(
        dir.path(),
        "BP/scripts/main.js",
        "/** @type {number} */\nconst value = 'wrong';\n",
    );
    let default = lint(dir.path(), request(dir.path())).await;
    assert!(
        !rules(&default).contains(&"std/typescript/check"),
        "{:?}",
        default.diagnostics
    );
    let cached = lint(dir.path(), request(dir.path())).await;
    assert_eq!(cached.profile.cache_misses, 0);

    let disabled = r#"{"compilerOptions":{"allowJs":true,"checkJs":false}}"#;
    let enabled = r#"{"compilerOptions":{"allowJs":true,"checkJs":true}}"#;
    let mut req = request(dir.path());
    req.categories = vec![LintCategory::Language];
    req.overlays.push(LintOverlay {
        path: "tsconfig.json".into(),
        text: disabled.into(),
    });
    let overlay = lint(dir.path(), req).await;
    assert!(
        !rules(&overlay).contains(&"std/typescript/check"),
        "{:?}",
        overlay.diagnostics
    );
    assert!(!dir.path().join("tsconfig.json").exists());

    write(dir.path(), "tsconfig.json", enabled);
    let checked = lint(dir.path(), request(dir.path())).await;
    assert!(
        rules(&checked).contains(&"std/typescript/check"),
        "{:?}",
        checked.diagnostics
    );
    let cached = lint(dir.path(), request(dir.path())).await;
    assert_eq!(cached.profile.cache_misses, 0);
    write(dir.path(), "tsconfig.json", disabled);
    let disabled = lint(dir.path(), request(dir.path())).await;
    assert!(
        !rules(&disabled).contains(&"std/typescript/check"),
        "{:?}",
        disabled.diagnostics
    );
    write(dir.path(), "tsconfig.json", enabled);
    let restored = lint(dir.path(), request(dir.path())).await;
    assert!(
        rules(&restored).contains(&"std/typescript/check"),
        "{:?}",
        restored.diagnostics
    );
}

#[cfg(feature = "language")]
#[tokio::test]
async fn installed_script_api_typings_follow_the_manifest_version_and_invalidate_lint() {
    let dir = project("");
    let manifest_path = dir.path().join("BP/manifest.json");
    let mut manifest: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(&manifest_path).unwrap()).unwrap();
    manifest["dependencies"] = serde_json::json!([
        { "module_name": "@minecraft/server", "version": "1.18.0" }
    ]);
    fs::write(manifest_path, serde_json::to_string(&manifest).unwrap()).unwrap();
    write(
        dir.path(),
        "BP/scripts/main.ts",
        "import { world } from '@minecraft/server';\nconst selected: number = world.fixtureValue;\n",
    );
    write(
        dir.path(),
        "node_modules/@minecraft/server/package.json",
        r#"{"name":"@minecraft/server","version":"1.18.0","types":"index.d.ts"}"#,
    );
    write(
        dir.path(),
        "node_modules/@minecraft/server/index.d.ts",
        "export const world: { fixtureValue: number };\n",
    );
    let mut req = request(dir.path());
    req.categories = vec![LintCategory::Language];
    let checked = lint(dir.path(), req.clone()).await;
    assert!(
        !checked.diagnostics.iter().any(|finding| {
            finding.rule == "std/typescript/check" && finding.severity == LintSeverity::Error
        }),
        "{:?}",
        checked.diagnostics
    );
    write(
        dir.path(),
        "node_modules/@minecraft/server/index.d.ts",
        "export const world: { fixtureValue: string };\n",
    );
    let changed = lint(dir.path(), req).await;
    assert!(
        changed.diagnostics.iter().any(|finding| {
            finding.rule == "std/typescript/check"
                && finding.path.as_deref() == Some("BP/scripts/main.ts")
                && finding.severity == LintSeverity::Error
        }),
        "{:?}",
        changed.diagnostics
    );
    assert!(changed.profile.cache_misses > 0);
}

#[cfg(feature = "language")]
#[tokio::test]
async fn dependency_declaration_changes_invalidate_lint_without_linting_dependencies() {
    let dir = project("");
    write(
        dir.path(),
        "BP/scripts/main.ts",
        "import { value } from 'demo';\nconst count: number = value;\n",
    );
    write(
        dir.path(),
        "node_modules/demo/package.json",
        r#"{"name":"demo","types":"index.d.ts"}"#,
    );
    write(
        dir.path(),
        "node_modules/demo/index.d.ts",
        "export const value: string;\n",
    );
    let checked = lint(dir.path(), request(dir.path())).await;
    assert!(
        rules(&checked).contains(&"std/typescript/check"),
        "{:?}",
        checked.diagnostics
    );
    write(
        dir.path(),
        "node_modules/demo/index.d.ts",
        "export const value: number;\n",
    );
    let updated = lint(dir.path(), request(dir.path())).await;
    assert!(
        !updated
            .diagnostics
            .iter()
            .any(|finding| finding.rule == "std/typescript/check"
                && finding.severity == LintSeverity::Error),
        "{:?}",
        updated.diagnostics
    );
    assert!(updated.diagnostics.iter().all(|diagnostic| !diagnostic
        .path
        .as_deref()
        .is_some_and(|path| path.starts_with("node_modules/"))));
    assert!(updated.profile.cache_misses > 0);
}

fn todo_rule_project(script: &str) -> tempfile::TempDir {
    let dir = project("");
    write(
        dir.path(),
        "salp/extensions/todo/manifest.json",
        r#"{"id":"todo","name":"todo","version":"1.0.0","contributes":{"rules":[{"name":"no-todo","path":"./rules/no-todo.js","severity":"error"}]}}"#,
    );
    write(dir.path(), "salp/extensions/todo/rules/no-todo.js", script);
    dir
}

#[tokio::test]
async fn failed_plugin_retries_only_the_incomplete_file() {
    let dir = todo_rule_project(
        r#"export function check(path, source) {
        if (source === "fail") throw new Error("failed");
        return null;
    }"#,
    );
    let root = dir.path();
    write(root, "BP/notes.txt", "fail");
    write(
        root,
        "salp/extensions/other/manifest.json",
        r#"{"id":"other","name":"other","version":"1.0.0","contributes":{"rules":[{"name":"marker","path":"./marker.js"}]}}"#,
    );
    write(
        root,
        "salp/extensions/other/marker.js",
        r#"export function check(path, source) {
            return source === "fail" ? { message: "Marker" } : null;
        }"#,
    );
    let mut req = request(root);
    req.categories = vec![LintCategory::Plugin];
    for hidden in [false, true] {
        if hidden {
            let config = fs::read_to_string(root.join("config.json")).unwrap();
            write(
                root,
                "config.json",
                &config.replacen(
                    '{',
                    r#"{"salp":{"check":{"rules":{"std/plugin/error":"off"}}},"#,
                    1,
                ),
            );
        }
        let cold = lint(root, req.clone()).await;
        assert_eq!(rules(&cold).contains(&"std/plugin/error"), !hidden);
        find(&cold, "other/marker");
        let warm = lint(root, req.clone()).await;
        assert_eq!(warm.diagnostics, cold.diagnostics);
        assert_eq!(warm.profile.cache_misses, 1);
        assert!(warm.profile.cache_hits > 0);
        assert_eq!(warm.profile.cache_hits, cold.profile.cache_misses - 1);
    }
}

#[tokio::test]
async fn uncached_run_matches_cold_and_warm_language_and_plugin_reports() {
    let dir = todo_rule_project(
        r#"export function check(path, source) {
          const start = source.indexOf("TODO");
          if (start >= 0) return { message: "Marker", start, end: start + 4, replacement: "DONE" };
          return null;
        }"#,
    );
    let root = dir.path();
    write(root, "BP/entities/bad.json", r#"{"é😀":"TODO","missing":"#);
    write(root, "BP/functions/bad.mcfunction", "notacommand\n");
    write(
        root,
        "RP/animations/unused.json",
        r#"{"format_version":"1.8.0","animations":{"animation.demo":{}}}"#,
    );

    let mut request = request(root);
    request.no_cache = true;
    let uncached = lint(root, request.clone()).await;
    assert!(!root.join("salp/.local/cache/db/lint.json").exists());
    find(&uncached, "std/json/syntax");
    assert!(uncached
        .diagnostics
        .iter()
        .any(|d| d.category == LintCategory::Plugin && !d.fixes.is_empty()));
    assert_eq!(uncached.profile.cache_hits, 0);

    request.no_cache = false;
    let cold = lint(root, request.clone()).await;
    let warm = lint(root, request).await;
    assert_eq!(uncached.files_checked, cold.files_checked);
    assert_eq!(uncached.profile.cache_misses, cold.profile.cache_misses);
    assert_eq!(uncached.diagnostics, cold.diagnostics);
    assert_eq!(uncached.diagnostics, warm.diagnostics);
    assert_eq!(warm.profile.cache_misses, 0);
}

#[tokio::test]
async fn plugin_rules_report_and_fix() {
    let dir = todo_rule_project(
        r#"/**
 * @param {string} _filePath
 * @param {string} source
 */
export function check(_filePath, source) {
  const index = source.indexOf("TODO");
  if (index < 0) return null;
  return { message: "Remove TODO", start: index, end: index + 4, replacement: "DONE" };
}"#,
    );
    write(dir.path(), "BP/texts/notes.txt", "é😀 TODO here");
    // Rules of extensions see what is in packs, not the project's config.
    let config = std::fs::read_to_string(dir.path().join("config.json")).unwrap();
    let config = config.replacen('{', r#"{"description":"TODO","#, 1);
    write(dir.path(), "config.json", &config);
    let report = lint(dir.path(), request(dir.path())).await;
    let config_json = Some("config.json");
    assert!(!report.diagnostics.iter().any(|found| {
        found.category == LintCategory::Plugin && found.path.as_deref() == config_json
    }));
    let todo = report
        .diagnostics
        .iter()
        .find(|diagnostic| diagnostic.rule.ends_with("no-todo"))
        .unwrap_or_else(|| panic!("{:#?}", report.diagnostics));
    assert_eq!(todo.category, LintCategory::Plugin);
    assert_eq!(todo.severity, LintSeverity::Error);
    assert_eq!(todo.range.unwrap().start.character, 4);
    assert!(todo.fixes[0].safe);

    let mut req = request(dir.path());
    req.fix = LintFixMode::Safe;
    let fixed = lint(dir.path(), req).await;
    assert_eq!(fixed.errors, 0, "{:#?}", fixed.diagnostics);
    assert_eq!(
        fs::read_to_string(dir.path().join("BP/texts/notes.txt")).unwrap(),
        "é😀 DONE here"
    );
}

#[tokio::test]
async fn findings_left_after_fixes_point_into_the_fixed_text() {
    let dir = project("");
    write(
        dir.path(),
        "salp/extensions/notes/manifest.json",
        r#"{"id":"notes","name":"notes","version":"1.0.0","contributes":{"rules":[{"name":"markers","path":"./rules/markers.js","severity":"warning"}]}}"#,
    );
    write(
        dir.path(),
        "salp/extensions/notes/rules/markers.js",
        r#"/**
 * @param {string} _filePath
 * @param {string} source
 */
export function check(_filePath, source) {
  const findings = [];
  const todo = source.indexOf("TODO");
  if (todo >= 0) findings.push({ message: "Expand TODO", start: todo, end: todo + 4, replacement: "DONE\nfollow-up\n" });
  const fixme = source.indexOf("FIXME");
  if (fixme >= 0) findings.push({ message: "Resolve FIXME", start: fixme, end: fixme + 5 });
  return findings;
}"#,
    );
    write(dir.path(), "BP/texts/notes.txt", "TODO\nFIXME\n");
    let mut req = request(dir.path());
    req.fix = LintFixMode::Safe;
    let report = lint(dir.path(), req).await;
    assert_eq!(report.fixes_applied, 1);
    assert_eq!(report.fixed_files, vec!["BP/texts/notes.txt".to_owned()]);
    let fixme = report
        .diagnostics
        .iter()
        .find(|diagnostic| diagnostic.message == "Resolve FIXME")
        .unwrap();
    // The fix inserted two lines above FIXME.
    assert_eq!(fixme.range.unwrap().start.line, 3);
    assert!(!report
        .diagnostics
        .iter()
        .any(|diagnostic| diagnostic.message == "Expand TODO"));
}

#[tokio::test]
async fn deleted_files_leave_the_memo() {
    let dir = project("");
    write(dir.path(), "BP/entities/gone.json", "{\"broken\":");
    lint(dir.path(), request(dir.path())).await;
    let memo_path = dir.path().join("salp/.local/cache/db/lint.json");
    assert!(fs::read_to_string(&memo_path)
        .unwrap()
        .contains("gone.json"));
    fs::remove_file(dir.path().join("BP/entities/gone.json")).unwrap();
    let report = lint(dir.path(), request(dir.path())).await;
    assert!(report.diagnostics.is_empty(), "{:#?}", report.diagnostics);
    assert!(!fs::read_to_string(&memo_path)
        .unwrap()
        .contains("gone.json"));
}

#[tokio::test]
async fn unreferenced_entity_events_are_hints_the_keep_list_silences() {
    let dir = project(
        r#", "salp": { "check": { "usedElsewhere": ["BP/entities/cow.json#demo:external"] } }"#,
    );
    write(
        dir.path(),
        "BP/entities/cow.json",
        r#"{"format_version":"1.21.90","minecraft:entity":{"description":{"identifier":"demo:cow","is_spawnable":true,"is_summonable":true},"components":{},"events":{"demo:orphan":{},"demo:external":{},"demo:spawned":{}}}}"#,
    );
    write(
        dir.path(),
        "BP/spawn_rules/cow.json",
        r#"{"format_version":"1.8.0","minecraft:spawn_rules":{"description":{"identifier":"demo:cow","population_control":"animal"},"conditions":[{"minecraft:spawn_event":{"event":"demo:spawned"}}]}}"#,
    );
    let report = lint(dir.path(), request(dir.path())).await;
    let unreferenced: Vec<_> = report
        .diagnostics
        .iter()
        .filter(|diagnostic| diagnostic.rule == "std/entity/unreferenced-event")
        .collect();
    assert_eq!(unreferenced.len(), 1, "{:#?}", report.diagnostics);
    assert_eq!(unreferenced[0].severity, LintSeverity::Hint);
    assert!(unreferenced[0].message.contains("\"demo:orphan\""));
    assert_eq!(report.errors, 0, "{:#?}", report.diagnostics);
}

#[tokio::test]
async fn unreferenced_translation_keys_follow_other_files() {
    // Naming a key in the list is no use of it.
    let dir = project(
        r##", "salp": { "check": { "usedElsewhere": [
            "RP/texts/*.lang#item.demo:external.name",
            "!RP/texts/*.lang#item.demo:orphan.name"
        ] } }"##,
    );
    write(
        dir.path(),
        "RP/texts/en_US.lang",
        "item.apple.name=Apple\nitem.demo:sword.name=Sword\nitem.demo:orphan.name=Orphan\nitem.demo:external.name=External\n## salp-ignore std/lang/unreferenced-key: soon\nitem.demo:soon.name=Soon\n",
    );
    write(dir.path(), "RP/texts/languages.json", r#"["en_US"]"#);
    // Naming an item does not define it.
    write(
        dir.path(),
        "BP/functions/give.mcfunction",
        "give @s demo:sword\ngive @s demo:orphan\n",
    );
    let item = |name: &str| {
        write(
            dir.path(),
            "BP/items/item.json",
            &format!(
                r#"{{"format_version":"1.21.90","minecraft:item":{{"description":{{"identifier":"demo:{name}"}},"components":{{}}}}}}"#
            ),
        );
    };
    item("sword");
    let unreferenced = |report: &LintReport| {
        report
            .diagnostics
            .iter()
            .filter(|diagnostic| diagnostic.rule.starts_with("std/lang/"))
            .map(|diagnostic| {
                assert_eq!(diagnostic.severity, LintSeverity::Hint);
                assert_eq!(diagnostic.rule, "std/lang/unreferenced-key");
                diagnostic.message.clone()
            })
            .collect::<Vec<_>>()
    };
    let orphan = r#"No known use of translation key "item.demo:orphan.name"."#;
    let sword = r#"No known use of translation key "item.demo:sword.name"."#;
    let first = lint(dir.path(), request(dir.path())).await;
    assert_eq!(unreferenced(&first), [orphan], "{:#?}", first.diagnostics);
    // Cached findings of the unchanged `.lang` file follow the other file.
    item("orphan");
    let second = lint(dir.path(), request(dir.path())).await;
    assert_eq!(unreferenced(&second), [sword]);
    // A file with a syntax error may define what it names.
    write(
        dir.path(),
        "BP/items/broken.json",
        r#"{"minecraft:item":{"description":{"identifier":"demo:sword"},"components":{"a":}}}"#,
    );
    let broken = lint(dir.path(), request(dir.path())).await;
    assert!(
        unreferenced(&broken).is_empty(),
        "{:#?}",
        broken.diagnostics
    );
    std::fs::remove_file(dir.path().join("BP/items/broken.json")).unwrap();
    // Nothing is built here, so a generator may define anything.
    write(dir.path(), "BP/items/more.gen.ts", "export default [];\n");
    let third = lint(dir.path(), request(dir.path())).await;
    assert!(unreferenced(&third).is_empty(), "{:#?}", third.diagnostics);
    std::fs::remove_file(dir.path().join("BP/items/more.gen.ts")).unwrap();
    assert_eq!(
        unreferenced(&lint(dir.path(), request(dir.path())).await),
        [sword]
    );
    // So may a file only the project's own loader reads.
    let config = std::fs::read_to_string(dir.path().join("config.json")).unwrap();
    let mut config: serde_json::Value = serde_json::from_str(&config).unwrap();
    config["salp"]["build"]["loaders"] =
        serde_json::json!([{ "name": "gem", "include": ["BP/**/*.gem"] }]);
    write(dir.path(), "config.json", &config.to_string());
    write(dir.path(), "BP/items/ruby.gem", "ruby");
    let custom = lint(dir.path(), request(dir.path())).await;
    assert!(
        unreferenced(&custom).is_empty(),
        "{:#?}",
        custom.diagnostics
    );
}

#[tokio::test]
async fn unreferenced_assets_are_hints_on_every_run() {
    let dir =
        project(r#", "salp": { "check": { "usedElsewhere": ["RP/textures/entity/kept.png"] } }"#);
    write(
        dir.path(),
        "RP/entity/cow.json",
        r#"{"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:cow","textures":{"default":"textures/entity/cow"}}}}"#,
    );
    write(dir.path(), "RP/textures/entity/cow.png", "png");
    write(dir.path(), "RP/textures/entity/orphan.png", "png");
    write(dir.path(), "RP/textures/entity/kept.png", "png");
    let unused = |report: &LintReport| {
        report
            .diagnostics
            .iter()
            .filter(|diagnostic| diagnostic.rule == "std/asset/unreferenced")
            .map(|diagnostic| (diagnostic.path.clone().unwrap(), diagnostic.severity))
            .collect::<Vec<_>>()
    };
    let expected = vec![(
        "RP/textures/entity/orphan.png".to_owned(),
        LintSeverity::Hint,
    )];
    let first = lint(dir.path(), request(dir.path())).await;
    assert_eq!(unused(&first), expected, "{:#?}", first.diagnostics);
    // A fully cached run reports them too.
    let second = lint(dir.path(), request(dir.path())).await;
    assert_eq!(unused(&second), expected);
    assert_eq!(second.errors, 0, "{:#?}", second.diagnostics);
}

const ENTITY: &str = r#"{
  "format_version": "1.10.0",
  "minecraft:client_entity": {
    "description": {
      "identifier": "demo:cow", "animations": { "walk": "animation.humanoid.move" },
      "scripts": {
        IGNORE
        "pre_animation": ["variable.a = query.nope + math.nope(1);"],
        "animate": [{ "walk": "query.nope" }]
      }
    }
  }
}"#;

/// Rules and lines of the findings in `path`, leaving out hints.
fn found(report: &LintReport, path: &str) -> Vec<(String, u32)> {
    report
        .diagnostics
        .iter()
        .filter(|diagnostic| {
            diagnostic.path.as_deref() == Some(path) && diagnostic.severity != LintSeverity::Hint
        })
        .map(|diagnostic| {
            let line = diagnostic.range.map_or(0, |range| range.start.line);
            (diagnostic.rule.clone(), line)
        })
        .collect()
}

#[tokio::test]
async fn ignore_comments_silence_only_the_named_rules_and_refresh_cached_results() {
    let path = "RP/entity/cow.json";
    let dir = project("");
    let mut results = Vec::new();
    for ignore in [
        "",
        "// salp-ignore std/molang/unknown-query: added by an experiment",
        "// salp-ignore std/molang/*",
        "// salp-ignore std/molang/unknown-qurey",
        "",
    ] {
        write(dir.path(), path, &ENTITY.replace("IGNORE", ignore));
        let report = lint(dir.path(), request(dir.path())).await;
        let cached = lint(dir.path(), request(dir.path())).await;
        assert_eq!(cached.diagnostics, report.diagnostics);
        assert_eq!(cached.profile.cache_misses, 0);
        results.push(found(&report, path));
    }
    let rule = |name: &str, line: u32| (format!("std/{name}"), line);
    let all = vec![
        rule("molang/unknown-query", 7),
        rule("molang/unknown-math", 7),
        rule("molang/unknown-query", 8),
    ];
    assert_eq!(results[0], all);
    assert_eq!(results[1], all[1..]);
    assert_eq!(results[2], all[2..]);
    assert_eq!(
        results[3],
        [vec![rule("check/unused-ignore", 6)], all.clone()].concat()
    );
    assert_eq!(results[4], all);
}

#[tokio::test]
async fn ignore_comments_work_in_every_linted_language() {
    let dir = project("");
    let files = [
        (
            "BP/functions/bad.mcfunction",
            "# salp-ignore std/mcfunction/*: @s\nnotacommand\nnotacommand\n",
            "std/mcfunction/",
            2,
        ),
        (
            "RP/texts/en_US.lang",
            "## salp-ignore std/lang/duplicate-key: @s\na=1\n## salp-ignore std/lang/duplicate-key\na=2\na=3\n",
            "std/lang/duplicate-key",
            4,
        ),
        (
            "BP/scripts/main.ts",
            "// salp-ignore std/typescript/check\nexport const a: number = 'a';\nexport const b: number = 'b';\n",
            "std/typescript/check",
            2,
        ),
        (
            "RP/entity/cow.yaml",
            "format_version: 1.10.0\nminecraft:client_entity:\n  description:\n    identifier: demo:cow\n    # salp-ignore std/*\n    nope: 1\n    nada: 1\n",
            "std/",
            6,
        ),
    ];
    for (path, source, _, _) in &files {
        write(dir.path(), path, source);
    }
    let report = lint(dir.path(), request(dir.path())).await;
    for (path, _, rule, line) in files {
        let found = found(&report, path);
        let left: Vec<_> = found
            .iter()
            .filter(|(found, _)| found.starts_with(rule))
            .map(|(_, line)| *line)
            .collect();
        assert_eq!(left, [line], "{path}: {found:#?}");
        // The `.lang` file's first ignore has nothing to silence.
        let unused = found
            .iter()
            .filter(|(rule, _)| rule == "std/check/unused-ignore")
            .count();
        assert_eq!(unused, usize::from(path.ends_with(".lang")), "{path}");
    }
}

#[tokio::test]
async fn unused_ignores_wait_until_the_file_parses() {
    let dir = project("");
    let path = "BP/entities/broken.json";
    let ignore = "// salp-ignore-file std/json/*, std/molang/parse, later/rule\n";
    write(dir.path(), path, &format!("{ignore}{{\"broken\":"));
    let report = lint(dir.path(), request(dir.path())).await;
    assert_eq!(
        found(&report, path)
            .into_iter()
            .map(|(rule, _)| rule)
            .collect::<Vec<_>>(),
        // No extension `later` is installed, whatever else the file reports.
        ["std/check/unused-ignore", "std/json/syntax"]
    );
}

#[tokio::test]
async fn ignore_comments_cover_plugin_rules_and_unreferenced_files() {
    let dir = todo_rule_project(
        r#"/**
 * @param {string} _filePath
 * @param {string} source
 */
export function check(_filePath, source) {
  return [...source.matchAll(/TODO/g)].map(match => ({ message: "Remove TODO", start: match.index, end: match.index + 4 }));
}"#,
    );
    let functions = "BP/functions/todo.mcfunction";
    write(
        dir.path(),
        functions,
        "# salp-ignore todo/no-todo\nsay TODO\n# salp-ignore todo/no-tood\nsay TODO\n",
    );
    let table = "BP/loot_tables/orphan.json";
    let source = "// salp-ignore-file std/asset/unreferenced\n{ \"pools\": [] }";
    write(dir.path(), table, "{ \"pools\": [] }");
    let before = lint(dir.path(), request(dir.path())).await;
    assert!(rules(&before).contains(&"std/asset/unreferenced"));
    write(dir.path(), table, source);
    let report = lint(dir.path(), request(dir.path())).await;
    assert!(!rules(&report).contains(&"std/asset/unreferenced"));
    assert!(
        found(&report, table).is_empty(),
        "{:#?}",
        report.diagnostics
    );
    assert_eq!(
        found(&report, functions),
        [
            ("std/check/unused-ignore".to_owned(), 2),
            ("todo/no-todo".to_owned(), 3)
        ]
    );
}

#[tokio::test]
async fn ignores_for_missing_extensions_are_reported_once_in_every_file() {
    let dir = project("");
    let files = [
        // Only language rules, both kinds of rules, only extension rules.
        (
            "RP/entity/cow.json",
            ENTITY.replace("IGNORE", "// salp-ignore later/rule"),
            6,
        ),
        (
            "BP/functions/a.mcfunction",
            "# salp-ignore later/rule\nsay hi\n".to_owned(),
            0,
        ),
        (
            // Language rules do not read this spelling.
            "BP/functions/B.MCFUNCTION",
            "# salp-ignore later/rule\nsay hi\n".to_owned(),
            0,
        ),
        (
            "BP/notes.txt",
            "# salp-ignore later/rule\nhi\n".to_owned(),
            0,
        ),
    ];
    for (path, source, _) in &files {
        write(dir.path(), path, source);
    }
    write(
        dir.path(),
        "salp/extensions/todo/manifest.json",
        r#"{"id":"todo","name":"todo","version":"1.0.0","contributes":{"rules":[{"name":"none","path":"./none.js","severity":"error","files":["**/*.mcfunction","**/*.MCFUNCTION","**/*.txt"]}]}}"#,
    );
    write(
        dir.path(),
        "salp/extensions/todo/none.js",
        "export function check() { return []; }",
    );
    let unused = |report: &LintReport, path: &str| {
        found(report, path)
            .into_iter()
            .filter(|(rule, _)| rule == "std/check/unused-ignore")
            .map(|(_, line)| line)
            .collect::<Vec<_>>()
    };
    let missing = lint(dir.path(), request(dir.path())).await;
    for (path, _, line) in &files {
        assert_eq!(unused(&missing, path), [*line], "{path}");
    }

    // Extension rules alone report it too, from the same cached results.
    let mut plugin = request(dir.path());
    plugin.categories = vec![LintCategory::Plugin];
    let plugin = lint(dir.path(), plugin).await;
    assert_eq!(plugin.profile.cache_misses, 0);
    for (path, _, line) in &files[1..] {
        assert_eq!(unused(&plugin, path), [*line], "{path}");
    }

    // Installing the extension, here one without rules, refreshes cached
    // results; only files that extension rules check can then judge it.
    let manifest = "salp/extensions/later/manifest.json";
    write(
        dir.path(),
        manifest,
        r#"{"id":"later","name":"later","version":"1.0.0"}"#,
    );
    let installed = lint(dir.path(), request(dir.path())).await;
    assert!(unused(&installed, files[0].0).is_empty());
    assert_eq!(unused(&installed, files[1].0), [0]);
    assert_eq!(unused(&installed, files[2].0), [0]);
    assert_eq!(unused(&installed, files[3].0), [0]);

    fs::remove_dir_all(dir.path().join("salp/extensions/later")).unwrap();
    let removed = lint(dir.path(), request(dir.path())).await;
    assert_eq!(removed.diagnostics, missing.diagnostics);
}

#[tokio::test]
async fn config_json_is_checked_against_its_schema() {
    let clean = project(r#", "salp": { "profiles": { "beta": { "channel": "beta" } } }"#);
    let report = lint(clean.path(), request(clean.path())).await;
    assert!(rules(&report).is_empty(), "{:#?}", report.diagnostics);

    // The build only finds out once it exports.
    let bad = project(r#", "salp": { "profiles": { "beta": { "channel": "My Beta" } } }"#);
    let mut only_config = request(bad.path());
    only_config.paths = vec!["config.json".into()];
    let report = lint(bad.path(), only_config).await;
    let [finding] = &report.diagnostics[..] else {
        panic!("{:#?}", report.diagnostics);
    };
    assert!(finding.rule.starts_with("std/schema/"), "{finding:#?}");
    assert_eq!(finding.path.as_deref(), Some("config.json"));
}
