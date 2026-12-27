//! Host edits are sparse. Keep changed JSON literals in one byte buffer,
//! indexed by original offset so reordered keyframes still find them.
use salp_bedrock::{script_format_literals, ScriptLanguage};
use salp_bedrock_catalog::{EmbeddedLanguages, EmbeddedRule};
use salp_json::JsonDocument;
use salp_syntax::FastMap;
use std::ops::Range;

#[derive(Default)]
pub(super) struct Strings {
    ranges: FastMap<usize, Range<usize>>,
    bytes: Vec<u8>,
}

impl Strings {
    pub fn collect(doc: &JsonDocument, rules: &EmbeddedLanguages) -> Self {
        let mut strings = Self::default();
        let mut scratch = String::new();
        let mut molang = salp_molang::parser::ExpressionFormatter::default();
        rules.walk(doc, |hit, rule| {
            let language = match rule {
                EmbeddedRule::Molang { .. } => ScriptLanguage::Molang,
                EmbeddedRule::Mcfunction { .. } => ScriptLanguage::Command,
            };
            let Some(value) = hit.node.as_str() else {
                return;
            };
            if rewrite(&mut molang, language, value, &mut scratch) {
                let start = strings.bytes.len();
                serde_json::to_writer(&mut strings.bytes, &scratch).expect("writing to a Vec");
                strings
                    .ranges
                    .insert(hit.node.span().start as usize, start..strings.bytes.len());
            }
        });
        strings
    }

    pub fn is_empty(&self) -> bool {
        self.bytes.is_empty()
    }

    pub fn get(&self, offset: usize) -> Option<&str> {
        let range = self.ranges.get(&offset)?;
        std::str::from_utf8(&self.bytes[range.clone()]).ok()
    }
}

pub(crate) fn script(path: &str, source: &str) -> String {
    let mut scratch = String::new();
    let mut molang = salp_molang::parser::ExpressionFormatter::default();
    let mut out = String::with_capacity(source.len());
    let mut copied = 0;
    script_format_literals(path, source, |language, value, range| {
        if range.start <= copied || !rewrite(&mut molang, language, value, &mut scratch) {
            return;
        }
        let quote = source.as_bytes()[range.start - 1];
        if !matches!(quote, b'\'' | b'"') || source.as_bytes().get(range.end) != Some(&quote) {
            return;
        }
        out.push_str(&source[copied..range.start]);
        if &source[range.clone()] == value {
            // Whitespace changes cannot introduce a quote or backslash.
            out.push_str(&scratch);
        } else {
            out.push_str(&crate::documents::escaped_script_string(&scratch, quote));
        }
        copied = range.end;
    });
    out.push_str(&source[copied..]);
    out
}

fn rewrite(
    molang: &mut salp_molang::parser::ExpressionFormatter,
    language: ScriptLanguage,
    value: &str,
    out: &mut String,
) -> bool {
    out.clear();
    match language {
        ScriptLanguage::Molang => {
            // Simple paths and constants are common in animation channels.
            if value
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_'))
            {
                return false;
            }
            molang.rewrite(value, out)
        }
        ScriptLanguage::Command => salp_language_analysis::format_embedded_command(value, out),
    }
}

#[cfg(test)]
mod tests {
    use crate::{format_source, Analysis};
    use salp_json::Indent;

    fn check(path: &str, source: &str) -> String {
        let run = |s: &str| format_source(path, s, Indent::Tab).unwrap().unwrap();
        let pretty = run(source);
        assert_eq!(run(&pretty), pretty);
        let uri = format!("file:///p/{path}");
        let mut analysis = Analysis::try_new().unwrap();
        analysis.open_document(uri.clone(), "".into(), 1, source.into(), false);
        let request = serde_json::json!({"textDocument":{"uri": uri},"options":{"tabSize":4,"insertSpaces":false}});
        let edits = analysis.format_document(serde_json::from_value(request).unwrap());
        assert_eq!(edits.first().map_or(source, |e| &e.new_text), pretty);
        pretty
    }

    #[test]
    fn json_uses_activated_rules_and_original_offsets() {
        let pretty = check(
            "BP/animations/demo.json",
            r#"{
            "animations":{"animation.demo":{"timeline":{
                "2":"v.long_name=1+2;",
                "1":["/execute  as   @s run say  hello  world  ","@s keep  me","v.x +","q.life_time > 0"],
            }}}, "other":"v.x=1+2;"
        }"#,
        );
        {
            let result = &pretty;
            assert!(
                result.contains("/execute as @s run say hello  world\""),
                "{result}"
            );
            assert!(result.contains("@s keep  me"));
            assert!(result.contains("v.x +"));
            assert!(result.contains("v.x=1+2;"));
            assert!(result.find("hello").unwrap() < result.find("long_name").unwrap());
        }
        assert!(pretty.contains("v.long_name = 1 + 2;"), "{pretty}");
    }

    #[test]
    fn script_edits_only_static_arguments() {
        let source = r#"const untouched = 'say  hi';
player.runCommand('tag  @s   add  demo');
player.runCommandAsync("say  \"hello  world\"  ");
player.playAnimation("demo", {stopExpression: "q.life_time> 2"});
player.runCommand(prefix + "say  hi");
other("v.x=1;");"#;
        for path in ["BP/scripts/demo.ts", "BP/scripts/demo.js"] {
            let pretty = check(path, source);
            let expected = source
                .replace("tag  @s   add  demo", "tag @s add demo")
                .replace(r#"say  \"hello  world\"  "#, r#"say \"hello  world\""#);
            assert_eq!(pretty, expected.replace("life_time> 2", "life_time > 2"));
        }
    }

    #[test]
    fn preserves_json_command_arguments_and_rejects_broken_quotes() {
        let source = r#"p.runCommand('tellraw   @a   {"rawtext":[{"text":"a  b"}]}'); p.runCommand('tag  "broken');"#;
        assert_eq!(
            super::script("demo.js", source),
            source.replace("tellraw   @a   ", "tellraw @a ")
        );
    }
}
