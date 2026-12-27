use crate::outbound::{Encoding, Outbound};
use crate::rpc::JSONRPC;
use salp_analysis::PublishDiagnostics;
use serde::Serialize;

#[derive(Serialize)]
struct PublishNotification<'a> {
    jsonrpc: &'static str,
    method: &'static str,
    params: PublishParams<'a>,
}

#[derive(Serialize)]
struct PublishParams<'a> {
    uri: &'a str,
    version: Option<i32>,
    diagnostics: &'a PublishDiagnostics<'a>,
}

fn notification<'a>(
    uri: &'a str,
    version: Option<i32>,
    diagnostics: &'a PublishDiagnostics<'a>,
) -> PublishNotification<'a> {
    PublishNotification {
        jsonrpc: JSONRPC,
        method: "textDocument/publishDiagnostics",
        params: PublishParams {
            uri,
            version,
            diagnostics,
        },
    }
}

impl Encoding {
    pub(crate) fn publish(
        self,
        uri: &str,
        version: Option<i32>,
        diagnostics: &PublishDiagnostics<'_>,
    ) -> Outbound {
        self.encode(&notification(uri, version, diagnostics))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use salp_analysis::{findings_to_lsp, Finding, FindingRelated};
    use serde_json::json;

    #[test]
    fn encodings_write_the_same_notification() {
        let source = "{\n  \"a\": 1\n}\n";
        let findings = [Finding {
            rule: "schema.unknown".into(),
            message: "Unknown property".into(),
            range: 4..7,
            related: vec![FindingRelated {
                uri: "file:///other.json".into(),
                source: std::sync::Arc::from("x\ny"),
                range: 2..3,
                message: "here".into(),
            }],
            ..Default::default()
        }];
        let diagnostics = PublishDiagnostics::new(source, &findings);
        for version in [Some(3), None] {
            let expected = json!({
                "jsonrpc": "2.0",
                "method": "textDocument/publishDiagnostics",
                "params": {
                    "uri": "file:///a.json",
                    "version": version,
                    "diagnostics": findings_to_lsp(source, &findings),
                },
            });
            let json = Encoding::Json.publish("file:///a.json", version, &diagnostics);
            let value = Encoding::Value.publish("file:///a.json", version, &diagnostics);
            assert_eq!(json.clone().into_value(), expected);
            assert_eq!(value.clone().into_value(), expected);
            assert_eq!(json.into_json(), value.into_json());
        }
    }
}
