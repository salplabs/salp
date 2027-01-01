//! Commands with a slash get the same help as commands without one.

use lsp_types::{CompletionItem, CompletionTextEdit, Position};
use salp_bedrock_catalog::EmbeddedMcfunctionLeadingSlash;
use salp_mcfunction::{
    completions_at, hover_at, signature_help_at, CommandCatalog, EmptySchemaProvider,
    McfunctionLanguageService, McfunctionSource,
};

fn catalog() -> CommandCatalog {
    CommandCatalog::bundled().unwrap()
}

fn labels(line: &str, catalog: &CommandCatalog) -> Vec<String> {
    let end = Position::new(0, line.len() as u32);
    completions_at(line, end, catalog, &EmptySchemaProvider)
        .items
        .into_iter()
        .map(|item| item.label)
        .collect()
}

#[test]
fn a_slash_changes_no_completion() {
    let catalog = catalog();
    for (slash, plain) in [
        ("/", " "),
        ("/sa", "sa"),
        ("/execute ", "execute "),
        ("/execute as @a run ", "execute as @a run "),
        ("execute as @a run /sa", "execute as @a run sa"),
        ("execute as @a run /execute ", "execute as @a run execute "),
        ("/scoreboard ", "scoreboard "),
    ] {
        let expected = labels(plain, &catalog);
        assert!(!expected.is_empty(), "{plain}");
        assert_eq!(labels(slash, &catalog), expected, "{slash}");
    }
}

/// `line` once the command `say` is accepted at `cursor`.
fn accept_say(line: &str, cursor: usize, items: &[CompletionItem]) -> String {
    let say = items.iter().find(|item| item.label == "say");
    let say = say.unwrap_or_else(|| panic!("{line}: {items:?}"));
    let Some(CompletionTextEdit::Edit(edit)) = &say.text_edit else {
        panic!("{say:?}");
    };
    // These lines are ASCII or have what isn't before the edit.
    let units = line.encode_utf16().collect::<Vec<_>>();
    let end = edit.range.end.character as usize;
    assert_eq!(end, line[..cursor].encode_utf16().count(), "{line}");
    String::from_utf16(&units[..edit.range.start.character as usize]).unwrap()
        + &edit.new_text
        + &String::from_utf16(&units[end..]).unwrap()
}

#[test]
fn accepting_a_command_keeps_its_slash() {
    let catalog = catalog();
    for (line, expected) in [
        ("/sa", "/say"),
        ("/", "/say"),
        ("  sa", "  say"),
        ("execute as @a run /sa", "execute as @a run /say"),
        (
            "execute as @a[name=\"\u{1f600}\"] run /sa",
            "execute as @a[name=\"\u{1f600}\"] run /say",
        ),
        ("execute as @a run ", "execute as @a run say"),
    ] {
        let end = Position::new(0, line.encode_utf16().count() as u32);
        let items = completions_at(line, end, &catalog, &EmptySchemaProvider).items;
        assert_eq!(accept_say(line, line.len(), &items), expected);
    }

    let service = McfunctionLanguageService::default();
    let patterns = ["/commands/*".to_owned()];
    for (command, expected) in [
        ("/sa", "/say"),
        ("/execute as @a run /sa", "/execute as @a run /say"),
    ] {
        let source = format!(r#"{{"commands":["{command}"]}}"#);
        let cursor = source.find(command).unwrap() + command.len();
        let document = McfunctionSource::Jsonc {
            source: &source,
            pointer_patterns: &patterns,
            leading_slash: EmbeddedMcfunctionLeadingSlash::Required,
        };
        let position = Position::new(0, cursor as u32);
        let items = service
            .document_completions(document, position, &EmptySchemaProvider)
            .items;
        assert_eq!(
            accept_say(&source, cursor, &items),
            source.replace(command, expected)
        );
    }
}

#[test]
fn a_slash_keeps_signature_help() {
    let catalog = catalog();
    let help = |line: &str| {
        let end = Position::new(0, line.len() as u32);
        signature_help_at(line, end, &catalog, &EmptySchemaProvider)
    };
    for (slash, plain) in [
        ("/say ", "say "),
        ("/execute as ", "execute as "),
        ("execute as @a run /say ", "execute as @a run say "),
    ] {
        assert!(help(plain).is_some(), "{plain}");
        assert_eq!(help(slash), help(plain), "{slash}");
    }
}

#[test]
fn a_nested_command_with_a_slash_has_a_hover() {
    let catalog = catalog();
    let hover = |line: &str| {
        let name = Position::new(0, (line.find("say").unwrap() + 1) as u32);
        hover_at(line, name, &catalog).unwrap().contents
    };
    assert_eq!(
        hover("execute as @a run /say hi"),
        hover("execute as @a run say hi")
    );
}

#[test]
fn two_slashes_name_no_command() {
    let catalog = catalog();
    let service = McfunctionLanguageService::default();
    let messages = |source: McfunctionSource<'_>| {
        let findings = service.document_diagnostics(source, &EmptySchemaProvider);
        findings
            .into_iter()
            .map(|finding| (finding.range.start.character, finding.message))
            .collect::<Vec<_>>()
    };
    for (line, at) in [
        ("//say hi", 0),
        ("  //say hi", 2),
        ("execute as @a run //say hi", 18),
    ] {
        let unknown = "Unknown command \"//say\"".to_owned();
        let found = messages(McfunctionSource::Standalone { source: line });
        assert_eq!(found, [(at, unknown.clone())], "{line}");
        assert!(messages(McfunctionSource::Standalone {
            source: &line.replace("//", "/")
        })
        .is_empty());

        let typed = line.trim_end_matches("y hi");
        assert!(labels(typed, &catalog).is_empty(), "{typed}");
        let end = Position::new(0, line.len() as u32);
        assert!(signature_help_at(line, end, &catalog, &EmptySchemaProvider).is_none());
        let name = Position::new(0, at + 3);
        assert!(hover_at(line, name, &catalog).is_none(), "{line}");

        let host = format!(r#"{{"commands":["{line}"]}}"#);
        let start = host.find(line).unwrap() as u32;
        let patterns = ["/commands/*".to_owned()];
        for (leading_slash, expected) in [
            (EmbeddedMcfunctionLeadingSlash::Optional, unknown.clone()),
            (
                EmbeddedMcfunctionLeadingSlash::Forbidden,
                if line.contains("run") {
                    unknown.clone()
                } else {
                    "Embedded command must not start with `/`.".into()
                },
            ),
        ] {
            let source = McfunctionSource::Jsonc {
                source: &host,
                pointer_patterns: &patterns,
                leading_slash,
            };
            assert_eq!(messages(source), [(start + at, expected)], "{host}");
        }
    }
}
