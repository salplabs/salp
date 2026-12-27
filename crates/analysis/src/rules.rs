//! Stable rule ids for language diagnostics and `salp.check.rules` overrides.
//!
//! Language services report historical codes (`salp.json.syntax.*`,
//! `salp::molang::*`, `salp.schema.<definition>`, …). Every published
//! diagnostic also carries a hierarchical rule id in `data.rule` (for example
//! `std/schema/deprecated` or `std/molang/unknown-query`). The linter reports the
//! same ids, and `salp.check.rules` resolves severities through them.

use salp_project_config::{RuleSet, RuleSeverity};
use salp_syntax::{IgnorePass, UNUSED_IGNORE_RULE};

/// A name nothing in the project defines, but a script, a player or another
/// add-on may, wherever it is used.
pub(crate) const UNDECLARED_RULE: &str = "std/schema/undeclared-name";

/// Map a historical diagnostic code to a rule id. `subcode` says what kind of
/// problem a schema finding is; `source` decides for code-less findings.
pub fn rule_id_for(code: &str, subcode: Option<&str>, source: &str) -> String {
    if code.starts_with("salp.json.syntax") || code == "salp.json.embedded.syntax" {
        return "std/json/syntax".into();
    }
    if code == "salp.schema.unavailable" {
        return "std/schema/incomplete".into();
    }
    if code.starts_with("salp.schema.") {
        return schema_rule(subcode.unwrap_or_default()).into();
    }
    if let Some(rest) = code.strip_prefix("salp::molang::") {
        let name = rest.strip_prefix("embedded::").unwrap_or(rest);
        return format!(
            "std/molang/{}",
            kebab(if name.is_empty() { "other" } else { name })
        );
    }
    if let Some(rest) = code.strip_prefix("salp::mcfunction::") {
        let name = rest.strip_prefix("embedded::").unwrap_or(rest);
        if name == "undeclared_name" {
            return UNDECLARED_RULE.into();
        }
        return format!(
            "std/mcfunction/{}",
            kebab(if name.is_empty() { "embedded" } else { name })
        );
    }
    if let Some(rest) = code.strip_prefix("salp.controller.") {
        return format!("std/controller/{}", kebab(rest));
    }
    if let Some(rest) = code.strip_prefix("salp.entity.") {
        return format!("std/entity/{}", kebab(rest));
    }
    if let Some(rest) = code.strip_prefix("salp.material.") {
        return format!("std/material/{}", kebab(rest));
    }
    if let Some(rest) = code.strip_prefix("salp.lang.") {
        return format!("std/lang/{}", kebab(rest));
    }
    if let Some(rest) = code.strip_prefix("salp.transformer.") {
        let name = rest.split('.').next().unwrap_or(rest);
        return format!("std/transformer/{}", kebab(name));
    }
    match source {
        "ts" | "tsrs" => "std/typescript/check".into(),
        "salp-mcfunction" => "std/mcfunction/command".into(),
        "salp-molang" => "std/molang/other".into(),
        "salp.lang" => "std/lang/syntax".into(),
        "salp.json" => "std/json/syntax".into(),
        _ if code.is_empty() => "std/other".into(),
        _ => format!(
            "std/other/{}",
            kebab(code.rsplit(['.', ':']).next().unwrap_or(code))
        ),
    }
}

/// The rule of a schema finding, by the schema validator's code for it.
fn schema_rule(subcode: &str) -> &'static str {
    match subcode {
        "required" => "std/schema/missing-property",
        "unknown-property" => "std/schema/unknown-property",
        "reference" | "reference-name" => "std/schema/unknown-reference",
        "undeclared" => UNDECLARED_RULE,
        "unshared" => "std/schema/unshared-name",
        // Minecraft has it, but not in this format version, target version or
        // set of experiments.
        "format-version" | "newer-version" | "removed" | "unavailable" => {
            "std/schema/version-mismatch"
        }
        "deprecated" => "std/schema/deprecated",
        "validation-limit" => "std/schema/incomplete",
        // `type`, `enum`, `union`, `validation`, `forbidden-property` (one that
        // does not fit the place or its siblings) and `property-name`.
        _ => "std/schema/invalid-value",
    }
}

fn kebab(name: &str) -> String {
    name.replace(['_', '.', ':'], "-")
}

/// Finish every finding of one file before any transport conversion: name its
/// rule, drop what the file's `salp-ignore` comments silence, report the
/// comments that silence nothing and apply `salp.check.rules`.
///
/// `installed` holds the ids of the installed extensions, if known: a comment
/// for a rule of any other extension silences nothing. `trivia` holds the
/// file's comments when its parser kept them.
///
/// Ignores are judged against every finding of the file, so call this once
/// with all of them. `complete` says whether everything the file's rules read
/// was there; without it, a comment may silence what is not reported yet, unless
/// it names a missing extension. It is asked only for a file with ignores.
pub(crate) fn finish_findings(
    findings: &mut Vec<crate::Finding>,
    (rules, installed): (&RuleSet, Option<&[String]>),
    path: &str,
    source: &str,
    trivia: Option<&salp_syntax::Trivia>,
    complete: impl FnOnce() -> bool,
) {
    for finding in findings
        .iter_mut()
        .filter(|finding| finding.rule.is_empty())
    {
        finding.rule = rule_id_for(
            finding.code.as_deref().unwrap_or_default(),
            finding.context.subcode.as_deref(),
            finding.source.as_deref().unwrap_or_default(),
        );
    }
    if let Some(mut ignores) = salp_language_analysis::ignores(path, source, trivia) {
        let complete = !findings.iter().any(hides_findings) && complete();
        findings.retain(|finding| !ignores.silence(&finding.rule, Some(finding.range.start)));
        let pass = if complete {
            IgnorePass::Language
        } else {
            IgnorePass::IncompleteLanguage
        };
        let unused = ignores.unused(pass, installed);
        findings.extend(unused.into_iter().map(|unused| crate::Finding {
            rule: UNUSED_IGNORE_RULE.into(),
            code: Some(UNUSED_IGNORE_RULE.into()),
            source: Some("salp".into()),
            severity: crate::Severity::Warning,
            range: unused.range,
            message: unused.message,
            ..Default::default()
        }));
    }
    findings.retain_mut(|finding| match rules.configured(&finding.rule) {
        Some(RuleSeverity::Off) => false,
        Some(RuleSeverity::Warning) => {
            finding.severity = crate::Severity::Warning;
            true
        }
        Some(RuleSeverity::Error) => {
            finding.severity = crate::Severity::Error;
            true
        }
        None => true,
    });
}

/// Whether the finding means that others may be missing: the text does not
/// parse, or its schema was not available or stopped early.
fn hides_findings(finding: &crate::Finding) -> bool {
    let code = finding.code.as_deref().unwrap_or_default();
    salp_syntax::is_syntax_rule(&finding.rule)
        || finding.rule == "std/schema/incomplete"
        // TypeScript numbers its syntax errors from 1000 to 1999. Without a
        // number, the finding says that the checker itself failed.
        || matches!(finding.source.as_deref(), Some("ts" | "tsrs"))
            && (code.is_empty() || code.len() == 4 && code.starts_with('1'))
}

#[cfg(test)]
mod tests {
    use super::*;
    use salp_project_config::RuleConfig;

    #[test]
    fn historical_codes_map_to_rule_ids() {
        let cases = [
            (
                "salp.json.syntax.trailing_comma",
                "salp.json",
                "std/json/syntax",
            ),
            ("salp.json.embedded.syntax", "salp.json", "std/json/syntax"),
            ("salp.schema.unavailable", "salp", "std/schema/incomplete"),
            (
                "salp::molang::unknown_query",
                "salp-molang",
                "std/molang/unknown-query",
            ),
            ("salp::molang::embedded::parse", "salp", "std/molang/parse"),
            (
                "salp::mcfunction::embedded::missing_slash",
                "salp",
                "std/mcfunction/missing-slash",
            ),
            (
                "salp::mcfunction::embedded",
                "salp",
                "std/mcfunction/embedded",
            ),
            ("", "salp-mcfunction", "std/mcfunction/command"),
            (
                "salp.lang.duplicate_key",
                "salp.lang",
                "std/lang/duplicate-key",
            ),
            ("salp.transformer.syntax", "salp", "std/transformer/syntax"),
            (
                "salp.transformer.unknown.name",
                "salp",
                "std/transformer/unknown",
            ),
        ];
        for (code, source, rule) in cases {
            assert_eq!(rule_id_for(code, None, source), rule, "{code} / {source}");
        }
    }

    /// Every code the schema validator reports, and the rule it belongs to.
    const SCHEMA_RULES: [(&str, &str); 18] = [
        ("type", "std/schema/invalid-value"),
        ("enum", "std/schema/invalid-value"),
        ("union", "std/schema/invalid-value"),
        ("validation", "std/schema/invalid-value"),
        ("required", "std/schema/missing-property"),
        ("unknown-property", "std/schema/unknown-property"),
        ("forbidden-property", "std/schema/invalid-value"),
        ("property-name", "std/schema/invalid-value"),
        ("reference", "std/schema/unknown-reference"),
        ("reference-name", "std/schema/unknown-reference"),
        ("undeclared", "std/schema/undeclared-name"),
        ("unshared", "std/schema/unshared-name"),
        ("format-version", "std/schema/version-mismatch"),
        ("newer-version", "std/schema/version-mismatch"),
        ("removed", "std/schema/version-mismatch"),
        ("unavailable", "std/schema/version-mismatch"),
        ("deprecated", "std/schema/deprecated"),
        ("validation-limit", "std/schema/incomplete"),
    ];

    #[test]
    fn schema_findings_are_grouped_by_the_validators_code() {
        for (subcode, rule) in SCHEMA_RULES {
            for code in ["salp.schema.entity", "salp.schema.embedded.json"] {
                assert_eq!(rule_id_for(code, Some(subcode), "salp"), rule, "{subcode}");
            }
        }
    }

    #[test]
    fn schema_rules_are_set_alone_or_with_one_wildcard() {
        let kept = |rule: &str| {
            let mut findings = SCHEMA_RULES
                .map(|(subcode, _)| crate::Finding {
                    code: Some("salp.schema.entity".into()),
                    context: crate::FindingContext {
                        subcode: Some(subcode.into()),
                        ..Default::default()
                    },
                    ..Default::default()
                })
                .to_vec();
            let off = RuleConfig::Severity(RuleSeverity::Off);
            let rules = RuleSet::new([(rule.to_owned(), off)].into());
            finish_findings(&mut findings, (&rules, None), "a.json", "", None, || true);
            findings
                .into_iter()
                .map(|finding| finding.rule)
                .collect::<Vec<_>>()
        };
        for (_, off) in SCHEMA_RULES {
            let others = SCHEMA_RULES
                .iter()
                .map(|(_, rule)| *rule)
                .filter(|rule| *rule != off)
                .collect::<Vec<_>>();
            assert_eq!(kept(off), others, "{off}");
        }
        assert!(kept("std/schema/*").is_empty());
    }

    #[test]
    fn configured_rules_override_or_drop_diagnostics() {
        let rules = RuleSet::new(
            [
                (
                    "std/schema/*".to_owned(),
                    RuleConfig::Severity(RuleSeverity::Warning),
                ),
                (
                    "std/molang/*".to_owned(),
                    RuleConfig::Severity(RuleSeverity::Off),
                ),
            ]
            .into(),
        );
        let diagnostic = |code: &str| crate::Finding {
            code: Some(code.into()),
            severity: crate::Severity::Error,
            message: code.into(),
            ..Default::default()
        };
        let mut diagnostics = vec![
            diagnostic("salp.schema.x"),
            diagnostic("salp::molang::parse"),
            diagnostic("salp.lang.bom"),
        ];
        finish_findings(&mut diagnostics, (&rules, None), "a.json", "", None, || {
            true
        });
        assert_eq!(diagnostics.len(), 2);
        assert_eq!(diagnostics[0].severity, crate::Severity::Warning);
        assert_eq!(diagnostics[0].rule, "std/schema/invalid-value");
        assert_eq!(diagnostics[1].severity, crate::Severity::Error);
        assert_eq!(diagnostics[1].rule, "std/lang/bom");
    }

    #[test]
    fn ignores_silence_named_rules_but_never_syntax_errors() {
        let source = "// salp-ignore std/molang/*, std/lang/bom\nx\ny";
        let finding = |code: &str, start: usize| crate::Finding {
            code: Some(code.into()),
            range: start..start + 1,
            ..Default::default()
        };
        let x = source.find("\nx").unwrap() + 1;
        let off = RuleSet::new(
            [(
                "std/molang/unknown-query".to_owned(),
                RuleConfig::Severity(RuleSeverity::Off),
            )]
            .into(),
        );
        let rules = |codes: &[(&str, usize)], complete: bool| {
            let mut findings = codes
                .iter()
                .map(|(code, start)| finding(code, *start))
                .collect::<Vec<_>>();
            finish_findings(&mut findings, (&off, None), "a.json", source, None, || {
                complete
            });
            findings
                .into_iter()
                .map(|finding| finding.rule)
                .collect::<Vec<_>>()
        };
        let unused = "std/check/unused-ignore";
        // A rule that is off still counts as used.
        assert_eq!(rules(&[("salp::molang::unknown_query", x)], true), [unused]);
        assert_eq!(
            rules(
                &[
                    ("salp::molang::unknown_math", x),
                    ("salp.lang.bom", x),
                    ("salp.lang.empty_key", x),
                    ("salp.lang.bom", x + 2),
                ],
                true
            ),
            ["std/lang/empty-key", "std/lang/bom"]
        );
        assert_eq!(
            rules(&[("salp::molang::parse", x)], true),
            ["std/molang/parse"]
        );
        assert!(rules(&[], false).is_empty());
        // Validation that stopped early may have missed what they silence.
        let mut stopped = vec![finding("salp.schema.entity", x)];
        stopped[0].context.subcode = Some("validation-limit".into());
        finish_findings(&mut stopped, (&off, None), "a.json", source, None, || true);
        assert_eq!(stopped.len(), 1);
        assert_eq!(stopped[0].rule, "std/schema/incomplete");
        assert_eq!(rules(&[], true), [unused, unused]);
    }
}
