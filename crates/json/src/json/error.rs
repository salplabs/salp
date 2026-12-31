//! Syntax diagnostics for JSONC documents.
//!
//! [`JsonParseError`] is a document's first error, rendered with miette. Its
//! code, message and help come from the document's own [`JsonIssueKind`]
//! vocabulary, so editors, the CLI and service errors describe an issue in
//! the same words.

use std::fmt;
use std::ops::Range;

use miette::{Diagnostic, LabeledSpan, NamedSource, SourceCode};
use salp_syntax::Severity;

use crate::{JsonIssue, JsonIssueKind};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JsonDiagnosticSeverity {
    Error,
    Warning,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JsonDiagnostic {
    pub code: String,
    pub message: String,
    pub help: Option<String>,
    pub range: Range<usize>,
    pub severity: JsonDiagnosticSeverity,
}

/// The first error of a parsed document, with its source for rendering.
#[derive(Debug)]
pub struct JsonParseError {
    pub issue: JsonIssue,
    src: NamedSource<DiagnosticSource>,
}

#[derive(Debug)]
struct DiagnosticSource(salp_revision::Revision);

impl SourceCode for DiagnosticSource {
    fn read_span<'a>(
        &'a self,
        span: &miette::SourceSpan,
        before: usize,
        after: usize,
    ) -> Result<Box<dyn miette::SpanContents<'a> + 'a>, miette::MietteError> {
        self.0.as_ref().read_span(span, before, after)
    }
}

impl JsonParseError {
    /// The diagnostic for a document's first error, if it has one.
    pub fn from_document(document: &crate::JsonDocument, path: Option<&str>) -> Option<Self> {
        let issue = *document.first_error()?;
        let source = DiagnosticSource(document.revision().clone());
        Some(Self {
            issue,
            src: NamedSource::new(path.unwrap_or("<json>"), source),
        })
    }

    pub fn kind(&self) -> JsonIssueKind {
        self.issue.kind
    }

    /// Byte range of the offending source; empty at the end for EOF.
    pub fn range(&self) -> Range<usize> {
        self.issue.span.range()
    }

    pub fn diagnostic(&self) -> JsonDiagnostic {
        JsonDiagnostic {
            code: self.issue.code().into(),
            message: self.issue.message().into(),
            help: self.issue.help().map(str::to_owned),
            range: self.range(),
            severity: match self.issue.severity() {
                Severity::Error => JsonDiagnosticSeverity::Error,
                Severity::Warning => JsonDiagnosticSeverity::Warning,
            },
        }
    }
}

impl fmt::Display for JsonParseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.issue.message())
    }
}

impl std::error::Error for JsonParseError {}

impl Diagnostic for JsonParseError {
    fn code<'a>(&'a self) -> Option<Box<dyn fmt::Display + 'a>> {
        Some(Box::new(self.issue.code()))
    }

    /// Recoverable while typing, but a document that failed to parse is an
    /// error wherever this is reported.
    fn severity(&self) -> Option<miette::Severity> {
        Some(miette::Severity::Error)
    }

    fn help<'a>(&'a self) -> Option<Box<dyn fmt::Display + 'a>> {
        self.issue
            .help()
            .map(|help| Box::new(help) as Box<dyn fmt::Display>)
    }

    fn source_code(&self) -> Option<&dyn SourceCode> {
        Some(&self.src)
    }

    fn labels(&self) -> Option<Box<dyn Iterator<Item = LabeledSpan> + '_>> {
        let span = self.issue.span;
        let label = match self.issue.kind {
            JsonIssueKind::Eof => "document ended here",
            _ => "here",
        };
        Some(Box::new(std::iter::once(LabeledSpan::new(
            Some(label.into()),
            span.start as usize,
            span.len() as usize,
        ))))
    }
}
