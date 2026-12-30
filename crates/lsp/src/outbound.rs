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
}

impl Outbound {
    pub(crate) fn value(value: Value) -> Self {
        Self(Message::Value(value))
    }

    pub(crate) fn json(json: String) -> Self {
        Self(Message::Json(json))
    }

    /// The JSON-RPC body to write.
    pub fn into_json(self) -> String {
        match self.0 {
            // A `Value` always serializes.
            Message::Value(value) => value.to_string(),
            Message::Json(json) => json,
        }
    }

    /// The encoded body, or the value for a transport that normalizes
    /// values before writing them.
    pub(crate) fn into_encoded(self) -> Result<String, Value> {
        match self.0 {
            Message::Value(value) => Err(value),
            Message::Json(json) => Ok(json),
        }
    }

    pub fn into_value(self) -> Value {
        match self.0 {
            Message::Value(value) => value,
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
