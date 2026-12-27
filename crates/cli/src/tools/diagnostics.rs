//! Render structured service diagnostics with the CLI's normal miette handler.
use std::fmt::{self, Display};

use miette::{Diagnostic, LabeledSpan, NamedSource, SourceCode};
use salp_protocol::{DiagnosticReport, DiagnosticSeverity, HostError};
use thiserror::Error;

pub(super) fn host_error_report(host: HostError) -> miette::Report {
    let report = host.diagnostic.map(|report| *report).unwrap_or_else(|| {
        // Keep generic host failures on the same renderer as source
        // diagnostics, using the wire enum for the stable fallback code.
        let code = serde_json::to_value(host.code).expect("error codes are serializable");
        DiagnosticReport {
            message: host.message,
            code: Some(format!(
                "salp::host::{}",
                code.as_str().expect("error code is a string")
            )),
            help: (!host.paths.is_empty()).then(|| format!("Paths: {}", host.paths.join(", "))),
            causes: host.causes,
            ..Default::default()
        }
    });
    miette::Report::new(RenderedDiagnostic::from(report))
}

#[derive(Debug, Error)]
#[error("{message}")]
struct RenderedCause {
    message: String,
    #[source]
    next: Option<Box<RenderedCause>>,
}

#[derive(Debug)]
struct RenderedDiagnostic {
    report: DiagnosticReport,
    source: Option<NamedSource<String>>,
    related: Vec<RenderedDiagnostic>,
    cause: Option<Box<RenderedDiagnostic>>,
    errors: Option<Box<RenderedCause>>,
}

impl From<DiagnosticReport> for RenderedDiagnostic {
    fn from(mut report: DiagnosticReport) -> Self {
        let source = report.source.take().map(|mut source| {
            // Give miette a display cell for a zero-width EOF label without
            // changing any of the original diagnostic's byte offsets.
            if report
                .labels
                .iter()
                .any(|label| label.length == 0 && label.offset == source.text.len())
            {
                source.text.push(' ');
            }
            NamedSource::new(source.name.unwrap_or_default(), source.text)
        });
        let related = std::mem::take(&mut report.related)
            .into_iter()
            .map(Self::from)
            .collect();
        let cause = report
            .cause
            .take()
            .map(|cause| Box::new(Self::from(*cause)));
        let errors = std::mem::take(&mut report.causes)
            .into_iter()
            .rev()
            .fold(None, |next, message| {
                Some(Box::new(RenderedCause { message, next }))
            });
        Self {
            report,
            source,
            related,
            cause,
            errors,
        }
    }
}

impl Display for RenderedDiagnostic {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.report.message)
    }
}
impl std::error::Error for RenderedDiagnostic {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        self.errors
            .as_deref()
            .map(|error| error as &dyn std::error::Error)
    }
}
impl Diagnostic for RenderedDiagnostic {
    fn code(&self) -> Option<Box<dyn Display + '_>> {
        self.report
            .code
            .as_ref()
            .map(|code| Box::new(code) as Box<dyn Display>)
    }
    fn severity(&self) -> Option<miette::Severity> {
        Some(match self.report.severity {
            DiagnosticSeverity::Error => miette::Severity::Error,
            DiagnosticSeverity::Warning => miette::Severity::Warning,
            DiagnosticSeverity::Advice => miette::Severity::Advice,
        })
    }
    fn help(&self) -> Option<Box<dyn Display + '_>> {
        self.report
            .help
            .as_ref()
            .map(|help| Box::new(help) as Box<dyn Display>)
    }
    fn url(&self) -> Option<Box<dyn Display + '_>> {
        self.report
            .url
            .as_ref()
            .map(|url| Box::new(url) as Box<dyn Display>)
    }
    fn source_code(&self) -> Option<&dyn SourceCode> {
        self.source.as_ref().map(|source| source as &dyn SourceCode)
    }
    fn labels(&self) -> Option<Box<dyn Iterator<Item = LabeledSpan> + '_>> {
        Some(Box::new(self.report.labels.iter().map(|label| {
            if label.primary {
                LabeledSpan::new_primary_with_span(
                    label.label.clone(),
                    (label.offset, label.length),
                )
            } else {
                LabeledSpan::new(label.label.clone(), label.offset, label.length)
            }
        })))
    }
    fn related(&self) -> Option<Box<dyn Iterator<Item = &dyn Diagnostic> + '_>> {
        Some(Box::new(
            self.related
                .iter()
                .map(|related| related as &dyn Diagnostic),
        ))
    }
    fn diagnostic_source(&self) -> Option<&dyn Diagnostic> {
        self.cause.as_deref().map(|cause| cause as &dyn Diagnostic)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cli_diagnostics_retain_wire_codes_paths_and_causes() {
        let error = HostError::new(
            salp_protocol::ErrorCode::PermissionDenied,
            "Cannot publish output",
        )
        .with_paths(["target/BP/example.json"])
        .with_causes(["Filesystem denied the write"]);
        let report = host_error_report(error);
        assert_eq!(
            report.code().unwrap().to_string(),
            "salp::host::permission-denied"
        );
        let rendered = format!("{report:?}");
        for detail in [
            "Cannot publish output",
            "target/BP/example.json",
            "Filesystem denied the write",
        ] {
            assert!(rendered.contains(detail), "missing {detail}: {rendered}");
        }
    }

    #[test]
    fn structured_diagnostics_keep_their_original_code_and_help() {
        let mut error = HostError::new(salp_protocol::ErrorCode::InvalidInput, "bad source")
            .with_paths(["BP/example.json"]);
        error.diagnostic = Some(Box::new(DiagnosticReport {
            message: "repair this input".into(),
            code: Some("salp::json::parse".into()),
            help: Some("remove the trailing comma".into()),
            ..Default::default()
        }));
        let report = host_error_report(error);
        assert_eq!(report.code().unwrap().to_string(), "salp::json::parse");
        assert_eq!(
            report.help().unwrap().to_string(),
            "remove the trailing comma"
        );
        assert_eq!(report.to_string(), "repair this input");
    }
}
