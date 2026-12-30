//! Completion and completion-resolution requests.

use crate::completion::{CompletionResolveData, ScriptCompletionOrigin};
use crate::{Dispatcher, Language};
use lsp_types::{
    Command, CompletionItem, CompletionItemKind, CompletionParams, InsertTextFormat, Range,
};
use salp_analysis::{plain_snippet, CompletionItems, CompletionOrigin, PropertyMenu};
use serde::ser::{SerializeSeq, SerializeStruct};
use serde_json::{json, Value};
use std::sync::Arc;

/// Defaults are independently negotiated. Never infer support from snippet
/// support, or apply a schema range to a menu from another provider.
#[derive(serde::Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct ItemDefaults {
    #[serde(skip_serializing_if = "Option::is_none")]
    edit_range: Option<Range>,
    #[serde(skip_serializing_if = "Option::is_none")]
    insert_text_format: Option<InsertTextFormat>,
}

pub(crate) struct CompletionReply {
    items: Arc<CompletionItems>,
    language: Language,
    handle: u64,
    is_incomplete: bool,
    defaults: ItemDefaults,
}

impl CompletionReply {
    pub(crate) fn response(
        &self,
        id: Option<Value>,
        encoding: crate::outbound::Encoding,
    ) -> Vec<crate::Outbound> {
        // Reserve one bounded buffer, without scanning or sizing each item.
        let per_item = if self.defaults.edit_range.is_some() {
            224
        } else {
            320
        };
        let capacity = self.items.len().min(512) * per_item;
        if let (crate::outbound::Encoding::Json, Some(id), CompletionItems::Properties(menu)) =
            (encoding, id.as_ref(), self.items.as_ref())
        {
            if !id.is_null() {
                if let Ok(body) = self.property_list(id, menu, capacity) {
                    return vec![crate::Outbound::json(body)];
                }
            }
        }
        crate::rpc::encoded_response_sized(id, self, encoding, capacity)
    }

    fn has_defaults(&self) -> bool {
        self.defaults.edit_range.is_some() || self.defaults.insert_text_format.is_some()
    }

    /// The catalog already guarantees one range and format. Even for clients
    /// that require them on every item, encode those bytes just once.
    fn property_list(
        &self,
        id: &Value,
        menu: &PropertyMenu,
        capacity: usize,
    ) -> serde_json::Result<String> {
        use serde_json::to_writer;
        let mut out = Vec::with_capacity(capacity);
        out.extend_from_slice(br#"{"jsonrpc":"2.0","id":"#);
        to_writer(&mut out, id)?;
        out.extend_from_slice(br#","result":"#);
        let list = self.is_incomplete || self.has_defaults();
        if list {
            out.extend_from_slice(br#"{"isIncomplete":"#);
            to_writer(&mut out, &self.is_incomplete)?;
            if self.has_defaults() {
                out.extend_from_slice(br#","itemDefaults":"#);
                to_writer(&mut out, &self.defaults)?;
            }
            out.extend_from_slice(br#","items":"#);
        }
        out.push(b'[');
        let mut common = 0..0;
        self.visit_properties(menu, |item| {
            if !common.is_empty() {
                out.push(b',');
            }
            out.extend_from_slice(br#"{"label":"#);
            to_writer(&mut out, item.label)?;
            out.extend_from_slice(br#","kind":10"#);
            if let Some(detail) = item.detail {
                out.extend_from_slice(br#","detail":"#);
                to_writer(&mut out, detail)?;
            }
            out.extend_from_slice(br#","deprecated":"#);
            to_writer(&mut out, &item.deprecated)?;
            if let Some(sort) = item.sort_text {
                out.extend_from_slice(br#","sortText":"#);
                to_writer(&mut out, sort)?;
            }
            if common.is_empty() {
                let start = out.len();
                if let Some(format) = item.insert_text_format {
                    out.extend_from_slice(br#","insertTextFormat":"#);
                    to_writer(&mut out, &format)?;
                }
                if let Some(edit) = &item.text_edit {
                    out.extend_from_slice(br#","textEdit":{"range":"#);
                    to_writer(&mut out, &edit.range)?;
                    out.extend_from_slice(br#","newText":"#);
                } else {
                    out.extend_from_slice(br#","textEditText":"#);
                }
                common = start..out.len();
            } else {
                out.extend_from_within(common.clone());
            }
            if let Some(edit) = item.text_edit {
                to_writer(&mut out, edit.new_text)?;
                out.push(b'}');
            } else {
                to_writer(&mut out, &item.text_edit_text)?;
            }
            if let Some(command) = item.command {
                out.extend_from_slice(br#","command":"#);
                to_writer(&mut out, command)?;
            }
            out.extend_from_slice(br#","data":"#);
            to_writer(&mut out, &item.data)?;
            out.push(b'}');
            Ok::<_, serde_json::Error>(())
        })?;
        out.extend_from_slice(if list { b"]}}" } else { b"]}" });
        Ok(String::from_utf8(out).expect("JSON is UTF-8"))
    }

    fn visit_properties<E>(
        &self,
        menu: &PropertyMenu,
        mut emit: impl FnMut(PropertyItem<'_>) -> Result<(), E>,
    ) -> Result<(), E> {
        let suggest = trigger_suggest_command();
        let shared_range = self.defaults.edit_range.is_some();
        let format = self
            .defaults
            .insert_text_format
            .is_none()
            .then_some(menu.format());
        let snippet = menu.format() == InsertTextFormat::SNIPPET;
        let mut text = String::new();
        for (index, property) in menu.iter().enumerate() {
            menu.write_edit(property, &mut text);
            emit(PropertyItem {
                label: &property.name,
                kind: CompletionItemKind::PROPERTY,
                detail: property
                    .title
                    .as_deref()
                    .or(property.description.as_deref()),
                deprecated: property.deprecated,
                sort_text: property.sort_text.as_deref(),
                insert_text_format: format,
                text_edit: (!shared_range).then_some(PropertyTextEdit {
                    range: menu.range(),
                    new_text: &text,
                }),
                text_edit_text: shared_range.then_some(&text),
                command: opens_slot(Language::Json, &text, snippet).then_some(&suggest),
                data: CompletionResolveData {
                    salp: (self.handle, index),
                },
            })?;
        }
        Ok(())
    }
}

impl serde::Serialize for CompletionReply {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let items = EncodedCompletionItems(self);
        let defaults = self.has_defaults();
        if self.is_incomplete || defaults {
            let mut list =
                serializer.serialize_struct("CompletionList", 2 + usize::from(defaults))?;
            list.serialize_field("isIncomplete", &self.is_incomplete)?;
            if defaults {
                list.serialize_field("itemDefaults", &self.defaults)?;
            }
            list.serialize_field("items", &items)?;
            list.end()
        } else {
            items.serialize(serializer)
        }
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct PropertyItem<'a> {
    label: &'a str,
    kind: CompletionItemKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    detail: Option<&'a str>,
    deprecated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    sort_text: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    insert_text_format: Option<InsertTextFormat>,
    #[serde(skip_serializing_if = "Option::is_none")]
    text_edit: Option<PropertyTextEdit<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    text_edit_text: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    command: Option<&'a Command>,
    data: CompletionResolveData,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct PropertyTextEdit<'a> {
    range: Range,
    new_text: &'a str,
}

struct EncodedCompletionItems<'a>(&'a CompletionReply);

impl serde::Serialize for EncodedCompletionItems<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let reply = self.0;
        let mut seq = serializer.serialize_seq(Some(reply.items.len()))?;
        let items = match reply.items.as_ref() {
            CompletionItems::Properties(menu) => {
                reply.visit_properties(menu, |item| seq.serialize_element(&item))?;
                return seq.end();
            }
            CompletionItems::Items(items) => items,
        };
        let suggest = trigger_suggest_command();
        for (index, item) in items.iter().enumerate() {
            let extra_command = (item.command.is_none()
                && opens_completion_slot(reply.language, item))
            .then_some(&suggest);
            let data = CompletionResolveData {
                salp: (reply.handle, index),
            };
            if item.data.is_none() {
                seq.serialize_element(&BorrowedCompletionItem {
                    item,
                    command: extra_command,
                    data,
                })?;
            } else {
                let mut owned = item.clone();
                if let Some(command) = extra_command {
                    owned.command = Some(command.clone());
                }
                owned.data = serde_json::to_value(data).ok();
                seq.serialize_element(&owned)?;
            }
        }
        seq.end()
    }
}

#[derive(serde::Serialize)]
struct BorrowedCompletionItem<'a> {
    #[serde(flatten)]
    item: &'a CompletionItem,
    #[serde(skip_serializing_if = "Option::is_none")]
    command: Option<&'a Command>,
    data: CompletionResolveData,
}

/// lsp-types predates textEditText. Preserve it when a client resolves a
/// compact item and the originating list or document has expired.
#[derive(serde::Serialize)]
pub(crate) struct ResolvedCompletion {
    #[serde(flatten)]
    item: CompletionItem,
    #[serde(rename = "textEditText", skip_serializing_if = "Option::is_none")]
    text_edit_text: Option<Value>,
}

impl Dispatcher {
    pub(crate) fn completion(&mut self, params: CompletionParams) -> CompletionReply {
        let uri = params.text_document_position.text_document.uri.to_string();
        let position = params.text_document_position.position;
        let Some((language, version)) = self.analysis.supported_document(&uri) else {
            return CompletionReply {
                items: Arc::default(),
                defaults: ItemDefaults::default(),
                language: Language::Other,
                handle: 0,
                is_incomplete: false,
            };
        };
        let (items, is_incomplete) = self
            .analysis
            .shared_completion_items_at(&uri, position, params.context.as_ref(), false)
            .unwrap_or_else(|| (Arc::default(), false));
        let handle = if items.is_empty() {
            0
        } else {
            self.remember_completion(CompletionOrigin {
                uri,
                version,
                position,
                context: params.context,
            })
        };
        let defaults = match items.as_ref() {
            CompletionItems::Properties(menu) => ItemDefaults {
                edit_range: self.completion_defaults.edit_range.then_some(menu.range()),
                insert_text_format: self
                    .completion_defaults
                    .insert_text_format
                    .then_some(menu.format()),
            },
            CompletionItems::Items(_) => ItemDefaults::default(),
        };
        CompletionReply {
            defaults,
            items,
            language,
            handle,
            is_incomplete,
        }
    }

    pub(crate) fn resolve_completion(
        &self,
        mut item: CompletionItem,
        text: Option<Value>,
    ) -> ResolvedCompletion {
        let handle = item.data.as_ref().and_then(|data| {
            let CompletionResolveData {
                salp: (handle, index),
            } = serde::Deserialize::deserialize(data).ok()?;
            Some((self.completion_origins.get(&handle)?, index))
        });
        if let Some((origin, index)) = handle {
            // The wire encoder may have added a trigger to this candidate.
            let command = item.command.take();
            item = self.analysis.resolve_completion_item(origin, index, item);
            item.command = command.or(item.command);
        }
        ResolvedCompletion {
            text_edit_text: text.filter(|_| item.text_edit.is_none()),
            item,
        }
    }
}

/// The member of a script item's `data` that names its request.
const SCRIPT_HANDLE: &str = "$salpScript";

impl Dispatcher {
    /// Keep what all items of a script completion repeat, and give them a
    /// handle of it. It is several times the size of the rest of an item.
    pub(crate) fn compact_script_items(&mut self, result: &mut Value) {
        let items = match result {
            Value::Array(items) => items,
            result => match result.get_mut("items") {
                Some(Value::Array(items)) => items,
                _ => return,
            },
        };
        let Some(origin) = items.first().and_then(|item| {
            let data = item.get("data")?;
            let original = data.get("original")?;
            Some(ScriptCompletionOrigin {
                uri: data.get("$salpTypescript")?.as_str()?.to_owned(),
                file_name: original.get("fileName")?.clone(),
                position: original.get("position")?.clone(),
            })
        }) else {
            return;
        };
        let handle = self.next_completion_handle();
        for item in items {
            let Some(original) = item.pointer_mut("/data/original") else {
                continue;
            };
            let mut original = original.take();
            if let Some(original) = original.as_object_mut() {
                // Members that differ stay with their item.
                if original.get("fileName") == Some(&origin.file_name) {
                    original.shift_remove("fileName");
                }
                if original.get("position") == Some(&origin.position) {
                    original.shift_remove("position");
                }
            }
            let mut data = json!({ SCRIPT_HANDLE: handle });
            data["original"] = original;
            item["data"] = data;
        }
        self.script_completions.insert(handle, origin);
        while self.script_completions.len() > crate::dispatcher::MAX_COMPLETION_RESOLVE_REQUESTS {
            self.script_completions.pop_first();
        }
    }

    /// Undo [`Self::compact_script_items`] for an item to resolve. An item of
    /// a forgotten request stays as it is, and resolves to itself.
    pub(crate) fn expand_script_item(&self, item: &mut Value) {
        let Some(data) = item.get_mut("data") else {
            return;
        };
        let Some(origin) = data
            .get(SCRIPT_HANDLE)
            .and_then(Value::as_u64)
            .and_then(|handle| self.script_completions.get(&handle))
        else {
            return;
        };
        let mut original = data
            .get_mut("original")
            .map(Value::take)
            .unwrap_or_default();
        if let Some(original) = original.as_object_mut() {
            original
                .entry("fileName")
                .or_insert_with(|| origin.file_name.clone());
            original
                .entry("position")
                .or_insert_with(|| origin.position.clone());
        }
        *data = json!({ "$salpTypescript": origin.uri });
        data["original"] = original;
    }
}

/// The standard command that asks the client to reopen completion.
const TRIGGER_SUGGEST: &str = "editor.action.triggerSuggest";

fn trigger_suggest_command() -> Command {
    Command {
        title: "Suggest".into(),
        command: TRIGGER_SUGGEST.into(),
        arguments: None,
    }
}

/// Offset of the first tab stop (`$1`, `${1...}`) in an LSP snippet.
fn first_tab_stop(snippet: &str) -> Option<usize> {
    let bytes = snippet.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'\\' => index += 2,
            b'$' if bytes.get(index + 1).is_some_and(u8::is_ascii_digit)
                || (bytes.get(index + 1) == Some(&b'{')
                    && bytes.get(index + 2).is_some_and(u8::is_ascii_digit)) =>
            {
                return Some(index)
            }
            _ => index += 1,
        }
    }
    None
}

fn ends_with_any(text: &str, characters: &[char]) -> bool {
    text.trim_end().ends_with(characters)
}

/// Whether accepting this item moves the cursor into a slot that has its own
/// completions, so the client should reopen the list.
///
/// JSON follows VS Code: only a property whose value slot is a scalar (a bare
/// stop, a string, or a literal default) reopens. An object or array value
/// does not, so Enter inside the inserted `{}` splits the braces. Other
/// languages reopen after any structural opener (`=`, `:`, `{`, `[`, `,`).
fn opens_completion_slot(language: Language, item: &CompletionItem) -> bool {
    let text = match &item.text_edit {
        Some(lsp_types::CompletionTextEdit::Edit(edit)) => edit.new_text.as_str(),
        Some(lsp_types::CompletionTextEdit::InsertAndReplace(edit)) => edit.new_text.as_str(),
        None => item.insert_text.as_deref().unwrap_or(&item.label),
    };
    let snippet = item.insert_text_format == Some(InsertTextFormat::SNIPPET);
    opens_slot(language, text, snippet)
}

fn opens_slot(language: Language, text: &str, snippet: bool) -> bool {
    let before_stop = snippet
        .then(|| first_tab_stop(text))
        .flatten()
        .map(|stop| text[..stop].trim_end_matches(['"', '\'']));
    let static_ends_with = |chars: &[char]| {
        if snippet {
            ends_with_any(&plain_snippet(text), chars)
        } else {
            ends_with_any(text, chars)
        }
    };
    if language == Language::Json {
        return match before_stop {
            Some(prefix) => ends_with_any(prefix, &[':']),
            None => static_ends_with(&[':']),
        };
    }
    const OPENERS: &[char] = &[':', '=', '{', '[', ','];
    before_stop.is_some_and(|prefix| ends_with_any(prefix, OPENERS)) || static_ends_with(OPENERS)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mixed_menus_keep_unusual_fields_and_individual_edits() {
        use crate::outbound::Encoding;
        use lsp_types::{CompletionItemKind, CompletionTextEdit, Range, TextEdit};
        let item = CompletionItem {
            label: "quote \" slash \\ 雪".into(),
            kind: Some(CompletionItemKind::PROPERTY),
            detail: Some("two\nlines".into()),
            text_edit: Some(CompletionTextEdit::Edit(TextEdit::new(
                Range::default(),
                r#""name": "${1}""#.into(),
            ))),
            deprecated: Some(false),
            insert_text_format: Some(InsertTextFormat::SNIPPET),
            ..Default::default()
        };
        let mut items = vec![item; 32];
        items[1].detail = None;
        items[1].text_edit = Some(CompletionTextEdit::Edit(TextEdit::new(
            Range::default(),
            r#""obj": {${1}}"#.into(),
        )));
        let last = items.last_mut().unwrap();
        last.sort_text = Some("custom".into());
        let Some(CompletionTextEdit::Edit(edit)) = &mut last.text_edit else {
            unreachable!()
        };
        edit.range.end.character = 1;
        let reply = CompletionReply {
            items: Arc::new(CompletionItems::Items(items)),
            language: Language::Json,
            handle: u64::MAX,
            is_incomplete: true,
            defaults: ItemDefaults::default(),
        };
        for encoding in [Encoding::Json, Encoding::Value] {
            let body = reply
                .response(Some(json!("id雪")), encoding)
                .remove(0)
                .into_value();
            let list = &body["result"];
            assert!(list.get("itemDefaults").is_none());
            assert_eq!(list["isIncomplete"], true);
            assert_eq!(list["items"][31]["sortText"], "custom");
            assert_eq!(
                list["items"][31]["textEdit"]["range"]["end"]["character"],
                1
            );
            assert_eq!(list["items"][0]["command"]["command"], TRIGGER_SUGGEST);
            assert!(list["items"][1].get("command").is_none());
        }
    }

    fn snippet(text: &str) -> CompletionItem {
        CompletionItem {
            label: "item".into(),
            insert_text: Some(text.into()),
            insert_text_format: Some(InsertTextFormat::SNIPPET),
            ..Default::default()
        }
    }

    fn plain(text: &str) -> CompletionItem {
        CompletionItem {
            label: "item".into(),
            insert_text: Some(text.into()),
            ..Default::default()
        }
    }

    #[test]
    fn json_reopens_only_for_scalar_value_slots() {
        for text in [
            r#""a": ${1},"#,
            r#""a": "${1}"${0}"#,
            r#""a": "${1:minecraft:pig}",${0}"#,
            r#""a": ${1:false}${0}"#,
        ] {
            assert!(
                opens_completion_slot(Language::Json, &snippet(text)),
                "{text}"
            );
        }
        for text in [
            r#""a": {${1}}${0}"#,
            r#""a": [${1}],${0}"#,
            r#""a": {"b": 1}${0}"#,
            r#"@import(${1:./base.json})"#,
        ] {
            assert!(
                !opens_completion_slot(Language::Json, &snippet(text)),
                "{text}"
            );
        }
        assert!(opens_completion_slot(Language::Json, &plain(r#""a": "#)));
        assert!(!opens_completion_slot(Language::Json, &plain(r#""a""#)));
        assert!(!opens_completion_slot(Language::Json, &plain("{}")));
    }

    #[test]
    fn other_languages_reopen_after_structural_openers() {
        assert!(opens_completion_slot(Language::Mcfunction, &plain("type=")));
        assert!(opens_completion_slot(
            Language::Mcfunction,
            &snippet("@e[${1}]")
        ));
        assert!(opens_completion_slot(
            Language::Mcfunction,
            &snippet("tag=${1:name}")
        ));
        assert!(!opens_completion_slot(Language::Mcfunction, &plain("say")));
        assert!(!opens_completion_slot(
            Language::Molang,
            &snippet("math.abs(${1})")
        ));
    }

    #[test]
    fn finds_the_first_unescaped_tab_stop() {
        assert_eq!(first_tab_stop(r"a\$1${2}"), Some(4));
        assert_eq!(first_tab_stop("$x $1"), Some(3));
        assert_eq!(first_tab_stop("none"), None);
    }
}
