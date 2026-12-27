//! Rule severity overrides from `salp.check.rules`.
//!
//! Every Salp diagnostic carries a hierarchical rule id such as
//! `std/schema/deprecated` or `my-plugin/no-todo`. The CLI linter, the language
//! server and the IDE resolve the configured severity through [`RuleSet`], so
//! one `config.json` entry changes the result everywhere.

use std::collections::BTreeMap;

use serde_json::Value;

use crate::config::{RuleConfig, RuleSeverity};

/// Resolved `salp.check.rules` table.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct RuleSet {
    rules: BTreeMap<String, RuleConfig>,
}

impl RuleSet {
    pub fn new(rules: BTreeMap<String, RuleConfig>) -> Self {
        Self { rules }
    }

    pub fn from_config(rules: Option<&BTreeMap<String, RuleConfig>>) -> Self {
        Self::new(rules.cloned().unwrap_or_default())
    }

    pub fn is_empty(&self) -> bool {
        self.rules.is_empty()
    }

    /// The most specific configured entry for `id`: the exact id, then each
    /// parent `prefix/*`, then `*`. For `std/doctor/missing-namespace` that
    /// is `std/doctor/missing-namespace`, `std/doctor/*`, `std/*`, `*`.
    pub fn lookup(&self, id: &str) -> Option<&RuleConfig> {
        if self.rules.is_empty() {
            return None;
        }
        self.rules.get(id).or_else(|| {
            let mut rest = id;
            while let Some((prefix, _)) = rest.rsplit_once('/') {
                if let Some(setting) = self.rules.get(&format!("{prefix}/*")) {
                    return Some(setting);
                }
                rest = prefix;
            }
            self.rules.get("*")
        })
    }

    /// Configured severity for `id`, if any entry matches.
    pub fn configured(&self, id: &str) -> Option<RuleSeverity> {
        self.lookup(id).map(RuleConfig::severity)
    }

    /// Configured severity for `id`, else `default`.
    pub fn severity(&self, id: &str, default: RuleSeverity) -> RuleSeverity {
        self.configured(id).unwrap_or(default)
    }

    /// Options of the most specific matching `[severity, { options }]` entry.
    pub fn options(&self, id: &str) -> Option<&BTreeMap<String, Value>> {
        match self.lookup(id)? {
            RuleConfig::WithOptions(_, options) => Some(options),
            RuleConfig::Severity(_) => None,
        }
    }

    /// Stable fingerprint input for caches keyed on rule configuration.
    pub fn cache_key(&self) -> String {
        serde_json::to_string(&self.rules).unwrap_or_default()
    }
}

impl RuleConfig {
    pub fn severity(&self) -> RuleSeverity {
        match self {
            RuleConfig::Severity(severity) | RuleConfig::WithOptions(severity, _) => *severity,
        }
    }
}

impl RuleSeverity {
    /// Parse a manifest/finding severity; unknown values become warnings.
    pub fn parse_lenient(value: &str) -> Self {
        match value {
            "off" => RuleSeverity::Off,
            "error" => RuleSeverity::Error,
            _ => RuleSeverity::Warning,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            RuleSeverity::Off => "off",
            RuleSeverity::Warning => "warning",
            RuleSeverity::Error => "error",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rules(entries: &[(&str, RuleSeverity)]) -> RuleSet {
        RuleSet::new(
            entries
                .iter()
                .map(|(id, severity)| ((*id).to_owned(), RuleConfig::Severity(*severity)))
                .collect(),
        )
    }

    #[test]
    fn most_specific_entry_wins() {
        let set = rules(&[
            ("*", RuleSeverity::Off),
            ("std/*", RuleSeverity::Warning),
            ("std/json/*", RuleSeverity::Error),
            ("std/json/syntax", RuleSeverity::Warning),
        ]);
        assert_eq!(
            set.configured("std/json/syntax"),
            Some(RuleSeverity::Warning)
        );
        assert_eq!(set.configured("std/json/other"), Some(RuleSeverity::Error));
        assert_eq!(
            set.configured("std/doctor/gitignore"),
            Some(RuleSeverity::Warning)
        );
        assert_eq!(set.configured("plugin/rule"), Some(RuleSeverity::Off));
    }

    #[test]
    fn default_applies_without_a_match() {
        let set = rules(&[("std/json/*", RuleSeverity::Off)]);
        assert_eq!(set.configured("std/molang/parse"), None);
        assert_eq!(
            set.severity("std/molang/parse", RuleSeverity::Error),
            RuleSeverity::Error
        );
    }

    #[test]
    fn options_come_from_the_matching_entry() {
        let set: RuleSet = RuleSet::new(
            serde_json::from_str(r#"{"a/*": ["error", {"max": 3}], "a/b": "warning"}"#).unwrap(),
        );
        assert!(set.options("a/b").is_none());
        assert_eq!(set.options("a/c").unwrap()["max"], 3);
    }
}
