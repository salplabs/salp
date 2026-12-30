//! Shared analysis findings converted to lint report diagnostics.

use salp_analysis::FileFindings;
use salp_analysis::Severity;
use salp_project_config::keep::KeepList;
use salp_project_config::{RuleSet, RuleSeverity};
use salp_protocol::{LintCategory, LintDiagnostic, LintFix, LintSeverity, LintTextEdit};

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use camino::Utf8Path;
use salp_analysis::WorkspaceSnapshot;
use salp_protocol::LintProfile;
use salp_workspace::{classify_workspace_path_in, WorkspacePathKind};

use crate::memo::LintMemo;
use crate::text::TextMap;
use crate::{content_hash, LanguageBackend, LintEnvironment, LintError, PathFilter};

/// Rule whose unconfigured findings lint reports as errors even when the
/// editor softens them: an incomplete document is expected while typing, but
/// a saved file that does not parse is broken.
const SYNTAX_RULE: &str = "std/json/syntax";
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
                rule,
                category: LintCategory::Language,
                severity,
                path: Some(file.path.clone()),
                message: diagnostic.message.clone(),
                help,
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

pub(crate) struct CompilerConfigs {
    pub(crate) authored: BTreeSet<String>,
    pub(crate) disk: BTreeMap<String, Option<Arc<str>>>,
}

pub(crate) async fn snapshot(
    fs: &dyn salp_fs::ProjectFs,
    sources: &crate::Sources,
    environment: &LintEnvironment,
    config_source: &str,
    texts: &BTreeMap<String, Option<Arc<str>>>,
    assets: &[String],
    policy: (&RuleSet, &PathFilter),
) -> Result<(WorkspaceSnapshot, Vec<LintDiagnostic>, CompilerConfigs), LintError> {
    let (rules, filter) = policy;
    // Configurations and installed declarations usually live outside pack
    // roots. They affect both analysis and persisted diagnostic fingerprints.
    // Discovery still applies host exclusions and follows imports. Feed it
    // only successful disk reads. Overlays must not change the on-disk
    // compiler configuration captured below, and failed reads must surface.
    let mut captured = if sources.is_overlay(crate::project::CONFIG_PATH) {
        salp_typescript::load_sources(fs, None).await
    } else {
        let scripts = texts
            .iter()
            .filter(|(path, _)| salp_typescript::is_script(path) && !sources.is_overlay(path))
            .filter_map(|(path, text)| Some((path.clone(), Arc::clone(text.as_ref()?))))
            .collect();
        salp_typescript::load_sources_with_captured(fs, None, Some(config_source), false, &scripts)
            .await
    }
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
            captured.files.insert(path.clone(), Arc::clone(source));
        }
    }
    let languages = salp_workspace::ExtensionFiles::load(fs).await;
    let config = salp_project_config::parse_project_config(config_source);
    let loaders = config
        .as_ref()
        .map(|config| salp_workspace::ProjectLoaders::new(config, &languages))
        .unwrap_or_default();
    for (path, text) in texts {
        let own = loaders.reads(path.as_str().into());
        if !own
            && classify_workspace_path_in(Utf8Path::new(path), &languages)
                != WorkspacePathKind::Text
        {
            continue;
        }
        // A binary file is listed too: a loader may make names of it.
        if let Some(text) = text.clone().or_else(|| own.then(|| Arc::from(""))) {
            captured.files.insert(path.clone(), text);
        }
    }
    // A nonstandard CLI Salp config is supplied through the config overlay.
    // Its build targets are just as ineligible as config.json's outputs.
    if let Ok(config) = config {
        let roots = salp_project_config::output::project_output_roots(&config);
        captured.files.retain(|path, _| {
            !roots
                .iter()
                .any(|root| Utf8Path::new(path).starts_with(root))
        });
    }
    let acquisition = salp_typescript::acquire_project_sources(&mut captured, config_source).await;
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
        .collect();
    let authored = salp_typescript::configuration_paths(&captured);
    let mut files = captured.files;
    for path in assets {
        files.entry(path.clone()).or_insert_with(|| Arc::from(""));
    }
    Ok((
        WorkspaceSnapshot {
            root_uri: environment.root_uri.clone(),
            config_source: config_source.to_owned(),
            files: files
                .into_iter()
                .map(|(path, source)| salp_analysis::WorkspaceFileEntry {
                    bytes: None,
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
        fingerprint: Option<u64>,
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
        fingerprint: Option<u64>,
        key: impl Fn(&str, &str) -> String,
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
        mut originals: Option<&mut crate::fix::Originals>,
    ) -> Result<Vec<LintDiagnostic>, LintError> {
        let inventory = backend.inventory().await;
        let (mut found, misses) = self.split(&inventory.files, inventory.fingerprint);
        if let Some(originals) = originals.as_deref_mut() {
            for (path, hash) in inventory.files {
                originals.insert((LintCategory::Language, path), Some(hash));
            }
        }
        if !misses.is_empty() {
            let analyzed = backend.analyze(misses).await.map_err(LintError::Language)?;
            // The session may have moved on since its inventory.
            if let Some(originals) = originals {
                for file in &analyzed.files {
                    originals.insert(
                        (LintCategory::Language, file.path.clone()),
                        Some(content_hash(&file.source)),
                    );
                }
            }
            found.extend(
                self.record(&analyzed.files, analyzed.fingerprint, |_, source| {
                    content_hash(source)
                }),
            );
        }
        Ok(found)
    }

    pub(crate) fn standalone(
        &mut self,
        snapshot: WorkspaceSnapshot,
        languages: salp_analysis::Languages,
        build: Option<Option<&[salp_analysis::EffectiveOutput]>>,
        config_source: &str,
        authored: impl Fn(&str) -> bool,
    ) -> Result<Vec<LintDiagnostic>, LintError> {
        // The sweep fingerprint is a function of every file's content and the
        // config, so an unchanged project reuses the stored fingerprint and a
        // fully cached run never installs an analysis.
        // A changed language guest changes every finding of its files.
        let project_hash = self.memo.as_ref().map(|_| {
            format!(
                "{}:{:016x}:{}",
                project_hash(config_source, &snapshot),
                languages.fingerprint(),
                build_hash(build)
            )
        });
        let digests = output_digests(build.filter(|_| self.memo.is_some()));
        let key = |path: &str, source: &str| {
            let hash = content_hash(source);
            match digests.get(path) {
                Some(digests) => format!("{hash}:{}", digests.join(":")),
                None => hash,
            }
        };
        let eligible = snapshot
            .files
            .iter()
            .filter(|file| authored(&file.path))
            .filter(|file| !file.path.split('/').any(|part| part == "node_modules"))
            .filter(|file| languages.supports(&file.path));
        let mut files = Vec::new();
        let mut known = None;
        let (found, misses) = if let Some(hash) = &project_hash {
            files.extend(eligible.map(|file| (file.path.clone(), key(&file.path, &file.source))));
            known = self
                .memo
                .as_ref()
                .and_then(|memo| memo.fingerprint_for(hash));
            let (mut found, misses) = self.split(&files, known);
            if misses.is_empty() && known.is_some() {
                if let Some(unused) = self.memo.as_ref().and_then(|memo| memo.unused(hash)) {
                    found.extend(self.configure_unused(unused.to_vec()));
                    return Ok(found);
                }
            }
            (found, misses)
        } else {
            // No memo to query or populate. Collect only paths, once.
            let misses = eligible
                .filter(|file| self.filter.matches(&file.path))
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
        found.extend(self.record(&analyzed, fingerprint, key));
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
    build: Option<Option<&[salp_analysis::EffectiveOutput]>>,
) -> BTreeMap<&str, Vec<String>> {
    let mut digests = BTreeMap::<&str, Vec<String>>::new();
    for output in build.flatten().unwrap_or_default() {
        let authored = output.authored.as_ref();
        let own = authored
            .is_some_and(|authored| *authored != output.text)
            .then_some(&output.path);
        let inputs = output.inputs.iter().map(|(path, _)| path);
        let mut readers = own.into_iter().chain(inputs).peekable();
        if readers.peek().is_none() {
            continue;
        }
        let digest = content_hash(&output.text);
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
fn build_hash(build: Option<Option<&[salp_analysis::EffectiveOutput]>>) -> String {
    let Some(outputs) = build else {
        return "unbuilt".into();
    };
    let Some(outputs) = outputs else {
        return "failed".into();
    };
    let mut outputs = outputs.iter().collect::<Vec<_>>();
    outputs.sort_by(|a, b| a.path.cmp(&b.path));
    let mut parts = Vec::with_capacity(outputs.len() * 2);
    for output in outputs {
        parts.push(output.path.as_bytes());
        // Untransformed text is in the snapshot already.
        let authored = output.authored.as_ref();
        if authored.is_none_or(|authored| !Arc::ptr_eq(authored, &output.text)) {
            parts.push(output.text.as_bytes());
        }
    }
    salp_cache::fingerprint(parts)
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

fn project_hash(config_source: &str, snapshot: &WorkspaceSnapshot) -> String {
    let mut parts: Vec<Vec<u8>> = vec![config_source.as_bytes().to_vec()];
    for file in &snapshot.files {
        parts.push(file.path.as_bytes().to_vec());
        parts.push(content_hash(&file.source).into_bytes());
    }
    let refs = parts.iter().map(Vec::as_slice).collect::<Vec<_>>();
    salp_cache::fingerprint(refs)
}
