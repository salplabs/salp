//! Compact embedded languages only while writing the final production
//! document. A cursor follows the same paths through edited and parsed JSON.
use salp_bedrock_catalog::{BedrockCatalog, EmbeddedLanguages, EmbeddedRule};
use salp_json::{PointerAutomaton, PointerState, StringWriter};
use salp_pipeline::ModuleContent;
use salp_project_config::BuildMode;
use std::cell::RefCell;

pub(super) fn encode(
    packs: &std::collections::BTreeMap<String, String>,
    path: &str,
    content: &ModuleContent,
    mode: BuildMode,
) -> Option<Vec<u8>> {
    if mode != BuildMode::Production {
        return None;
    }
    // Parsed once for the rules and the encoder.
    let content = &content.opened();
    let open = content.open_json()?;
    let root = open.view();
    let path = salp_bedrock_catalog::PackRoots::project_path(path, packs);
    let Some(rules) = BedrockCatalog::formatting_languages(&path, Some(root), None) else {
        // Encode the document here, because the caller would parse the original
        // source again.
        return matches!(
            content,
            ModuleContent::Document {
                passthrough: false,
                ..
            }
        )
        .then(|| salp_pipeline::encode_content(content, mode));
    };
    let paths = rules.automaton();
    let scratch = RefCell::new(String::new());
    let writer = Cursor {
        paths: &paths,
        state: paths.root(),
        rules: &rules,
        scratch: &scratch,
    };
    Some(salp_pipeline::encode_with_strings(content, mode, writer))
}

#[derive(Clone, Copy)]
struct Cursor<'a> {
    paths: &'a PointerAutomaton<'a>,
    state: PointerState,
    rules: &'a EmbeddedLanguages,
    scratch: &'a RefCell<String>,
}

impl StringWriter for Cursor<'_> {
    fn key(self, key: &str) -> Self {
        Self {
            state: self.paths.key(self.state, key),
            ..self
        }
    }
    fn index(self, index: usize) -> Self {
        Self {
            state: self.paths.index(self.state, index),
            ..self
        }
    }
    fn active(self) -> bool {
        self.state.is_hit()
    }
    fn replace(self, value: &str, out: &mut String) -> bool {
        for id in self.paths.rules(self.state) {
            let rule = self.rules.rule(id);
            if !rule.activates(value) {
                continue;
            }
            let mut scratch = self.scratch.borrow_mut();
            let changed = match rule {
                EmbeddedRule::Molang { .. } => salp_molang_syntax::compact(value, &mut scratch),
                EmbeddedRule::Mcfunction { .. } => {
                    salp_language_analysis::format_embedded_command(value, &mut scratch)
                }
            };
            if changed {
                salp_json::write_quoted(&scratch, out);
                return true;
            }
        }
        false
    }
}

/// Resolve exact method selectors once from the same file definition the
/// editor uses. Unsupported patterns must never broaden a production edit.
pub(super) fn script_rules(mode: BuildMode, minify: bool) -> &'static [salp_bundler::LiteralRule] {
    use salp_bundler::{LiteralLanguage, LiteralRule};
    use std::sync::OnceLock;
    static RULES: OnceLock<Vec<LiteralRule>> = OnceLock::new();
    if mode != BuildMode::Production || !minify {
        return &[];
    }
    if let Some(rules) = RULES.get() {
        return rules;
    }
    let Ok(data) = salp_bedrock_data::BedrockDataHandle::current() else {
        return &[];
    };
    RULES.get_or_init(|| {
        let mut rules = Vec::new();
        let Ok(source) = data.text("bedrock/fileDefinition/script.json") else {
            return rules;
        };
        let doc = salp_json::JsonDocument::parse(source);
        let Some(entries) = doc
            .root()
            .and_then(|v| v.get("embeddedLanguages"))
            .and_then(|v| v.as_array())
        else {
            return rules;
        };
        for entry in entries {
            let language = match entry.get("contentMediaType").and_then(|s| s.as_str()) {
                Some("text/x-molang") => LiteralLanguage::Molang,
                Some("text/x-mcfunction") => LiteralLanguage::Command,
                _ => continue,
            };
            let Some(select) = entry
                .get("select")
                .and_then(|v| v.as_str())
                .and_then(|s| salp_language_analysis::ScriptSelect::parse(s).ok())
            else {
                continue;
            };
            for pattern in entry
                .get("match")
                .and_then(|v| v.as_array())
                .into_iter()
                .flatten()
            {
                let Some(callee) = pattern.get("callee") else {
                    continue;
                };
                if pattern.get("type").and_then(|s| s.as_str()) != Some("CallExpression")
                    || callee.get("type").and_then(|s| s.as_str()) != Some("MemberExpression")
                    || callee.as_object().is_none_or(|o| o.len() != 2)
                    || !supported_arguments(pattern, &select)
                {
                    continue;
                }
                let Some(method) = callee.get("property").and_then(|v| v.as_str()) else {
                    continue;
                };
                rules.push(LiteralRule {
                    method: method.into(),
                    language,
                    select: select.clone(),
                });
            }
        }
        rules
    })
}

fn supported_arguments(
    pattern: salp_json::JsonNode<'_>,
    select: &salp_language_analysis::ScriptSelect,
) -> bool {
    use salp_language_analysis::ScriptSelect;
    let Some(fields) = pattern.as_object() else {
        return false;
    };
    let Some(args) = pattern.get("arguments") else {
        return fields.len() == 2;
    };
    // Oxc checks that the selected argument is a string literal. Reject
    // any further constraints we cannot verify at emission time.
    let ScriptSelect::Argument(index) = select else {
        return false;
    };
    let Some(arg) = args.get(&index.to_string()) else {
        return false;
    };
    fields.len() == 3
        && args.as_object().is_some_and(|o| o.len() == 1)
        && arg.as_object().is_some_and(|o| o.len() == 2)
        && arg.get("type").and_then(|v| v.as_str()) == Some("Literal")
        && arg.get("typeof").and_then(|v| v.as_str()) == Some("string")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn production_source_without_rules_finishes_with_the_open_document() {
        let content = ModuleContent::Source {
            text: r#"{ "$schema": "example", "value": 1 }"#.into(),
            passthrough: false,
        };
        let bytes = encode(
            &Default::default(),
            "BP/a.json",
            &content,
            BuildMode::Production,
        );
        assert_eq!(bytes.unwrap(), br#"{"value":1}"#);
    }

    #[test]
    fn embedded_edited_values_are_compacted_during_encoding() {
        let value = ModuleContent::json(serde_json::json!({
            "animations":{"animation.demo":{"timeline":{"0":"v.foo = 1 + 2;"}}},
            "other":"v.foo = 1 + 2;"
        }));
        let path = "BP/animations/demo.json";
        assert!(encode(&Default::default(), path, &value, BuildMode::Debug).is_none());
        let bytes = encode(&Default::default(), path, &value, BuildMode::Production).unwrap();
        let result: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(
            result["animations"]["animation.demo"]["timeline"]["0"],
            "v.foo=1+2;"
        );
        assert_eq!(result["other"], "v.foo = 1 + 2;");
    }
}
