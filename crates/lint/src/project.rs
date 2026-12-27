//! Project setup rules (`std/config/*`, `std/doctor/*`).

use camino::{Utf8Path, Utf8PathBuf};
use salp_fs::{ProjectFs, ProjectFsExt};
use salp_project_config::{LoaderConfig, ProjectConfig, ProjectConfigError, RuleSeverity};
use salp_protocol::{LintCategory, LintDiagnostic, LintFix, LintSeverity, LintTextEdit};

use crate::text::TextMap;
use crate::Sources;

pub(crate) const CONFIG_PATH: &str = "config.json";
const GITIGNORE_PATH: &str = ".gitignore";
/// `salp/.local` ignores itself (`salp_fs::layout::IGNORE_FILE`); only build output
/// needs a project entry.
const GITIGNORE_ENTRIES: [&str; 1] = ["target/"];

/// A project rule finding before `salp.check.rules` severity resolution.
pub(crate) struct ProjectFinding {
    pub(crate) rule: &'static str,
    pub(crate) default: RuleSeverity,
    pub(crate) diagnostic: LintDiagnostic,
}

fn finding(
    rule: &'static str,
    default: RuleSeverity,
    path: Option<&str>,
    message: impl Into<String>,
    help: Option<&str>,
) -> ProjectFinding {
    ProjectFinding {
        rule,
        default,
        diagnostic: LintDiagnostic {
            rule: rule.into(),
            category: LintCategory::Project,
            severity: LintSeverity::Error,
            path: path.map(str::to_owned),
            message: message.into(),
            help: help.map(str::to_owned),
            range: None,
            fixes: Vec::new(),
        },
    }
}

/// `config.json` could not be parsed: every other rule depends on it.
pub(crate) fn invalid_config(source: &str, error: &ProjectConfigError) -> LintDiagnostic {
    let map = TextMap::new(source);
    LintDiagnostic {
        rule: "std/config/invalid".into(),
        category: LintCategory::Project,
        severity: LintSeverity::Error,
        path: Some(CONFIG_PATH.into()),
        message: error.message.clone(),
        help: Some("fix config.json; other rules run once it is valid".into()),
        range: error
            .span
            .map(|span| map.range(span.offset(), span.offset() + span.len())),
        fixes: Vec::new(),
    }
}

pub(crate) async fn project_rules(
    fs: &dyn ProjectFs,
    sources: &Sources,
    config_source: &str,
    config: &ProjectConfig,
    originals: &mut crate::fix::Originals,
) -> Vec<ProjectFinding> {
    let config_map = TextMap::new(config_source);
    let config_range = |pointer: &str| {
        salp_json::json_pointer_range(config_source, pointer)
            .map(|range| config_map.range(range.start, range.end))
    };
    let mut findings = Vec::new();

    for (id, path) in &config.packs {
        let pack = Utf8Path::new(path.trim_start_matches("./"));
        let pointer = format!("/packs/{}", id.replace('~', "~0").replace('/', "~1"));
        if !fs.exists(pack).await.unwrap_or(false) {
            let mut item = finding(
                "std/doctor/missing-pack",
                RuleSeverity::Error,
                Some(CONFIG_PATH),
                format!("pack `{id}` points to missing directory `{path}`"),
                Some("create the directory or fix the path under `packs`"),
            );
            item.diagnostic.range = config_range(&pointer);
            findings.push(item);
            continue;
        }
        if !fs
            .exists(&pack.join("manifest.json"))
            .await
            .unwrap_or(false)
        {
            let mut item = finding(
                "std/doctor/missing-manifest",
                RuleSeverity::Warning,
                Some(CONFIG_PATH),
                format!("pack `{id}` at `{path}` has no manifest.json"),
                Some("Minecraft ignores packs without a manifest.json"),
            );
            item.diagnostic.range = config_range(&pointer);
            findings.push(item);
        }
    }

    if config
        .salp
        .build
        .loaders
        .iter()
        .flatten()
        .all(LoaderConfig::bundles)
    {
        scripts_without_module(fs, sources, config, &mut findings).await;
    }

    if config.namespace.is_none() {
        findings.push(finding(
            "std/doctor/missing-namespace",
            RuleSeverity::Error,
            Some(CONFIG_PATH),
            "add `namespace` to config.json for Bedrock schema data",
            None,
        ));
    }
    if config.target_version.is_none() {
        findings.push(finding(
            "std/doctor/missing-target-version",
            RuleSeverity::Error,
            Some(CONFIG_PATH),
            "add `targetVersion` to config.json for Bedrock schema data",
            None,
        ));
    }

    let original = sources.read_text(fs, GITIGNORE_PATH).await;
    if original.is_none()
        && !fs
            .is_free(Utf8Path::new(GITIGNORE_PATH))
            .await
            .unwrap_or(false)
    {
        findings.push(finding(
            "std/doctor/gitignore",
            RuleSeverity::Warning,
            Some(GITIGNORE_PATH),
            "could not read `.gitignore` as UTF-8",
            None,
        ));
        return findings;
    }
    let ignore = original.as_deref().unwrap_or_default();
    let missing: Vec<_> = GITIGNORE_ENTRIES
        .into_iter()
        .filter(|entry| !ignore.lines().any(|line| line.trim() == *entry))
        .collect();
    if !missing.is_empty() {
        let mut addition = String::new();
        if !ignore.is_empty() && !ignore.ends_with('\n') {
            addition.push('\n');
        }
        for entry in &missing {
            addition.push_str(entry);
            addition.push('\n');
        }
        originals.insert(
            (LintCategory::Project, GITIGNORE_PATH.into()),
            original.as_deref().map(crate::content_hash),
        );
        let end = TextMap::new(ignore).range(ignore.len(), ignore.len());
        let mut item = finding(
            "std/doctor/gitignore",
            RuleSeverity::Warning,
            Some(GITIGNORE_PATH),
            format!(
                "`.gitignore` should include {}",
                missing
                    .iter()
                    .map(|entry| format!("`{entry}`"))
                    .collect::<Vec<_>>()
                    .join(" and ")
            ),
            None,
        );
        item.diagnostic.fixes.push(LintFix {
            title: "Add Salp's build output to .gitignore".into(),
            safe: true,
            edits: vec![LintTextEdit {
                path: GITIGNORE_PATH.into(),
                range: end,
                new_text: addition,
            }],
        });
        findings.push(item);
    }

    findings
}

/// Script extensions Minecraft or a build turns into a script it can run.
const SCRIPT_EXTENSIONS: [&str; 4] = ["js", "mjs", "ts", "mts"];

/// A file of `scripts/` that runs in the game, not a declaration or a
/// generator, which runs in builds.
fn is_game_script(path: &Utf8Path, pack: &Utf8Path) -> bool {
    path.starts_with(pack.join("scripts"))
        && is_script(path)
        && !path
            .file_stem()
            .is_some_and(|stem| stem.ends_with(".d") || stem.ends_with(".gen"))
}

fn is_script(path: &Utf8Path) -> bool {
    path.extension()
        .is_some_and(|extension| SCRIPT_EXTENSIONS.contains(&extension))
}

/// The byte range of `modules` in a manifest that runs no script; `None` when
/// one does, or a build may add one.
fn modules_without_script(manifest: &str) -> Option<std::ops::Range<usize>> {
    if salp_json::parse_top_level_comment(manifest).is_ok_and(|statements| !statements.is_empty()) {
        return None;
    }
    let document = salp_json::JsonDocument::parse_tolerant(manifest, None).ok()?;
    let kinds = document
        .root()?
        .get("modules")?
        .as_array()?
        .iter()
        .filter_map(|module| module.get("type")?.as_str())
        .collect::<Vec<_>>();
    (kinds.contains(&"data")
        && !kinds
            .iter()
            .any(|kind| ["script", "javascript"].contains(kind)))
    .then(|| salp_json::json_pointer_range(manifest, "/modules"))?
}

/// Whether `source` names `script` in an import, judged by the end of the path
/// alone: it's better to miss a script that never runs than to report one
/// something uses.
fn mentions_script(source: &str, script: &Utf8Path) -> bool {
    let stem = script.file_stem();
    // An import may name only the folder of an `index`.
    let folder = script
        .parent()
        .and_then(Utf8Path::file_name)
        .filter(|_| stem == Some("index"));
    stem.into_iter().chain(folder).any(|name| {
        source.match_indices(name).any(|(start, _)| {
            let rest = &source[start + name.len()..];
            let rest = SCRIPT_EXTENSIONS
                .iter()
                .find_map(|extension| rest.strip_prefix('.')?.strip_prefix(extension))
                .unwrap_or(rest);
            source[..start].ends_with(['/', '"', '\'', '`']) && rest.starts_with(['"', '\'', '`'])
        })
    })
}

/// One finding per behavior pack whose scripts never run because its manifest
/// has no script module, as builds warn. Scripts that a script elsewhere in the
/// project imports are in use, and so is everything those import.
async fn scripts_without_module(
    fs: &dyn ProjectFs,
    sources: &Sources,
    config: &ProjectConfig,
    findings: &mut Vec<ProjectFinding>,
) {
    let mut packs = Vec::new();
    for root in config.packs.values() {
        let pack = Utf8PathBuf::from(crate::normalize_path(root));
        let path = salp_fs::project_child(&pack, "manifest.json");
        let Some(manifest) = sources.read_text(fs, path.as_str()).await else {
            continue;
        };
        if let Some(modules) = modules_without_script(&manifest) {
            let range = TextMap::new(&manifest).range(modules.start, modules.end);
            packs.push((pack, path, range, Vec::new()));
        }
    }
    if packs.is_empty() {
        return;
    }
    let Ok(files) = salp_workspace::discover_source_files(fs, config).await else {
        return;
    };
    let mut importers = Vec::new();
    for path in files.into_iter().filter(|path| is_script(path)) {
        match packs
            .iter_mut()
            .find(|(pack, ..)| is_game_script(&path, pack))
        {
            Some((_, _, _, scripts)) => scripts.push(path),
            None => importers.push(path),
        }
    }
    if packs.iter().all(|(_, _, _, scripts)| scripts.is_empty()) {
        return;
    }
    while let Some(importer) = importers.pop() {
        let Some(source) = sources.read_text(fs, importer.as_str()).await else {
            continue;
        };
        for (_, _, _, scripts) in &mut packs {
            importers.extend(scripts.extract_if(.., |script| mentions_script(&source, script)));
        }
    }
    for (_, manifest, range, scripts) in packs {
        let Some(first) = scripts.first() else {
            continue;
        };
        let what = match scripts.len() {
            1 => format!("`{first}` never runs"),
            2 => format!("`{first}` and 1 other script never run"),
            count => format!("`{first}` and {} other scripts never run", count - 1),
        };
        let mut item = finding(
            "std/doctor/missing-script-module",
            RuleSeverity::Warning,
            Some(manifest.as_str()),
            format!("{what}: this manifest has no script module"),
            Some(
                "change the `data` module to `\"type\": \"script\"` and give it `\"language\": \"javascript\"` and the script to start as its `entry`, such as `scripts/main.js`",
            ),
        );
        item.diagnostic.range = Some(range);
        findings.push(item);
    }
}
