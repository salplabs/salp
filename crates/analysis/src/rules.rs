//! Stable rule ids for language diagnostics and `salp.check.rules` overrides.
//!
//! Language services report historical codes (`salp.json.syntax.*`,
//! `salp::molang::*`, `salp.schema`, …). Every published
//! diagnostic also carries a hierarchical rule id in `data.rule` (for example
//! `std/schema/deprecated` or `std/molang/unknown-query`). The linter reports the
//! same ids, and `salp.check.rules` resolves severities through them.

use std::borrow::Cow;

use salp_project_config::{RuleSet, RuleSeverity};
use salp_syntax::{is_file_rule, is_syntax_rule, IgnorePass, UNUSED_IGNORE_RULE};

/// A name nothing in the project defines, but a script, a player or another
/// add-on may, wherever it is used.
pub(crate) const UNDECLARED_RULE: &str = "std/schema/undeclared-name";

/// Map a historical diagnostic code to a rule id. `subcode` says what kind of
/// problem a schema finding is; `source` decides for code-less findings.
pub(crate) fn rule_id_for(code: &str, subcode: Option<&str>, source: &str) -> Cow<'static, str> {
    if code.starts_with("salp.json.syntax") || code == "salp.json.embedded.syntax" {
        return "std/json/syntax".into();
    }
    if code == "salp.schema.unavailable" {
        return "std/schema/incomplete".into();
    }
    if code == "salp.schema" {
        return schema_rule(subcode.unwrap_or_default()).into();
    }
    if let Some(rest) = code.strip_prefix("salp::molang::") {
        let name = rest.strip_prefix("embedded::").unwrap_or(rest);
        return format!(
            "std/molang/{}",
            kebab(if name.is_empty() { "other" } else { name })
        )
        .into();
    }
    if let Some(rest) = code.strip_prefix("salp::mcfunction::") {
        let name = rest.strip_prefix("embedded::").unwrap_or(rest);
        if name == "undeclared_name" {
            return UNDECLARED_RULE.into();
        }
        return format!(
            "std/mcfunction/{}",
            kebab(if name.is_empty() { "embedded" } else { name })
        )
        .into();
    }
    if let Some(rest) = code.strip_prefix("salp.controller.") {
        return format!("std/controller/{}", kebab(rest)).into();
    }
    if let Some(rest) = code.strip_prefix("salp.entity.") {
        return format!("std/entity/{}", kebab(rest)).into();
    }
    if let Some(rest) = code.strip_prefix("salp.material.") {
        return format!("std/material/{}", kebab(rest)).into();
    }
    if let Some(rest) = code.strip_prefix("salp.lang.") {
        return format!("std/lang/{}", kebab(rest)).into();
    }
    if let Some(rest) = code.strip_prefix("salp.transformer.") {
        let name = rest.split('.').next().unwrap_or(rest);
        return format!("std/transformer/{}", kebab(name)).into();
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
        )
        .into(),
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

/// Every id and group that can silence something in a comment for one line or,
/// with `whole_file`, for the file. `extension_rules` are the ids of the rules
/// that extensions have.
pub(crate) fn ignorable_rules<'a>(
    whole_file: bool,
    extension_rules: impl Iterator<Item = &'a str>,
) -> Vec<String> {
    let std = RULE_DESCRIPTIONS.iter().map(|(id, _)| *id);
    let mut rules: Vec<String> = Vec::new();
    let mut groups: Vec<String> = Vec::new();
    for id in std.chain(extension_rules) {
        if is_syntax_rule(id) || !whole_file && is_file_rule(id) {
            continue;
        }
        rules.push(id.to_owned());
        for (slash, _) in id.match_indices('/') {
            let group = format!("{}/*", &id[..slash]);
            if !groups.contains(&group) {
                groups.push(group);
            }
        }
    }
    rules.append(&mut groups);
    rules
}

/// What each of Salp's rules that a comment can name reports.
const RULE_DESCRIPTIONS: &[(&str, &str)] = &[
    ("std/asset/unreferenced", "A file nothing in the project is known to use."),
    (UNUSED_IGNORE_RULE, "An ignore comment that hides nothing or doesn't name a rule."),
    ("std/controller/array-name", "A render controller array whose name doesn't start with `Array.`."),
    ("std/controller/shadowed-transition", "A transition after one that always fires, so it never runs."),
    ("std/controller/undeclared-resource", "A texture, geometry or material name that a client entity or attachable using the render controller doesn't declare."),
    ("std/controller/unknown-array", "An array the render controller doesn't declare."),
    ("std/controller/unmatched-bone", "A bone pattern that matches no bone of the geometries it is used with."),
    ("std/controller/unreachable-state", "An animation controller state no transition reaches from the initial state."),
    ("std/controller/unused-array", "A render controller array nothing reads."),
    ("std/controller/wrong-resource", "A render controller resource of the wrong kind, such as a texture picked as its geometry."),
    ("std/entity/unknown-property", "A property filter on another entity whose property no project or vanilla entity declares."),
    ("std/entity/unreferenced-component-group", "A component group no event of the entity adds or removes."),
    ("std/entity/unreferenced-event", "An entity event nothing in the project is known to trigger."),
    ("std/geometry/empty-face", "A face with a zero `uv_size`, which shows no texture."),
    ("std/geometry/unknown-material-instance", "A material instance that no block drawing the geometry declares."),
    ("std/geometry/uv-outside-texture", "A face or box UV that reads outside the texture."),
    ("std/geometry/uv-rotation", "A `uv_rotation` that isn't a quarter turn, or that the file's format version doesn't read."),
    ("std/json/syntax", "JSON that can't be parsed."),
    ("std/lang/bom", "A byte order mark at the start of a `.lang` file."),
    ("std/lang/duplicate-key", "A translation key defined twice. The last value wins."),
    ("std/lang/empty-key", "A translation without a key."),
    ("std/lang/key-whitespace", "A translation key that contains whitespace."),
    ("std/lang/missing-catalog", "Translations without a `languages.json` that lists the supported languages."),
    ("std/lang/missing-english", "A `languages.json` that doesn't list `en_US`, the fallback language."),
    ("std/lang/missing-locale-file", "A language in `languages.json` that has no `.lang` file."),
    ("std/lang/missing-separator", "A line without `=` between key and value."),
    ("std/lang/placeholder-mismatch", "A translation whose placeholders differ from the ones in `en_US`."),
    ("std/lang/unlisted-locale", "A `.lang` file whose language `languages.json` doesn't list."),
    ("std/lang/unreferenced-key", "A translation key nothing in the project is known to use."),
    ("std/material/inheritance-cycle", "A material that inherits from itself."),
    ("std/material/overrides-vanilla", "A material named like one of vanilla's, which changes the vanilla one."),
    ("std/material/unknown-parent", "A parent material neither vanilla nor the project defines."),
    ("std/mcfunction/command", "A problem in a command, such as an unknown command or a wrong argument."),
    ("std/mcfunction/embedded", "A problem in a command inside another file, such as an unknown command or a wrong argument."),
    ("std/mcfunction/forbidden-slash", "A command that must not start with `/` here."),
    ("std/mcfunction/missing-slash", "A command that must start with `/` here."),
    ("std/mcfunction/syntax", "A command that can't be parsed."),
    ("std/molang/argument-type", "A Molang argument of the wrong type."),
    ("std/molang/constant-call", "Parentheses after a Molang name that is a value, not a function."),
    ("std/molang/invalid-assignment", "An assignment target that Bedrock Molang does not allow."),
    ("std/molang/invalid-coalesce", "A `??` expression whose left-hand side is not a `variable.*`, `temp.*`, or `context.*` path."),
    ("std/molang/invalid-loop-control", "A `break` or `continue` statement outside a `loop` or `for_each`."),
    ("std/molang/invalid-redirect", "An invalid entity pointer `->` expression or assignment."),
    ("std/molang/leading-semicolon", "A Molang expression starting with `;`."),
    ("std/molang/math-unavailable", "A Molang math function that isn't available in the active Molang or target version."),
    ("std/molang/missing-argument", "A Molang function with too few arguments."),
    ("std/molang/missing-semicolon", "A complex Molang expression missing its trailing `;`."),
    ("std/molang/parse", "Molang that can't be parsed."),
    ("std/molang/query-context", "A Molang query that isn't available in this place."),
    ("std/molang/query-unavailable", "A Molang query that isn't available in the project's target version."),
    ("std/molang/resource-array-arithmetic", "Arithmetic or math performed on a render controller resource array element."),
    ("std/molang/sign-post-op", "A `math.sign(...)` combined with a constant offset that Bedrock's optimizer can miscompile."),
    ("std/molang/string-arithmetic", "Arithmetic performed on a Molang string expression."),
    ("std/molang/tokenize", "Molang that can't be parsed."),
    ("std/molang/unexpected-argument", "A Molang function with too many arguments."),
    ("std/molang/unknown-math", "A `math` function Molang doesn't have."),
    ("std/molang/unknown-query", "A Molang query Salp doesn't know."),
    ("std/molang/unreachable-statement", "A statement after `break`, `continue`, or `return` that never runs."),
    ("std/plugin/error", "An extension rule that failed while checking the file."),
    ("std/schema/deprecated", "Something Minecraft still accepts, but that shouldn't be used anymore."),
    ("std/schema/incomplete", "A file Salp couldn't check, or only in part."),
    ("std/schema/invalid-value", "A value with the wrong type, or one that isn't allowed here."),
    ("std/schema/missing-property", "A required property that is missing."),
    (UNDECLARED_RULE, "A name the project uses but never defines. Another add-on or a script may."),
    ("std/schema/unknown-property", "A property or component Salp doesn't know."),
    ("std/schema/unknown-reference", "A name neither the project nor vanilla defines."),
    ("std/schema/unshared-name", "A name in a shared animation that some of the entities using it don't have."),
    ("std/schema/version-mismatch", "Something Minecraft doesn't have in this format version, target version or set of experiments."),
    ("std/transformer/invalid-option-value", "A transformer option with a value it doesn't accept."),
    ("std/transformer/missing-argument", "A transformer without a required argument."),
    ("std/transformer/missing-file", "A transformer input file that wasn't found."),
    ("std/transformer/schema", "A transformer argument or option that doesn't fit its schema."),
    ("std/transformer/syntax", "A transformer statement that can't be parsed."),
    ("std/transformer/unexpected-argument", "A transformer with too many arguments."),
    ("std/transformer/unknown", "A transformer that doesn't exist."),
    ("std/transformer/unknown-option", "An option the transformer doesn't have."),
    ("std/typescript/check", "A problem the JavaScript and TypeScript checker found."),
];

/// The rules of a group such as `std/molang/` that a comment can ignore.
fn group_rules(group: &str) -> impl Iterator<Item = &'static str> + '_ {
    let ids = RULE_DESCRIPTIONS.iter().map(|(id, _)| *id);
    ids.filter(move |id| group.ends_with('/') && id.starts_with(group) && !is_syntax_rule(id))
}

/// Whether only a `salp-ignore-file` can ignore anything `rule` names.
pub(crate) fn needs_file_ignore(rule: &str) -> bool {
    match rule.strip_suffix('*') {
        Some(group) => {
            let mut rules = group_rules(group).peekable();
            rules.peek().is_some() && rules.all(is_file_rule)
        }
        None => is_file_rule(rule),
    }
}

/// What `rule`, a rule id or a group such as `std/molang/*`, reports. `None`
/// for an id that names no known rule; without the ids of the `installed`
/// extensions, any extension may have it.
pub(crate) fn rule_description(
    rule: &str,
    installed: Option<&[String]>,
) -> Option<Cow<'static, str>> {
    let (extension, name) = rule.split_once('/')?;
    if extension.is_empty() || name.is_empty() || rule.contains(char::is_whitespace) {
        return None;
    }
    if extension != "std" {
        let known = installed.is_none_or(|ids| ids.iter().any(|id| id == extension));
        return known.then(|| match name {
            "*" => format!("Every rule of the extension `{extension}`.").into(),
            _ => format!("A rule of the extension `{extension}`.").into(),
        });
    }
    if name == "*" {
        return Some("Every rule of Salp.".into());
    }
    let Some(group) = rule.strip_suffix('*') else {
        let (_, description) = RULE_DESCRIPTIONS.iter().find(|(id, _)| *id == rule)?;
        return Some((*description).into());
    };
    let rules: Vec<_> = group_rules(group).map(|id| format!("- `{id}`")).collect();
    (!rules.is_empty()).then(|| format!("Every rule of this group:\n\n{}", rules.join("\n")).into())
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
    is_syntax_rule(&finding.rule)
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
            assert!(rule_description(rule, None).is_some(), "{rule}");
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
            let id = rule_id_for("salp.schema", Some(subcode), "salp");
            assert_eq!(id, rule, "{subcode}");
            assert!(rule_description(rule, None).is_some(), "{rule}");
        }
    }

    #[test]
    fn schema_rules_are_set_alone_or_with_one_wildcard() {
        let kept = |rule: &str| {
            let mut findings = SCHEMA_RULES
                .map(|(subcode, _)| crate::Finding {
                    code: Some("salp.schema".into()),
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
        let diagnostic = |code: &'static str| crate::Finding {
            code: Some(code.into()),
            severity: crate::Severity::Error,
            message: code.into(),
            ..Default::default()
        };
        let mut diagnostics = vec![
            diagnostic("salp.schema"),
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
        let finding = |code: &'static str, start: usize| crate::Finding {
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
        let rules = |codes: &[(&'static str, usize)], complete: bool| {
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
        let mut stopped = vec![finding("salp.schema", x)];
        stopped[0].context.subcode = Some("validation-limit".into());
        finish_findings(&mut stopped, (&off, None), "a.json", source, None, || true);
        assert_eq!(stopped.len(), 1);
        assert_eq!(stopped[0].rule, "std/schema/incomplete");
        assert_eq!(rules(&[], true), [unused, unused]);
    }
}
