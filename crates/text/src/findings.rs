//! Language diagnostics retain UTF-8 byte spans until a protocol adapter needs positions.
use crate::LineIndex;
use std::{borrow::Cow, ops::Range};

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
    // Mostly fixed text, so most findings own only their message.
    pub code: Option<Cow<'static, str>>,
    pub source: Option<Cow<'static, str>>,
    pub message: String,
    pub help: Option<Cow<'static, str>>,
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
            code: self
                .code
                .as_deref()
                .map(|code| lsp_types::NumberOrString::String(code.to_owned())),
            source: self.source.as_deref().map(str::to_owned),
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
