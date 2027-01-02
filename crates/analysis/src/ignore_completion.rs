//! Completion of `salp-ignore` comments, in every language: the keyword and
//! the rules it can name, those reported where the comment applies first.

use std::borrow::Cow;
use std::ops::Range;

use lsp_types::{
    Command, CompletionItem, CompletionItemKind, Documentation, MarkupContent, MarkupKind,
    Position, TextEdit,
};
use salp_revision::Revision;
use salp_syntax::{IgnoreSlot, Ignores, IGNORE_KEYWORDS};

use crate::analysis::Analysis;
use crate::completion::TRIGGER_SUGGEST;
use crate::documents::{byte_range_with_index, Document, Language};
use crate::json_document::line_end_offset;
use crate::rules::ignorable_rules;

enum Slot<'a> {
    /// The start of a comment, up to where a keyword can be typed.
    Keyword(Range<usize>),
    /// A place for a rule, and the ignores of the file.
    Rule(IgnoreSlot<'a>, Ignores<'a>),
}

/// Whether `prefix`, the line up to the cursor, can end in the rules of an
/// ignore comment. The rules can't contain a colon, so only the text after the
/// last colon has to be searched. This keeps the check fast in single-line JSON
/// files.
fn may_name_rule(text: &Revision, prefix: Range<usize>) -> bool {
    let start = text.with_chunks_in(prefix.clone(), |chunks| {
        let mut start = prefix.end;
        for chunk in chunks.rev() {
            start -= chunk.len();
            if let Some(colon) = memchr::memrchr(b':', chunk.as_bytes()) {
                return start + colon + 1;
            }
        }
        start
    });
    start.is_some_and(|start| text.contains_str_in(start..prefix.end, IGNORE_KEYWORDS[0]))
}

fn slot_at(document: &Document, position: Position) -> Option<Slot<'_>> {
    let snapshot = document.effective_snapshot();
    let text = &document.text;
    let offset = snapshot.line_index.offset(text.len(), position);
    // In JSON, only a comment can contain an ignore. The token index already
    // exists for JSON completion, so this check is cheap.
    if snapshot
        .json_index()
        .is_some_and(|index| !index.in_comment_at_offset(text.len(), offset))
    {
        return None;
    }
    let mut cursor = snapshot.line_index.cursor();
    cursor.line(offset);
    if may_name_rule(text, cursor.bounds().start..offset) {
        let trivia = snapshot.trivia(document.language, text);
        if let Some(ignores) = salp_language_analysis::ignores(&document.uri, text, trivia) {
            if let Some(slot) = ignores.slot_at(text, offset) {
                return Some(Slot::Rule(slot, ignores));
            }
        }
    }
    salp_language_analysis::ignore_keyword_at(&document.uri, text, offset).map(Slot::Keyword)
}

/// Whether [`ignore_completion`] has the suggestions at `position`.
pub(crate) fn completes_ignore(document: &Document, position: Position) -> bool {
    slot_at(document, position).is_some()
}

/// The suggestions at `position`, or `None` outside of ignore comments.
pub(crate) fn ignore_completion(
    analysis: &Analysis,
    document: &Document,
    position: Position,
) -> Option<Vec<CompletionItem>> {
    let slot = slot_at(document, position)?;
    let source = document.text.as_ref();
    let lines = &document.effective_snapshot().line_index;
    match slot {
        Slot::Keyword(range) => {
            let line_end = line_end_offset(source, range.end);
            let rest = source[range.end..line_end].trim_start();
            let has_rules = !rest.is_empty() && !rest.starts_with("*/");
            let range = byte_range_with_index(source, range, lines);
            let effects = [
                "Hides problems on the next line that the rules named here report.",
                "Hides problems in this file that the rules named here report.",
            ];
            let items = IGNORE_KEYWORDS.iter().zip(effects);
            let items = items.map(|(keyword, effect)| {
                let mut item = item(keyword, CompletionItemKind::KEYWORD, range, effect.into());
                if !has_rules {
                    item.text_edit = Some(TextEdit::new(range, format!("{keyword} ")).into());
                    item.command = Some(Command {
                        title: "Suggest".into(),
                        command: TRIGGER_SUGGEST.into(),
                        arguments: None,
                    });
                }
                item
            });
            Some(items.collect())
        }
        Slot::Rule(slot, mut ignores) => {
            // The rule that is replaced must not hide what it ignores.
            ignores.remove(&slot.range);
            let reported = reported_rules(analysis, document, slot.line.as_ref(), ignores);
            let range = byte_range_with_index(source, slot.range, lines);
            let languages = &analysis.languages;
            let own = languages.rules().iter().map(|(id, _)| id.as_str());
            let rules = ignorable_rules(slot.line.is_none(), own);
            let rules = rules
                .into_iter()
                .filter(|rule| !slot.others.contains(&rule.as_str()));
            let items = rules.map(|rule| {
                let description = languages.rule_description(&rule).unwrap_or_default();
                // What rules of extensions report is not known here, but they
                // are few. A group can hide more than intended, so it is last.
                let order = match () {
                    () if reported.iter().any(|reported| *reported == rule) => 0,
                    () if rule.ends_with('*') => 3,
                    () if !rule.starts_with("std/") => 1,
                    () => 2,
                };
                CompletionItem {
                    sort_text: Some(format!("{order}{rule}")),
                    ..item(
                        &rule,
                        CompletionItemKind::VALUE,
                        range,
                        description.into_owned(),
                    )
                }
            });
            Some(items.collect())
        }
    }
}

/// The rules that report something on `line`, or anywhere without one, that
/// `ignores` don't silence.
fn reported_rules(
    analysis: &Analysis,
    document: &Document,
    line: Option<&Range<usize>>,
    mut ignores: Ignores<'_>,
) -> Vec<Cow<'static, str>> {
    let findings = analysis.findings_of(document, Some(Vec::new()), true);
    let covered = findings.into_iter().filter(|finding| {
        let start = finding.range.start;
        line.is_none_or(|line| line.start <= start && start <= line.end)
            && !ignores.silence(&finding.rule, Some(start))
    });
    let mut rules: Vec<_> = covered.map(|finding| finding.rule).collect();
    // Checking a script can take long, and one rule reports what that finds.
    if document.language == Language::Script {
        rules.push("std/typescript/check".into());
    }
    rules
}

fn item(
    label: &str,
    kind: CompletionItemKind,
    range: lsp_types::Range,
    documentation: String,
) -> CompletionItem {
    CompletionItem {
        label: label.into(),
        kind: Some(kind),
        documentation: Some(Documentation::MarkupContent(MarkupContent {
            kind: MarkupKind::Markdown,
            value: documentation,
        })),
        text_edit: Some(TextEdit::new(range, label.into()).into()),
        ..Default::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ignore_hover::ignore_hover;
    use lsp_types::CompletionTextEdit;

    /// The suggestions at `|` in `marked`, in their order, each with the line
    /// it leaves.
    fn complete(path: &str, language: &str, marked: &str) -> Vec<(String, String)> {
        let mut analysis = Analysis::try_new().unwrap();
        analysis.set_languages(crate::Languages::yaml());
        complete_in(&mut analysis, path, language, marked)
    }

    fn complete_in(
        analysis: &mut Analysis,
        path: &str,
        language: &str,
        marked: &str,
    ) -> Vec<(String, String)> {
        let offset = marked.find('|').unwrap();
        let source = marked.replacen('|', "", 1);
        let uri = format!("file:///workspace/{path}");
        analysis.open_document(uri.clone(), language.into(), 1, source.clone(), false);
        let lines = crate::LineIndex::new(&source);
        let position = lines.position(&source, offset);
        let params = serde_json::json!({"textDocument": {"uri": uri}, "position": position});
        // The server asks the script engine first.
        let script = analysis.typescript_request("textDocument/completion", &params);
        assert_eq!(script, None, "{marked}");
        let (mut items, _) = analysis
            .completion_items_at(&uri, position, None, false)
            .unwrap();
        items.sort_by_key(|item| item.sort_text.clone());
        let items = items.into_iter().map(|item| {
            let Some(CompletionTextEdit::Edit(edit)) = item.text_edit else {
                panic!("an edit");
            };
            let mut text = source.clone();
            let at = |position| lines.offset(source.len(), position);
            text.replace_range(at(edit.range.start)..at(edit.range.end), &edit.new_text);
            let line = text.lines().nth(position.line as usize).unwrap();
            (item.label, line.to_owned())
        });
        items.collect()
    }

    #[test]
    fn a_split_marker_only_suggests_rules_before_the_reason() {
        let before = format!("{}// salp-", " ".repeat(8192));
        let at = before.len();
        let text = Revision::from(format!("{before}nore std/mo: why"))
            .replace(at..at, "ig")
            .unwrap();
        let end = at + "ignore std/mo".len();
        assert!(may_name_rule(&text, 0..end));
        assert!(!may_name_rule(&text, 0..at + 2));
        assert!(!may_name_rule(&text, 0..text.len()));
        assert!(text.contiguous().is_none());
    }

    #[test]
    fn a_marker_before_a_json_key_does_not_join_the_line() {
        let uri = "file:///workspace/BP/manifest.json";
        let mut analysis = Analysis::try_new().unwrap();
        let padding = " ".repeat(1024 * 1024);
        let prefix = format!("{{{padding}/* salp-ignore std/schema/* */ \"he");
        let at = (0, prefix.len() as u32);
        let text = format!("{prefix}\":{{}}{padding}}}");
        analysis.open_document(uri.into(), "jsonc".into(), 1, text, true);
        let change = crate::DocumentContentChange {
            range: Some((at, at)),
            text: "a".into(),
        };
        let change = analysis
            .prepare_document_change(uri, 2, vec![change])
            .unwrap();
        assert!(analysis.apply_document_change(change, true));
        let document = analysis.document(uri).unwrap();
        assert!(slot_at(document, Position::new(0, at.1 + 1)).is_none());
        assert!(document.text.contiguous().is_none());
    }

    #[test]
    fn ordinary_words_leave_the_edited_revision_in_pieces() {
        let uri = "file:///workspace/BP/scripts/main.ts";
        let mut analysis = Analysis::try_new().unwrap();
        let text = "const name = '😀';\r\n".repeat(4096);
        analysis.open_document(uri.into(), "typescript".into(), 1, text, true);
        let at = (2048, 10);
        let change = crate::DocumentContentChange {
            range: Some((at, at)),
            text: "s".into(),
        };
        let change = analysis
            .prepare_document_change(uri, 2, vec![change])
            .unwrap();
        assert!(analysis.apply_document_change(change, true));
        let document = analysis.document(uri).unwrap();
        for line in [2048, 4095, 4096, 10_000] {
            let position = Position::new(line, 11);
            assert!(ignore_completion(&analysis, document, position).is_none());
            assert!(ignore_hover(&analysis, document, position).is_none());
        }
        assert!(document.text.contiguous().is_none());
    }

    #[test]
    fn every_language_completes_its_ignores() {
        for (path, language, marker, rest) in [
            ("BP/entities/a.json", "jsonc", "//", "{}"),
            ("BP/functions/a.mcfunction", "mcfunction", "#", "say hi"),
            ("RP/texts/en_US.lang", "lang", "##", "a=b"),
            ("BP/scripts/a.ts", "typescript", "//", "let a;"),
            ("a.molang", "molang", "//", "1"),
            ("BP/entities/a.yaml", "yaml", "#", "a: 1"),
        ] {
            let items = complete(path, language, &format!("{marker} sa|\n{rest}"));
            let expected = IGNORE_KEYWORDS.map(|word| (word.into(), format!("{marker} {word} ")));
            assert_eq!(items, expected, "{path}");
            let items = complete(
                path,
                language,
                &format!("{marker} salp-ignore std/schema/deprecated, std/mo|: why\n{rest}"),
            );
            let rule = "std/molang/unknown-query";
            let line = format!("{marker} salp-ignore std/schema/deprecated, {rule}: why");
            assert!(items.contains(&(rule.into(), line)), "{path}: {items:?}");
            let named = |(label, _): &(String, String)| label == "std/schema/deprecated";
            assert!(!items.iter().any(named), "{path}");
            for before in ["salp-ignore ", "salp-ignore-file std/lang/bom, "] {
                for end in ["\n", "\r\n"] {
                    let source = format!("{marker} {before}|{end}{rest}");
                    let items = complete(path, language, &source);
                    let line = format!("{marker} {before}{rule}");
                    assert!(items.contains(&(rule.into(), line)), "{source}");
                }
            }
        }
    }

    #[test]
    fn a_keyword_with_rules_changes_alone() {
        let items = complete("a.json", "jsonc", "// salp-ignore| std/molang/*\n{}");
        assert_eq!(items[1].1, "// salp-ignore-file std/molang/*");
    }

    #[test]
    fn rules_reported_on_the_line_come_first_and_groups_last() {
        let items = complete(
            "BP/functions/a.mcfunction",
            "mcfunction",
            "# salp-ignore |\nnotacommand",
        );
        assert_eq!(items[0].0, "std/mcfunction/command");
        assert_eq!(items[1].0, "std/controller/array-name");
        assert!(items.last().unwrap().0.ends_with("/*"));
    }

    #[test]
    fn a_replaced_rule_does_not_hide_what_it_ignores() {
        for (comment, first) in [
            ("# salp-ignore |std/mcfunction/command", true),
            ("# salp-ignore |std/*", true),
            ("# salp-ignore-file |std/mcfunction/command", true),
            ("# salp-ignore std/mcfunction/*, |", false),
        ] {
            let source = format!("{comment}\nnotacommand");
            let items = complete("BP/functions/a.mcfunction", "mcfunction", &source);
            assert_eq!(items[0].0 == "std/mcfunction/command", first, "{comment}");
        }
    }

    #[test]
    fn rules_of_commands_in_scripts_come_first() {
        let source = "// salp-ignore |\nworld.getDimension('overworld').runCommand('notacommand');";
        let items = complete("BP/scripts/a.ts", "typescript", source);
        assert!(items[0].0.starts_with("std/mcfunction/"), "{:?}", items[0]);
        assert_eq!(items[1].0, "std/typescript/check");
    }

    #[test]
    fn a_keyword_in_a_block_comment_leaves_room_for_rules() {
        let items = complete("a.json", "jsonc", "/* sa| */ {}");
        assert_eq!(items[0].1, "/* salp-ignore  */ {}");
    }

    #[test]
    fn only_rules_the_comment_can_ignore_are_suggested() {
        let labels = |keyword: &str| {
            let items = complete("a.json", "jsonc", &format!("// {keyword} |\n{{}}"));
            items
                .into_iter()
                .map(|(label, _)| label)
                .collect::<Vec<_>>()
        };
        let line = labels("salp-ignore");
        let file = labels("salp-ignore-file");
        for rule in ["std/asset/unreferenced", "std/asset/*", "std/check/*"] {
            assert!(!line.contains(&rule.to_owned()), "{rule}");
            assert!(file.contains(&rule.to_owned()), "{rule}");
        }
        for rule in ["std/json/syntax", "std/json/*", "std/molang/parse"] {
            assert!(!file.contains(&rule.to_owned()), "{rule}");
        }
        assert!(line.contains(&"std/*".to_owned()));
    }

    #[tokio::test]
    async fn rules_of_extensions_are_suggested() {
        let manifest = r#"{"id":"todo","name":"Todo","version":"1.0.0","contributes":{"rules":[{"name":"no-todo","path":"todo.wasm","description":"No TODO."}]}}"#;
        let fs = salp_fs::MemFs::with_files([
            ("config.json", b"{}".as_slice()),
            ("salp/extensions/todo/manifest.json", manifest.as_bytes()),
        ]);
        let mut analysis = Analysis::try_new().unwrap();
        assert!(analysis.set_languages(crate::Languages::load(&fs).await));
        let items = complete_in(&mut analysis, "a.json", "jsonc", "// salp-ignore to|\n{}");
        for rule in ["todo/no-todo", "todo/*"] {
            assert!(items.iter().any(|(label, _)| label == rule), "{items:?}");
        }
        assert_eq!(items[0].0, "todo/no-todo");
        // The comment's own problems are no reason to ignore them.
        let source = "// salp-ignore-file missing/rule, |\n{}";
        let items = complete_in(&mut analysis, "b.json", "jsonc", source);
        assert_eq!(items[0].0, "todo/no-todo");
        let description = analysis.languages.rule_description("todo/no-todo");
        assert_eq!(description.as_deref(), Some("No TODO."));
    }
}
