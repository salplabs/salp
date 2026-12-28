//! Hover cards of `salp-ignore` comments, in every language: what the rule
//! under the pointer reports and where the comment ignores it.

use lsp_types::{Hover, HoverContents, MarkupContent, MarkupKind, Position};
use salp_bedrock_catalog::format_text_card;
use salp_syntax::{is_syntax_rule, mentions_ignore};

use crate::analysis::Analysis;
use crate::documents::{byte_range_with_index, Document};
use crate::json_document::{line_end_offset, line_start_offset};
use crate::rules::{needs_file_ignore, rule_description};

pub(crate) fn ignore_hover(
    analysis: &Analysis,
    document: &Document,
    position: Position,
) -> Option<Hover> {
    let snapshot = document.effective_snapshot();
    let source = document.text.as_ref();
    let offset = snapshot.position_to_offset(source, position);
    // The rules stand on the keyword's line, so other lines skip reading the
    // file's comments.
    let line = line_start_offset(source, offset)..line_end_offset(source, offset);
    if !mentions_ignore(&source[line]) {
        return None;
    }
    let part = salp_language_analysis::ignores(
        &document.uri,
        source,
        snapshot.trivia(document.language, source),
    )?
    .part_at(offset)?;
    let place = match &part.line {
        None => "in this file".to_owned(),
        // Nothing follows the comment.
        Some(line) if source[line.clone()].trim().is_empty() => "on the next line".to_owned(),
        Some(line) => {
            let line = snapshot.line_index.position(source, line.start).line + 1;
            format!("on line {line}")
        }
    };
    let card = match part.rule {
        None => format_text_card(
            "Ignore comment",
            &source[part.range.clone()],
            &format!("Hides problems {place} that the rules named here report."),
        ),
        Some(rule) => {
            let installed = analysis.languages.installed().map(AsRef::as_ref);
            let description = rule_description(rule, installed)?;
            let effect = if is_syntax_rule(rule) {
                "Syntax errors can't be ignored.".to_owned()
            } else if part.line.is_some() && needs_file_ignore(rule) {
                "Only `salp-ignore-file` can ignore this.".to_owned()
            } else {
                format!("Ignored {place}.")
            };
            format_text_card("Rule", rule, &format!("{description}\n\n*{effect}*"))
        }
    };
    Some(Hover {
        contents: HoverContents::Markup(MarkupContent {
            kind: MarkupKind::Markdown,
            value: card,
        }),
        range: Some(byte_range_with_index(
            source,
            part.range,
            &snapshot.line_index,
        )),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The card at `needle` and the text it is about.
    fn hover(path: &str, language: &str, source: &str, needle: &str) -> Option<(String, String)> {
        let mut analysis = Analysis::try_new().unwrap();
        let uri = format!("file:///workspace/{path}");
        analysis.open_document(uri.clone(), language.into(), 1, source.into(), false);
        let lines = crate::LineIndex::new(source);
        let position = lines.position(source, source.find(needle).unwrap() + 1);
        let params = serde_json::json!({"textDocument": {"uri": uri}, "position": position});
        let hover = analysis.hover(serde_json::from_value(params.clone()).unwrap())?;
        // The server asks the script engine first.
        let script = analysis.typescript_request("textDocument/hover", &params);
        assert_eq!(script, None, "{path}");
        let HoverContents::Markup(card) = hover.contents else {
            panic!("a Markdown card");
        };
        let range = hover.range.unwrap();
        let text = lines.offset(source.len(), range.start)..lines.offset(source.len(), range.end);
        Some((card.value, source[text].to_owned()))
    }

    #[test]
    fn every_language_explains_its_ignores() {
        let rule = "std/schema/deprecated";
        for (path, language, source) in [
            (
                "BP/entities/a.json",
                "jsonc",
                "{\n// salp-ignore RULE: why\n\"a\": 1 }",
            ),
            (
                "BP/functions/a.mcfunction",
                "mcfunction",
                "\n# salp-ignore RULE\nsay hi",
            ),
            ("RP/texts/en_US.lang", "lang", "\n## salp-ignore RULE\na=b"),
            (
                "BP/scripts/a.ts",
                "typescript",
                "\n// salp-ignore RULE\nlet a;",
            ),
            ("a.molang", "molang", "\n// salp-ignore RULE\n1"),
            ("BP/entities/a.yaml", "yaml", "\n# salp-ignore RULE\na: 1"),
        ] {
            let source = source.replace("RULE", rule);
            let (card, text) = hover(path, language, &source, rule).expect(path);
            assert_eq!(text, rule, "{path}");
            assert!(card.contains("shouldn't be used"), "{path}: {card}");
            assert!(card.ends_with("*Ignored on line 3.*"), "{path}: {card}");
            let (card, text) = hover(path, language, &source, "salp-ignore").expect(path);
            assert_eq!(text, "salp-ignore", "{path}");
            assert!(card.contains("on line 3"), "{path}: {card}");
        }
    }

    #[test]
    fn cards_say_what_the_comment_cannot_ignore() {
        for (comment, needle, effect) in [
            ("salp-ignore-file std/molang/*", "std", "in this file"),
            ("salp-ignore std/json/syntax", "std", "can't be ignored"),
            (
                "salp-ignore std/asset/unreferenced",
                "std",
                "Only `salp-ignore-file`",
            ),
            ("salp-ignore std/asset/*", "std", "Only `salp-ignore-file`"),
            ("salp-ignore std/lang/*", "std", "Ignored on line 2"),
            ("salp-ignore demo/no-todo", "demo", "extension `demo`"),
        ] {
            let source = format!("// {comment}\n{{}}");
            let (card, _) = hover("BP/entities/a.json", "jsonc", &source, needle).expect(comment);
            assert!(card.contains(effect), "{comment}: {card}");
        }
        for (comment, needle) in [
            ("salp-ignore std/molang/unknown-qurey", "std"),
            ("salp-ignore std/schema/deprecated: reason", "reason"),
            ("salp-ignore /deprecated", "/deprecated"),
            ("salp-ignore std/schema/deprecated because", "std"),
            ("ignore std/schema/deprecated", "std"),
        ] {
            let source = format!("// {comment}\n{{}}");
            let card = hover("BP/entities/a.json", "jsonc", &source, needle);
            assert_eq!(card, None, "{comment}");
        }
    }
}
