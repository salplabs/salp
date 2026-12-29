//! Host edits are sparse. Keep changed JSON literals in one byte buffer,
//! indexed by original offset so reordered keyframes still find them.
use salp_bedrock::{script_format_literals, ScriptLanguage};
use salp_bedrock_catalog::{EmbeddedLanguages, EmbeddedRule};
use salp_json::JsonDocument;

#[derive(Default)]
pub(crate) struct Strings {
    // One word per 32 source bytes. High bits index the first edit
    // in the block, low bits mark opening quotes with replacements.
    blocks: Vec<u64>,
    ends: Vec<usize>,
    text: String,
}

impl Strings {
    pub fn collect(
        doc: &JsonDocument,
        rules: &EmbeddedLanguages,
        selection: std::ops::Range<usize>,
    ) -> Self {
        let mut strings = Self::default();
        let mut bytes = Vec::new();
        let mut scratch = String::new();
        let mut molang = salp_molang::parser::ExpressionFormatter::default();
        rules.walk(doc, |hit, rule| {
            let span = hit.node.span();
            if (span.start as usize) < selection.start || span.end as usize > selection.end {
                return;
            }
            let language = match rule {
                EmbeddedRule::Molang { .. } => ScriptLanguage::Molang,
                EmbeddedRule::Mcfunction { .. } => ScriptLanguage::Command,
            };
            let Some(value) = hit.node.as_str() else {
                return;
            };
            if rewrite(&mut molang, language, value, &mut scratch) {
                let offset = hit.node.span().start as usize;
                let block = offset / 32;
                let bit = 1u64 << (offset % 32);
                // The walk visits literals in source order. Multiple
                // matching rules for a literal share its slot.
                if block >= strings.blocks.len() {
                    strings.blocks.resize(block + 1, 0);
                    strings.blocks[block] = (strings.ends.len() as u64) << 32;
                } else if strings.blocks[block] & bit != 0 {
                    strings.ends.pop();
                    bytes.truncate(strings.ends.last().copied().unwrap_or(0));
                }
                strings.blocks[block] |= bit;
                serde_json::to_writer(&mut bytes, &scratch).expect("writing to a Vec");
                strings.ends.push(bytes.len());
            }
        });
        strings.text = String::from_utf8(bytes).expect("JSON is UTF-8");
        strings
    }

    pub fn is_empty(&self) -> bool {
        self.ends.is_empty()
    }

    pub fn get(&self, offset: usize) -> Option<&str> {
        let block = *self.blocks.get(offset / 32)?;
        let bit = 1u32 << (offset % 32);
        let mask = block as u32;
        if mask & bit == 0 {
            return None;
        }
        let index = (block >> 32) as usize + (mask & (bit - 1)).count_ones() as usize;
        let start = if index == 0 { 0 } else { self.ends[index - 1] };
        Some(&self.text[start..self.ends[index]])
    }
}

pub(crate) fn script<'a>(path: &str, source: &'a str) -> std::borrow::Cow<'a, str> {
    let mut out = String::new();
    let mut copied = 0;
    script_edits(path, source, |range, text| {
        if copied == 0 {
            out.reserve(source.len());
        }
        out.push_str(&source[copied..range.start]);
        out.push_str(text);
        copied = range.end;
    });
    if copied == 0 {
        return source.into();
    }
    out.push_str(&source[copied..]);
    out.into()
}

pub(crate) fn script_edits(
    path: &str,
    source: &str,
    mut emit: impl FnMut(std::ops::Range<usize>, &str),
) {
    let mut scratch = String::new();
    let mut molang = salp_molang::parser::ExpressionFormatter::default();
    let mut copied = 0;
    let ignored = salp_typescript::ignored_script_ranges(path, source);
    script_format_literals(path, source, |language, value, range| {
        if range.start <= copied
            || ignored.iter().any(|span| span.contains(&range.start))
            || !rewrite(&mut molang, language, value, &mut scratch)
        {
            return;
        }
        let quote = source.as_bytes()[range.start - 1];
        if !matches!(quote, b'\'' | b'"') || source.as_bytes().get(range.end) != Some(&quote) {
            return;
        }
        copied = range.end;
        if &source[range.clone()] == value {
            // Whitespace changes cannot introduce a quote or backslash.
            emit(range, &scratch);
        } else {
            emit(
                range,
                &crate::documents::escaped_script_string(&scratch, quote),
            );
        }
    });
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
    fn packed_edits_survive_every_block_alignment_and_keyframe_sorting() {
        for pad in 0..32 {
            let source = " ".repeat(pad)
                + r#"{"animations":{"animation.demo":{"timeline":{"2":["v.x=1;","v.y=2;"],"1":"v.z=3;"}}}}"#;
            let result = format_source("BP/animations/demo.json", &source, Indent::Tab)
                .unwrap()
                .unwrap();
            let json: serde_json::Value = serde_json::from_str(&result).unwrap();
            let timeline = &json["animations"]["animation.demo"]["timeline"];
            assert_eq!(timeline["2"], serde_json::json!(["v.x = 1;", "v.y = 2;"]));
            assert_eq!(timeline["1"], "v.z = 3;");
        }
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
    fn scripts_format_the_host_and_embedded_literals_together() {
        let source = r#"// Keep me
function tick(){player.runCommand('tag  @s add demo');player.playAnimation('demo',{stopExpression:'q.life_time>2'})}"#;
        for path in ["BP/scripts/demo.ts", "BP/scripts/demo.js"] {
            let pretty = check(path, source);
            assert!(
                pretty.starts_with(
                    "// Keep me\nfunction tick() {\n\tplayer.runCommand(\"tag @s add demo\");\n"
                ),
                "{pretty}"
            );
            assert!(
                pretty.contains(r#"stopExpression: "q.life_time > 2""#),
                "{pretty}"
            );
        }
    }

    #[test]
    fn ignore_markers_protect_only_the_targeted_script_nodes() {
        let source = r#"// oxfmt-ignore
function skip(){player.runCommand("tag  @s add skip")}
/* prettier-ignore */
player.playAnimation("test", {stopExpression:"q.life_time>2"});
player.runCommand("tag  @s add change");
"#;
        let pretty = check("main.ts", source);
        assert!(pretty.contains("tag  @s add skip"), "{pretty}");
        assert!(pretty.contains("q.life_time>2"), "{pretty}");
        assert!(pretty.contains("tag @s add change"), "{pretty}");
        let mut edits = Vec::new();
        super::script_edits("main.ts", source, |_, text| edits.push(text.to_owned()));
        assert_eq!(edits, ["tag @s add change"]);
    }

    #[test]
    fn escaped_tellraw_strings_round_trip_through_oxfmt() {
        let source = r#"p.runCommand('tellraw   @a   {"rawtext":[{"text":"it\'s  fine"}]}')"#;
        let pretty = check("main.js", source);
        assert!(
            pretty.contains(r#"tellraw @a {"rawtext":[{"text":"it\'s  fine"}]}"#),
            "{pretty}"
        );
    }

    #[test]
    fn script_edits_only_static_arguments() {
        let source = r#"const untouched = 'say  hi';
const logger = { runCommand(s) { console.log(s); } }; logger.runCommand("keep  spaces");
(logger?.runCommand)("keep  spaces");
class Logger { runCommand(s) { console.log(s); } }
new Logger().runCommand("keep  spaces");
function f() { const player = {}; }
class Local { #runCommand(s) {} f() { this.#runCommand('tag  @s add demo'); } }
player.runCommand('tag  @s   add  demo');
player.runCommandAsync("say  \"hello  world\"  ");
player.playAnimation("demo", {stopExpression: "q.life_time> 2"});
player.runCommand(prefix + "say  hi");
other("v.x=1;");"#;
        for path in ["BP/scripts/demo.ts", "BP/scripts/demo.js"] {
            let pretty = super::script(path, source);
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
