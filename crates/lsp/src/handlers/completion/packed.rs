//! A completion menu for editor sessions, which ask with a binary command.
//! Every other client gets the standard list from [`CompletionReply::body`].
//!
//! Items of a menu differ in their label and detail. The rest is one of a few
//! shapes, written once as JSON. Integers are little endian, and text lengths
//! count UTF-16 units, so a client decodes all text at once and slices it:
//!
//! | Bytes | |
//! | --- | --- |
//! | 0..2 | 255, 3 |
//! | 2..6 | request id |
//! | 6 | 1: incomplete, 2: already in the order a client sorts items in |
//! | 8..16 | handle for resolving |
//! | 16..20 | number of items |
//! | 20..24 | bytes of the shapes |
//! | then | for all items: shape, label end, detail start, detail end (`u32`) |
//! | then | shapes, labels, details |

use super::{opens_completion_slot, opens_slot, trigger_suggest_command, CompletionReply};
use crate::Language;
use lsp_types::{CompletionItem, CompletionItemKind, CompletionTextEdit, TextEdit};
use salp_analysis::{CompletionItems, PropertyMenu};
use std::borrow::Cow;
use std::cmp::Ordering;

/// How many shapes an item is compared with before it gets its own.
const KNOWN_SHAPES: usize = 8;

/// Text before and after a label, or all of the text if the label is not in it.
#[derive(Clone, Copy, PartialEq, serde::Serialize)]
struct Around<'a>(&'a str, Option<&'a str>);

impl<'a> Around<'a> {
    fn new(text: &'a str, label: &str) -> Self {
        match text.find(label) {
            Some(at) => Self(&text[..at], Some(&text[at + label.len()..])),
            None => Self(text, None),
        }
    }
}

#[derive(serde::Serialize)]
struct Shape<'a> {
    item: &'a CompletionItem,
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<Around<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    filter: Option<Around<'a>>,
}

struct Menu<'a> {
    shape_of: Vec<u32>,
    label_ends: Vec<u32>,
    detail_starts: Vec<u32>,
    detail_ends: Vec<u32>,
    shapes: Vec<u8>,
    shape_count: u32,
    labels: String,
    details: String,
    label_end: u32,
    detail_end: u32,
    /// Values of one property often all have the detail of that property.
    last_detail: (&'a str, u32),
}

impl<'a> Menu<'a> {
    fn new(count: usize) -> Self {
        Self {
            shape_of: Vec::with_capacity(count),
            label_ends: Vec::with_capacity(count),
            detail_starts: Vec::with_capacity(count),
            detail_ends: Vec::with_capacity(count),
            shapes: vec![b'['],
            shape_count: 0,
            labels: String::with_capacity(count.min(512) * 24),
            details: String::new(),
            label_end: 0,
            detail_end: 0,
            last_detail: ("", 0),
        }
    }

    fn add_shape(&mut self, shape: &Shape<'_>) -> u32 {
        if self.shape_count > 0 {
            self.shapes.push(b',');
        }
        super::write_json(&mut self.shapes, shape);
        self.shape_count += 1;
        self.shape_count - 1
    }

    fn push(&mut self, shape: u32, label: &str, detail: Option<&'a str>) {
        self.shape_of.push(shape);
        self.labels.push_str(label);
        self.label_end += utf16_length(label);
        self.label_ends.push(self.label_end);
        let detail = detail.unwrap_or_default();
        if detail != self.last_detail.0 {
            self.last_detail = (detail, self.detail_end);
            self.details.push_str(detail);
            self.detail_end += utf16_length(detail);
        }
        let start = self.last_detail.1;
        self.detail_starts.push(start);
        // The last detail is also the last text.
        self.detail_ends.push(if detail.is_empty() {
            start
        } else {
            self.detail_end
        });
    }

    fn finish(mut self, id: u32, flags: u8, handle: u64) -> Vec<u8> {
        self.shapes.push(b']');
        let count = self.shape_of.len();
        let size = 24 + count * 16 + self.shapes.len() + self.labels.len() + self.details.len();
        let mut out = Vec::with_capacity(size);
        out.extend_from_slice(&[255, 3]);
        out.extend_from_slice(&id.to_le_bytes());
        out.extend_from_slice(&[flags, 0]);
        out.extend_from_slice(&handle.to_le_bytes());
        out.extend_from_slice(&(count as u32).to_le_bytes());
        out.extend_from_slice(&(self.shapes.len() as u32).to_le_bytes());
        for column in [
            &self.shape_of,
            &self.label_ends,
            &self.detail_starts,
            &self.detail_ends,
        ] {
            out.extend(column.iter().flat_map(|word| word.to_le_bytes()));
        }
        out.extend_from_slice(&self.shapes);
        out.extend_from_slice(self.labels.as_bytes());
        out.extend_from_slice(self.details.as_bytes());
        out
    }
}

fn utf16_length(text: &str) -> u32 {
    if text.is_ascii() {
        text.len() as u32
    } else {
        text.encode_utf16().count() as u32
    }
}

/// The order of strings in JavaScript.
fn utf16_order(left: &str, right: &str) -> Ordering {
    if left.is_ascii() || right.is_ascii() {
        left.cmp(right)
    } else {
        left.encode_utf16().cmp(right.encode_utf16())
    }
}

fn is_sorted<'a>(mut keys: impl Iterator<Item = &'a str>) -> bool {
    let Some(mut last) = keys.next() else {
        return true;
    };
    keys.all(|key| utf16_order(std::mem::replace(&mut last, key), key) != Ordering::Greater)
}

impl CompletionReply {
    pub(crate) fn pack(&self, id: u32) -> Vec<u8> {
        let mut menu = Menu::new(self.items.len());
        let sorted = match &self.items {
            CompletionItems::Properties(properties) => pack_properties(properties, &mut menu),
            CompletionItems::Items(items) => pack_items(items, self.language, &mut menu),
        };
        let flags = u8::from(self.is_incomplete) | (u8::from(sorted) << 1);
        menu.finish(id, flags, self.handle)
    }
}

/// Whether the properties were in order. Their sort texts are left out then.
fn pack_properties<'a>(properties: &'a PropertyMenu, menu: &mut Menu<'a>) -> bool {
    let sorted = is_sorted(
        properties
            .iter()
            .map(|property| property.sort_text.as_deref().unwrap_or(&property.name)),
    );
    let mut known = Vec::<(Cow<'static, str>, bool, Option<&str>, u32)>::new();
    for property in properties.iter() {
        let key = properties.key(property);
        let value = properties.value(property);
        let sort_text = property.sort_text.as_deref().filter(|_| !sorted);
        let is_plain = matches!(key, Cow::Borrowed(_));
        let same = known.iter().find(|(text, deprecated, sort, _)| {
            is_plain && *text == value && *deprecated == property.deprecated && *sort == sort_text
        });
        let shape = if let Some((.., shape)) = same {
            *shape
        } else {
            let tail = properties.tail(&value);
            let text = if is_plain {
                format!("\"{tail}")
            } else {
                format!("\"{key}\"{tail}")
            };
            let shape = menu.add_shape(&Shape {
                item: &CompletionItem {
                    kind: Some(CompletionItemKind::PROPERTY),
                    deprecated: property.deprecated.then_some(true),
                    sort_text: sort_text.map(str::to_owned),
                    insert_text_format: Some(properties.format()),
                    text_edit: Some(CompletionTextEdit::Edit(TextEdit::new(
                        properties.range(),
                        String::new(),
                    ))),
                    command: opens_slot(Language::Json, &tail, !tail.is_empty())
                        .then(trigger_suggest_command),
                    ..Default::default()
                },
                text: Some(if is_plain {
                    Around("\"", Some(&text))
                } else {
                    Around(&text, None)
                }),
                filter: None,
            });
            if is_plain && known.len() < KNOWN_SHAPES {
                known.push((value, property.deprecated, sort_text, shape));
            }
            shape
        };
        menu.push(shape, &property.name, PropertyMenu::detail(property));
    }
    sorted
}

/// Whether the items were in order. Their sort texts are left out then.
fn pack_items<'a>(items: &'a [CompletionItem], language: Language, menu: &mut Menu<'a>) -> bool {
    struct Known<'a> {
        item: &'a CompletionItem,
        text: Option<Around<'a>>,
        filter: Option<Around<'a>>,
        opens: bool,
        shape: u32,
    }
    let sorted = is_sorted(
        items
            .iter()
            .map(|item| item.sort_text.as_deref().unwrap_or(&item.label)),
    );
    let mut known = Vec::<Known<'_>>::with_capacity(KNOWN_SHAPES);
    let mut oldest = 0;
    for item in items {
        let around = |text| Around::new(text, &item.label);
        let text = inserted_text(item).map(around);
        let filter = item.filter_text.as_deref().map(around);
        let opens = item.command.is_none() && opens_completion_slot(language, item);
        let same = known.iter().find(|known| {
            known.opens == opens
                && known.text == text
                && known.filter == filter
                && (sorted || known.item.sort_text == item.sort_text)
                && same_shape(known.item, item)
        });
        let shape = if let Some(known) = same {
            known.shape
        } else {
            let mut blank = item.clone();
            blank.label.clear();
            blank.detail = None;
            blank.filter_text = None;
            blank.data = None;
            if sorted {
                blank.sort_text = None;
            }
            if opens {
                blank.command = Some(trigger_suggest_command());
            }
            match &mut blank.text_edit {
                Some(CompletionTextEdit::Edit(edit)) => edit.new_text.clear(),
                Some(CompletionTextEdit::InsertAndReplace(edit)) => edit.new_text.clear(),
                None => blank.insert_text = None,
            }
            let shape = menu.add_shape(&Shape {
                item: &blank,
                text,
                filter,
            });
            let new = Known {
                item,
                text,
                filter,
                opens,
                shape,
            };
            if known.len() < KNOWN_SHAPES {
                known.push(new);
            } else {
                known[oldest] = new;
                oldest = (oldest + 1) % KNOWN_SHAPES;
            }
            shape
        };
        menu.push(shape, &item.label, item.detail.as_deref());
    }
    sorted
}

fn inserted_text(item: &CompletionItem) -> Option<&str> {
    match &item.text_edit {
        Some(CompletionTextEdit::Edit(edit)) => Some(&edit.new_text),
        Some(CompletionTextEdit::InsertAndReplace(edit)) => Some(&edit.new_text),
        None => item.insert_text.as_deref(),
    }
}

/// Whether everything is the same that a [`Shape`] has beside its texts.
/// Naming every field makes a new one of the protocol a compile error here.
fn same_shape(left: &CompletionItem, right: &CompletionItem) -> bool {
    let CompletionItem {
        label: _,
        label_details,
        kind,
        detail: _,
        documentation,
        deprecated,
        preselect,
        sort_text: _,
        filter_text: _,
        insert_text,
        insert_text_format,
        insert_text_mode,
        text_edit,
        additional_text_edits,
        command,
        commit_characters,
        data: _,
        tags,
    } = left;
    let same_edit = match (text_edit, &right.text_edit) {
        // The inserted text is compared without the label.
        (None, None) => true,
        (Some(CompletionTextEdit::Edit(edit)), Some(CompletionTextEdit::Edit(other))) => {
            edit.range == other.range && *insert_text == right.insert_text
        }
        (
            Some(CompletionTextEdit::InsertAndReplace(edit)),
            Some(CompletionTextEdit::InsertAndReplace(other)),
        ) => {
            edit.insert == other.insert
                && edit.replace == other.replace
                && *insert_text == right.insert_text
        }
        _ => false,
    };
    same_edit
        && *label_details == right.label_details
        && *kind == right.kind
        && *documentation == right.documentation
        && *deprecated == right.deprecated
        && *preselect == right.preselect
        && *insert_text_format == right.insert_text_format
        && *insert_text_mode == right.insert_text_mode
        && *additional_text_edits == right.additional_text_edits
        && *command == right.command
        && *commit_characters == right.commit_characters
        && *tags == right.tags
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::completion::ItemDefaults;
    use crate::{Dispatcher, EditorMessage};
    use lsp_types::{CompletionItemTag, InsertReplaceEdit, InsertTextFormat, Position, Range};
    use serde_json::{json, Value};

    /// The items as a client makes them, and how many shapes they share.
    fn unpack(bytes: &[u8]) -> (Vec<Value>, usize) {
        let word = |at: usize| u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap()) as usize;
        assert_eq!(bytes[..2], [255, 3]);
        let handle = u64::from_le_bytes(bytes[8..16].try_into().unwrap());
        let (count, shapes) = (word(16), word(20));
        let column = |column: usize, index: usize| word(24 + 4 * (column * count + index));
        let shapes_at = 24 + 16 * count;
        let text_at = shapes_at + shapes;
        let shapes: Vec<Value> = serde_json::from_slice(&bytes[shapes_at..text_at]).unwrap();
        let text: Vec<u16> = std::str::from_utf8(&bytes[text_at..])
            .unwrap()
            .encode_utf16()
            .collect();
        let slice = |from: usize, to: usize| String::from_utf16(&text[from..to]).unwrap();
        let labels = count.checked_sub(1).map_or(0, |last| column(1, last));
        let items = (0..count).map(|index| {
            let shape = &shapes[column(0, index)];
            let start = index.checked_sub(1).map_or(0, |before| column(1, before));
            let label = slice(start, column(1, index));
            let around = |parts: &Value| {
                let before = parts[0].as_str().unwrap();
                let after = parts[1].as_str();
                after.map_or(before.into(), |after| format!("{before}{label}{after}"))
            };
            let mut item = shape["item"].clone();
            item["label"] = label.clone().into();
            item["data"] = json!({ "$salp": [handle, index] });
            let detail = slice(labels + column(2, index), labels + column(3, index));
            if !detail.is_empty() {
                item["detail"] = detail.into();
            }
            if let Some(text) = shape.get("text").map(around) {
                match item.get_mut("textEdit") {
                    Some(edit) => edit["newText"] = text.into(),
                    None => item["insertText"] = text.into(),
                }
            }
            if let Some(text) = shape.get("filter").map(around) {
                item["filterText"] = text.into();
            }
            item
        });
        (items.collect(), shapes.len())
    }

    /// Checks a packed menu against the standard reply, and returns its bytes.
    fn check(mut reply: CompletionReply) -> (Vec<u8>, usize) {
        reply.defaults = ItemDefaults::default();
        let bytes = reply.pack(258);
        assert_eq!(bytes[2..6], [2, 1, 0, 0]);
        assert_eq!(bytes[6] & 1 != 0, reply.is_incomplete);
        let body: Value = serde_json::from_str(&reply.body(&json!(258))).unwrap();
        let list = &body["result"];
        let mut expected = list.get("items").unwrap_or(list).clone();
        if bytes[6] & 2 != 0 {
            for item in expected.as_array_mut().unwrap() {
                item.as_object_mut().unwrap().remove("sortText");
            }
        }
        let (items, shapes) = unpack(&bytes);
        assert_eq!(Value::Array(items), expected);
        (bytes, shapes)
    }

    fn reply(items: Vec<CompletionItem>) -> CompletionReply {
        CompletionReply {
            items: CompletionItems::Items(items),
            language: Language::Mcfunction,
            handle: 1 << 40,
            is_incomplete: true,
            defaults: ItemDefaults::default(),
        }
    }

    #[test]
    fn packed_menus_have_every_field_of_the_standard_ones() {
        let edit = |text: &str, end| {
            Some(CompletionTextEdit::Edit(TextEdit::new(
                Range::new(Position::new(0, 0), Position::new(0, end)),
                text.into(),
            )))
        };
        let named = |label: &str| CompletionItem {
            label: label.into(),
            ..Default::default()
        };
        check(reply(Vec::new()));
        check(reply(vec![
            named("plain"),
            CompletionItem {
                detail: Some("雪 two\nlines".into()),
                text_edit: edit("\"😀 a\\\"b\",", 1),
                sort_text: Some("z".into()),
                ..named("😀 a\"b")
            },
            CompletionItem {
                detail: Some("雪 two\nlines".into()),
                text_edit: edit("<b>", 2),
                filter_text: Some("\"b\"".into()),
                sort_text: Some("a".into()),
                insert_text: Some("kept".into()),
                ..named("b")
            },
            CompletionItem {
                insert_text: Some("type=".into()),
                data: Some(json!({ "provider": 1 })),
                deprecated: Some(false),
                preselect: Some(true),
                ..named("type")
            },
            CompletionItem {
                text_edit: Some(CompletionTextEdit::InsertAndReplace(InsertReplaceEdit {
                    new_text: "$1".into(),
                    insert: Range::default(),
                    replace: Range::new(Position::new(0, 0), Position::new(0, 9)),
                })),
                insert_text_format: Some(InsertTextFormat::SNIPPET),
                additional_text_edits: Some(vec![TextEdit::new(Range::default(), "x".into())]),
                tags: Some(vec![CompletionItemTag::DEPRECATED]),
                commit_characters: Some(vec![".".into()]),
                ..named("")
            },
        ]));
    }

    #[test]
    fn items_that_differ_in_their_names_share_a_shape_and_a_detail() {
        let items = (0..600).map(|index| {
            let label = format!("minecraft:item_{index:03}");
            CompletionItem {
                text_edit: Some(CompletionTextEdit::Edit(TextEdit::new(
                    Range::default(),
                    format!("{label}\""),
                ))),
                detail: Some("The identifier of an item".into()),
                // Commands rank their names like this.
                sort_text: Some(format!("{index:010}")),
                label,
                ..Default::default()
            }
        });
        let (bytes, shapes) = check(reply(items.collect()));
        assert_eq!((bytes[6], shapes), (3, 1));
        assert!(bytes.len() < 600 * 36 + 300, "{}", bytes.len());
    }

    #[test]
    fn sorting_follows_javascript() {
        // U+FF5E comes before U+1F600 in UTF-8, and behind its surrogates.
        for (names, sorted) in [
            (["a", "b"], true),
            (["b", "a"], false),
            (["\u{1f600}", "\u{ff5e}"], true),
            (["\u{ff5e}", "\u{1f600}"], false),
            (["a", "\u{ff5e}"], true),
        ] {
            assert_eq!(is_sorted(names.into_iter()), sorted, "{names:?}");
        }
    }

    #[test]
    fn real_menus_answer_binary_requests() {
        const URI: &str = "file:///workspace/BP/manifest.json";
        for (text, line, character) in [
            ("{\n  \n}", 1, 2),
            ("{\n  \"\": 1\n}", 1, 3),
            (
                "{\n  \"header\": { \"name\": \"\" },\n  \"modules\": [{ \"type\": \"\" }]\n}",
                2,
                25,
            ),
        ] {
            let mut server = Dispatcher::try_new().unwrap();
            server.handle_deferred(json!({
                "jsonrpc": "2.0", "method": "textDocument/didOpen", "params": { "textDocument": {
                    "uri": URI, "languageId": "jsonc", "version": 1, "text": text
                } }
            }));
            let request = |trigger: u32, character_code: u32| {
                let mut bytes = vec![255, 3];
                for word in [
                    258,
                    line,
                    character,
                    trigger,
                    character_code,
                    URI.len() as u32,
                ] {
                    bytes.extend(u32::to_le_bytes(word));
                }
                bytes.extend(URI.as_bytes());
                bytes
            };
            for invalid in [
                request(0, 0),
                request(2, 0xd800),
                [request(1, 0), vec![1]].concat(),
            ] {
                assert!(EditorMessage::decode(&invalid).is_err());
            }
            let message = EditorMessage::decode(&request(2, u32::from('"'))).unwrap();
            assert_eq!(message.method(), Some("textDocument/completion"));
            assert_eq!(message.uri(), Some(URI));
            let EditorMessage::Completion { params, .. } = &message else {
                unreachable!()
            };
            let reply = server.completion(params.clone());
            assert!(!reply.items.is_empty(), "{text}");
            let expected = check(reply).0;
            let mut packed = server.handle_editor(message).remove(0).into_editor_bytes();
            // The second request has the next handle.
            packed[8..16].copy_from_slice(&expected[8..16]);
            assert_eq!(packed, expected);
        }
    }
}
