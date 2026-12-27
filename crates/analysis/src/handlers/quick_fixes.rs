//! Quick fixes that need project and schema knowledge: replacing a value the
//! schema rejects with the closest allowed one (including project values) and
//! defining a missing translation key. Also the fix for any finding that is
//! meant to stay: a `salp-ignore` comment above it.

use std::collections::HashMap;

use lsp_types::{
    CodeAction, CodeActionKind, CodeActionOrCommand, CodeActionParams, CompletionContext,
    CompletionTriggerKind, Diagnostic, Position, Range, TextEdit, Uri, WorkspaceEdit,
};
use salp_bedrock_catalog::UndeclaredName;
use salp_json::JsonDocument;
use serde::Deserialize;
use std::ops::Range as ByteRange;
use std::sync::Arc;

use crate::analysis::Analysis;
use crate::completion::schema_value_snippet;
use crate::documents::{translation_key_at, Document, Language};
use crate::features::projected::splits_scalar;
use crate::LineIndex;

/// "Did you mean" suggestions offered per rejected value.
const MAX_VALUE_SUGGESTIONS: usize = 3;
/// Rules and lines offered a comment at once. Each one reads the file's
/// comments again, and a selection can hold thousands of problems.
const MAX_IGNORE_FIXES: usize = 16;

impl Analysis {
    /// One action per rule and line that ignores the reported problems there.
    /// Only the editor offers these: an agent should fix what it finds.
    pub(crate) fn ignore_fixes(
        &self,
        document: &Document,
        diagnostics: &[Diagnostic],
    ) -> Vec<CodeActionOrCommand> {
        let snapshot = document.effective_snapshot();
        let source = &document.text;
        // What an extension language reports is only trusted while it is current.
        let current = match document.language {
            Language::Extension if !diagnostics.is_empty() => self
                .findings_at(&document.uri, Some(document.version))
                .map(|(_, file)| crate::findings_to_lsp(source, &file.findings))
                .unwrap_or_default(),
            _ => Vec::new(),
        };
        // `None` where no comment can go, so that it is tried once.
        let mut fixes: Vec<(u32, &str, Option<CodeAction>)> = Vec::new();
        for diagnostic in diagnostics {
            if document.language == Language::Extension && !current.contains(diagnostic) {
                continue;
            }
            let Some(rule) = diagnostic_data(diagnostic, "rule") else {
                continue;
            };
            if salp_syntax::is_syntax_rule(rule) || salp_syntax::is_file_rule(rule) {
                continue;
            }
            let line = diagnostic.range.start.line;
            let known = fixes
                .iter_mut()
                .find(|(at, name, _)| *at == line && *name == rule);
            if let Some((_, _, action)) = known {
                if let Some(diagnostics) = action.as_mut().and_then(|it| it.diagnostics.as_mut()) {
                    diagnostics.push(diagnostic.clone());
                }
                continue;
            }
            if fixes.len() == MAX_IGNORE_FIXES {
                continue;
            }
            let start = snapshot.position_to_offset(source, diagnostic.range.start);
            let edit = salp_language_analysis::insert_ignore(&document.uri, source, rule, start)
                .filter(|(at, _)| {
                    !snapshot
                        .projected()
                        .is_some_and(|projected| splits_scalar(&projected.projection.document, *at))
                });
            let action = edit.map(|(at, text)| {
                let position = snapshot.line_index.byte_range_to_lsp(source, at..at);
                let edits = vec![TextEdit::new(position, text)];
                let title = format!("Ignore `{rule}` here");
                quick_fix(title, diagnostic, &document.uri, edits, false)
            });
            fixes.push((line, rule, action));
        }
        fixes
            .into_iter()
            .filter_map(|(_, _, action)| action.map(CodeActionOrCommand::CodeAction))
            .collect()
    }

    /// For each name nothing defines, an action that lists it under
    /// `salp.check.definedElsewhere` in config.json. Only the editor offers these, too: an
    /// agent can't know what another add-on defines.
    pub(crate) fn declare_fixes(&self, diagnostics: &[Diagnostic]) -> Vec<CodeActionOrCommand> {
        let mut undeclared: Vec<(UndeclaredName, &Diagnostic)> = Vec::new();
        for diagnostic in diagnostics {
            let name = diagnostic
                .data
                .as_ref()
                .and_then(|data| UndeclaredName::deserialize(data.get("undeclared")?).ok());
            if let Some(name) = name.filter(|name| undeclared.iter().all(|(it, _)| it != name)) {
                undeclared.push((name, diagnostic));
            }
            if undeclared.len() == MAX_IGNORE_FIXES {
                break;
            }
        }
        if undeclared.is_empty() {
            return Vec::new();
        }
        let Some(uri) = self.project_file_uri("config.json") else {
            return Vec::new();
        };
        let open = self
            .document(&uri)
            .map(|document| Arc::clone(&document.text));
        let saved = || self.project.as_ref()?.config_source();
        let Some(source) = open.or_else(saved) else {
            return Vec::new();
        };
        let lines = LineIndex::new(&source);
        undeclared
            .into_iter()
            .filter_map(|(UndeclaredName { list, name }, diagnostic)| {
                let (at, text) = crate::schema_fixes::declare_name_edit(&source, &list, &name)?;
                let edit = TextEdit::new(lines.byte_range_to_lsp(&source, at), text);
                let title = format!("Declare \"{name}\" in config.json");
                let action = quick_fix(title, diagnostic, &uri, vec![edit], false);
                Some(CodeActionOrCommand::CodeAction(action))
            })
            .collect()
    }

    pub(crate) fn semantic_quick_fixes(
        &self,
        document: &Document,
        params: &CodeActionParams,
    ) -> Vec<CodeActionOrCommand> {
        if document.language == Language::Lang {
            return crate::lang::code_actions(self, document, &params.context.diagnostics);
        }
        if document.language != Language::Json {
            return Vec::new();
        }
        let mut actions = Vec::new();
        for diagnostic in &params.context.diagnostics {
            // Required properties and other schema findings come with
            // structured fixes (`data.fixes`, see `schema_fixes`).
            if matches!(
                diagnostic_data(diagnostic, "subcode"),
                Some("enum" | "newer-version" | "reference" | "undeclared")
            ) {
                actions.extend(self.allowed_value_fixes(document, diagnostic));
            }
            if diagnostic_data(diagnostic, "subcode")
                == Some(crate::geometry_lints::UV_ROTATION_FORMAT_SUBCODE)
            {
                actions.extend(raise_geometry_format(document, diagnostic));
            }
        }
        actions.extend(self.missing_translation_fix(document, params.range.start));
        actions
            .into_iter()
            .map(CodeActionOrCommand::CodeAction)
            .collect()
    }

    /// Replace a rejected value with the allowed values closest to it. The
    /// candidates are what completion offers at that value, so project
    /// values (identifiers, textures, …) are included.
    fn allowed_value_fixes(&self, document: &Document, diagnostic: &Diagnostic) -> Vec<CodeAction> {
        let Some(pointer) = diagnostic_data(diagnostic, "path") else {
            return Vec::new();
        };
        let source = document.text.as_ref();
        let Some(range) = document
            .effective_snapshot()
            .json_document_of(source)
            .and_then(|json| json_value_range(json, pointer))
        else {
            return Vec::new();
        };
        let Some(found) = source.get(range.clone()).and_then(|raw| {
            salp_json::decode_string_literal(raw).map(std::borrow::Cow::into_owned)
        }) else {
            return Vec::new();
        };
        let content = range.start + 1..range.end - 1;
        let line_index = &document.effective_snapshot().line_index;
        let position = line_index.position(source, content.start);
        let context = CompletionContext {
            trigger_kind: CompletionTriggerKind::TRIGGER_FOR_INCOMPLETE_COMPLETIONS,
            trigger_character: None,
        };
        let Some((items, _)) =
            self.completion_items_at(&document.uri, position, Some(&context), false)
        else {
            return Vec::new();
        };
        let wanted = found.to_lowercase();
        let mut candidates = items
            .into_iter()
            .map(|item| item.label.trim_matches('"').to_owned())
            .filter(|label| !label.is_empty() && *label != found)
            .map(|label| (edit_distance(&wanted, &label.to_lowercase()), label))
            .filter(|(distance, label)| *distance <= (label.len().max(found.len()) / 2).max(2))
            .collect::<Vec<_>>();
        candidates.sort();
        candidates.dedup_by(|left, right| left.1 == right.1);
        let edit_range = Range::new(position, line_index.position(source, content.end));
        candidates
            .into_iter()
            .take(MAX_VALUE_SUGGESTIONS)
            .enumerate()
            .filter_map(|(index, (_, value))| {
                let text = serde_json::to_string(&value).ok()?;
                Some(quick_fix(
                    format!("Change to \"{value}\""),
                    diagnostic,
                    &document.uri,
                    vec![TextEdit::new(
                        edit_range,
                        text[1..text.len() - 1].to_owned(),
                    )],
                    index == 0,
                ))
            })
            .collect()
    }

    /// Define a translation key used in a pack file but missing from every
    /// language file, in the project's `en_US.lang` (or its first language
    /// file).
    fn missing_translation_fix(&self, document: &Document, at: Position) -> Option<CodeAction> {
        let source = document.text.as_ref();
        let snapshot = document.effective_snapshot();
        let offset = snapshot.position_to_offset(source, at);
        let (key, _) = translation_key_at(snapshot, offset)?;
        let pointer = snapshot.string_value_pointer_at(offset).unwrap_or_default();
        if !looks_like_translation_key(&key, &pointer)
            || !self.translation_matches(&document.uri, &key).is_empty()
        {
            return None;
        }
        let index = self.project_index_handle(&document.uri)?;
        let scope = self
            .relative_path(&document.uri)
            .and_then(|path| crate::lang::translation_scope(&index, &path))?;
        let languages = index
            .language_files()
            .into_iter()
            .filter(|file| crate::lang::locale_directory(&file.path) == scope)
            .collect::<Vec<_>>();
        let target = languages
            .iter()
            .find(|file| file.locale.eq_ignore_ascii_case("en_US"))
            .or_else(|| languages.first())?;
        let lang_source = self.project_source(&target.path)?;
        let uri = self.project_file_uri(&target.path)?;
        let end = LineIndex::new(&lang_source).position(&lang_source, lang_source.len());
        let separator = if lang_source.is_empty() || lang_source.ends_with('\n') {
            ""
        } else {
            "\n"
        };
        let text = format!("{separator}{key}={}\n", translation_placeholder(&key));
        let mut action = quick_fix(
            format!(
                "Add \"{key}\" to {}",
                target.path.rsplit('/').next().unwrap_or(&target.path)
            ),
            &Diagnostic::default(),
            &uri,
            vec![TextEdit::new(Range::new(end, end), text)],
            false,
        );
        action.diagnostics = None;
        Some(action)
    }
}

/// Raise a geometry file to the format that reads `uv_rotation`.
fn raise_geometry_format(document: &Document, diagnostic: &Diagnostic) -> Option<CodeAction> {
    let source = document.text.as_ref();
    let json = document.effective_snapshot().json_document_of(source)?;
    let range = json_value_range(json, "/format_version")?;
    let line_index = &document.effective_snapshot().line_index;
    let edit = Range::new(
        line_index.position(source, range.start),
        line_index.position(source, range.end),
    );
    Some(quick_fix(
        "Raise format_version to 1.21.0".into(),
        diagnostic,
        &document.uri,
        vec![TextEdit::new(edit, "\"1.21.0\"".into())],
        true,
    ))
}

fn json_value_range(json: &JsonDocument, pointer: &str) -> Option<ByteRange<usize>> {
    Some(json.root()?.pointer(pointer)?.span().range())
}

fn diagnostic_data<'a>(diagnostic: &'a Diagnostic, field: &str) -> Option<&'a str> {
    diagnostic.data.as_ref()?.get(field)?.as_str()
}

fn quick_fix(
    title: String,
    diagnostic: &Diagnostic,
    uri: &str,
    edits: Vec<TextEdit>,
    preferred: bool,
) -> CodeAction {
    // lsp_types::WorkspaceEdit::changes keys are Uri (interior mutability).
    #[allow(clippy::mutable_key_type)]
    let changes = uri
        .parse::<Uri>()
        .ok()
        .map(|uri| HashMap::from([(uri, edits)]));
    CodeAction {
        title,
        kind: Some(CodeActionKind::QUICKFIX),
        diagnostics: Some(vec![diagnostic.clone()]),
        edit: Some(WorkspaceEdit {
            changes,
            ..Default::default()
        }),
        is_preferred: Some(preferred),
        ..Default::default()
    }
}

/// Bedrock translation keys in pack files: `item.demo:sword.name`,
/// `entity.demo:zombie.name`, or any value under a `display_name`.
fn looks_like_translation_key(key: &str, pointer: &str) -> bool {
    crate::lang::writable_key(key)
        && key.contains('.')
        && (key.ends_with(".name") || pointer.contains("display_name"))
}

/// `item.demo:magic_sword.name` → `Magic Sword`.
fn translation_placeholder(key: &str) -> String {
    let stem = key.strip_suffix(".name").unwrap_or(key);
    let name = stem.rsplit(['.', ':']).next().unwrap_or(stem);
    name.split('_')
        .filter(|word| !word.is_empty())
        .map(|word| {
            let mut characters = word.chars();
            characters
                .next()
                .map(|first| first.to_uppercase().chain(characters).collect::<String>())
                .unwrap_or_default()
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// Expand a completion snippet to plain text: `${1:default}` keeps its
/// default, other tab stops disappear.
pub fn plain_snippet(snippet: &str) -> String {
    let mut out = String::new();
    let mut rest = snippet;
    while let Some(start) = rest.find('$') {
        out.push_str(&rest[..start]);
        rest = &rest[start + 1..];
        if let Some(body) = rest.strip_prefix('{') {
            let Some(end) = body.find('}') else {
                break;
            };
            if let Some((_, default)) = body[..end].split_once(':') {
                out.push_str(default);
            }
            rest = &body[end + 1..];
        } else {
            rest = rest.trim_start_matches(|character: char| character.is_ascii_digit());
        }
    }
    out.push_str(rest);
    out
}

fn edit_distance(left: &str, right: &str) -> usize {
    let right = right.chars().collect::<Vec<_>>();
    let mut previous = (0..=right.len()).collect::<Vec<_>>();
    for (row, left_char) in left.chars().enumerate() {
        let mut current = vec![row + 1];
        for (column, right_char) in right.iter().enumerate() {
            let substitution = previous[column] + usize::from(left_char != *right_char);
            current.push(
                substitution
                    .min(previous[column + 1] + 1)
                    .min(current[column] + 1),
            );
        }
        previous = current;
    }
    previous[right.len()]
}

/// The value a missing required property is added with: its default or a
/// typed placeholder from the schema. Shared by the text editor's quick fix
/// and the structured fixes visual editors apply.
pub(crate) fn required_property_value(
    catalog: &salp_bedrock_catalog::BedrockCatalog,
    definition: &str,
    object_pointer: &str,
    name: &str,
) -> serde_json::Value {
    let path = object_pointer
        .split('/')
        .skip(1)
        .map(salp_json::decode_pointer_segment)
        .collect::<Vec<_>>();
    catalog
        .property_at_path(definition, &path, name)
        .ok()
        .flatten()
        .map(|property| plain_snippet(&schema_value_snippet(&property)))
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or(serde_json::Value::Null)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn helpers() {
        let source = r#"{"a": {"b": "x\"y", "c": [1, {"d": "}"}]}, "e": 3}"#;
        let json = JsonDocument::parse(source);
        assert_eq!(
            &source[json_value_range(&json, "/a/b").unwrap()],
            r#""x\"y""#
        );
        assert_eq!(
            &source[json_value_range(&json, "/a/c").unwrap()],
            r#"[1, {"d": "}"}]"#
        );
        assert_eq!(&source[json_value_range(&json, "/e").unwrap()], "3");
        assert_eq!(&source[json_value_range(&json, "").unwrap()], source);
        assert_eq!(plain_snippet("\"${1}\""), "\"\"");
        assert_eq!(plain_snippet("${1:0}"), "0");
        assert_eq!(plain_snippet("{$1}$0"), "{}");
        assert_eq!(edit_distance("monstr", "monster"), 1);
        assert_eq!(edit_distance("", "abc"), 3);
        assert_eq!(
            translation_placeholder("item.demo:magic_sword.name"),
            "Magic Sword"
        );
        assert!(looks_like_translation_key("entity.demo:zombie.name", ""));
        assert!(looks_like_translation_key(
            "my.key",
            "/minecraft:item/components/minecraft:display_name/value"
        ));
        assert!(!looks_like_translation_key(
            "geometry.zombie",
            "/minecraft:client_entity/description/geometry/default"
        ));
    }

    #[test]
    fn translation_fix_requires_a_writable_key() {
        let uri = "file:///project/RP/ui/test.json";
        let mut analysis = Analysis::try_new().unwrap();
        analysis
            .install_project(crate::WorkspaceSnapshot {
                root_uri: "file:///project".into(),
                config_source: r#"{"name":"demo","packs":{"resourcePack":"RP"}}"#.into(),
                revision: 1,
                files: vec![crate::WorkspaceFileEntry {
                    path: "RP/texts/en_US.lang".into(),
                    source: "".into(),
                    bytes: None,
                }],
            })
            .unwrap();
        let source =
            r##"["item.valid.name","item.demo=x.name","#item.demo.name","//item.demo.name"]"##;
        analysis.open_document(uri.into(), "json".into(), 1, source.into(), false);
        for (key, valid) in [
            ("item.valid", true),
            ("item.demo=", false),
            ("#item", false),
            ("//item", false),
        ] {
            let at = Position::new(0, source.find(key).unwrap() as u32 + 1);
            assert_eq!(
                analysis
                    .missing_translation_fix(analysis.document(uri).unwrap(), at)
                    .is_some(),
                valid,
                "{key}"
            );
        }
    }
}
