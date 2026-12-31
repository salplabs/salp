//! LSP serialization of already-computed native findings.
use crate::Finding;
use lsp_types::{Diagnostic, NumberOrString, Range, Uri};
use salp_bedrock_catalog::{BedrockSchemaFix, UndeclaredName};
use salp_text::LineIndex;
use serde::Serialize;

/// Line indexes of large related sources shared by several related locations,
/// keyed by the address and length of the source slice. A finding points into very few distinct files.
#[derive(Default)]
struct RelatedLines(Vec<(*const str, LineIndex)>);

impl RelatedLines {
    fn range(&mut self, related: &crate::FindingRelated, repeated: bool) -> Range {
        let source = &related.source;
        if !repeated || source.len() < 8192 {
            return LineIndex::new(source).byte_range_to_lsp(source, related.range.clone());
        }
        let key = std::ptr::from_ref(source.as_ref());
        let index = match self
            .0
            .iter()
            .position(|(cached, _)| std::ptr::eq(*cached, key))
        {
            Some(index) => index,
            None => {
                self.0.push((key, LineIndex::new(source)));
                self.0.len() - 1
            }
        };
        self.0[index]
            .1
            .byte_range_to_lsp(source, related.range.clone())
    }
}

/// `Diagnostic.code`, borrowing the rule.
#[derive(Debug, Hash, Serialize)]
#[serde(untagged)]
pub(crate) enum WireCode<'a> {
    Number(i32),
    Rule(&'a str),
}

impl<'a> WireCode<'a> {
    /// Editors show the code beside the message, so publish the rule id people
    /// configure in `salp.check.rules`. TypeScript's own error numbers stay.
    fn new(finding: &'a Finding) -> Option<Self> {
        let code = finding.code.as_deref();
        if matches!(finding.source.as_deref(), Some("ts" | "tsrs")) {
            if let Some(number) = code.and_then(|code| code.parse().ok()) {
                return Some(Self::Number(number));
            }
        }
        let rule = Some(finding.rule.as_ref()).filter(|rule| !rule.is_empty());
        rule.or(code).map(Self::Rule)
    }

    fn into_lsp(self) -> NumberOrString {
        match self {
            Self::Number(number) => NumberOrString::Number(number),
            Self::Rule(rule) => NumberOrString::String(rule.to_owned()),
        }
    }
}

impl Finding {
    /// LSP transport adapter. Rules, source maps, and fixes have already been computed.
    pub fn to_lsp(&self, source: &str, lines: &LineIndex) -> Diagnostic {
        WireDiagnostic::new(source, lines, self).into_lsp()
    }
}
pub fn findings_to_lsp(source: &str, findings: &[Finding]) -> Vec<Diagnostic> {
    let lines = LineIndex::new(source);
    findings
        .iter()
        .map(|finding| finding.to_lsp(source, &lines))
        .collect()
}

/// The LSP `Diagnostic` of a finding, borrowing its text.
///
/// Serializes to the same JSON as [`Finding::to_lsp`] without cloning strings
/// or building the `data` map.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WireDiagnostic<'a> {
    pub range: Range,
    #[serde(serialize_with = "serialize_severity")]
    pub severity: crate::Severity,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<WireCode<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<&'a str>,
    pub message: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub related_information: Option<Vec<WireRelated<'a>>>,
    pub data: WireData<'a>,
}

#[derive(Debug, Serialize)]
pub(crate) struct WireRelated<'a> {
    pub location: WireLocation,
    pub message: &'a str,
}

#[derive(Debug, Serialize)]
pub(crate) struct WireLocation {
    pub uri: Uri,
    pub range: Range,
}

fn serialize_severity<S: serde::Serializer>(
    severity: &crate::Severity,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    severity.to_lsp().serialize(serializer)
}

/// `Diagnostic.data`, in the key order [`Finding::to_lsp`] inserts.
#[derive(Debug, Serialize)]
pub(crate) struct WireData<'a> {
    pub rule: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub help: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pointer: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub definition: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subcode: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transformer: Option<&'a str>,
    /// The name and its list of `salp.check.definedElsewhere`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub undeclared: Option<&'a UndeclaredName>,
    #[serde(skip_serializing_if = "<[_]>::is_empty")]
    pub fixes: &'a [BedrockSchemaFix],
}

impl<'a> WireDiagnostic<'a> {
    fn into_lsp(self) -> Diagnostic {
        let Self {
            range,
            severity,
            code,
            source,
            message,
            related_information,
            data,
        } = self;
        Diagnostic {
            range,
            severity: Some(severity.to_lsp()),
            code: code.map(WireCode::into_lsp),
            source: source.map(str::to_owned),
            message: message.to_owned(),
            related_information: related_information.map(|related| {
                related
                    .into_iter()
                    .map(|WireRelated { location, message }| {
                        lsp_types::DiagnosticRelatedInformation {
                            location: lsp_types::Location {
                                uri: location.uri,
                                range: location.range,
                            },
                            message: message.to_owned(),
                        }
                    })
                    .collect()
            }),
            // Strings and schema fix values always serialize.
            data: Some(serde_json::to_value(data).expect("diagnostic data")),
            ..Default::default()
        }
    }

    fn new(source: &str, lines: &LineIndex, finding: &'a Finding) -> Self {
        let related_information = (!finding.related.is_empty()).then(|| {
            let mut lines = RelatedLines::default();
            let repeated = finding.related.len() > 1;
            finding
                .related
                .iter()
                .filter_map(|related| {
                    let uri = related.uri.parse().ok()?;
                    let range = lines.range(related, repeated);
                    Some(WireRelated {
                        location: WireLocation { uri, range },
                        message: &related.message,
                    })
                })
                .collect()
        });
        Self {
            range: lines.byte_range_to_lsp(source, finding.range.clone()),
            severity: finding.severity,
            code: WireCode::new(finding),
            source: finding.source.as_deref(),
            message: &finding.message,
            related_information,
            data: WireData {
                rule: &finding.rule,
                help: finding.help.as_deref(),
                pointer: finding.context.pointer.as_deref(),
                // Clients know a schema finding's pointer by this name too.
                path: finding
                    .context
                    .definition
                    .as_ref()
                    .and(finding.context.pointer.as_deref()),
                definition: finding.context.definition.as_deref(),
                subcode: finding.context.subcode.as_deref(),
                code: finding.context.syntax_code.as_deref(),
                transformer: finding.context.transformer.as_deref(),
                undeclared: finding.context.undeclared.as_ref(),
                fixes: &finding.context.schema_fixes,
            },
        }
    }
}

/// One file's diagnostics as a `textDocument/publishDiagnostics` writes
/// them, borrowing the findings' text. Serializes to the `diagnostics` array.
///
/// Publishers compare [`Self::fingerprint`] with the last published one and
/// encode only a changed set.
#[derive(Debug, Default, Serialize)]
#[serde(transparent)]
pub struct PublishDiagnostics<'a> {
    diagnostics: Vec<WireDiagnostic<'a>>,
}

impl<'a> PublishDiagnostics<'a> {
    /// Positions `findings` against `source`, their document text.
    pub fn new(source: &str, findings: &'a [Finding]) -> Self {
        Self::with_lines(source, &LineIndex::new(source), findings)
    }

    /// [`Self::new`] with an existing line index of `source`.
    pub(crate) fn with_lines(source: &str, lines: &LineIndex, findings: &'a [Finding]) -> Self {
        Self {
            diagnostics: findings
                .iter()
                .map(|finding| WireDiagnostic::new(source, lines, finding))
                .collect(),
        }
    }

    /// Structural fingerprint of every field the diagnostics write.
    pub fn fingerprint(&self) -> u64 {
        crate::diagnostic_fingerprint::fingerprint_wire_diagnostics(&self.diagnostics)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Finding, FindingContext, FindingRelated, Severity};
    use serde_json::json;
    use std::sync::Arc;

    fn sample() -> Finding {
        Finding {
            rule: "schema.unknown".into(),
            severity: Severity::Warning,
            message: "Unknown \"property\"".into(),
            help: Some("Remove it.".into()),
            range: 4..8,
            code: Some("2322".into()),
            source: Some("ts".into()),
            context: FindingContext {
                pointer: Some("/components/x".into()),
                definition: Some("minecraft:entity".into()),
                schema_fixes: vec![BedrockSchemaFix {
                    title: "Remove property".into(),
                    pointer: "/components/x".into(),
                    value: Some(json!({ "nested": [1, "two"] })),
                    rename: None,
                    target: None,
                }],
                ..Default::default()
            },
            related: vec![FindingRelated {
                uri: "file:///proj/BP/scripts/other.ts".into(),
                source: "export const value = 1\n".into(),
                range: 13..18,
                message: "declared here".into(),
            }],
            ..Default::default()
        }
    }

    /// The wire JSON is pinned byte for byte, and `to_lsp` reads it back.
    #[test]
    fn wire_json_is_the_lsp_diagnostic() {
        let mut plain = sample();
        plain.help = None;
        plain.code = Some("E1".into());
        plain.source = None;
        plain.related.clear();
        plain.context = FindingContext::default();
        plain.severity = Severity::Hint;
        plain.range = 13..14;
        let source = "{\n  \"a\": 😀1\n}\n";
        let findings = [sample(), plain];
        let json = serde_json::to_string(&PublishDiagnostics::new(source, &findings)).unwrap();
        let line = |line, start, end| {
            format!(
                r#"{{"start":{{"line":{line},"character":{start}}},"end":{{"line":{line},"character":{end}}}}}"#
            )
        };
        let expected = format!(
            concat!(
                r#"[{{"range":{},"severity":2,"code":2322,"source":"ts","#,
                r#""message":"Unknown \"property\"","relatedInformation":[{{"location":"#,
                r#"{{"uri":"file:///proj/BP/scripts/other.ts","range":{}}},"#,
                r#""message":"declared here"}}],"data":{{"rule":"schema.unknown","#,
                r#""help":"Remove it.","pointer":"/components/x","#,
                r#""path":"/components/x","definition":"minecraft:entity","#,
                r#""fixes":[{{"title":"Remove property","pointer":"/components/x","#,
                r#""value":{{"nested":[1,"two"]}}}}]}}}},"#,
                r#"{{"range":{},"severity":4,"code":"schema.unknown","message":"Unknown \"property\"","#,
                r#""data":{{"rule":"schema.unknown"}}}}]"#,
            ),
            line(1, 2, 6),
            line(0, 13, 18),
            // `😀` is two UTF-16 units.
            line(1, 9, 10),
        );
        assert_eq!(json, expected);
        let read_back: Vec<Diagnostic> = serde_json::from_str(&json).unwrap();
        assert_eq!(read_back, findings_to_lsp(source, &findings));
        assert_eq!(
            serde_json::to_string(&PublishDiagnostics::default()).unwrap(),
            "[]"
        );
    }

    #[test]
    fn repeated_related_locations_match_their_own_line_index() {
        let mut finding = sample();
        let sources: [Arc<str>; 2] = [
            Arc::from(format!("😀\n{}", "x".repeat(9000))),
            Arc::from(format!("a\nb{}", "y".repeat(9000))),
        ];
        finding.related = (0..40)
            .map(|index| FindingRelated {
                uri: format!("file:///proj/related_{}.ts", index % 2),
                source: sources[index % 2].clone().into(),
                range: index..index + 4,
                message: format!("location {index}"),
            })
            .chain(std::iter::once(FindingRelated {
                uri: "not a uri".into(),
                source: sources[0].clone().into(),
                range: 0..1,
                message: "dropped".into(),
            }))
            .collect();
        let related = finding
            .to_lsp("main", &LineIndex::new("main"))
            .related_information
            .unwrap();
        assert_eq!(related.len(), 40);
        for (index, item) in related.iter().enumerate() {
            let source = &sources[index % 2];
            let lines = LineIndex::new(source);
            assert_eq!(
                item.location.range,
                lines.byte_range_to_lsp(source, index..index + 4)
            );
            assert_eq!(item.message, format!("location {index}"));
        }
    }

    #[test]
    fn related_locations_keep_byte_ranges_and_clamping() {
        let related_source: Arc<str> = Arc::from(format!("a😀x\nz{}", "x".repeat(8192)));
        let finding = Finding {
            related: vec![
                FindingRelated {
                    uri: "file:///one.ts".into(),
                    source: related_source.clone().into(),
                    range: 1..5,
                    message: "one".into(),
                },
                FindingRelated {
                    uri: "file:///one.ts".into(),
                    source: related_source.clone().into(),
                    range: 99_999..99_999,
                    message: "two".into(),
                },
            ],
            ..Default::default()
        };
        let published = finding.to_lsp("x", &LineIndex::new("x"));
        let related = published.related_information.unwrap();
        let expected = LineIndex::new(&related_source);
        assert_eq!(
            related[0].location.range,
            expected.byte_range_to_lsp(&related_source, 1..5)
        );
        assert_eq!(
            related[1].location.range,
            expected.byte_range_to_lsp(&related_source, 99_999..99_999)
        );
    }
}
