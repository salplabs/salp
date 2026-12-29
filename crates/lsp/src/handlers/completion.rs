//! Completion and completion-resolution requests.

use crate::completion::{CompletionRequestOrigin, CompletionResolveData, ScriptCompletionOrigin};
use crate::rpc::decode;
use crate::Dispatcher;
use crate::Language;
use salp_analysis::CompletionOrigin;

use std::sync::Arc;

use lsp_types::{Command, CompletionItem, CompletionParams, InsertTextFormat};
use salp_analysis::plain_snippet;
use serde::ser::{SerializeSeq, SerializeStruct};
use serde_json::{json, Value};

/// Completion reply serialized directly from cached `Arc<Vec<CompletionItem>>`
/// entries, injecting `command` and compact resolve `data` without cloning
/// every item or allocating a `serde_json::Value` map per candidate.
pub(crate) struct CompletionReply {
    items: Arc<Vec<CompletionItem>>,
    language: Language,
    handle: u64,
    is_incomplete: bool,
}

impl CompletionReply {
    pub(crate) fn wire_capacity(&self) -> usize {
        // The entity typing trace carries ~290 bytes per item. Reserve one
        // bounded buffer without walking the list or sizing every string.
        self.items.len().min(512) * 320
    }
}

impl serde::Serialize for CompletionReply {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let items = EncodedCompletionItems {
            items: &self.items,
            language: self.language,
            handle: self.handle,
        };
        // A list is only needed to say "incomplete"; complete results stay a
        // plain array.
        if self.is_incomplete {
            let mut list = serializer.serialize_struct("CompletionList", 2)?;
            list.serialize_field("isIncomplete", &true)?;
            list.serialize_field("items", &items)?;
            list.end()
        } else {
            items.serialize(serializer)
        }
    }
}

struct EncodedCompletionItems<'a> {
    items: &'a [CompletionItem],
    language: Language,
    handle: u64,
}

impl serde::Serialize for EncodedCompletionItems<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut seq = serializer.serialize_seq(Some(self.items.len()))?;
        let suggest = trigger_suggest_command();
        for (index, item) in self.items.iter().enumerate() {
            let extra_command = (item.command.is_none()
                && opens_completion_slot(self.language, item))
            .then_some(&suggest);
            let data = CompletionResolveData {
                salp: (self.handle, index),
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

impl Dispatcher {
    pub(crate) fn completion(&mut self, params: CompletionParams) -> CompletionReply {
        let uri = params.text_document_position.text_document.uri.to_string();
        let position = params.text_document_position.position;
        let Some(document) = self
            .analysis
            .document_info(&uri)
            .filter(|document| document.language.is_supported())
        else {
            return CompletionReply {
                items: Arc::default(),
                language: Language::Other,
                handle: 0,
                is_incomplete: false,
            };
        };
        let version = document.version;
        let language = document.language;
        let (items, is_incomplete) = self
            .analysis
            .shared_completion_items_at(&uri, position, params.context.as_ref(), false)
            .unwrap_or_else(|| (Arc::default(), false));
        let handle = if items.is_empty() {
            0
        } else {
            self.remember_completion(CompletionRequestOrigin {
                uri,
                version,
                position,
                context: params.context,
            })
        };
        CompletionReply {
            items,
            language,
            handle,
            is_incomplete,
        }
    }

    pub(crate) fn completion_item_resolve(&self, mut item: CompletionItem) -> CompletionItem {
        let Some(data) = item.data.clone() else {
            return item;
        };
        let origin = decode::<CompletionResolveData>(data.clone())
            .ok()
            .and_then(|data| {
                let origin = self.completion_origins.get(&data.salp.0)?.clone();
                Some(CompletionOrigin {
                    uri: origin.uri,
                    version: origin.version,
                    position: origin.position,
                    context: origin.context,
                    index: data.salp.1,
                })
            })
            // Accept items produced by an older server instance during a hot
            // reload, but only emit compact handles for new responses.
            .or_else(|| decode::<CompletionOrigin>(data).ok());
        match origin {
            Some(origin) => {
                // The wire encoder may have added a trigger that the analysis
                // candidate does not carry. Resolve must preserve that command.
                let command = item.command.take();
                let mut resolved = self.analysis.resolve_completion_item(origin, item);
                resolved.command = command.or(resolved.command);
                resolved
            }
            None => item,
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
    let before_stop = snippet
        .then(|| first_tab_stop(text))
        .flatten()
        .map(|stop| text[..stop].trim_end_matches(['"', '\'']));
    let static_text = || {
        if snippet {
            plain_snippet(text)
        } else {
            text.to_owned()
        }
    };
    if language == Language::Json {
        return match before_stop {
            Some(prefix) => ends_with_any(prefix, &[':']),
            None => ends_with_any(&static_text(), &[':']),
        };
    }
    const OPENERS: &[char] = &[':', '=', '{', '[', ','];
    before_stop.is_some_and(|prefix| ends_with_any(prefix, OPENERS))
        || ends_with_any(&static_text(), OPENERS)
}

#[cfg(test)]
mod tests {
    use super::*;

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
