//! Host-neutral diagnostic data. Span offsets and lengths are UTF-8 byte counts.
use super::*;

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub enum DiagnosticSeverity {
    #[default]
    Error,
    Warning,
    Advice,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticLabel {
    pub offset: usize,
    pub length: usize,
    pub label: Option<String>,
    pub primary: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticSource {
    pub name: Option<String>,
    pub text: String,
}

/// Structured details that can be rendered by each host without terminal escapes.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticReport {
    pub message: String,
    pub code: Option<String>,
    pub severity: DiagnosticSeverity,
    pub help: Option<String>,
    pub url: Option<String>,
    pub source: Option<DiagnosticSource>,
    pub labels: Vec<DiagnosticLabel>,
    pub related: Vec<DiagnosticReport>,
    pub cause: Option<Box<DiagnosticReport>>,
    pub causes: Vec<String>,
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn host_roundtrip_preserves_diagnostic_details() {
        let mut error = HostError::new(ErrorCode::InvalidInput, "bad input");
        error.diagnostic = Some(Box::new(DiagnosticReport {
            message: "bad input".into(),
            help: Some("repair this file".into()),
            source: Some(DiagnosticSource {
                name: Some("BP/demo.json".into()),
                text: "{é,}".into(),
            }),
            labels: vec![DiagnosticLabel {
                offset: 3,
                length: 1,
                label: Some("comma".into()),
                primary: true,
            }],
            ..Default::default()
        }));
        let wire = serde_json::to_vec(&error).unwrap();
        let decoded: HostError = serde_json::from_slice(&wire).unwrap();
        assert_eq!(decoded, error);
        let legacy: HostError = serde_json::from_str(
            r#"{"code":"invalid-input","message":"legacy","paths":[],"causes":[]}"#,
        )
        .unwrap();
        assert!(legacy.diagnostic.is_none());
        assert!(serde_json::to_value(legacy)
            .unwrap()
            .get("diagnostic")
            .is_none());
    }
}
