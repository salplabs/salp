//! Language diagnostics retain UTF-8 byte spans until a protocol adapter needs positions.
use crate::LineIndex;
use std::ops::Range;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Severity {
    #[default]
    Error,
    Warning,
    Info,
    Hint,
}

/// A language producer's finding, independent of transport coordinates and JSON metadata.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SourceDiagnostic {
    pub range: Range<usize>,
    pub severity: Severity,
    pub code: Option<String>,
    pub source: Option<String>,
    pub message: String,
    pub help: Option<String>,
    /// For a name nothing defines: the list of `salp.check.definedElsewhere` in config.json
    /// that can hold it, and the name.
    pub undeclared: Option<(String, String)>,
}

impl SourceDiagnostic {
    /// Standard LSP fields; language adapters serialize extra context such as help.
    /// Analysis consumes the native finding directly.
    pub fn to_lsp(&self, source: &str, lines: &LineIndex) -> lsp_types::Diagnostic {
        lsp_types::Diagnostic {
            range: lines.byte_range_to_lsp(source, self.range.clone()),
            severity: Some(self.severity.to_lsp()),
            code: self.code.clone().map(lsp_types::NumberOrString::String),
            source: self.source.clone(),
            message: self.message.clone(),
            ..Default::default()
        }
    }
}

impl Severity {
    pub fn to_lsp(self) -> lsp_types::DiagnosticSeverity {
        match self {
            Self::Error => lsp_types::DiagnosticSeverity::ERROR,
            Self::Warning => lsp_types::DiagnosticSeverity::WARNING,
            Self::Info => lsp_types::DiagnosticSeverity::INFORMATION,
            Self::Hint => lsp_types::DiagnosticSeverity::HINT,
        }
    }
}
