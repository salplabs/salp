//! The two frequent messages in a language-service frame. JSON-RPC is
//! still accepted, including for mixed ordered batches and extension calls.
use crate::{Dispatcher, Outbound};
use lsp_types::{
    DidChangeTextDocumentParams, Position, Range, TextDocumentContentChangeEvent,
    VersionedTextDocumentIdentifier,
};
use serde_json::Value;

#[derive(Debug)]
pub enum EditorMessage {
    Rpc(Value),
    Edit(DidChangeTextDocumentParams),
    Colors {
        id: u32,
        uri: lsp_types::Uri,
        range: Range,
    },
}

impl EditorMessage {
    pub fn decode(bytes: &[u8]) -> Result<Self, serde_json::Error> {
        fn invalid() -> serde_json::Error {
            <serde_json::Error as serde::de::Error>::custom("invalid editor command")
        }
        if bytes.first() != Some(&255) {
            return serde_json::from_slice(bytes).map(Self::Rpc);
        }
        let header = bytes.get(..26).ok_or_else(invalid)?;
        let word = |i: usize| u32::from_le_bytes(header[i..i + 4].try_into().unwrap());
        let range = Range::new(
            Position::new(word(6), word(10)),
            Position::new(word(14), word(18)),
        );
        let (raw, text) = bytes[26..]
            .split_at_checked(word(22) as usize)
            .ok_or_else(invalid)?;
        let uri = crate::escape_non_ascii_uri(std::str::from_utf8(raw).map_err(|_| invalid())?)
            .parse()
            .map_err(|_| invalid())?;
        match header[1] {
            1 => Ok(Self::Edit(DidChangeTextDocumentParams {
                text_document: VersionedTextDocumentIdentifier {
                    uri,
                    version: word(2) as i32,
                },
                content_changes: vec![TextDocumentContentChangeEvent {
                    range: Some(range),
                    range_length: None,
                    text: std::str::from_utf8(text).map_err(|_| invalid())?.to_owned(),
                }],
            })),
            2 if text.is_empty() => Ok(Self::Colors {
                id: word(2),
                uri,
                range,
            }),
            _ => Err(invalid()),
        }
    }
    pub fn method(&self) -> Option<&str> {
        match self {
            Self::Rpc(v) => v.get("method")?.as_str(),
            Self::Edit(_) => Some("textDocument/didChange"),
            Self::Colors { .. } => Some("textDocument/semanticTokens/range"),
        }
    }
    pub fn uri(&self) -> Option<&str> {
        match self {
            Self::Rpc(v) => v.pointer("/params/textDocument/uri")?.as_str(),
            Self::Edit(p) => Some(p.text_document.uri.as_str()),
            Self::Colors { uri, .. } => Some(uri.as_str()),
        }
    }
}

impl Dispatcher {
    pub fn handle_editor(&mut self, message: EditorMessage) -> Vec<Outbound> {
        match message {
            EditorMessage::Rpc(v) => self.handle_deferred_encoded(v),
            EditorMessage::Edit(params) => {
                self.defer_diagnostics = true;
                let out = self.did_change(params);
                self.defer_diagnostics = false;
                out.into_iter().map(Outbound::value).collect()
            }
            EditorMessage::Colors { id, uri, range } => {
                let uri = uri.to_string();
                let Some((_, version)) = self.analysis.supported_document(&uri) else {
                    return vec![Outbound::colors(id, &[])];
                };
                if cfg!(target_arch = "wasm32") {
                    let data = self.analysis.semantic_token_data(
                        &uri,
                        Some((
                            (range.start.line, range.start.character),
                            (range.end.line, range.end.character),
                        )),
                    );
                    return vec![Outbound::colors(id, &data)];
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
        }
    }
}
