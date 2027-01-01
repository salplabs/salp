//! Completion and completion-resolution requests.

mod packed;

use crate::completion::{CompletionResolveData, ItemDefaults, ScriptCompletionOrigin};
use crate::{Dispatcher, Language};
use lsp_types::{
    Command, CompletionItem, CompletionParams, CompletionTextEdit, InsertTextFormat, TextEdit,
};
use salp_analysis::{
    plain_snippet, CompletionItems, CompletionOrigin, PropertyMenu, TRIGGER_SUGGEST,
};
use serde_json::{json, Value};
use std::borrow::Cow;

pub(crate) struct CompletionReply {
    items: CompletionItems,
    language: Language,
    handle: u64,
    is_incomplete: bool,
    defaults: ItemDefaults,
}

/// Keep the property name and value separate. Both layouts can reuse one
/// insertion for many names without building a protocol item per property.
enum MenuItem<'a> {
    Property {
        menu: &'a PropertyMenu,
        suggestion: salp_analysis::PropertySuggestion<'a>,
    },
    Provider {
        item: &'a CompletionItem,
        text: Option<&'a str>,
        opens: bool,
    },
}

impl CompletionReply {
    fn rows(&self) -> impl Iterator<Item = MenuItem<'_>> {
        let (properties, items): (_, &[CompletionItem]) = match &self.items {
            CompletionItems::Properties(menu) => (Some(menu), &[]),
            CompletionItems::Items(items) => (None, items),
        };
        let properties = properties.into_iter().flat_map(|menu| {
            menu.iter()
                .map(move |suggestion| MenuItem::Property { menu, suggestion })
        });
        properties.chain(items.iter().map(|item| {
            let text = inserted_text(item);
            let opens = opens_completion_slot(self.language, item, text);
            MenuItem::Provider { item, text, opens }
        }))
    }

    pub(crate) fn response(
        &self,
        id: Option<Value>,
        encoding: crate::outbound::Encoding,
    ) -> Vec<crate::Outbound> {
        let Some(id) = id else {
            return Vec::new();
        };
        let body = crate::Outbound::json(self.body(&id));
        // A null id leaves the transport's value path to normalize the reply.
        vec![match encoding {
            crate::outbound::Encoding::Json if !id.is_null() => body,
            _ => crate::Outbound::value(body.into_value()),
        }]
    }

    fn body(&self, id: &Value) -> String {
        // Reserve one bounded buffer, without scanning or sizing each item.
        let per_item = if self.defaults.edit_range.is_some() {
            224
        } else {
            320
        };
        let mut out = Vec::with_capacity(128 + self.items.len().min(512) * per_item);
        out.extend_from_slice(br#"{"jsonrpc":"2.0","id":"#);
        write_json(&mut out, id);
        out.extend_from_slice(br#","result":"#);
        let defaults =
            self.defaults.edit_range.is_some() || self.defaults.insert_text_format.is_some();
        let list = self.is_incomplete || defaults;
        if list {
            out.extend_from_slice(br#"{"isIncomplete":"#);
            write_json(&mut out, &self.is_incomplete);
            if defaults {
                out.extend_from_slice(br#","itemDefaults":"#);
                write_json(&mut out, &self.defaults);
            }
            out.extend_from_slice(br#","items":"#);
        }
        out.push(b'[');
        let mut properties = None;
        let mut ends = None;
        for (index, row) in self.rows().enumerate() {
            if index > 0 {
                out.push(b',');
            }
            match row {
                MenuItem::Property { menu, suggestion } => {
                    let fields = properties.get_or_insert_with(|| self.property_fields(menu));
                    self.write_property(fields, menu, suggestion, &mut out);
                }
                MenuItem::Provider { item, opens, .. } => {
                    // The handle takes the place of a provider's own data.
                    if item.data.is_none() {
                        write_json(&mut out, item);
                    } else {
                        let mut item = item.clone();
                        item.data = None;
                        write_json(&mut out, &item);
                    }
                    out.pop();
                    let ends =
                        ends.get_or_insert_with(|| [self.item_end(false), self.item_end(true)]);
                    out.extend_from_slice(&ends[usize::from(opens)]);
                }
            }
            write_json(&mut out, &index);
            out.extend_from_slice(b"]}}");
        }
        out.extend_from_slice(if list { b"]}}" } else { b"]}" });
        String::from_utf8(out).expect("JSON is UTF-8")
    }

    /// The end of an item up to its index, the only part that differs.
    fn item_end(&self, opens_slot: bool) -> Vec<u8> {
        let mut end = Vec::with_capacity(128);
        if opens_slot {
            end.extend_from_slice(br#","command":"#);
            write_json(&mut end, &trigger_suggest_command());
        }
        end.extend_from_slice(br#","data":{"$salp":["#);
        write_json(&mut end, &self.handle);
        end.push(b',');
        end
    }

    /// The names of a menu differ, but nearly all of them insert one of a few
    /// values. Encode what follows a name once per value and copy it after.
    fn property_fields<'a>(&self, menu: &'a PropertyMenu) -> PropertyFields<'a> {
        let mut fields = Vec::with_capacity(160);
        fields.extend_from_slice(br#","kind":"#);
        write_json(&mut fields, &PropertyMenu::KIND);
        let kind_end = fields.len();
        if self.defaults.insert_text_format.is_none() {
            fields.extend_from_slice(br#","insertTextFormat":"#);
            write_json(&mut fields, &menu.format());
        }
        let has_range = self.defaults.edit_range.is_none();
        if has_range {
            fields.extend_from_slice(br#","textEdit":{"range":"#);
            write_json(&mut fields, &menu.range());
            fields.extend_from_slice(br#","newText":"\""#);
        } else {
            fields.extend_from_slice(br#","textEditText":"\""#);
        }
        PropertyFields {
            fields,
            kind_end,
            has_range,
            tails: Vec::new(),
        }
    }

    fn write_property<'a>(
        &self,
        fields: &mut PropertyFields<'a>,
        menu: &PropertyMenu,
        property: salp_analysis::PropertySuggestion<'a>,
        out: &mut Vec<u8>,
    ) {
        const MAX_TAILS: usize = 8;
        let (kind, open) = fields.fields.split_at(fields.kind_end);
        let has_range = fields.has_range;
        let tails = &mut fields.tails;
        let key = property.key;
        out.extend_from_slice(br#"{"label":"#);
        match key {
            Cow::Borrowed(name) => write_plain(out, name),
            Cow::Owned(_) => write_json(out, &property.label),
        }
        out.extend_from_slice(kind);
        if let Some(detail) = property.detail {
            out.extend_from_slice(br#","detail":"#);
            write_text(out, detail);
        }
        if let Some(deprecated) = property.deprecated {
            out.extend_from_slice(br#","deprecated":"#);
            write_json(out, &deprecated);
        }
        if let Some(sort) = property.sort_text {
            out.extend_from_slice(br#","sortText":"#);
            write_text(out, sort);
        }
        out.extend_from_slice(open);
        match key {
            Cow::Borrowed(name) => out.extend_from_slice(name.as_bytes()),
            Cow::Owned(key) => write_contents(out, &key),
        }
        let value = property.value;
        if let Some((_, tail)) = tails.iter().find(|(known, _)| *known == value) {
            out.extend_from_within(tail.clone());
        } else {
            let start = out.len();
            let (tail, opens) = property_tail(menu, value);
            out.extend_from_slice(br#"\""#);
            write_contents(out, &tail);
            out.push(b'"');
            if has_range {
                out.push(b'}');
            }
            out.extend_from_slice(&self.item_end(opens));
            if tails.len() < MAX_TAILS {
                tails.push((value, start..out.len()));
            }
        }
    }
}

struct PropertyFields<'a> {
    fields: Vec<u8>,
    kind_end: usize,
    has_range: bool,
    tails: Vec<(&'a str, std::ops::Range<usize>)>,
}

/// Protocol types have string keys, and a `Vec` takes every write.
fn write_json(out: &mut Vec<u8>, value: &impl serde::Serialize) {
    serde_json::to_writer(out, value).expect("protocol types serialize");
}

fn write_plain(out: &mut Vec<u8>, text: &str) {
    out.push(b'"');
    out.extend_from_slice(text.as_bytes());
    out.push(b'"');
}

/// A JSON string. Catalog text hardly ever has something to escape, and
/// looking for that without stopping early compiles to vector instructions.
fn write_text(out: &mut Vec<u8>, text: &str) {
    let escapes = text.bytes().fold(false, |found, byte| {
        found | (byte < 0x20) | (byte == b'"') | (byte == b'\\')
    });
    if escapes {
        write_json(out, &text);
    } else {
        write_plain(out, text);
    }
}

/// `text` inside a JSON string that is already open.
fn write_contents(out: &mut Vec<u8>, text: &str) {
    let start = out.len();
    write_json(out, &text);
    out.pop();
    out.remove(start);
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
                items: CompletionItems::default(),
                defaults: ItemDefaults::default(),
                language: Language::Other,
                handle: 0,
                is_incomplete: false,
            };
        };
        let (items, is_incomplete) = self
            .analysis
            .completion_list_at(&uri, position, params.context.as_ref(), false)
            .unwrap_or_default();
        let defaults = match &items {
            CompletionItems::Properties(menu) => ItemDefaults {
                edit_range: self.completion_defaults.edit_range.then_some(menu.range()),
                insert_text_format: self
                    .completion_defaults
                    .insert_text_format
                    .then_some(menu.format()),
            },
            CompletionItems::Items(_) => ItemDefaults::default(),
        };
        let handle = if items.is_empty() {
            0
        } else {
            let origin = CompletionOrigin {
                uri,
                version,
                position,
                context: params.context,
            };
            self.remember_completion(origin, defaults)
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
            let made = self.completion_origins.get(&handle)?;
            // A stale item goes back as it came.
            (self.analysis.can_resolve_completion_item(&made.0, &item)).then_some((made, index))
        });
        if let Some(((origin, defaults), index)) = handle {
            // Put back what the list said once for all of its items.
            if let (None, Some(range), Some(text)) = (
                &item.text_edit,
                defaults.edit_range,
                text.as_ref().and_then(Value::as_str),
            ) {
                let edit = TextEdit::new(range, text.to_owned());
                item.text_edit = Some(CompletionTextEdit::Edit(edit));
            }
            item.insert_text_format = item.insert_text_format.or(defaults.insert_text_format);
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

fn inserted_text(item: &CompletionItem) -> Option<&str> {
    match &item.text_edit {
        Some(CompletionTextEdit::Edit(edit)) => Some(&edit.new_text),
        Some(CompletionTextEdit::InsertAndReplace(edit)) => Some(&edit.new_text),
        None => item.insert_text.as_deref(),
    }
}

/// The text after a quoted property name, and whether inserting it should open
/// the menu again. Both depend only on `value`, so callers can reuse them for
/// properties with the same value.
fn property_tail(menu: &PropertyMenu, value: &str) -> (String, bool) {
    let tail = menu.tail(value);
    let opens = opens_slot(Language::Json, &tail, !tail.is_empty());
    (tail, opens)
}

/// Whether accepting this item moves the cursor into a slot that has its own
/// completions, so the client should reopen the list.
///
/// JSON follows VS Code: only a property whose value slot is a scalar (a bare
/// stop, a string, or a literal default) reopens. An object or array value
/// does not, so Enter inside the inserted `{}` splits the braces. Other
/// languages reopen after any structural opener (`=`, `:`, `{`, `[`, `,`).
fn opens_completion_slot(language: Language, item: &CompletionItem, text: Option<&str>) -> bool {
    if item.command.is_some() {
        return false;
    }
    let text = text.unwrap_or(&item.label);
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

    fn opens_completion_slot(language: Language, item: &CompletionItem) -> bool {
        super::opens_completion_slot(language, item, inserted_text(item))
    }

    #[test]
    fn mixed_menus_keep_unusual_fields_and_individual_edits() {
        use crate::outbound::Encoding;
        use lsp_types::{CompletionItemKind, Range};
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
        items[2].data = Some(json!({ "provider": 1 }));
        items[2].command = Some(Command {
            title: "Own".into(),
            command: "own".into(),
            arguments: None,
        });
        let last = items.last_mut().unwrap();
        last.sort_text = Some("custom".into());
        let Some(CompletionTextEdit::Edit(edit)) = &mut last.text_edit else {
            unreachable!()
        };
        edit.range.end.character = 1;
        let reply = CompletionReply {
            items: CompletionItems::Items(items),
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
            assert_eq!(list["items"][2]["command"]["command"], "own");
            assert_eq!(list["items"][2]["data"], json!({ "$salp": [u64::MAX, 2] }));
        }
        assert!(reply.response(None, Encoding::Json).is_empty());
        let normalized = reply.response(Some(Value::Null), Encoding::Json).remove(0);
        assert!(normalized.into_encoded().is_err());
    }

    #[test]
    fn text_escapes_match_serde_at_every_alignment() {
        for special in ["", "\"", "\\", "\n", "\u{1f}", "\u{7f}", "雪", "😀"] {
            for before in 0..34 {
                let text = format!("{}{special}tail", "a".repeat(before));
                let expected = serde_json::to_string(&text).unwrap();
                let mut out = Vec::new();
                write_text(&mut out, &text);
                assert_eq!(out, expected.as_bytes());
                let mut out = b"open".to_vec();
                write_contents(&mut out, &text);
                assert_eq!(out[4..], expected.as_bytes()[1..expected.len() - 1]);
            }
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
