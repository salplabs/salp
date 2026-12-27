//! Edits preserve unrelated entries, comments, and the document's line endings.
use lsp_types::{
    CodeAction, CodeActionKind, CodeActionOrCommand, Diagnostic, DocumentChanges,
    OptionalVersionedTextDocumentIdentifier, TextDocumentEdit, TextEdit, WorkspaceEdit,
};

use crate::{analysis::Analysis, documents::Document};
use std::sync::Arc;

pub(crate) fn code_actions(
    analysis: &Analysis,
    document: &Document,
    diagnostics: &[Diagnostic],
) -> Vec<CodeActionOrCommand> {
    let snapshot = document.effective_snapshot();
    let Some(parsed) = snapshot.lang().map(AsRef::as_ref) else {
        return Vec::new();
    };
    let source = document.text.as_ref();
    let mut actions = Vec::new();
    let action = |title: String, kind, edits: Vec<TextEdit>| -> Option<CodeActionOrCommand> {
        Some(CodeActionOrCommand::CodeAction(CodeAction {
            title,
            kind: Some(kind),
            edit: Some(WorkspaceEdit {
                document_changes: Some(DocumentChanges::Edits(vec![TextDocumentEdit {
                    text_document: OptionalVersionedTextDocumentIdentifier {
                        uri: document.uri.parse().ok()?,
                        version: Some(document.version),
                    },
                    edits: edits.into_iter().map(lsp_types::OneOf::Left).collect(),
                }])),
                ..Default::default()
            }),
            ..Default::default()
        }))
    };
    let has_rule = |rule: &str| {
        diagnostics.iter().any(|diagnostic| {
            diagnostic.code.as_ref() == Some(&lsp_types::NumberOrString::String(rule.into()))
        })
    };
    if has_rule("std/lang/bom") && source.starts_with('\u{feff}') {
        actions.extend(action(
            "Remove UTF-8 byte order mark".into(),
            CodeActionKind::QUICKFIX,
            vec![TextEdit::new(
                super::lsp_range_with_index(source, 0..3, &snapshot.line_index),
                String::new(),
            )],
        ));
    }
    let removal = |entry: super::LangEntry<'_>| {
        let line = entry.line_range();
        let end = source[line.end..]
            .find('\n')
            .map_or(line.end, |i| line.end + i + 1);
        TextEdit::new(
            super::lsp_range_with_index(source, line.start..end, &snapshot.line_index),
            String::new(),
        )
    };
    let unreferenced: Vec<_> = diagnostics
        .iter()
        .filter(|diagnostic| {
            matches!(&diagnostic.code, Some(lsp_types::NumberOrString::String(code))
                if code == "std/lang/unreferenced-key")
        })
        .map(|diagnostic| diagnostic.range)
        .collect();
    if !unreferenced.is_empty() {
        let edits: Vec<_> = parsed
            .entries()
            .filter(|entry| {
                unreferenced.contains(&super::lsp_range_with_index(
                    source,
                    entry.key_range(),
                    &snapshot.line_index,
                ))
            })
            .map(removal)
            .collect();
        let title = match edits.len() {
            1 => "Remove unused key",
            _ => "Remove unused keys",
        };
        if !edits.is_empty() {
            actions.extend(action(title.into(), CodeActionKind::QUICKFIX, edits));
        }
    }
    if has_rule("std/lang/duplicate-key") {
        let mut seen = std::collections::BTreeSet::new();
        let mut edits = Vec::new();
        for entry in parsed.entries().rev() {
            if !seen.insert(entry.key()) {
                edits.push(removal(entry));
            }
        }
        if !edits.is_empty() {
            actions.extend(action(
                "Remove shadowed duplicate keys (keep last values)".into(),
                CodeActionKind::QUICKFIX,
                edits,
            ));
        }
    }
    if let Some(index) = analysis.project_index_handle(&document.uri) {
        if let Some(path) = analysis.relative_path(&document.uri) {
            if let Some(base) = super::base_locale(&index, &path) {
                let local = parsed
                    .entries()
                    .map(|entry| entry.key())
                    .collect::<std::collections::BTreeSet<_>>();
                // Match the effective (last) definition of a duplicate base key.
                let missing = base
                    .entries()
                    .filter(|entry| !local.contains(entry.key()))
                    .map(|entry| (entry.key(), entry.value()))
                    .collect::<std::collections::BTreeMap<_, _>>();
                if !missing.is_empty() {
                    let newline = if source.contains("\r\n") {
                        "\r\n"
                    } else {
                        "\n"
                    };
                    let mut text = if source.is_empty() || source.ends_with('\n') {
                        String::new()
                    } else {
                        newline.to_owned()
                    };
                    for (key, value) in missing {
                        text.push_str(&format!("{key}={value}{newline}"));
                    }
                    let end = super::lsp_range_with_index(
                        source,
                        source.len()..source.len(),
                        &snapshot.line_index,
                    );
                    actions.extend(action(
                        "Add missing keys using en_US values".into(),
                        CodeActionKind::REFACTOR_REWRITE,
                        vec![TextEdit::new(end, text)],
                    ));
                }
            }
        }
    }
    if has_rule("std/lang/unlisted-locale") {
        actions.extend(register_locale(analysis, document));
    }
    actions
}

fn register_locale(analysis: &Analysis, document: &Document) -> Option<CodeActionOrCommand> {
    let path = analysis.relative_path(&document.uri)?;
    let (directory, name) = path.rsplit_once('/')?;
    let locale = name.strip_suffix(".lang")?;
    let catalog_path = format!("{directory}/languages.json");
    let uri = analysis.project_file_uri(&catalog_path)?;
    let open = analysis.document(&uri);
    let catalog = match open {
        Some(document) => Arc::clone(&document.text),
        None => analysis.project_source(&catalog_path)?,
    };
    let source = catalog.as_ref();
    let document = salp_json::JsonDocument::parse_strict(source, None).ok()?;
    let locales = document.root()?.as_array()?;
    if locales.iter().any(|value| value.as_str() == Some(locale)) {
        return None;
    }
    if !locales.iter().all(salp_json::JsonNode::is_string) {
        return None;
    }
    // Insert before the closing bracket, after the last entry.
    let close = locales.node().span().end as usize - 1;
    let lines = crate::LineIndex::new(source);
    let mut edits = Vec::new();
    if let Some(last) = locales.last() {
        let end = last.span().end as usize;
        edits.push(TextEdit::new(
            super::lsp_range_with_index(source, end..end, &lines),
            ",".into(),
        ));
    }
    let newline = if source.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    edits.push(TextEdit::new(
        super::lsp_range_with_index(source, close..close, &lines),
        format!(
            "{newline}  {}{newline}",
            serde_json::to_string(locale).ok()?
        ),
    ));
    Some(CodeActionOrCommand::CodeAction(CodeAction {
        title: format!("Register {locale} in languages.json"),
        kind: Some(CodeActionKind::QUICKFIX),
        edit: Some(WorkspaceEdit {
            document_changes: Some(DocumentChanges::Edits(vec![TextDocumentEdit {
                text_document: OptionalVersionedTextDocumentIdentifier {
                    uri: uri.parse().ok()?,
                    version: open.map(|document| document.version),
                },
                edits: edits.into_iter().map(lsp_types::OneOf::Left).collect(),
            }])),
            ..Default::default()
        }),
        ..Default::default()
    }))
}
