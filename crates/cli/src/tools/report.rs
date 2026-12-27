//! Stable stdout envelopes for CLI automation. Watch commands write JSON Lines.

use std::time::Duration;

use camino::Utf8Path;
use miette::{IntoDiagnostic, Result};
use salp_project::BuildStats;
use serde::Serialize;
use serde_json::{json, Value};

pub(crate) fn success(command: &str, result: impl Serialize) -> Result<()> {
    outcome(command, true, result)
}

pub(crate) fn outcome(command: &str, success: bool, result: impl Serialize) -> Result<()> {
    write(json!({
        "version": 1,
        "command": command,
        "success": success,
        "result": result,
    }))
}

/// An error whose detailed report has already been written to stdout.
#[derive(Debug, thiserror::Error, miette::Diagnostic)]
#[error("{0}")]
pub(crate) struct ReportedFailure(pub String);

pub(crate) fn failure(command: &str, error: &miette::Report) -> Result<()> {
    write(json!({
        "version": 1,
        "command": command,
        "success": false,
        "error": error_value(error),
    }))
}

fn error_value(error: &miette::Report) -> Value {
    let mut diagnostic = String::new();
    let details = miette::JSONReportHandler::new()
        .render_report(&mut diagnostic, error.as_ref())
        .ok()
        .and_then(|()| serde_json::from_str::<Value>(&diagnostic).ok());
    json!({
        "message": error.to_string(),
        "code": error.code().map(|code| code.to_string()),
        "help": error.help().map(|help| help.to_string()),
        "causes": error.chain().skip(1).map(ToString::to_string).collect::<Vec<_>>(),
        "diagnostic": details,
    })
}

pub(crate) fn write(value: Value) -> Result<()> {
    let mut line = serde_json::to_vec(&value).into_diagnostic()?;
    line.push(b'\n');
    crate::output::write(&line)
}

pub(crate) fn build_result(stats: &BuildStats, target: &Utf8Path, elapsed: Duration) -> Value {
    json!({
        "target": target.as_str(),
        "elapsedMs": elapsed.as_millis() as u64,
        "stats": salp_project::build_stats_wire(stats),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Debug, thiserror::Error, miette::Diagnostic)]
    #[error("Invalid script")]
    #[diagnostic(code("script/test"), help("Correct the value"))]
    struct SourceFailure {
        #[source_code]
        source_code: miette::NamedSource<String>,
        #[label("Incorrect value")]
        span: miette::SourceSpan,
    }

    #[test]
    fn machine_failures_keep_source_labels_and_diagnostic_metadata() {
        let error = miette::Report::new(SourceFailure {
            source_code: miette::NamedSource::new(
                "BP/scripts/main.ts",
                "const value = 42;".to_owned(),
            ),
            span: (14, 2).into(),
        });
        let report = error_value(&error);
        assert_eq!(report["code"], "script/test");
        assert_eq!(report["diagnostic"]["code"], "script/test");
        assert!(
            report["diagnostic"]["labels"]
                .as_array()
                .is_some_and(|labels| !labels.is_empty()),
            "{report}"
        );
        assert!(
            report["diagnostic"]
                .to_string()
                .contains("BP/scripts/main.ts"),
            "{report}"
        );
    }
}
