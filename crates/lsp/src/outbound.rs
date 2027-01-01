//! Outbound JSON-RPC messages, as values or already encoded.

use salp_editor_types::editor_wire::*;
use serde::Serialize;
use serde_json::Value;

/// One outbound JSON-RPC message.
#[derive(Debug, Clone, PartialEq)]
pub struct Outbound(Message);

#[derive(Debug, Clone, PartialEq)]
enum Message {
    Value(Value),
    /// Encoded once from typed data; the body written to the client.
    Json(String),
    Colors(Vec<u8>),
}

impl Outbound {
    pub(crate) fn value(value: Value) -> Self {
        Self(Message::Value(value))
    }

    pub(crate) fn json(json: String) -> Self {
        Self(Message::Json(json))
    }

    /// An answer of [`salp_editor_types::editor_wire`]. Most viewports fit one byte per integer.
    pub(crate) fn colors(id: u32, data: &[u32]) -> Self {
        let max = data.iter().copied().max().unwrap_or(0);
        let width = if max <= 255 {
            1
        } else if max <= 65535 {
            2
        } else {
            4
        };
        let mut header = [0; EDITOR_COLORS_WIDE_HEADER];
        header[0] = EDITOR_BINARY;
        header[EDITOR_ANSWER_KIND] = width as u8;
        header[EDITOR_ANSWER_ID..][..4].copy_from_slice(&id.to_le_bytes());
        let header = &header[..colors_header(width as u8)];
        let mut bytes = Vec::with_capacity(header.len() + data.len() * width);
        bytes.extend_from_slice(header);
        match width {
            1 => bytes.extend(data.iter().map(|&n| n as u8)),
            2 => {
                for &n in data {
                    bytes.extend((n as u16).to_le_bytes())
                }
            }
            _ => {
                for n in data {
                    bytes.extend(n.to_le_bytes())
                }
            }
        }
        Self(Message::Colors(bytes))
    }

    pub fn into_editor_bytes(self) -> Vec<u8> {
        match self.0 {
            Message::Colors(bytes) => bytes,
            _ => self.into_json().into_bytes(),
        }
    }

    /// The JSON-RPC body to write.
    pub fn into_json(self) -> String {
        match self.0 {
            // A `Value` always serializes.
            Message::Value(value) => value.to_string(),
            Message::Json(json) => json,
            Message::Colors(_) => self.into_value().to_string(),
        }
    }

    /// A copy of the message as JSON for the startup snapshot.
    pub(crate) fn snapshot_json(&self) -> Box<[u8]> {
        match &self.0 {
            Message::Json(json) => json.as_bytes().into(),
            Message::Value(value) => value.to_string().into_bytes().into(),
            Message::Colors(_) => self.clone().into_json().into_bytes().into(),
        }
    }

    /// The encoded body, or the value for a transport that normalizes
    /// values before writing them.
    #[cfg(any(test, all(feature = "native", not(target_arch = "wasm32"))))]
    pub(crate) fn into_encoded(self) -> Result<String, Value> {
        match self.0 {
            Message::Value(value) => Err(value),
            Message::Json(json) => Ok(json),
            Message::Colors(_) => Err(self.into_value()),
        }
    }

    pub fn into_value(self) -> Value {
        match self.0 {
            Message::Value(value) => value,
            Message::Colors(bytes) => {
                let id = bytes[EDITOR_ANSWER_ID..][..4].try_into().unwrap();
                let id = u32::from_le_bytes(id);
                let width = bytes[EDITOR_ANSWER_KIND];
                let data = bytes[colors_header(width)..]
                    .chunks_exact(width.into())
                    .map(|word| {
                        let mut n = [0; 4];
                        n[..word.len()].copy_from_slice(word);
                        u32::from_le_bytes(n)
                    })
                    .collect::<Vec<_>>();
                serde_json::json!({"jsonrpc":"2.0","id":id,"result":{"data":data}})
            }
            // Only `Encoding::Json` builds these, from serialized messages.
            Message::Json(json) => serde_json::from_str(&json).expect("outbound json"),
        }
    }
}

/// Service blobs are aligned to eight bytes. This aligns integers of four too.
fn colors_header(width: u8) -> usize {
    if width == 4 {
        EDITOR_COLORS_WIDE_HEADER
    } else {
        EDITOR_COLORS_HEADER
    }
}

/// How a poll returns messages built from typed data: as values for hosts
/// that route values, or encoded for transports that write them as they are.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Encoding {
    Value,
    Json,
}

impl Encoding {
    /// `message` must serialize, as every protocol type and `Value` does.
    /// Handler results use [`Self::try_encode`] instead.
    pub(crate) fn encode(self, message: &impl Serialize) -> Outbound {
        self.try_encode(message).expect("outbound message")
    }

    pub(crate) fn try_encode(self, message: &impl Serialize) -> serde_json::Result<Outbound> {
        Ok(Outbound(match self {
            Self::Value => Message::Value(serde_json::to_value(message)?),
            Self::Json => Message::Json(serde_json::to_string(message)?),
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::editor::tests::{bytes, differs, examples};

    #[test]
    fn color_answers_are_the_example_messages() {
        for case in examples("colorsAnswer") {
            let data: Vec<u32> = serde_json::from_value(case["data"].clone()).unwrap();
            let data = data.repeat(case["times"].as_u64().unwrap_or(1) as usize);
            let answer = Outbound::colors(case["id"].as_u64().unwrap() as u32, &data);
            let packed = answer.into_editor_bytes();
            assert!(packed == bytes(&case), "{}", differs(&case));
        }
    }

    #[test]
    fn color_answers_use_the_narrowest_lossless_aligned_width() {
        for (n, width) in [(255, 1), (256, 2), (65535, 2), (65536, 4), (u32::MAX, 4)] {
            let words = [0, n, 1, 2, 0];
            let message = Outbound::colors(u32::MAX, &words);
            let bytes = message.clone().into_editor_bytes();
            assert_eq!(bytes[EDITOR_ANSWER_KIND], width);
            assert_eq!(
                bytes.len(),
                colors_header(width) + words.len() * usize::from(width)
            );
            let value = message.into_value();
            assert_eq!(value["id"], u32::MAX);
            assert_eq!(value["result"]["data"], serde_json::json!(words));
        }
    }
}
