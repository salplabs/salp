//! Structured decoding failures for typed native command requests.
use serde::Deserialize;
use tauri::ipc::{CommandArg, CommandItem, InvokeError};

/// Keep framework argument validation on the shared error wire surface.
pub(crate) struct TypedRequest<T>(pub T);

fn decode_request<'de, T: Deserialize<'de>, D: serde::Deserializer<'de>>(
    input: D,
    command: &str,
    key: &str,
) -> Result<T, InvokeError> {
    T::deserialize(input).map_err(|error| {
        salp_protocol::HostError::new(
            salp_protocol::ErrorCode::InvalidInput,
            format!("invalid `{key}` argument for `{command}`"),
        )
        .with_causes([error.to_string()])
        .into()
    })
}

impl<'de, T: Deserialize<'de>, R: tauri::Runtime> CommandArg<'de, R> for TypedRequest<T> {
    fn from_command(command: CommandItem<'de, R>) -> Result<Self, InvokeError> {
        let name = command.name;
        let key = command.key;
        decode_request(command, name, key).map(Self)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invalid_request_fields_reject_with_context_and_parser_details() {
        for input in [
            serde_json::json!({"path": "/project", "mode": "unknown"}),
            serde_json::json!({"mode": "production"}),
            serde_json::Value::Null,
        ] {
            let failure = decode_request::<salp_protocol::ExportRequest, _>(
                input,
                "export_project",
                "request",
            )
            .unwrap_err();
            let wire: salp_protocol::HostError = serde_json::from_value(failure.0).unwrap();
            assert_eq!(wire.code, salp_protocol::ErrorCode::InvalidInput);
            assert!(wire.message.contains("export_project"));
            assert!(wire.message.contains("request"));
            assert_eq!(wire.causes.len(), 1);
            assert!(!wire.causes[0].is_empty());
        }
        let parsed = decode_request::<salp_protocol::ExportRequest, _>(
            serde_json::json!({"path": "/project", "mode": "debug"}),
            "export_project",
            "request",
        )
        .unwrap();
        assert_eq!(parsed.path, "/project");
        assert_eq!(parsed.mode, Some(salp_protocol::BuildMode::Debug));
    }
}
