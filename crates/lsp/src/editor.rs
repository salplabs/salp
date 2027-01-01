//! The frequent messages in a language-service frame, which
//! [`salp_editor_types::editor_wire`] describes. JSON-RPC is still accepted,
//! including for mixed ordered batches and extension calls.
use crate::{Dispatcher, Language, Outbound};
use lsp_types::{
    CompletionContext, CompletionParams, CompletionTriggerKind, DidChangeTextDocumentParams,
    Position, Range, TextDocumentContentChangeEvent, TextDocumentIdentifier,
    TextDocumentPositionParams, VersionedTextDocumentIdentifier,
};
use salp_editor_types::editor_wire::*;
use serde_json::Value;

const COMPLETION: &str = "textDocument/completion";

#[derive(Debug)]
pub enum EditorMessage {
    Rpc(Value),
    Edit(DidChangeTextDocumentParams),
    Colors {
        id: u32,
        uri: lsp_types::Uri,
        range: Range,
    },
    Completion {
        id: u32,
        params: CompletionParams,
    },
}

/// An answer to an [`EditorMessage`].
#[derive(Debug)]
pub enum EditorReply {
    Rpc(Outbound),
    /// A packed menu. Only binary completion requests are answered with it.
    Menu(Vec<u8>),
}

impl EditorReply {
    pub fn into_editor_bytes(self) -> Vec<u8> {
        match self {
            Self::Rpc(message) => message.into_editor_bytes(),
            Self::Menu(bytes) => bytes,
        }
    }
}

impl EditorMessage {
    pub fn decode(bytes: &[u8]) -> Result<Self, serde_json::Error> {
        fn invalid() -> serde_json::Error {
            <serde_json::Error as serde::de::Error>::custom("invalid editor command")
        }
        if bytes.first() != Some(&EDITOR_BINARY) {
            return serde_json::from_slice(bytes).map(Self::Rpc);
        }
        let (header, rest) = bytes
            .split_first_chunk::<EDITOR_COMMAND_HEADER>()
            .ok_or_else(invalid)?;
        let word = |i: usize| u32::from_le_bytes(header[i..i + 4].try_into().unwrap());
        let range = Range::new(
            Position::new(
                word(EDITOR_COMMAND_START_LINE),
                word(EDITOR_COMMAND_START_CHARACTER),
            ),
            Position::new(
                word(EDITOR_COMMAND_END_LINE),
                word(EDITOR_COMMAND_END_CHARACTER),
            ),
        );
        let (raw, text) = rest
            .split_at_checked(word(EDITOR_COMMAND_URI_LENGTH) as usize)
            .ok_or_else(invalid)?;
        let uri = crate::dispatcher::escape_non_ascii_uri(
            std::str::from_utf8(raw).map_err(|_| invalid())?,
        )
        .parse()
        .map_err(|_| invalid())?;
        let id = word(EDITOR_COMMAND_ID);
        match header[EDITOR_COMMAND_KIND] {
            EDITOR_COMMAND_EDIT => Ok(Self::Edit(DidChangeTextDocumentParams {
                text_document: VersionedTextDocumentIdentifier {
                    uri,
                    version: id as i32,
                },
                content_changes: vec![TextDocumentContentChangeEvent {
                    range: Some(range),
                    range_length: None,
                    text: std::str::from_utf8(text).map_err(|_| invalid())?.to_owned(),
                }],
            })),
            EDITOR_COMMAND_COLORS if text.is_empty() => Ok(Self::Colors { id, uri, range }),
            // The end of the range has the kind and character of the trigger.
            EDITOR_COMMAND_COMPLETION if text.is_empty() => Ok(Self::Completion {
                id,
                params: CompletionParams {
                    text_document_position: TextDocumentPositionParams {
                        text_document: TextDocumentIdentifier { uri },
                        position: range.start,
                    },
                    context: Some(CompletionContext {
                        trigger_kind: match range.end.line {
                            1 => CompletionTriggerKind::INVOKED,
                            2 => CompletionTriggerKind::TRIGGER_CHARACTER,
                            3 => CompletionTriggerKind::TRIGGER_FOR_INCOMPLETE_COMPLETIONS,
                            _ => return Err(invalid()),
                        },
                        trigger_character: match range.end.character {
                            0 => None,
                            code => Some(char::from_u32(code).ok_or_else(invalid)?.into()),
                        },
                    }),
                    work_done_progress_params: Default::default(),
                    partial_result_params: Default::default(),
                },
            }),
            _ => Err(invalid()),
        }
    }
}

#[derive(Default)]
pub struct EditorDispatch {
    pub replies: Vec<EditorReply>,
    pub document: Option<crate::DocumentEvent>,
    pub initialized: bool,
    pub reschedule: bool,
}

impl Dispatcher {
    pub fn handle_editor(&mut self, message: EditorMessage) -> EditorDispatch {
        let mut result = EditorDispatch::default();
        let replies = match message {
            EditorMessage::Completion { id, params } => {
                let uri = &params.text_document_position.text_document.uri;
                let language = self.analysis.supported_document(uri.as_str());
                if !language.is_some_and(|(language, _)| language == Language::Script) {
                    result.replies = vec![EditorReply::Menu(self.completion(params).pack(id))];
                    return result;
                }
                // The TypeScript compiler answers with JSON of its own.
                self.handle_deferred_encoded(serde_json::json!({
                    "jsonrpc": crate::rpc::JSONRPC, "id": id, "method": COMPLETION, "params": params
                }))
            }
            EditorMessage::Rpc(v) => {
                let method = v.get("method").and_then(Value::as_str);
                result.initialized = method == Some("initialize");
                // Completion, resolve and hover leave all deadlines unchanged.
                result.reschedule = !matches!(
                    method,
                    Some(COMPLETION | "completionItem/resolve" | "textDocument/hover")
                );
                let (out, accepted) = self.deferred(v, crate::outbound::Encoding::Json);
                result.document = accepted;
                out
            }
            EditorMessage::Edit(params) => {
                result.reschedule = true;
                self.defer_diagnostics = true;
                let (out, accepted) = self.did_change(params);
                result.document = accepted;
                self.defer_diagnostics = false;
                out.into_iter().map(Outbound::value).collect()
            }
            EditorMessage::Colors { id, uri, range } => {
                result.reschedule = true;
                let uri = uri.to_string();
                let Some((_, version)) = self.analysis.supported_document(&uri) else {
                    result.replies = vec![EditorReply::Rpc(Outbound::colors(id, &[]))];
                    return result;
                };
                if cfg!(target_arch = "wasm32") {
                    let data = self.analysis.semantic_token_data(
                        &uri,
                        Some((
                            (range.start.line, range.start.character),
                            (range.end.line, range.end.character),
                        )),
                    );
                    result.replies = vec![EditorReply::Rpc(Outbound::colors(id, &data))];
                    return result;
                }
                let due = self
                    .diagnostics
                    .pending_due(&uri)
                    .unwrap_or_else(web_time::Instant::now);
                self.semantic_tokens.schedule_reply(
                    crate::schedulers::TokenReply {
                        id: id.into(),
                        previous_result_id: None,
                        packed: true,
                    },
                    uri,
                    version,
                    Some(range),
                    due,
                );
                Vec::new()
            }
        };
        result.replies = replies.into_iter().map(EditorReply::Rpc).collect();
        result
    }
}

#[cfg(test)]
#[path = "editor_messages_tests.rs"]
pub(crate) mod tests;
