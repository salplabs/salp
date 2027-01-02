//! JSON-RPC message construction and decoding.

use serde::de::DeserializeOwned;
use serde_json::{json, Value};

pub(crate) const JSONRPC: &str = "2.0";

pub(crate) fn response(id: Option<Value>, result: Value) -> Vec<Value> {
    let Some(id) = id else {
        return Vec::new();
    };
    let mut response = json!({ "jsonrpc": JSONRPC, "id": id });
    // Moved, as `json!` would copy it, and lists can be large.
    response["result"] = result;
    vec![response]
}

pub(crate) fn typed_response<T: serde::Serialize>(id: Option<Value>, result: T) -> Vec<Value> {
    response(id, serde_json::to_value(result).unwrap_or(Value::Null))
}

#[derive(serde::Serialize)]
struct TypedResponse<'a, T> {
    jsonrpc: &'static str,
    id: &'a Value,
    result: &'a T,
}

/// The same result can serve several views. Reserve the envelope as well so
/// its closing brace cannot force another copy of a large payload.
pub(crate) fn shared_response(id: &Value, result: &serde_json::value::RawValue) -> crate::Outbound {
    use std::fmt::Write;
    let mut body = String::with_capacity(result.get().len() + 64);
    write!(
        body,
        r#"{{"jsonrpc":"{JSONRPC}","id":{id},"result":{result}}}"#
    )
    .expect("writing to a string");
    crate::Outbound::json(body)
}

/// [`typed_response`] serialized straight from `result` under `encoding`,
/// without a `Value` tree for encoded transports. A result that does not
/// serialize answers with an internal error instead of failing the server.
pub(crate) fn encoded_response<T: serde::Serialize>(
    id: Option<Value>,
    result: &T,
    encoding: crate::outbound::Encoding,
) -> Vec<crate::Outbound> {
    let Some(id) = id else {
        return Vec::new();
    };
    // A null id leaves the transport's value path to normalize the reply.
    let encoding = if id.is_null() {
        crate::outbound::Encoding::Value
    } else {
        encoding
    };
    let response = TypedResponse {
        jsonrpc: JSONRPC,
        id: &id,
        result,
    };
    match encoding.try_encode(&response) {
        Ok(message) => vec![message],
        Err(error) => error_response(
            Some(id),
            -32603,
            &format!("result could not be encoded: {error}"),
        )
        .into_iter()
        .map(crate::Outbound::value)
        .collect(),
    }
}

pub(crate) fn error_response(id: Option<Value>, code: i32, message: &str) -> Vec<Value> {
    id.map(|id| {
        vec![json!({ "jsonrpc": JSONRPC, "id": id, "error": { "code": code, "message": message } })]
    })
    .unwrap_or_default()
}

pub(crate) fn invalid_params(id: Option<Value>) -> Vec<Value> {
    error_response(id, -32602, "invalid parameters")
}

pub(crate) fn decode<T: DeserializeOwned>(value: Value) -> Result<T, serde_json::Error> {
    serde_json::from_value(value)
}

#[cfg(test)]
mod tests {
    use super::encoded_response;
    use crate::outbound::Encoding;
    use serde_json::{json, Value};

    struct Unserializable;

    impl serde::Serialize for Unserializable {
        fn serialize<S: serde::Serializer>(&self, _: S) -> Result<S::Ok, S::Error> {
            Err(serde::ser::Error::custom("not representable"))
        }
    }

    #[test]
    fn shared_replies_match_typed_envelopes_with_escaped_ids_and_data() {
        let data = json!({"resultId":"file:///a\0boundary","data":[0,1,2,3,4]});
        let raw = serde_json::value::to_raw_value(&data).unwrap();
        for id in [json!(17), json!("tab\n\"\\λ"), json!("中".repeat(256))] {
            let expected = encoded_response(Some(id.clone()), &data, Encoding::Json);
            assert_eq!(super::shared_response(&id, &raw), expected[0]);
        }
    }

    #[test]
    fn an_unserializable_result_answers_with_an_internal_error() {
        for encoding in [Encoding::Json, Encoding::Value] {
            let replies = encoded_response(Some(json!(7)), &Unserializable, encoding);
            let [reply] = replies.as_slice() else {
                panic!("one reply");
            };
            let reply: Value = reply.clone().into_value();
            assert_eq!(reply["id"], 7);
            assert_eq!(reply["error"]["code"], -32603);
        }
    }

    #[test]
    fn a_null_id_reply_stays_a_value_for_the_transport_to_normalize() {
        let replies = encoded_response(Some(Value::Null), &json!([]), Encoding::Json);
        assert!(replies[0].clone().into_encoded().is_err());
    }
}
