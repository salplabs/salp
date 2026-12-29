//! Outbound JSON-RPC messages, as values or already encoded.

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

    /// Service protocol 74. Most viewports fit one byte per integer.
    pub(crate) fn colors(id: u32, data: &[u32]) -> Self {
        let max = data.iter().copied().max().unwrap_or(0);
        let width = if max <= 255 {
            1
        } else if max <= 65535 {
            2
        } else {
            4
        };
        // Service blobs are eight-byte aligned. Keep u32 payloads aligned too.
        let header = if width == 4 { 8 } else { 6 };
        let mut bytes = Vec::with_capacity(header + data.len() * width);
        bytes.extend([255, width as u8]);
        bytes.extend(id.to_le_bytes());
        bytes.resize(header, 0);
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

    /// The encoded body, or the value for a transport that normalizes
    /// values before writing them.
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
                let id = u32::from_le_bytes(bytes[2..6].try_into().unwrap());
                let header = if bytes[1] == 4 { 8 } else { 6 };
                let data = bytes[header..]
                    .chunks_exact(bytes[1] as usize)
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
        self.try_encode(message, 0).expect("outbound message")
    }

    pub(crate) fn try_encode(
        self,
        message: &impl Serialize,
        capacity: usize,
    ) -> serde_json::Result<Outbound> {
        Ok(Outbound(match self {
            Self::Value => Message::Value(serde_json::to_value(message)?),
            Self::Json if capacity == 0 => Message::Json(serde_json::to_string(message)?),
            Self::Json => {
                let mut bytes = Vec::with_capacity(capacity);
                serde_json::to_writer(&mut bytes, message)?;
                Message::Json(String::from_utf8(bytes).expect("JSON is UTF-8"))
            }
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn color_answers_use_the_narrowest_lossless_aligned_width() {
        for (n, width) in [(255, 1), (256, 2), (65535, 2), (65536, 4), (u32::MAX, 4)] {
            let words = [0, n, 1, 2, 0];
            let message = Outbound::colors(u32::MAX, &words);
            let bytes = message.clone().into_editor_bytes();
            assert_eq!(bytes[1], width);
            assert_eq!(
                bytes.len(),
                if width == 4 { 8 } else { 6 } + 5 * usize::from(width)
            );
            let value = message.into_value();
            assert_eq!(value["id"], u32::MAX);
            assert_eq!(value["result"]["data"], serde_json::json!(words));
        }
    }
}
