//! Exercise the actual CLI watcher, including startup failures and recovery.
use std::fs;
use std::path::PathBuf;
use std::process::{Child, Command};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// The CLI with no Minecraft install visible, so `minecraft` targets fall back
/// to the project folder instead of writing into this machine's `com.mojang`.
fn isolated(mut command: Command) -> Command {
    let home = std::env::temp_dir().join("salp-cli-tests-home");
    command
        .env("HOME", &home)
        .env("APPDATA", &home)
        .env("LOCALAPPDATA", &home)
        .env_remove("SALP_DATA_HOME")
        .env_remove("XDG_DATA_HOME")
        .env_remove("SALP_COM_MOJANG_PATH");
    command
}

const CONFIG: &str = r#"{"name":"watch-test","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}}"#;

struct WatchProject {
    directory: PathBuf,
    child: Option<Child>,
}

impl WatchProject {
    fn new() -> Self {
        // Parallel tests can read the same clock value (macOS has microsecond
        // resolution), so a per-process counter keeps their directories apart.
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let index = NEXT.fetch_add(1, Ordering::Relaxed);
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let directory =
            std::env::temp_dir().join(format!("salp-watch-{}-{index}-{nonce}", std::process::id()));
        fs::create_dir_all(directory.join("project/BP")).unwrap();
        Self {
            directory,
            child: None,
        }
    }

    fn root(&self) -> PathBuf {
        self.directory.join("project")
    }

    fn write(&self, path: &str, source: &str) {
        let path = self.root().join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, source).unwrap();
    }

    fn command(&self) -> Command {
        let mut command = isolated(Command::new(env!("CARGO_BIN_EXE_salp")));
        command.current_dir(self.root()).env("NO_COLOR", "1").env(
            "SALP_BEDROCK_DATA",
            salp_bedrock_data::checkout::default_bundle_directory()
                .join(salp_bedrock_data::BEDROCK_BUNDLE_NAME),
        );
        command
    }

    fn start(&mut self) {
        self.start_with(&["dev", "--config", "custom.json"]);
    }

    fn start_with(&mut self, args: &[&str]) {
        let log = fs::File::create(self.directory.join("stderr.log")).unwrap();
        let output = fs::File::create(self.directory.join("stdout.log")).unwrap();
        self.child = Some(
            self.command()
                .args(args)
                .stdout(output)
                .stderr(log)
                .spawn()
                .unwrap(),
        );
        self.wait_log("Watching", 1);
    }

    fn log(&self) -> String {
        format!(
            "{}\n{}",
            fs::read_to_string(self.directory.join("stderr.log")).unwrap_or_default(),
            fs::read_to_string(self.directory.join("stdout.log")).unwrap_or_default()
        )
    }

    #[track_caller]
    fn wait(&mut self, condition: impl Fn(&Self) -> bool) {
        let caller = std::panic::Location::caller();
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            assert!(
                self.child.as_mut().unwrap().try_wait().unwrap().is_none(),
                "watcher exited: {}",
                self.log()
            );
            if condition(self) {
                return;
            }
            assert!(
                Instant::now() < deadline,
                "watcher timed out at {caller}: {}",
                self.log()
            );
            std::thread::sleep(Duration::from_millis(25));
        }
    }

    fn wait_log(&mut self, message: &str, count: usize) {
        self.wait(|project| project.log().matches(message).count() >= count);
    }

    /// Wait for loader output, which development builds pretty-print.
    fn wait_json(&mut self, path: &str, expected: serde_json::Value) {
        self.wait(|project| {
            fs::read_to_string(project.root().join(path))
                .ok()
                .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
                .is_some_and(|value| value == expected)
        });
    }

    fn wait_output(&mut self, path: &str, expected: &str) {
        self.wait(|project| {
            fs::read_to_string(project.root().join(path)).is_ok_and(|s| s == expected)
        });
    }
}

/// As when the program that started it ends, or `head` has all it wants.
#[cfg(unix)]
#[test]
fn watchers_end_once_nobody_reads_them() {
    for args in [
        &["dev", "--config", "custom.json"][..],
        &["export", "--watch", "--config", "custom.json"],
    ] {
        let project = WatchProject::new();
        project.write("custom.json", CONFIG);
        project.write(
            "BP/manifest.json",
            r#"{"format_version":2,"header":{"name":"T","uuid":"aaaaaaaa-0000-0000-0000-000000000001","version":[1,0,0]},"modules":[{"type":"data","uuid":"bbbbbbbb-0000-0000-0000-000000000001","version":[1,0,0]}]}"#,
        );
        let log = fs::File::create(project.directory.join("stderr.log")).unwrap();
        let mut child = project
            .command()
            .args(args)
            .stdout(std::process::Stdio::piped())
            .stderr(log)
            .spawn()
            .unwrap();
        let reader = child.stdout.take().unwrap();
        let deadline = Instant::now() + Duration::from_secs(20);
        while !project.log().contains("Watching") && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(25));
        }
        // It printed all it has for now, and only waits.
        std::thread::sleep(Duration::from_millis(500));
        let running = child.try_wait().unwrap().is_none();
        drop(reader);
        let deadline = Instant::now() + Duration::from_secs(10);
        let status = loop {
            if let Some(status) = child.try_wait().unwrap() {
                break Some(status);
            }
            if Instant::now() > deadline {
                child.kill().unwrap();
                child.wait().unwrap();
                break None;
            }
            std::thread::sleep(Duration::from_millis(25));
        };
        assert!(running, "{args:?}: {}", project.log());
        let code = status.and_then(|status| status.code());
        assert_eq!(code, Some(1), "{args:?}: {}", project.log());
    }
}

#[test]
fn lint_watch_reports_errors_then_recovers_with_json_lines() {
    let mut project = WatchProject::new();
    project.write("config.json", r#"{"name":"lint-watch","namespace":"test","targetVersion":"1.21.44","packs":{"behaviorPack":"BP"}}"#);
    project.write("BP/a.json", "{");
    project.start_with(&["check", "--watch", "--json", "--category", "language"]);
    project.wait(|project| {
        project
            .log()
            .lines()
            .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
            .any(|report| report["errors"].as_u64().unwrap_or(0) > 0)
    });
    project.write("BP/a.json", r#"{"value":1}"#);
    project.wait(|project| {
        project
            .log()
            .lines()
            .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
            .any(|report| report["errors"] == 0)
    });
}

#[test]
fn lint_watch_rechecks_edits_in_a_former_output_folder() {
    let mut project = WatchProject::new();
    project.write("config.json",r#"{"name":"watch","packs":{"behaviorPack":"BP"},"salp":{"profiles":{"release":{"target":"generated"}}}}"#);
    project.write("generated/a.json", "{ broken");
    project.start_with(&["check", "--watch", "--json", "--category", "language"]);
    project.write("config.json",r#"{"name":"watch","packs":{"behaviorPack":"generated"},"salp":{"profiles":{"release":{"target":"dist"}}}}"#);
    // Wait for a diagnostic from the new pack, then edit only that file.
    project.wait_log("generated/a.json", 1);
    project.write("generated/a.json", r#"{"value":2}"#);
    project.wait(|project| {
        project
            .log()
            .lines()
            .rev()
            .find_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
            .is_some_and(|report| report["errors"] == 0)
    });
}

#[test]
fn lint_watch_reports_invalid_configuration_and_recovers_with_json_lines() {
    let mut project = WatchProject::new();
    project.write("config.json", "{");
    project.write("BP/main.mcfunction", "say hello\n");
    project.start_with(&["check", "--watch", "--json", "--category", "language"]);
    let reports = |project: &WatchProject| {
        fs::read_to_string(project.directory.join("stdout.log"))
            .unwrap_or_default()
            .lines()
            .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
            .collect::<Vec<_>>()
    };
    project.wait(|project| {
        reports(project).iter().any(|report| {
            report["errors"].as_u64().is_some_and(|errors| errors > 0)
                || (report["command"] == "check"
                    && report["success"] == false
                    && report["error"]["message"].is_string())
        })
    });
    project.write("config.json", CONFIG);
    project.wait(|project| {
        reports(project).iter().any(|report| {
            report["errors"] == 0
                && report["filesChecked"]
                    .as_u64()
                    .is_some_and(|files| files > 0)
        })
    });
    assert!(reports(&project).len() >= 2);
}

#[test]
fn lint_watch_keeps_its_project_when_configuration_is_removed() {
    let mut project = WatchProject::new();
    // A missing child config must not redirect --fix to this ancestor project.
    fs::create_dir_all(project.directory.join("BP")).unwrap();
    fs::write(project.directory.join("config.json"), CONFIG).unwrap();
    fs::write(
        project.directory.join("BP/parent.mcfunction"),
        "say parent\n",
    )
    .unwrap();
    let parent_ignore = "parent-only\n";
    fs::write(project.directory.join(".gitignore"), parent_ignore).unwrap();
    project.write("config.json", CONFIG);
    project.write(".gitignore", "target/\n");
    project.write("BP/main.mcfunction", "say child\n");
    project.start_with(&["check", "--watch", "--json", "--fix"]);
    let reports = |project: &WatchProject| {
        fs::read_to_string(project.directory.join("stdout.log"))
            .unwrap_or_default()
            .lines()
            .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
            .collect::<Vec<_>>()
    };
    let initial_reports = reports(&project).len();
    fs::remove_file(project.root().join("config.json")).unwrap();
    project.wait(|project| {
        let reports = reports(project);
        reports.len() > initial_reports
            && reports.last().is_some_and(|report| {
                report["command"] == "check"
                    && report["success"] == false
                    && report["error"]["message"]
                        .as_str()
                        .is_some_and(|message| message.contains("config.json is missing"))
            })
    });
    assert_eq!(
        fs::read_to_string(project.directory.join(".gitignore")).unwrap(),
        parent_ignore
    );
    let missing_reports = reports(&project).len();
    project.write("config.json", CONFIG);
    project.wait(|project| {
        let reports = reports(project);
        reports.len() > missing_reports
            && reports.last().is_some_and(|report| {
                report["filesChecked"]
                    .as_u64()
                    .is_some_and(|files| files > 0)
            })
    });
    assert_eq!(
        fs::read_to_string(project.directory.join(".gitignore")).unwrap(),
        parent_ignore
    );
}

#[test]
fn dev_json_reports_initial_failure_and_recovery() {
    let mut project = WatchProject::new();
    project.write("custom.json", CONFIG);
    project.write("BP/a.json", "{");
    project.start_with(&["dev", "--config", "custom.json", "--json"]);
    project.wait(|project| {
        project
            .log()
            .lines()
            .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
            .any(|report| report["success"] == false)
    });
    project.write("BP/a.json", r#"{"value":1}"#);
    project.wait(|project| {
        project
            .log()
            .lines()
            .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
            .any(|report| report["success"] == true)
    });
}

impl Drop for WatchProject {
    fn drop(&mut self) {
        if let Some(child) = &mut self.child {
            let _ = child.kill();
            let _ = child.wait();
        }
        let _ = fs::remove_dir_all(&self.directory);
    }
}

#[test]
fn dev_recovers_from_initial_and_incremental_source_errors() {
    let mut project = WatchProject::new();
    project.write("custom.json", CONFIG);
    project.write("BP/a.json", "{");
    project.start();
    project.wait_log("waiting for the next change to retry", 1);
    project.write("BP/a.json", r#"{"value":1}"#);
    project.wait_output("target/packs/BP/a.json", r#"{"value":1}"#);
    project.write("BP/a.json", "{");
    project.wait_log("waiting for the next change to retry", 2);
    assert_eq!(
        fs::read_to_string(project.root().join("target/packs/BP/a.json")).unwrap(),
        r#"{"value":1}"#
    );
    project.write("BP/a.json", r#"{"value":2}"#);
    project.wait_output("target/packs/BP/a.json", r#"{"value":2}"#);
    fs::remove_file(project.root().join("BP/a.json")).unwrap();
    project.wait(|p| !p.root().join("target/packs/BP/a.json").exists());
}

#[test]
fn dev_follows_directory_renames() {
    let mut project = WatchProject::new();
    project.write("custom.json", CONFIG);
    project.write("BP/old/a.json", r#"{"value":1}"#);
    project.start();
    project.wait_output("target/packs/BP/old/a.json", r#"{"value":1}"#);
    fs::rename(project.root().join("BP/old"), project.root().join("BP/new")).unwrap();
    project.wait_output("target/packs/BP/new/a.json", r#"{"value":1}"#);
    project.wait(|p| !p.root().join("target/packs/BP/old/a.json").exists());
}

#[test]
fn dev_recovers_from_missing_and_invalid_config_with_a_new_target() {
    let mut project = WatchProject::new();
    project.write("BP/a.json", r#"{"value":1}"#);
    project.start();
    project.wait_log("waiting for the next change to retry", 1);
    project.write("custom.json", CONFIG);
    project.wait_output("target/packs/BP/a.json", r#"{"value":1}"#);
    project.write("custom.json", "{");
    project.wait_log("waiting for the next change to retry", 2);
    let mut config: serde_json::Value = serde_json::from_str(CONFIG).unwrap();
    config["salp"]["profiles"] = serde_json::json!({"dev":{"target":"other-output"}});
    project.write("custom.json", &config.to_string());
    project.wait_output("other-output/BP/a.json", r#"{"value":1}"#);
    project.write("BP/a.json", r#"{"value":2}"#);
    project.wait_output("other-output/BP/a.json", r#"{"value":2}"#);
}

#[test]
fn dev_recovers_from_initial_plugin_errors_and_failed_reopens() {
    let mut project = WatchProject::new();
    let mut config: serde_json::Value = serde_json::from_str(CONFIG).unwrap();
    config["salp"]["build"]["loaders"]
        .as_array_mut()
        .unwrap()
        .push(serde_json::json!({"name":"hello","include":["**/*.hello"]}));
    project.write("custom.json", &config.to_string());
    project.write(
        "salp/extensions/test/manifest.json",
        r#"{"id":"test","name":"test","version":"1.0.0","contributes":{"loaders":[{"name":"hello","path":"./loader.js"}]}}"#,
    );
    project.write("salp/extensions/test/loader.js", "export function load(");
    project.write("BP/a.hello", "one");
    project.write("BP/b.json", r#"{"value":1}"#);
    project.start();
    project.wait_log("waiting for the next change to retry", 1);
    project.write("salp/extensions/test/loader.js", "export function load(path, raw) { return {value: raw}; } export function outputPath(path) { return path.replace('.hello', '.json'); }");
    project.wait_json(
        "target/packs/BP/a.json",
        serde_json::json!({"value": "one"}),
    );
    project.write("salp/extensions/test/loader.js", "export function load(");
    project.wait_log("waiting for the next change to retry", 2);
    // A repaired plugin can still fail its first build. The following source
    // edit must retry opening, even though it is not a plugin/config change.
    project.write("BP/b.json", "{");
    project.write("salp/extensions/test/loader.js", "export function load(path, raw) { return {updated: raw}; } export function outputPath(path) { return path.replace('.hello', '.json'); }");
    project.wait_log("waiting for the next change to retry", 3);
    project.write("BP/b.json", r#"{"value":2}"#);
    project.wait_json(
        "target/packs/BP/a.json",
        serde_json::json!({"updated": "one"}),
    );
    project.wait_output("target/packs/BP/b.json", r#"{"value":2}"#);
}

#[test]
fn dev_once_exits_after_success_or_failure() {
    let project = WatchProject::new();
    project.write("custom.json", CONFIG);
    project.write("BP/a.json", r#"{"value":1}"#);
    for (source, success) in [(r#"{"value":1}"#, true), ("{", false)] {
        project.write("BP/a.json", source);
        let output = project
            .command()
            .args(["dev", "--once", "--config", "custom.json"])
            .output()
            .unwrap();
        assert_eq!(
            output.status.success(),
            success,
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(!String::from_utf8_lossy(&output.stderr).contains("Watching"));
    }
}

#[test]
fn dev_incrementally_bundles_npm_and_recovers_when_a_missing_package_is_added() {
    let mut project = WatchProject::new();
    project.write("custom.json", r#"{"name":"scripts","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]},{"name":"script","include":["**/*.ts"]}]}}}"#);
    project.write(
        "BP/manifest.json",
        r#"{"modules":[{"type":"script","entry":"scripts/main.js"}]}"#,
    );
    project.write(
        "BP/scripts/main.ts",
        "import {value} from 'demo'; export const result = value;",
    );
    project.write("BP/entity.json", r#"{"value":1}"#);
    project.write(
        "node_modules/demo/package.json",
        r#"{"exports":"./index.js"}"#,
    );
    project.write("node_modules/demo/index.js", "export const value = 41;");
    project.start();
    let target = "target/packs/BP/scripts/main.js";
    project
        .wait(|p| fs::read_to_string(p.root().join(target)).is_ok_and(|code| code.contains("41")));
    let initial_bundle = fs::read(project.root().join(target)).unwrap();
    project.write("BP/entity.json", r#"{"value":2}"#);
    project.wait_output("target/packs/BP/entity.json", r#"{"value":2}"#);
    // Native watchers can report parent-directory changes in the same batch,
    // so processed counts vary by platform. Assert the observable result here;
    // script_bundle's session tests check exact incremental work separately.
    assert_eq!(
        fs::read(project.root().join(target)).unwrap(),
        initial_bundle
    );
    project.write("node_modules/demo/index.js", "export const value = 42;");
    project
        .wait(|p| fs::read_to_string(p.root().join(target)).is_ok_and(|code| code.contains("42")));
    let successful = fs::read_to_string(project.root().join(target)).unwrap();
    project.write(
        "BP/scripts/main.ts",
        "import {value} from 'other'; export const result = value;",
    );
    project.wait_log("cannot resolve", 1);
    assert_eq!(
        fs::read_to_string(project.root().join(target)).unwrap(),
        successful
    );
    project.write(
        "node_modules/other/package.json",
        r#"{"exports":"./index.js"}"#,
    );
    project.write("node_modules/other/index.js", "export const value = 51;");
    project
        .wait(|p| fs::read_to_string(p.root().join(target)).is_ok_and(|code| code.contains("51")));
}

fn export_project() -> WatchProject {
    let project = WatchProject::new();
    project.write("config.json", CONFIG);
    project.write(
        "BP/manifest.json",
        r#"{"format_version":2,"header":{"name":"BP","description":"","uuid":"11111111-1111-4111-8111-111111111111","version":[1,0,0],"min_engine_version":[1,21,0]},"modules":[{"type":"data","uuid":"22222222-2222-4222-8222-222222222222","version":[1,0,0]}]}"#,
    );
    project.write("BP/a.json", r#"{"value":1}"#);
    project
}

#[test]
fn export_watch_does_not_reserve_another_version_for_its_own_history() {
    let mut project = export_project();
    project.start_with(&[
        "export",
        "--watch",
        "--json",
        "--no-cache",
        "--output",
        "target/watch.mcaddon",
        "--channel",
        "test",
        "--state",
        "history.json",
    ]);
    let state = project.root().join("history.json");
    let first = fs::read(&state).unwrap();
    // Allow several watcher debounce intervals without a source edit.
    std::thread::sleep(Duration::from_secs(1));
    assert!(fs::read(&state).unwrap() == first, "{}", project.log());
    project.write("BP/a.json", r#"{"value":2}"#);
    project.wait(|_| fs::read(&state).is_ok_and(|next| next != first));
}

/// The system can report files that nobody changed: ones written right before
/// the watcher started, or all of them once it lost track.
#[test]
fn export_watch_keeps_the_version_when_no_content_changed() {
    let mut project = export_project();
    project.start_with(&[
        "export",
        "--watch",
        "--json",
        "--no-cache",
        "--channel",
        "test",
        "--state",
        "history.json",
    ]);
    let state = project.root().join("history.json");
    let first = fs::read(&state).unwrap();
    let export = r#""command":"export""#;
    let exports = project.log().matches(export).count();
    project.write("BP/a.json", r#"{"value":1}"#);
    project.wait_log(export, exports + 1);
    assert!(fs::read(&state).unwrap() == first, "{}", project.log());
    project.write("BP/a.json", r#"{"value":2}"#);
    project.wait(|_| fs::read(&state).is_ok_and(|next| next != first));
}

#[test]
fn export_watch_rewrites_the_archive_after_each_change_and_recovers_from_errors() {
    let mut project = export_project();
    let state = project.directory.join("authority.json");
    project.start_with(&[
        "export",
        "--watch",
        "--json",
        "--output",
        "target/watch.mcaddon",
        "--channel",
        "test",
        "--state",
        state.to_str().unwrap(),
    ]);
    let archived = |project: &WatchProject| {
        fs::read(project.root().join("target/watch.mcaddon"))
            .ok()
            .and_then(|bytes| salp_export::extract_zip_entries(&bytes).ok())
            .and_then(|entries| {
                entries
                    .into_iter()
                    .find(|(path, _)| path.as_str() == "BP/a.json")
                    .and_then(|(_, bytes)| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
            })
    };
    project.wait(|project| archived(project) == Some(serde_json::json!({"value": 1})));
    project.write("BP/a.json", "{");
    project.wait(|project| {
        fs::read_to_string(project.directory.join("stdout.log"))
            .unwrap_or_default()
            .lines()
            .filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
            .any(|report| report["command"] == "export" && report["success"] == false)
    });
    project.write("BP/a.json", r#"{"value":2}"#);
    project.wait(|project| archived(project) == Some(serde_json::json!({"value": 2})));
}

#[test]
fn dev_builds_a_draft_and_follows_its_folder() {
    let mut project = WatchProject::new();
    project.write("custom.json", CONFIG);
    project.write("BP/a.json", r#"{"value":1}"#);
    project.write("BP/b.json", r#"{"value":1}"#);
    let run = |project: &WatchProject, args: &[&str]| {
        let output = project
            .command()
            .args(args)
            .args(["--config", "custom.json"])
            .output()
            .unwrap();
        assert!(output.status.success(), "{output:?}");
        String::from_utf8(output.stdout).unwrap()
    };
    run(&project, &["draft", "new", "Moth Boss"]);
    let folder = PathBuf::from(run(&project, &["draft", "path", "moth-boss"]).trim());
    fs::write(folder.join("BP/a.json"), r#"{"value":2}"#).unwrap();
    project.start_with(&[
        "dev",
        "--draft",
        "moth_boss",
        "--config",
        "custom.json",
        "--target",
        "out",
    ]);
    let built = |project: &WatchProject, name: &str| {
        let out = project.root().join("out");
        walk(&out)
            .into_iter()
            .find(|path| path.ends_with(name))
            .and_then(|path| fs::read_to_string(path).ok())
            .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
            .map(|value| value["value"].clone())
    };
    project.wait(|project| built(project, "a.json") == Some(2.into()));
    // The folder and the project both feed the draft.
    fs::write(folder.join("BP/a.json"), r#"{"value":3}"#).unwrap();
    project.wait(|project| built(project, "a.json") == Some(3.into()));
    project.write("BP/b.json", r#"{"value":4}"#);
    project.wait(|project| built(project, "b.json") == Some(4.into()));
    let source =
        |project: &WatchProject| fs::read_to_string(project.root().join("BP/a.json")).unwrap();
    assert_eq!(source(&project), r#"{"value":1}"#);
    run(&project, &["draft", "keep", "moth_boss"]);
    assert_eq!(source(&project), r#"{"value":3}"#);
    assert!(!folder.exists());
}

fn walk(folder: &std::path::Path) -> Vec<PathBuf> {
    fs::read_dir(folder)
        .into_iter()
        .flatten()
        .flatten()
        .flat_map(|entry| match entry.path() {
            path if path.is_dir() => walk(&path),
            path => vec![path],
        })
        .collect()
}

/// The body `GET path` answers with on this computer.
fn get(port: &str, path: &str) -> Vec<u8> {
    use std::io::{Read, Write};
    let mut stream = std::net::TcpStream::connect(format!("127.0.0.1:{port}")).unwrap();
    write!(stream, "GET {path} HTTP/1.1\r\nHost: test\r\n\r\n").unwrap();
    let mut response = Vec::new();
    stream.read_to_end(&mut response).unwrap();
    let head = response
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .unwrap();
    response.split_off(head + 4)
}

#[test]
fn dev_offers_each_changed_build_to_devices() {
    let mut project = WatchProject::new();
    project.write("custom.json", CONFIG);
    project.write("BP/manifest.json", r#"{"format_version":2,"header":{"name":"Demo","description":"","uuid":"11111111-1111-4111-8111-111111111111","version":[1,0,0],"min_engine_version":[1,21,0]},"modules":[{"type":"data","uuid":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","version":[1,0,0]}]}"#);
    project.write("BP/a.json", r#"{"value":1}"#);
    project.start_with(&["dev", "--config", "custom.json", "--target", "device"]);
    let log = project.log();
    if log.contains("isn't on a network") {
        return;
    }
    let address = log
        .split_whitespace()
        .find_map(|word| word.strip_prefix("http://"))
        .unwrap_or_else(|| panic!("no address: {log}"));
    let (host, token) = address.split_once('/').unwrap();
    let port = host.rsplit_once(':').unwrap().1;
    let download = || {
        let page = String::from_utf8(get(port, &format!("/{token}"))).unwrap();
        let file = page.split("href=\"files/").nth(1).unwrap();
        let file = file.split('"').next().unwrap().to_owned();
        assert!(file.ends_with(".mcaddon"), "{file}");
        assert!(get(port, &format!("/{token}files/{file}")).starts_with(b"PK"));
        file
    };
    let first = download();
    // Saving without a change builds again, but devices keep what they have.
    project.write("BP/a.json", r#"{"value":1}"#);
    project.wait_log("Build up to date", 1);
    assert_eq!(download(), first);
    project.write("BP/a.json", r#"{"value":2}"#);
    project.wait_log("is ready to download", 1);
    assert_ne!(download(), first);
}
