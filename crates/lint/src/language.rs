//! Shared analysis findings converted to lint report diagnostics.

use salp_analysis::FileFindings;
use salp_analysis::Severity;
use salp_project_config::keep::KeepList;
use salp_project_config::{RuleSet, RuleSeverity};
use salp_protocol::{LintCategory, LintDiagnostic, LintFix, LintSeverity, LintTextEdit};

use salp_cache::hash_revision;
use std::collections::{BTreeMap, BTreeSet};

use camino::Utf8Path;
use salp_analysis::WorkspaceInput;
use salp_analysis::WorkspaceSnapshot;
use salp_protocol::LintProfile;

use crate::memo::LintMemo;
use crate::text::TextMap;
use crate::{LanguageBackend, LintEnvironment, LintError, PathFilter};

/// Rule whose unconfigured findings lint reports as errors even when the
/// editor softens them: an incomplete document is expected while typing, but
/// a saved file that does not parse is broken.
const SYNTAX_RULE: &str = "std/json/syntax";
const EDITOR_CONFIG_RULE: &str = "std/typescript/editor-config";
/// How often an edit may interrupt the lint of a session before it gives up.
const BACKEND_ATTEMPTS: usize = 4;
/// Project files nothing is known to use; a hint unless configured.
pub(crate) const UNUSED_RULE: &str = "std/asset/unreferenced";

/// [`UNUSED_RULE`] findings for `files`, before rule configuration.
fn unused_diagnostics(files: Vec<salp_analysis::UnusedFile>, scripts: bool) -> Vec<LintDiagnostic> {
    let reason = salp_analysis::unused_file_reason(scripts);
    files
        .into_iter()
        .map(|file| LintDiagnostic {
            rule: UNUSED_RULE.into(),
            category: LintCategory::Language,
            severity: LintSeverity::Hint,
            message: format!("{} looks unused. {reason}", file.path),
            help: Some(format!(
                "If something outside the project uses it, add `{}` to `salp.check.usedElsewhere` in config.json.",
                serde_json::Value::from(KeepList::path_pattern(&file.path))
            )),
            path: Some(file.path),
            range: None,
            fixes: Vec::new(),
        })
        .collect()
}

pub(crate) fn convert(file: &FileFindings, rules: &RuleSet) -> Vec<LintDiagnostic> {
    if file.findings.is_empty() {
        return Vec::new();
    }
    let map = TextMap::new(&file.source);
    file.findings
        .iter()
        .map(|diagnostic| {
            let help = diagnostic.help.clone().filter(|help| !help.is_empty());
            let rule = diagnostic.rule.clone();
            let severity = if rule == SYNTAX_RULE && rules.configured(&rule).is_none() {
                LintSeverity::Error
            } else {
                match diagnostic.severity {
                    Severity::Warning => LintSeverity::Warning,
                    Severity::Info => LintSeverity::Info,
                    Severity::Hint => LintSeverity::Hint,
                    _ => LintSeverity::Error,
                }
            };
            LintDiagnostic {
                rule: rule.into_owned(),
                category: LintCategory::Language,
                severity,
                path: Some(file.path.clone()),
                message: diagnostic.message.clone(),
                help: help.map(Into::into),
                range: Some(map.range(diagnostic.range.start, diagnostic.range.end)),
                fixes: diagnostic
                    .fixes
                    .iter()
                    .map(|fix| LintFix {
                        title: fix.title.clone(),
                        safe: false,
                        edits: fix
                            .edits
                            .iter()
                            .map(|edit| LintTextEdit {
                                path: file.path.clone(),
                                range: map.range(edit.range.start, edit.range.end),
                                new_text: edit.new_text.clone(),
                            })
                            .collect(),
                    })
                    .collect(),
            }
        })
        .collect()
}

/// Whether other editors can check the scripts like Salp does.
fn editor_config(
    sources: &salp_typescript::Sources,
    originals: &mut crate::fix::Originals,
) -> Option<LintDiagnostic> {
    use salp_typescript::EditorConfigProblem::{Missing, OwnScripts, Unreferenced};
    let types = salp_fs::layout::TYPES_DIR;
    let (path, edits, message, help) = match salp_typescript::editor_config_problem(sources)? {
        Missing => (
            "tsconfig.json".to_owned(),
            vec![(0..0, salp_project_config::TSCONFIG.to_owned())],
            "other editors need a `tsconfig.json` to check the scripts".to_owned(),
            None,
        ),
        Unreferenced { path, edits } => {
            let message = format!(
                "other editors can't find the types of the scripts: `{path}` doesn't reference `./{types}`"
            );
            (path, edits, message, None)
        }
        OwnScripts { path, script } => {
            let message =
                format!("`{path}` checks `{script}` itself instead of referencing a config for it");
            let help = format!(
                "move its `include` to another config, list that one and `./{types}` under `references` in `{path}` and set `files` to `[]`"
            );
            (path, Vec::new(), message, Some(help))
        }
    };
    let text = sources.files.get(&path);
    originals.insert(
        (LintCategory::Language, path.clone()),
        text.map(hash_revision),
    );
    let text = text.map_or("", AsRef::as_ref);
    let map = TextMap::new(text);
    let fix = (!edits.is_empty()).then(|| LintFix {
        title: format!("Reference Salp's types in {path}"),
        safe: true,
        edits: edits
            .into_iter()
            .map(|(range, new_text)| LintTextEdit {
                path: path.clone(),
                range: map.range(range.start, range.end),
                new_text,
            })
            .collect(),
    });
    Some(LintDiagnostic {
        rule: EDITOR_CONFIG_RULE.into(),
        category: LintCategory::Language,
        severity: LintSeverity::Warning,
        path: Some(path),
        message,
        help,
        range: None,
        fixes: fix.into_iter().collect(),
    })
}

pub(crate) struct CompilerConfigs {
    pub(crate) authored: BTreeSet<String>,
    pub(crate) disk: BTreeMap<String, Option<salp_revision::Revision>>,
}

pub(crate) async fn snapshot(
    fs: &dyn salp_fs::ProjectFs,
    sources: &crate::Sources,
    environment: &LintEnvironment,
    config_source: &str,
    pack: &crate::PackFiles<'_>,
    policy: (&RuleSet, &PathFilter),
    originals: &mut crate::fix::Originals,
) -> Result<(WorkspaceSnapshot, Vec<LintDiagnostic>, CompilerConfigs), LintError> {
    let (rules, filter) = policy;
    let texts = &pack.texts;
    // Configurations and installed declarations usually live outside pack
    // roots. They affect both analysis and persisted diagnostic fingerprints.
    // Discovery still applies host exclusions and follows imports. It reuses
    // scripts lint already read. Overlays must not reach the on-disk compiler
    // configuration captured below, and failed reads must surface.
    let scripts = texts
        .iter()
        .filter(|(path, _)| salp_typescript::is_script(path) && !sources.is_overlay(path))
        .filter_map(|(path, text)| Some((path.clone(), text.clone()?)))
        .collect();
    let mut captured =
        salp_typescript::load_sources_with_captured(fs, None, Some(config_source), false, &scripts)
            .await
            .map_err(|error| LintError::Language(error.to_string()))?;
    // Keep on-disk configs and potential extends targets distinct from
    // configs the acquisition step adds only to the analysis snapshot.
    let mut paths = salp_typescript::acquisition_configuration_paths(&captured);
    paths.extend(["tsconfig.json", "jsconfig.json"].map(str::to_owned));
    let disk = paths
        .into_iter()
        .map(|path| {
            let source = captured.files.get(&path).cloned();
            (path, source)
        })
        .collect();
    for (path, source) in &sources.overlays {
        if salp_typescript::is_script(path) || path.ends_with(".json") || path.ends_with(".jsonc") {
            captured.files.insert(path.clone(), source.clone().into());
        }
    }
    for (path, text) in texts {
        if WorkspaceInput::in_project(path.as_str().into(), pack.extensions, &pack.loaders)
            != WorkspaceInput::Text
        {
            continue;
        }
        // A binary file is listed too: a loader may make names of it.
        if let Some(text) = text
            .clone()
            .or_else(|| pack.loaders.reads(path.as_str().into()).then(|| "".into()))
        {
            captured.files.insert(path.clone(), text);
        }
    }
    // A nonstandard CLI Salp config is supplied through the config overlay.
    // Its build targets are just as ineligible as config.json's outputs.
    {
        let roots = salp_project_config::output::project_output_roots(pack.config);
        captured.files.retain(|path, _| {
            !roots
                .iter()
                .any(|root| Utf8Path::new(path).starts_with(root))
        });
    }
    let acquisition = salp_typescript::acquire_project_sources(&mut captured, config_source).await;
    // Unsaved text isn't what other editors read. They miss the types if
    // writing fails, but the check does not depend on it.
    if sources.overlays.is_empty() {
        let types = salp_typescript::type_files(&captured);
        let _ = salp_typescript::write_type_files(fs, &types, acquisition.offline).await;
    }
    let editor_config = editor_config(&captured, originals)
        .filter(|finding| {
            finding
                .path
                .as_ref()
                .is_none_or(|path| filter.matches(path))
        })
        .and_then(|finding| {
            let severity = rules.severity(EDITOR_CONFIG_RULE, RuleSeverity::Warning);
            Some(LintDiagnostic {
                severity: crate::lint_severity(severity)?,
                ..finding
            })
        });
    let diagnostics = acquisition
        .diagnostics
        .into_iter()
        .filter_map(|finding| {
            let rule = "std/typescript/acquisition";
            if finding
                .path
                .as_ref()
                .is_some_and(|path| !filter.matches(path))
            {
                return None;
            }
            let severity = crate::lint_severity(rules.severity(
                rule,
                if finding.warning {
                    RuleSeverity::Warning
                } else {
                    RuleSeverity::Error
                },
            ))?;
            Some(LintDiagnostic {
                rule: rule.into(),
                category: LintCategory::Language,
                severity,
                path: finding.path,
                message: finding.message,
                help: None,
                range: None,
                fixes: Vec::new(),
            })
        })
        .chain(editor_config)
        .collect();
    let authored = salp_typescript::configuration_paths(&captured);
    let mut files = captured.files;
    for path in pack.paths.iter().chain(pack.binaries.keys()) {
        files.entry(path.clone()).or_insert_with(|| "".into());
    }
    Ok((
        WorkspaceSnapshot {
            root_uri: environment.root_uri.clone(),
            config_source: config_source.to_owned(),
            files: files
                .into_iter()
                .map(|(path, source)| salp_analysis::WorkspaceFileEntry {
                    bytes: pack.binaries.get(&path).cloned().flatten(),
                    path,
                    source,
                })
                .collect(),
            revision: 0,
        },
        diagnostics,
        CompilerConfigs { authored, disk },
    ))
}

pub(crate) struct LanguageRun<'a> {
    pub(crate) memo: Option<&'a mut LintMemo>,
    pub(crate) filter: &'a PathFilter,
    pub(crate) rules: &'a RuleSet,
    pub(crate) profile: &'a mut LintProfile,
}

impl LanguageRun<'_> {
    /// Cached diagnostics for `files`, and the paths that need analysis.
    fn split(
        &mut self,
        files: &[(String, String)],
        fingerprint: Option<crate::SweepFingerprint>,
    ) -> (Vec<LintDiagnostic>, Vec<String>) {
        let mut found = Vec::new();
        let mut misses = Vec::new();
        for (path, hash) in files {
            if !self.filter.matches(path) {
                continue;
            }
            match self
                .memo
                .as_deref()
                .zip(fingerprint)
                .and_then(|(memo, fingerprint)| memo.language(path, hash, fingerprint))
            {
                Some(cached) => {
                    self.profile.cache_hits += 1;
                    found.extend(cached.iter().cloned());
                }
                None => {
                    self.profile.cache_misses += 1;
                    misses.push(path.clone());
                }
            }
        }
        (found, misses)
    }

    fn record(
        &mut self,
        analyzed: &[FileFindings],
        fingerprint: Option<crate::SweepFingerprint>,
        key: impl Fn(&str, &salp_revision::Revision) -> String,
    ) -> Vec<LintDiagnostic> {
        let mut found = Vec::new();
        for file in analyzed {
            let diagnostics = convert(file, self.rules);
            if let Some((memo, fingerprint)) = self.memo.as_deref_mut().zip(fingerprint) {
                memo.set_language(
                    &file.path,
                    key(&file.path, &file.source),
                    fingerprint,
                    diagnostics.clone(),
                );
            }
            found.extend(diagnostics);
        }
        found
    }

    pub(crate) async fn with_backend(
        &mut self,
        backend: &mut dyn LanguageBackend,
        originals: Option<&mut crate::fix::Originals>,
    ) -> Result<Vec<LintDiagnostic>, LintError> {
        // Cached and new findings of one report belong to one project state.
        for _ in 0..BACKEND_ATTEMPTS {
            self.profile.cache_hits = 0;
            self.profile.cache_misses = 0;
            let inventory = backend.inventory().await.map_err(LintError::Language)?;
            let (mut found, misses) = self.split(&inventory.files, inventory.fingerprint);
            if !misses.is_empty() {
                let analyzed = backend.analyze(misses).await.map_err(LintError::Language)?;
                let Some(analyzed) = analyzed else {
                    continue;
                };
                found.extend(self.record(&analyzed, inventory.fingerprint, |_, source| {
                    hash_revision(source)
                }));
            }
            if let Some(originals) = originals {
                for (path, hash) in inventory.files {
                    originals.insert((LintCategory::Language, path), Some(hash));
                }
            }
            return Ok(found);
        }
        Err(LintError::Language(
            "the project kept changing while it was checked; check again once edits settle".into(),
        ))
    }

    pub(crate) fn standalone(
        &mut self,
        snapshot: WorkspaceSnapshot,
        languages: salp_analysis::Languages,
        build: Option<Option<&salp_analysis::OutputList>>,
        config_source: &str,
        authored: impl Fn(&str) -> bool,
    ) -> Result<Vec<LintDiagnostic>, LintError> {
        // The sweep fingerprint is a function of every file's content and the
        // config, so an unchanged project reuses the stored fingerprint and a
        // fully cached run never installs an analysis.
        // A changed language guest changes every finding of its files.
        let digests = output_digests(build.filter(|_| self.memo.is_some()));
        let key = |path: &str, hash: String| match digests.get(path) {
            Some(digests) => format!("{hash}:{}", digests.join(":")),
            None => hash,
        };
        let eligible = |path: &str| {
            authored(path)
                && !path.split('/').any(|part| part == "node_modules")
                && !salp_fs::layout::is_internal(path)
                && languages.supports(path)
        };
        let mut files = Vec::new();
        let mut known = None;
        let mut project_hash = None;
        let (found, misses) = if let Some(memo) = self.memo.as_deref() {
            // One pass hashes each text once for the project and its own key.
            let sources = project_hash_each(config_source, &snapshot, |path, hash| {
                if eligible(path) {
                    files.push((path.to_owned(), key(path, hash)));
                }
            });
            let hash = format!(
                "{sources}:{:016x}:{}",
                languages.fingerprint(),
                build_hash(build)
            );
            known = memo.fingerprint_for(&hash);
            let (mut found, misses) = self.split(&files, known);
            if misses.is_empty() && known.is_some() {
                if let Some(unused) = self.memo.as_ref().and_then(|memo| memo.unused(&hash)) {
                    found.extend(self.configure_unused(unused.to_vec()));
                    return Ok(found);
                }
            }
            project_hash = Some(hash);
            (found, misses)
        } else {
            // No memo to query or populate. Collect only paths, once.
            let misses = snapshot
                .files
                .iter()
                .filter(|file| self.filter.matches(&file.path) && eligible(&file.path))
                .map(|file| file.path.clone())
                .collect::<Vec<_>>();
            self.profile.cache_misses += misses.len();
            (Vec::new(), misses)
        };
        let held = build.map(|_| {
            snapshot
                .files
                .iter()
                .map(|file| file.path.clone())
                .collect::<BTreeSet<_>>()
        });
        let mut analysis = salp_analysis::ProjectDiagnostics::new(snapshot)
            .map_err(|error| LintError::Language(error.to_string()))?;
        analysis.set_languages(languages);
        if let Some(build) = build {
            analysis.set_build(build);
        }
        let fingerprint = self.memo.as_ref().and_then(|_| analysis.fingerprint());
        if let (Some(memo), Some(hash), Some(fingerprint)) =
            (self.memo.as_deref_mut(), &project_hash, fingerprint)
        {
            memo.set_fingerprint(hash.clone(), fingerprint);
        }
        // A new fingerprint invalidates the hits counted above.
        let (found, misses) = if fingerprint == known {
            (found, misses)
        } else {
            self.profile.cache_hits = 0;
            self.profile.cache_misses = 0;
            self.split(&files, fingerprint)
        };
        let analyzed = analysis.analyze(&misses);
        let mut found = found;
        found.extend(self.record(&analyzed, fingerprint, |path, source| {
            key(path, hash_revision(source))
        }));
        let (mut unused, scripts) = analysis.unused_files();
        // What a build generates is not a file someone could delete.
        if let Some(held) = held {
            unused.retain(|file| held.contains(&file.path));
        }
        let unused = unused_diagnostics(unused, scripts);
        if let Some((memo, hash)) = self.memo.as_deref_mut().zip(project_hash) {
            memo.set_unused(hash, unused.clone());
        }
        found.extend(self.configure_unused(unused));
        Ok(found)
    }

    /// Unused-file findings within the path filter, at their configured severity.
    fn configure_unused(&self, unused: Vec<LintDiagnostic>) -> Vec<LintDiagnostic> {
        let severity = match self.rules.configured(UNUSED_RULE) {
            Some(RuleSeverity::Off) => return Vec::new(),
            Some(RuleSeverity::Warning) => LintSeverity::Warning,
            Some(RuleSeverity::Error) => LintSeverity::Error,
            None => LintSeverity::Hint,
        };
        unused
            .into_iter()
            .filter(|diagnostic| {
                diagnostic
                    .path
                    .as_deref()
                    .is_some_and(|path| self.filter.matches(path))
            })
            .map(|diagnostic| LintDiagnostic {
                severity,
                ..diagnostic
            })
            .collect()
    }
}

/// Digests of the outputs a file's findings read besides its own text, by its
/// path: what transforms made of it, and what holds it as a template.
fn output_digests(
    build: Option<Option<&salp_analysis::OutputList>>,
) -> BTreeMap<&str, Vec<String>> {
    let mut digests = BTreeMap::<&str, Vec<String>>::new();
    for output in build
        .flatten()
        .into_iter()
        .flat_map(|outputs| outputs.iter())
    {
        let authored = output.authored.as_ref();
        let own = authored
            .is_some_and(|authored| *authored != output.text)
            .then_some(&output.path);
        let inputs = output.inputs.iter().map(|(path, _)| path);
        let mut readers = own.into_iter().chain(inputs).peekable();
        if readers.peek().is_none() {
            continue;
        }
        let digest = hash_revision(&output.text);
        for path in readers {
            digests.entry(path).or_default().push(digest.clone());
        }
    }
    for digests in digests.values_mut() {
        digests.sort_unstable();
    }
    digests
}

/// What a build made, for [`project_hash`]: sources a build reads outside the
/// snapshot, such as npm packages, change only this.
fn build_hash(build: Option<Option<&salp_analysis::OutputList>>) -> String {
    let Some(outputs) = build else {
        return "unbuilt".into();
    };
    let Some(outputs) = outputs else {
        return "failed".into();
    };
    let mut outputs = outputs.iter().collect::<Vec<_>>();
    outputs.sort_by(|a, b| a.path.cmp(&b.path));
    let mut parts = salp_cache::Fingerprint::default();
    for output in outputs {
        parts.bytes(output.path.as_bytes());
        // Untransformed text is in the snapshot already.
        let authored = output.authored.as_ref();
        if authored.is_none_or(|authored| !authored.same(&output.text)) {
            parts.revision(&output.text);
        }
    }
    parts.finish()
}

/// The finding for a project that does not build, unless one of `known`
/// already reports an error in the file that broke it.
pub(crate) fn build_failure(
    error: &salp_protocol::HostError,
    rules: &RuleSet,
    known: &[LintDiagnostic],
) -> Option<LintDiagnostic> {
    const RULE: &str = "std/build/failed";
    let report = error.diagnostic.as_deref();
    // The innermost cause that names a file knows best where the problem is.
    let located = std::iter::successors(report, |report| report.cause.as_deref())
        .filter(|report| report.source.is_some())
        .last();
    let source = located.and_then(|report| report.source.as_ref());
    let path = source
        .and_then(|source| source.name.clone())
        .or_else(|| error.paths.first().cloned())
        .map(|path| crate::normalize_path(&path));
    let explained = known.iter().any(|finding| {
        finding.severity == LintSeverity::Error
            && (finding.rule == "std/plugin/load" || path.is_some() && finding.path == path)
    });
    if explained {
        return None;
    }
    // What a script throws has a stack; the finding is where it starts.
    let message = error.message.split("\n    at ").next().unwrap_or_default();
    let range = located.zip(source).and_then(|(report, source)| {
        let label = report
            .labels
            .iter()
            .find(|label| label.primary)
            .or(report.labels.first())
            .filter(|label| label.length > 0)?;
        Some(TextMap::new(&source.text).range(label.offset, label.offset + label.length))
    });
    Some(LintDiagnostic {
        rule: RULE.into(),
        category: LintCategory::Language,
        severity: crate::lint_severity(rules.severity(RULE, RuleSeverity::Error))?,
        path,
        message: format!("The project does not build: {message}"),
        help: report
            .and_then(|report| report.help.clone())
            .or_else(|| Some("Names the build would add are not checked until it works.".into())),
        range,
        fixes: Vec::new(),
    })
}

/// Hash of the config and every file. `each` receives each file's own hash.
fn project_hash_each(
    config_source: &str,
    snapshot: &WorkspaceSnapshot,
    mut each: impl FnMut(&str, String),
) -> String {
    let mut parts = salp_cache::Fingerprint::default();
    parts.bytes(config_source.as_bytes());
    for file in &snapshot.files {
        let hash = hash_revision(&file.source);
        parts.bytes(file.path.as_bytes());
        parts.bytes(hash.as_bytes());
        each(&file.path, hash);
    }
    parts.finish()
}
