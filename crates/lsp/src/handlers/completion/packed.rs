//! A completion menu for editor sessions, which ask with a binary command.
//! Every other client gets the standard list from [`CompletionReply::body`].
//!
//! [`salp_editor_types::editor_wire`] describes its layout.

use super::{property_tail, trigger_suggest_command, CompletionReply, MenuItem};
#[cfg(test)]
use crate::Language;
use lsp_types::{CompletionItem, CompletionTextEdit, TextEdit};
use salp_analysis::{CompletionItems, PropertyMenu};
use salp_editor_types::editor_wire::*;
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
    /// Shape, label end, detail start and detail end of every item.
    columns: [Vec<u32>; EDITOR_MENU_COLUMNS],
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
            columns: std::array::from_fn(|_| Vec::with_capacity(count)),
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
        self.columns[EDITOR_MENU_SHAPE].push(shape);
        self.labels.push_str(label);
        self.label_end += utf16_length(label);
        self.columns[EDITOR_MENU_LABEL_END].push(self.label_end);
        let detail = detail.unwrap_or_default();
        if detail != self.last_detail.0 {
            self.last_detail = (detail, self.detail_end);
            self.details.push_str(detail);
            self.detail_end += utf16_length(detail);
        }
        let start = self.last_detail.1;
        self.columns[EDITOR_MENU_DETAIL_START].push(start);
        // The last detail is also the last text.
        self.columns[EDITOR_MENU_DETAIL_END].push(if detail.is_empty() {
            start
        } else {
            self.detail_end
        });
    }

    fn finish(mut self, id: u32, flags: u8, handle: u64) -> Vec<u8> {
        self.shapes.push(b']');
        let count = self.columns[EDITOR_MENU_SHAPE].len();
        let mut header = [0; EDITOR_MENU_HEADER];
        header[0] = EDITOR_BINARY;
        header[EDITOR_ANSWER_KIND] = EDITOR_MENU;
        header[EDITOR_ANSWER_ID..][..4].copy_from_slice(&id.to_le_bytes());
        header[EDITOR_MENU_FLAGS] = flags;
        header[EDITOR_MENU_HANDLE..][..8].copy_from_slice(&handle.to_le_bytes());
        header[EDITOR_MENU_COUNT..][..4].copy_from_slice(&(count as u32).to_le_bytes());
        header[EDITOR_MENU_SHAPES_LENGTH..][..4]
            .copy_from_slice(&(self.shapes.len() as u32).to_le_bytes());
        let columns = count * EDITOR_MENU_COLUMNS * size_of::<u32>();
        let texts = self.shapes.len() + self.labels.len() + self.details.len();
        let mut out = Vec::with_capacity(EDITOR_MENU_HEADER + columns + texts);
        out.extend_from_slice(&header);
        for column in &self.columns {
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
            CompletionItems::Properties(menu) => is_sorted(menu.sort_keys()),
            CompletionItems::Items(items) => is_sorted(
                items
                    .iter()
                    .map(|item| item.sort_text.as_deref().unwrap_or(&item.label)),
            ),
        };
        let mut shapes = Shapes {
            sorted,
            properties: Vec::new(),
            providers: Vec::with_capacity(if matches!(self.items, CompletionItems::Items(_)) {
                KNOWN_SHAPES
            } else {
                0
            }),
            oldest: 0,
        };
        for row in self.rows() {
            match row {
                MenuItem::Property {
                    menu: properties,
                    suggestion,
                } => shapes.property(properties, suggestion, &mut menu),
                MenuItem::Provider { item, text, opens } => {
                    shapes.provider(item, text, opens, &mut menu)
                }
            }
        }
        let mut flags = 0;
        if self.is_incomplete {
            flags |= EDITOR_MENU_INCOMPLETE;
        }
        if sorted {
            flags |= EDITOR_MENU_SORTED;
        }
        menu.finish(id, flags, self.handle)
    }
}

type PropertyShape<'a> = (&'a str, Option<bool>, Option<&'a str>, u32);

struct Known<'a> {
    item: &'a CompletionItem,
    text: Option<Around<'a>>,
    filter: Option<Around<'a>>,
    opens: bool,
    shape: u32,
}

struct Shapes<'a> {
    sorted: bool,
    properties: Vec<PropertyShape<'a>>,
    providers: Vec<Known<'a>>,
    oldest: usize,
}

impl<'a> Shapes<'a> {
    fn property(
        &mut self,
        properties: &PropertyMenu,
        property: salp_analysis::PropertySuggestion<'a>,
        menu: &mut Menu<'a>,
    ) {
        let known = &mut self.properties;
        let sorted = self.sorted;
        let key = property.key;
        let value = property.value;
        let sort_text = property.sort_text.filter(|_| !sorted);
        let is_plain = matches!(key, Cow::Borrowed(_));
        let same = known.iter().find(|(text, deprecated, sort, _)| {
            is_plain && *text == value && *deprecated == property.deprecated && *sort == sort_text
        });
        let shape = if let Some((.., shape)) = same {
            *shape
        } else {
            let (tail, opens) = property_tail(properties, value);
            let text = if is_plain {
                format!("\"{tail}")
            } else {
                format!("\"{key}\"{tail}")
            };
            let shape = menu.add_shape(&Shape {
                item: &CompletionItem {
                    kind: Some(PropertyMenu::KIND),
                    deprecated: property.deprecated,
                    sort_text: sort_text.map(str::to_owned),
                    insert_text_format: Some(properties.format()),
                    text_edit: Some(CompletionTextEdit::Edit(TextEdit::new(
                        properties.range(),
                        String::new(),
                    ))),
                    command: opens.then(trigger_suggest_command),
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
        menu.push(shape, property.label, property.detail);
    }

    fn provider(
        &mut self,
        item: &'a CompletionItem,
        text: Option<&'a str>,
        opens: bool,
        menu: &mut Menu<'a>,
    ) {
        let known = &mut self.providers;
        let sorted = self.sorted;
        let around = |text| Around::new(text, &item.label);
        let text = text.map(around);
        let filter = item.filter_text.as_deref().map(around);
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
                known[self.oldest] = new;
                self.oldest = (self.oldest + 1) % KNOWN_SHAPES;
            }
            shape
        };
        menu.push(shape, &item.label, item.detail.as_deref());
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
        assert_eq!(bytes[0], EDITOR_BINARY);
        assert_eq!(bytes[EDITOR_ANSWER_KIND], EDITOR_MENU);
        let handle = u64::from_le_bytes(bytes[EDITOR_MENU_HANDLE..][..8].try_into().unwrap());
        let (count, shapes) = (word(EDITOR_MENU_COUNT), word(EDITOR_MENU_SHAPES_LENGTH));
        let column =
            |column: usize, index: usize| word(EDITOR_MENU_HEADER + 4 * (column * count + index));
        let shapes_at = EDITOR_MENU_HEADER + 4 * EDITOR_MENU_COLUMNS * count;
        let text_at = shapes_at + shapes;
        let shapes: Vec<Value> = serde_json::from_slice(&bytes[shapes_at..text_at]).unwrap();
        let text: Vec<u16> = std::str::from_utf8(&bytes[text_at..])
            .unwrap()
            .encode_utf16()
            .collect();
        let slice = |from: usize, to: usize| String::from_utf16(&text[from..to]).unwrap();
        let labels = count
            .checked_sub(1)
            .map_or(0, |last| column(EDITOR_MENU_LABEL_END, last));
        let items = (0..count).map(|index| {
            let shape = &shapes[column(EDITOR_MENU_SHAPE, index)];
            let start = index
                .checked_sub(1)
                .map_or(0, |before| column(EDITOR_MENU_LABEL_END, before));
            let label = slice(start, column(EDITOR_MENU_LABEL_END, index));
            let around = |parts: &Value| {
                let before = parts[0].as_str().unwrap();
                let after = parts[1].as_str();
                after.map_or(before.into(), |after| format!("{before}{label}{after}"))
            };
            let mut item = shape["item"].clone();
            item["label"] = label.clone().into();
            item["data"] = json!({ "$salp": [handle, index] });
            let detail = slice(
                labels + column(EDITOR_MENU_DETAIL_START, index),
                labels + column(EDITOR_MENU_DETAIL_END, index),
            );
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
        assert_eq!(bytes[EDITOR_ANSWER_ID..][..4], [2, 1, 0, 0]);
        let flags = bytes[EDITOR_MENU_FLAGS];
        assert_eq!(flags & EDITOR_MENU_INCOMPLETE != 0, reply.is_incomplete);
        let body: Value = serde_json::from_str(&reply.body(&json!(258))).unwrap();
        let list = &body["result"];
        let mut expected = list.get("items").unwrap_or(list).clone();
        if flags & EDITOR_MENU_SORTED != 0 {
            for item in expected.as_array_mut().unwrap() {
                item.as_object_mut().unwrap().remove("sortText");
            }
        }
        let (items, shapes) = unpack(&bytes);
        assert_eq!(Value::Array(items), expected);
        (bytes, shapes)
    }

    /// The items of the example messages, which editors read as well.
    #[test]
    fn menus_are_the_example_messages() {
        for case in crate::editor::tests::examples("menu") {
            let items = case["items"].as_array().unwrap().iter().map(|item| {
                let mut item = item.clone();
                for field in ["label", "detail"] {
                    if item.get(field).is_some() {
                        item[field] = crate::editor::tests::text(&item[field]).into();
                    }
                }
                serde_json::from_value(item).unwrap()
            });
            let packed = CompletionReply {
                handle: case["handle"].as_u64().unwrap(),
                is_incomplete: case["isIncomplete"] == true,
                ..reply(items.collect())
            }
            .pack(case["id"].as_u64().unwrap() as u32);
            let expected = crate::editor::tests::bytes(&case);
            assert!(
                packed == expected,
                "{}",
                crate::editor::tests::differs(&case)
            );
        }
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
        assert_eq!((bytes[EDITOR_MENU_FLAGS], shapes), (3, 1));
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
                let mut bytes = vec![EDITOR_BINARY, EDITOR_COMMAND_COMPLETION];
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
            let EditorMessage::Completion { params, .. } = &message else {
                unreachable!()
            };
            assert_eq!(
                params.text_document_position.text_document.uri.as_str(),
                URI
            );
            let reply = server.completion(params.clone());
            assert!(!reply.items.is_empty(), "{text}");
            let expected = check(reply).0;
            let mut packed = server
                .handle_editor(message)
                .replies
                .remove(0)
                .into_editor_bytes();
            // The second request has the next handle.
            let handle = EDITOR_MENU_HANDLE..EDITOR_MENU_COUNT;
            packed[handle.clone()].copy_from_slice(&expected[handle]);
            assert_eq!(packed, expected);
        }
    }
}
