//! Diagnostic utilities shared by CLI and editor integrations.

use crate::{ParseDiagnostic, Span};
use salp_text::char_boundary_at_or_before;

pub use salp_molang_syntax::{parse_help, CODE_PARSE, CODE_TOKENIZE};
pub(crate) const CODE_UNKNOWN_MATH: &str = "salp::molang::unknown_math";
pub(crate) const CODE_MATH_UNAVAILABLE: &str = "salp::molang::math_unavailable";
pub(crate) const CODE_UNKNOWN_QUERY: &str = "salp::molang::unknown_query";
pub(crate) const CODE_QUERY_CONTEXT: &str = "salp::molang::query_context";
pub(crate) const CODE_QUERY_UNAVAILABLE: &str = "salp::molang::query_unavailable";
pub(crate) const CODE_MISSING_ARGUMENT: &str = "salp::molang::missing_argument";
pub(crate) const CODE_UNEXPECTED_ARGUMENT: &str = "salp::molang::unexpected_argument";
pub(crate) const CODE_ARGUMENT_TYPE: &str = "salp::molang::argument_type";
pub(crate) const CODE_CONSTANT_CALL: &str = "salp::molang::constant_call";
pub(crate) const CODE_LEADING_SEMICOLON: &str = "salp::molang::leading_semicolon";
pub(crate) const CODE_MISSING_SEMICOLON: &str = "salp::molang::missing_semicolon";
pub(crate) const CODE_INVALID_COALESCE: &str = "salp::molang::invalid_coalesce";
pub(crate) const CODE_INVALID_REDIRECT: &str = "salp::molang::invalid_redirect";
pub(crate) const CODE_INVALID_ASSIGNMENT: &str = "salp::molang::invalid_assignment";
pub(crate) const CODE_RESOURCE_ARRAY_ARITHMETIC: &str = "salp::molang::resource_array_arithmetic";
pub(crate) const CODE_STRING_ARITHMETIC: &str = "salp::molang::string_arithmetic";
pub(crate) const CODE_INVALID_LOOP_CONTROL: &str = "salp::molang::invalid_loop_control";
pub(crate) const CODE_UNREACHABLE_STATEMENT: &str = "salp::molang::unreachable_statement";
pub(crate) const CODE_SIGN_POST_OP: &str = "salp::molang::sign_post_op";

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Severity {
    Error,
    Warning,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiagnosticInfo {
    pub severity: Severity,
    pub message: String,
    pub span: Span,
    pub help: Option<String>,
    pub line: usize,
    pub column: usize,
}

pub fn line_column(source: &str, offset: usize) -> (usize, usize) {
    let offset = char_boundary_at_or_before(source, offset);
    let prefix = &source[..offset];
    let line = prefix.bytes().filter(|byte| *byte == b'\n').count() + 1;
    let column = prefix
        .rfind('\n')
        .map(|index| prefix[index + 1..].chars().count() + 1)
        .unwrap_or_else(|| prefix.chars().count() + 1);
    (line, column)
}

pub fn from_parse(source: &str, diagnostic: &ParseDiagnostic) -> DiagnosticInfo {
    from_parse_at(
        source,
        diagnostic,
        line_column(source, diagnostic.span.start as usize),
    )
}

pub fn from_parse_batch(source: &str, issues: &[ParseDiagnostic]) -> Vec<DiagnosticInfo> {
    let mut previous = 0;
    let mut position = (1, 1);
    issues
        .iter()
        .map(|issue| {
            let start = char_boundary_at_or_before(source, issue.span.start as usize);
            if previous == 0 || start < previous {
                position = line_column(source, start);
            } else {
                for character in source[previous..start].chars() {
                    if character == '\n' {
                        position = (position.0 + 1, 1);
                    } else {
                        position.1 += 1;
                    }
                }
            }
            previous = start;
            from_parse_at(source, issue, position)
        })
        .collect()
}

fn from_parse_at(
    source: &str,
    diagnostic: &ParseDiagnostic,
    (line, column): (usize, usize),
) -> DiagnosticInfo {
    DiagnosticInfo {
        severity: Severity::Error,
        message: crate::parser::diagnostic_message(source, diagnostic),
        span: diagnostic.span.range(),
        help: diagnostic.help().map(str::to_owned),
        line,
        column,
    }
}

pub(crate) fn display_message(message: String, help: Option<&str>) -> String {
    match help {
        Some(help) => format!("{message}; help: {help}"),
        None => message,
    }
}

pub fn sort(diagnostics: &mut [DiagnosticInfo]) {
    diagnostics.sort_by_key(|diagnostic| (diagnostic.line, diagnostic.column));
}

pub fn create_diagnostic(
    message: impl Into<String>,
    span: Span,
    source: &str,
    severity: Severity,
    help: Option<String>,
) -> DiagnosticInfo {
    let (line, column) = line_column(source, span.start);
    DiagnosticInfo {
        severity,
        message: message.into(),
        span,
        help,
        line,
        column,
    }
}

pub fn format_diagnostic(source: &str, diagnostic: &DiagnosticInfo) -> String {
    let header = match diagnostic.severity {
        Severity::Error => "[ERROR]",
        Severity::Warning => "[WARNING]",
    };
    let mut out = format!(
        "{header} {} (line {}, column {})\n",
        diagnostic.message, diagnostic.line, diagnostic.column
    );
    if let Some(help) = &diagnostic.help {
        out.push_str(&format!("help: {help}\n"));
    }
    if let Some(line_text) = source.lines().nth(diagnostic.line.saturating_sub(1)) {
        out.push_str(&format!("{} | {line_text}\n", diagnostic.line));
        let pointer = " ".repeat(diagnostic.column.saturating_sub(1)) + "^";
        out.push_str(&pointer);
        out.push('\n');
    }
    out
}

pub fn format_diagnostics(source: &str, diagnostics: &[DiagnosticInfo]) -> String {
    let mut sorted: Vec<_> = diagnostics.iter().collect();
    sorted.sort_by_key(|diagnostic| (diagnostic.line, diagnostic.column));
    sorted
        .into_iter()
        .map(|diagnostic| format_diagnostic(source, diagnostic))
        .collect()
}

pub fn has_errors(diagnostics: &[DiagnosticInfo]) -> bool {
    diagnostics
        .iter()
        .any(|diagnostic| diagnostic.severity == Severity::Error)
}
pub fn has_warnings(diagnostics: &[DiagnosticInfo]) -> bool {
    diagnostics
        .iter()
        .any(|diagnostic| diagnostic.severity == Severity::Warning)
}
