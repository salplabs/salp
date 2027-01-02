//! Extension lint rules.
//!
//! The plugin rule set and the file's content hash identify a hook result.

use salp_revision::Revision;

use salp_project_config::{RuleSet, RuleSeverity};
use salp_protocol::{
    LintCategory, LintDiagnostic, LintFix, LintProfile, LintSeverity, LintTextEdit,
};
use salp_std::PluginRegistry;
use salp_syntax::{IgnorePass, UNUSED_IGNORE_RULE};

use crate::lint_severity;
use crate::memo::LintMemo;
use crate::text::TextMap;

/// Reports an extension rule that failed.
const RULE_ERROR: &str = "std/plugin/error";

pub(crate) fn run(
    registry: &PluginRegistry,
    rules: &RuleSet,
    installed: Option<&[String]>,
    files: Vec<(String, Revision)>,
    mut memo: Option<&mut LintMemo>,
    profile: &mut LintProfile,
) -> Vec<LintDiagnostic> {
    let mut found = Vec::new();
    let mut misses = Vec::new();
    for (path, source) in files {
        let hash = memo.as_ref().map(|_| salp_cache::hash_revision(&source));
        match memo
            .as_deref()
            .zip(hash.as_deref())
            .and_then(|(memo, hash)| memo.plugin(&path, hash))
        {
            Some(cached) => {
                profile.cache_hits += 1;
                found.extend(cached.iter().cloned());
            }
            None => {
                profile.cache_misses += 1;
                misses.push((path, source, hash));
            }
        }
    }
    let check = |path: &str, source: &str| check(registry, rules, installed, path, source);
    for (path, hash, result) in check_all(check, misses) {
        match result {
            Ok(CheckedFile {
                diagnostics,
                complete,
            }) => {
                if let (true, Some(memo), Some(hash)) = (complete, memo.as_deref_mut(), hash) {
                    memo.set_plugin(&path, hash, diagnostics.clone());
                }
                found.extend(diagnostics);
            }
            Err(message) => found.push(LintDiagnostic {
                rule: RULE_ERROR.into(),
                category: LintCategory::Plugin,
                severity: LintSeverity::Error,
                path: Some(path),
                message,
                help: Some("an extension rule failed while checking this file".into()),
                range: None,
                fixes: Vec::new(),
            }),
        }
    }
    found
}

/// Drop reports of unused ignores that the language rules in `reported` made too.
pub(crate) fn drop_reported_ignores(found: &mut Vec<LintDiagnostic>, reported: &[LintDiagnostic]) {
    let place = |finding: &LintDiagnostic| {
        let start = finding.range.map(|range| range.start.offset);
        (finding.rule == UNUSED_IGNORE_RULE).then(|| (finding.path.clone(), start))
    };
    let reported: std::collections::HashSet<_> = reported.iter().filter_map(place).collect();
    found.retain(|finding| place(finding).is_none_or(|place| !reported.contains(&place)));
}

struct CheckedFile {
    diagnostics: Vec<LintDiagnostic>,
    complete: bool,
}

type Checked = (String, Option<String>, Result<CheckedFile, String>);

fn check(
    registry: &PluginRegistry,
    rules: &RuleSet,
    installed: Option<&[String]>,
    path: &str,
    source: &str,
) -> Result<CheckedFile, String> {
    let mut findings = registry
        .lint(path, source)
        .map_err(|error| error.to_string())?;
    // Even a suppressed failure makes both unused ignores and cache hits unreliable.
    let complete = !findings.iter().any(|finding| finding.rule_id == RULE_ERROR);
    let map = TextMap::new(source);
    let mut unused = Vec::new();
    if let Some(mut ignores) = salp_language_analysis::ignores(path, source, None) {
        findings.retain(|finding| {
            !ignores.silence(&finding.rule_id, finding.span.map(|(start, _)| start))
        });
        if complete {
            unused = ignores.unused(IgnorePass::Plugin, installed);
        }
    }
    let unused = unused.into_iter().filter_map(|unused| {
        let severity = rules.severity(UNUSED_IGNORE_RULE, RuleSeverity::Warning);
        Some(LintDiagnostic {
            rule: UNUSED_IGNORE_RULE.into(),
            category: LintCategory::Plugin,
            severity: lint_severity(severity)?,
            path: Some(path.to_owned()),
            message: unused.message,
            help: None,
            range: Some(map.range(unused.range.start, unused.range.end)),
            fixes: Vec::new(),
        })
    });
    let diagnostics = findings
        .into_iter()
        .filter_map(|finding| {
            let default = RuleSeverity::parse_lenient(&finding.severity);
            let severity = lint_severity(rules.severity(&finding.rule_id, default))?;
            let span = finding.span.filter(|(start, end)| {
                start <= end
                    && *end <= source.len()
                    && source.is_char_boundary(*start)
                    && source.is_char_boundary(*end)
            });
            let range = span.map(|(start, end)| map.range(start, end));
            let fixes = match (range, finding.replacement) {
                (Some(range), Some(replacement)) => vec![LintFix {
                    title: if replacement.is_empty() {
                        "Remove reported text".into()
                    } else {
                        format!("Replace with `{replacement}`")
                    },
                    safe: true,
                    edits: vec![LintTextEdit {
                        path: path.to_owned(),
                        range,
                        new_text: replacement,
                    }],
                }],
                _ => Vec::new(),
            };
            Some(LintDiagnostic {
                rule: finding.rule_id,
                category: LintCategory::Plugin,
                severity,
                path: Some(path.to_owned()),
                message: finding.message,
                help: None,
                range,
                fixes,
            })
        })
        .chain(unused)
        .collect();
    Ok(CheckedFile {
        diagnostics,
        complete,
    })
}

#[cfg(not(target_arch = "wasm32"))]
fn check_all(
    check: impl Fn(&str, &str) -> Result<CheckedFile, String> + Sync,
    files: Vec<(String, Revision, Option<String>)>,
) -> Vec<Checked> {
    use std::sync::Mutex;

    if files.is_empty() {
        return Vec::new();
    }
    let threads = std::thread::available_parallelism()
        .map_or(1, |count| count.get())
        .min(files.len());
    let total = files.len();
    let queue = Mutex::new(files.into_iter().enumerate());
    let results = Mutex::new(Vec::with_capacity(total));
    std::thread::scope(|scope| {
        for _ in 0..threads {
            scope.spawn(|| loop {
                let next = queue.lock().expect("plugin lint queue").next();
                let Some((index, (path, source, hash))) = next else {
                    break;
                };
                let result = check(&path, &source);
                results
                    .lock()
                    .expect("plugin lint results")
                    .push((index, (path, hash, result)));
            });
        }
    });
    let mut results = results.into_inner().expect("plugin lint results");
    results.sort_by_key(|(index, _)| *index);
    results.into_iter().map(|(_, result)| result).collect()
}

#[cfg(target_arch = "wasm32")]
fn check_all(
    check: impl Fn(&str, &str) -> Result<CheckedFile, String>,
    files: Vec<(String, Revision, Option<String>)>,
) -> Vec<Checked> {
    files
        .into_iter()
        .map(|(path, source, hash)| {
            let result = check(&path, &source);
            (path, hash, result)
        })
        .collect()
}
