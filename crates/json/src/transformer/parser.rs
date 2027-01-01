use std::collections::BTreeMap;

use miette::{Diagnostic, NamedSource, SourceSpan};
use thiserror::Error;

/// Byte span of a statement, argument or error in the comment's host source.
pub type TextRange = salp_syntax::Span;

/// Parsed `@identifier<option=val>(args)` statement.
#[derive(Debug, Clone, PartialEq)]
pub struct TransformerStatement {
    pub identifier: String,
    pub arguments: Vec<TransformerArgument>,
    pub options: BTreeMap<String, TransformerArgument>,
    pub range: Option<TextRange>,
    pub argument_ranges: Vec<TextRange>,
    /// Authored option key and value spans.
    pub option_ranges: BTreeMap<String, (TextRange, TextRange)>,
}

/// Values appearing in transformer args/options.
#[derive(Debug, Clone, PartialEq)]
pub enum TransformerArgument {
    Null,
    Bool(bool),
    Number(f64),
    String(String),
}

impl TransformerArgument {
    pub fn to_json(&self) -> serde_json::Value {
        use serde_json::Value;
        match self {
            Self::Null => Value::Null,
            Self::Bool(value) => Value::Bool(*value),
            Self::Number(value)
                if value.fract() == 0.0
                    && *value >= i64::MIN as f64
                    && *value < -(i64::MIN as f64) =>
            {
                Value::from(*value as i64)
            }
            Self::Number(value) => {
                serde_json::Number::from_f64(*value).map_or(Value::Null, Value::Number)
            }
            Self::String(value) => Value::String(value.clone()),
        }
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            Self::String(s) => Some(s),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Error, PartialEq, Eq)]
pub enum ParseError {
    #[error("invalid transformer statement: missing identifier after '@'")]
    MissingIdentifier { range: TextRange },
    #[error("invalid transformer statement: empty argument")]
    EmptyArgument { range: TextRange },
    #[error("invalid transformer statement: expected ')' to close arguments")]
    UnclosedArguments { range: TextRange },
    #[error("invalid transformer statement: expected '>' to close options")]
    UnclosedOptions { range: TextRange },
    #[error("invalid option: expected a key=value pair")]
    InvalidOption { range: TextRange },
}

/// A transformer comment parse failure with source context for miette.
#[derive(Debug, Error, Diagnostic)]
#[error("{message}")]
#[diagnostic(help("{help}"))]
pub struct TransformerParseDiagnostic {
    message: String,
    #[label("{label}")]
    span: SourceSpan,
    #[source_code]
    src: NamedSource<String>,
    label: String,
    help: String,
}

impl ParseError {
    pub fn range(&self) -> TextRange {
        match self {
            Self::MissingIdentifier { range }
            | Self::EmptyArgument { range }
            | Self::UnclosedArguments { range }
            | Self::UnclosedOptions { range }
            | Self::InvalidOption { range } => *range,
        }
    }

    pub fn code(&self) -> &'static str {
        match self {
            Self::MissingIdentifier { .. } => "salp.transformer.syntax.missing_identifier",
            Self::EmptyArgument { .. } => "salp.transformer.syntax.empty_argument",
            Self::UnclosedArguments { .. } => "salp.transformer.syntax.unclosed_arguments",
            Self::UnclosedOptions { .. } => "salp.transformer.syntax.unclosed_options",
            Self::InvalidOption { .. } => "salp.transformer.syntax.invalid_option",
        }
    }

    pub fn help(&self) -> &'static str {
        match self {
            Self::MissingIdentifier { .. } => {
                "Add a transformer name after `@`, such as `@import`, `@extend`, or `@omit`."
            }
            Self::EmptyArgument { .. } => {
                "Provide a non-empty argument inside the parentheses, for example `@import(./base.json)`."
            }
            Self::UnclosedArguments { .. } => "Close the argument list with `)`.",
            Self::UnclosedOptions { .. } => "Close the option list with `>`.",
            Self::InvalidOption { .. } => {
                "Options use `key=value` pairs separated by commas inside `<...>`."
            }
        }
    }

    fn label(&self) -> &'static str {
        match self {
            Self::MissingIdentifier { .. } => "missing transformer name",
            Self::EmptyArgument { .. } => "empty argument",
            Self::UnclosedArguments { .. } => "unclosed argument list",
            Self::UnclosedOptions { .. } => "unclosed option list",
            Self::InvalidOption { .. } => "invalid option",
        }
    }

    pub fn into_diagnostic(self, path: &str, source: &str) -> TransformerParseDiagnostic {
        let range = self.range();
        let start = (range.start as usize).min(source.len());
        let end = (range.end as usize).max(start).min(source.len());
        let len = (end - start).max(1).min(source.len().saturating_sub(start));
        TransformerParseDiagnostic {
            message: self.to_string(),
            span: (start, len).into(),
            src: NamedSource::new(path, source.to_owned()),
            label: self.label().into(),
            help: self.help().into(),
        }
    }
}

fn offset_transformer_error(mut error: ParseError, base_offset: usize) -> ParseError {
    let offset_range = |range: &mut TextRange| {
        range.start += base_offset as u32;
        range.end += base_offset as u32;
    };
    match &mut error {
        ParseError::MissingIdentifier { range }
        | ParseError::EmptyArgument { range }
        | ParseError::UnclosedArguments { range }
        | ParseError::UnclosedOptions { range }
        | ParseError::InvalidOption { range } => offset_range(range),
    }
    error
}

/// Parse transformer statements from stripped comment text.
pub fn parse_transformer_statements(source: &str) -> Result<Vec<TransformerStatement>, ParseError> {
    let mut statements = Vec::new();
    parse_statements_into(source, &mut statements, false)?;
    Ok(statements)
}

fn parse_statements_into(
    source: &str,
    statements: &mut Vec<TransformerStatement>,
    line_start_only: bool,
) -> Result<(), ParseError> {
    // Work in byte offsets; Salp comment grammar is ASCII for structure, and
    // no byte of another character is one of ASCII.
    let bytes = source.as_bytes();
    let mut searching = true;
    let mut statement_start = 0usize;
    // The name goes from behind the `@` to here.
    let mut identifier_end = 0usize;
    let mut current_opt_index: Option<usize> = None;
    let mut current_arg_index: Option<usize> = None;
    let mut quote = None;
    let mut escaped = false;

    let next_non_ws = |from: usize| -> Option<u8> {
        let mut i = from;
        while i < bytes.len() {
            match bytes[i] {
                b' ' | b'\n' | b'\r' | b'\t' => i += 1,
                c => return Some(c),
            }
        }
        None
    };

    let mut i = 0;
    while i < bytes.len() {
        if searching {
            if bytes[i] == b'@' && starts_statement(source, i, line_start_only) {
                searching = false;
                statement_start = i;
                identifier_end = i + 1;
                current_opt_index = None;
                current_arg_index = None;
            }
            i += 1;
            continue;
        }

        let c = bytes[i];
        let quoted = quote.is_some()
            || matches!(c, b'\'' | b'"')
                && (current_opt_index.is_some() || current_arg_index.is_some());
        if quoted {
            if escaped {
                escaped = false;
            } else if c == b'\\' {
                escaped = true;
            } else if quote == Some(c) {
                quote = None;
            } else if quote.is_none() {
                quote = Some(c);
            }
        }
        if !quoted && c == b'<' && current_arg_index.is_none() {
            current_opt_index = Some(i);
        }
        if !quoted && c == b'(' && current_arg_index.is_none() {
            current_arg_index = Some(i);
        }

        let no_opts_args = current_opt_index.is_none() && current_arg_index.is_none();
        // A following `@` starts the next statement; it is not part of this name.
        if no_opts_args && c != b'@' {
            identifier_end = i + 1;
        }

        let end_here = (!quoted
            && (c == b')'
                || c == b'@'
                || (c == b'>' && next_non_ws(i + 1) != Some(b'('))
                || (no_opts_args && c == b'\n')))
            || i + 1 == bytes.len();

        if !end_here {
            i += 1;
            continue;
        }

        let identifier = source[statement_start + 1..identifier_end]
            .trim()
            .to_string();
        if identifier.is_empty() {
            let start = statement_start;
            let end = (start + 1).min(bytes.len());
            return Err(ParseError::MissingIdentifier {
                range: TextRange::from_usize(start, end),
            });
        }

        let end = if c == b'@' || c == b'\n' { i } else { i + 1 };
        // `@omit @import(…)`: the range ends at the name, not the space.
        let end_exclusive = statement_start + source[statement_start..end].trim_end().len();

        let (arguments, argument_ranges) = if let Some(arg_i) = current_arg_index {
            parse_arguments(source, arg_i, i)?
        } else {
            (Vec::new(), Vec::new())
        };

        let (options, option_ranges) = if let Some(opt_i) = current_opt_index {
            parse_options(source, opt_i, i)?
        } else {
            (BTreeMap::new(), BTreeMap::new())
        };

        statements.push(TransformerStatement {
            identifier,
            arguments,
            options,
            range: Some(TextRange::from_usize(statement_start, end_exclusive)),
            argument_ranges,
            option_ranges,
        });

        current_opt_index = None;
        current_arg_index = None;

        if c != b'@' {
            searching = true;
        } else {
            statement_start = i;
            identifier_end = i + 1;
        }
        i += 1;
    }

    if !searching {
        return Err(ParseError::MissingIdentifier {
            range: TextRange::from_usize(statement_start, statement_start + 1),
        });
    }
    Ok(())
}

fn parse_arguments(
    source: &str,
    arg_paren_index: usize,
    max_chars: usize,
) -> Result<(Vec<TransformerArgument>, Vec<TextRange>), ParseError> {
    let bytes = source.as_bytes();
    let mut args = Vec::new();
    let mut ranges = Vec::new();
    let mut current = String::new();
    let mut arg_start: Option<usize> = None;
    let mut quote: Option<u8> = None;
    let mut escaped = false;

    let mut i = arg_paren_index + 1;
    while i <= max_chars && i < bytes.len() {
        let char = bytes[i];
        if !char.is_ascii() {
            let character = source[i..].chars().next().expect("character");
            arg_start.get_or_insert(i);
            escaped = false;
            current.push(character);
            i += character.len_utf8();
            continue;
        }

        if let Some(q) = quote {
            current.push(char as char);
            if escaped {
                escaped = false;
            } else if char == b'\\' {
                escaped = true;
            } else if char == q {
                quote = None;
            }
            i += 1;
            continue;
        }

        if char == b'\'' || char == b'"' {
            if arg_start.is_none() {
                arg_start = Some(i);
            }
            quote = Some(char);
            current.push(char as char);
            i += 1;
            continue;
        }

        if char == b',' {
            let argument = current.trim();
            if argument.is_empty() {
                let start = i;
                let end = (start + 1).min(bytes.len());
                return Err(ParseError::EmptyArgument {
                    range: TextRange::from_usize(start, end),
                });
            }
            let start = arg_start.unwrap_or(i.saturating_sub(current.len()));
            args.push(cast_from_string(argument));
            ranges.push(TextRange::from_usize(start, i));
            current.clear();
            arg_start = None;
        } else if char == b')' {
            let argument = current.trim();
            if !argument.is_empty() {
                let start = arg_start.unwrap_or(i.saturating_sub(current.len()));
                args.push(cast_from_string(argument));
                ranges.push(TextRange::from_usize(start, i));
            }
            return Ok((args, ranges));
        } else if char != b' ' {
            if arg_start.is_none() {
                arg_start = Some(i);
            }
            current.push(char as char);
        }
        i += 1;
    }

    let start = arg_paren_index;
    let end = (max_chars + 1).min(bytes.len());
    Err(ParseError::UnclosedArguments {
        range: TextRange::from_usize(start, end),
    })
}

type ParsedOptions = (
    BTreeMap<String, TransformerArgument>,
    BTreeMap<String, (TextRange, TextRange)>,
);

fn parse_options(
    source: &str,
    opt_index: usize,
    max_chars: usize,
) -> Result<ParsedOptions, ParseError> {
    let bytes = source.as_bytes();
    let mut opts = (BTreeMap::new(), BTreeMap::new());
    let mut segment_start = opt_index + 1;
    let mut separator = segment_start;
    let mut key = String::new();
    let mut value: Option<String> = None;
    let mut quote = None;
    let mut escaped = false;

    let mut i = opt_index + 1;
    while i <= max_chars && i < bytes.len() {
        let char = bytes[i];
        let quoted = quote.is_some() || matches!(char, b'\'' | b'"');
        if quoted {
            if escaped {
                escaped = false;
            } else if char == b'\\' {
                escaped = true;
            } else if quote == Some(char) {
                quote = None;
            } else if quote.is_none() {
                quote = Some(char);
            }
        }
        if !quoted && char == b'=' {
            if value.is_some() {
                return Err(ParseError::InvalidOption {
                    range: TextRange::from_usize(i, i + 1),
                });
            }
            value = Some(String::new());
            separator = i;
        } else if !quoted && char == b',' {
            let range = TextRange::from_usize(i, (i + 1).min(bytes.len()));
            push_option(
                &mut key,
                &mut value,
                &mut opts,
                range,
                source,
                segment_start,
                separator,
            )?;
            segment_start = i + 1;
        } else if !quoted && char == b'>' {
            let range = TextRange::from_usize(i, (i + 1).min(bytes.len()));
            push_option(
                &mut key,
                &mut value,
                &mut opts,
                range,
                source,
                segment_start,
                separator,
            )?;
            return Ok(opts);
        } else if quoted || char != b' ' {
            let character = source[i..].chars().next().expect("character");
            match &mut value {
                None => key.push(character),
                Some(v) => v.push(character),
            }
            i += character.len_utf8();
            continue;
        }
        i += 1;
    }

    let start = opt_index;
    let end = (max_chars + 1).min(bytes.len());
    Err(ParseError::UnclosedOptions {
        range: TextRange::from_usize(start, end),
    })
}

fn push_option(
    key: &mut String,
    value: &mut Option<String>,
    opts: &mut ParsedOptions,
    range: TextRange,
    source: &str,
    start: usize,
    separator: usize,
) -> Result<(), ParseError> {
    if key.is_empty() && value.is_none() {
        return Ok(());
    }
    let raw = value.as_deref().unwrap_or_default().trim();
    if key.trim().is_empty() || raw.is_empty() {
        return Err(ParseError::InvalidOption { range });
    }
    let trimmed = |start, end| {
        let raw = &source[start..end];
        let first = end - raw.trim_start().len();
        let last = start + raw.trim_end().len();
        TextRange::from_usize(first.min(last), last)
    };
    opts.1.insert(
        key.clone(),
        (
            trimmed(start, separator),
            trimmed(separator + 1, range.start as usize),
        ),
    );
    opts.0.insert(std::mem::take(key), cast_from_string(raw));
    *value = None;
    Ok(())
}

fn cast_from_string(s: &str) -> TransformerArgument {
    match s {
        "null" => return TransformerArgument::Null,
        "true" => return TransformerArgument::Bool(true),
        "false" => return TransformerArgument::Bool(false),
        _ => {}
    }
    // Words such as `nan` and `Infinity` parse as floats but mean text.
    if let Ok(n) = s.parse::<f64>() {
        if n.is_finite() {
            return TransformerArgument::Number(n);
        }
    }
    if (s.starts_with('"') && s.ends_with('"') && s.len() >= 2)
        || (s.starts_with('\'') && s.ends_with('\'') && s.len() >= 2)
    {
        if s.starts_with('"') {
            let mut value = String::new();
            if crate::document::decode_escaped(&s[1..s.len() - 1], &mut value) {
                return TransformerArgument::String(value);
            }
        }
        return TransformerArgument::String(s[1..s.len() - 1].to_string());
    }
    TransformerArgument::String(s.to_string())
}

/// Extract and parse the first top-level `/* ... */` comment before `{` or `[`.
pub fn parse_top_level_comment(source: &str) -> Result<Vec<TransformerStatement>, ParseError> {
    let Some(comment) = TransformerComment::discover(source) else {
        return Ok(Vec::new());
    };
    parse_header(source, comment)
}

/// As [`parse_top_level_comment`], borrowing only the leading comments
/// when an editor revision still consists of separate pieces.
pub fn parse_revision_comment(
    source: &salp_revision::Revision,
) -> Result<Vec<TransformerStatement>, ParseError> {
    source
        .read_from(0, |prefix, eof| {
            Some(match TransformerComment::discover_prefix(prefix, eof)? {
                Some(comment) => parse_header(prefix, comment),
                None => Ok(Vec::new()),
            })
        })
        .expect("complete header at EOF")
}

fn parse_header(
    source: &str,
    comment: TransformerComment,
) -> Result<Vec<TransformerStatement>, ParseError> {
    let base_offset = comment.body.start;
    let mut statements = parse_transformer_statements(&source[comment.body])
        .map_err(|error| offset_transformer_error(error, base_offset))?;
    offset_statements(&mut statements, base_offset);
    Ok(statements)
}

fn offset_statements(statements: &mut [TransformerStatement], base: usize) {
    for statement in statements {
        if let Some(range) = &mut statement.range {
            range.start += base as u32;
            range.end += base as u32;
        }
        let offset = |range: &mut TextRange| {
            range.start += base as u32;
            range.end += base as u32;
        };
        for range in &mut statement.argument_ranges {
            offset(range);
        }
        for (key, value) in statement.option_ranges.values_mut() {
            offset(key);
            offset(value);
        }
    }
}

/// Whether a line of a block comment belongs to a `salp-ignore`, whose reason
/// runs on until an empty line or one that starts a statement. `None` is other
/// text: it belongs to one if the line above does.
fn ignore_line(line: &str) -> Option<bool> {
    if salp_syntax::is_ignore_line(line) {
        return Some(true);
    }
    let text = line.trim_start_matches([' ', '\t', '\r', '/', '*']);
    (text.is_empty() || text.starts_with('@')).then_some(false)
}

/// Whether the `@` at `offset` starts a statement. The rule ids and reason of
/// a `salp-ignore` are text, whatever they mention.
fn starts_statement(source: &str, offset: usize, line_start_only: bool) -> bool {
    let start = source[..offset].rfind('\n').map_or(0, |at| at + 1);
    let line = &source[start..];
    if line_start_only {
        line.trim_start_matches([' ', '\t']).starts_with('@')
    } else {
        let mut above = source[..offset].rsplit('\n');
        let opens = |line: &str| line.contains("/*");
        let first = above.next().unwrap_or("");
        if first.trim_matches([' ', '\t', '/', '*']).is_empty() {
            return true;
        }
        let mut ignored = ignore_line(first);
        let mut opened = opens(first);
        while ignored.is_none() && !opened {
            let Some(line) = above.next() else { break };
            ignored = ignore_line(line);
            opened = opens(line);
        }
        ignored != Some(true)
    }
}

/// Where a file's leading transformer comment can start: after whitespace and
/// ignore comments, which may stand above it.
fn transformer_comment_start(source: &str, eof: bool) -> Option<usize> {
    let skip_space = |from: usize| {
        from + source.as_bytes()[from..]
            .iter()
            .take_while(|byte| byte.is_ascii_whitespace())
            .count()
    };
    let first = skip_space(0);
    let mut start = first;
    loop {
        let rest = &source[start..];
        if !eof && (rest.is_empty() || rest == "/") {
            return None;
        }
        let block = rest.starts_with("/*");
        let end = if rest.starts_with("//") {
            rest.find('\n').or_else(|| eof.then_some(rest.len()))?
        } else if block {
            match rest.find("*/") {
                Some(end) => end + 2,
                None => return eof.then_some(start),
            }
        } else {
            // No other block comment: the first comment stays the one to edit.
            return Some(first);
        };
        let comment = rest[..end].trim_end_matches("*/");
        let mut ignored = false;
        let only_ignores = salp_syntax::mentions_ignore(comment)
            && comment.lines().all(|line| {
                ignored = ignore_line(line).unwrap_or(ignored);
                ignored || line.trim_matches([' ', '\t', '/', '*']).is_empty()
            });
        if !only_ignores {
            return Some(if block { start } else { first });
        }
        start = skip_space(start + end);
    }
}

/// The only executable block comment in a JSONC host. All ranges are UTF-8
/// byte offsets in the original source, including for incomplete comments.
#[derive(Debug, Clone)]
pub struct TransformerComment {
    pub range: std::ops::Range<usize>,
    pub body: std::ops::Range<usize>,
    line_start_only: bool,
}

impl TransformerComment {
    pub fn discover(source: &str) -> Option<Self> {
        Self::discover_prefix(source, true).flatten()
    }

    /// Like [`Self::discover`], without joining the text of an edited document.
    pub fn discover_revision(source: &salp_revision::Revision) -> Option<Self> {
        source.read_from(0, Self::discover_prefix).flatten()
    }

    // Outer None requests a longer prefix, inner None means no header.
    fn discover_prefix(source: &str, eof: bool) -> Option<Option<Self>> {
        let start = transformer_comment_start(source, eof)?;
        if !source[start..].starts_with("/*") {
            return Some(None);
        }
        let body_start = start + 2;
        let close = source[body_start..].find("*/").map(|i| body_start + i);
        if close.is_none() && !eof {
            return None;
        }
        Some(Some(Self {
            range: start..close.map_or(source.len(), |end| end + 2),
            body: body_start..close.unwrap_or(source.len()),
            line_start_only: false,
        }))
    }

    pub fn masked_header(len: usize) -> Self {
        Self {
            range: 0..len,
            body: 0..len,
            line_start_only: false,
        }
    }

    /// Mask delimiters and intervening source while preserving authored offsets.
    pub fn from_lines(source: &str, lines: &[crate::Span]) -> Option<(String, Self)> {
        let end = lines.last()?.end as usize;
        let mut bytes = source
            .get(..end)?
            .bytes()
            .map(|byte| match byte {
                b'\r' | b'\n' => byte,
                _ => b' ',
            })
            .collect::<Vec<_>>();
        for line in lines {
            let range = line.range();
            let body = source.get(range.clone())?;
            bytes[range].copy_from_slice(body.as_bytes());
        }
        let text = String::from_utf8(bytes).ok()?;
        Some((
            text,
            Self {
                range: 0..end,
                body: 0..end,
                line_start_only: true,
            },
        ))
    }

    pub(super) fn allows_start(&self, source: &str, offset: usize) -> bool {
        starts_statement(source, offset, self.line_start_only)
    }

    pub fn parse(&self, source: &str) -> Result<Vec<TransformerStatement>, ParseError> {
        let mut statements = Vec::new();
        parse_statements_into(
            &source[self.body.clone()],
            &mut statements,
            self.line_start_only,
        )
        .map_err(|error| offset_transformer_error(error, self.body.start))?;
        offset_statements(&mut statements, self.body.start);
        Ok(statements)
    }

    /// Editing recovery retains completed statements before a syntax error and
    /// resumes at a directive on a later line. Execution uses the strict parser.
    pub fn parse_recovering(&self, source: &str) -> TransformerSyntax {
        let mut syntax = TransformerSyntax::default();
        let mut base = self.body.start;
        while base < self.body.end {
            let mut statements = Vec::new();
            let result = parse_statements_into(
                &source[base..self.body.end],
                &mut statements,
                self.line_start_only,
            );
            let completed = statements
                .last()
                .and_then(|s| s.range)
                .map_or(0, |r| r.end as usize);
            offset_statements(&mut statements, base);
            syntax.statements.extend(statements);
            let Err(error) = result else { break };
            syntax.errors.push(offset_transformer_error(error, base));
            // Explicit line starts avoid mistaking @ inside a broken argument
            // on the same line for a fresh directive.
            let tail = &source[base + completed..self.body.end];
            let failed_start = tail
                .match_indices('@')
                .map(|(at, _)| at)
                .find(|at| self.allows_start(source, base + completed + at))
                .unwrap_or(0);
            let next = tail[failed_start..].match_indices('\n').find_map(|(i, _)| {
                let i = failed_start + i;
                let line = &tail[i + 1..];
                let trimmed = line.trim_start_matches([' ', '\t', '\r', '*']);
                trimmed
                    .starts_with('@')
                    .then_some(i + 1 + line.len() - trimmed.len())
            });
            let Some(next) = next else { break };
            base += completed + next;
        }
        syntax
    }
}

#[derive(Debug, Clone, Default)]
pub struct TransformerSyntax {
    pub statements: Vec<TransformerStatement>,
    pub errors: Vec<ParseError>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn final_at_sign_needs_a_name_in_both_parsers() {
        for source in ["/*@*/{}", "/*@omit @*/{}"] {
            let error = parse_top_level_comment(source).unwrap_err();
            assert!(matches!(error, ParseError::MissingIdentifier { .. }));
            assert_eq!(&source[error.range().range()], "@");
            let syntax = TransformerComment::discover(source)
                .unwrap()
                .parse_recovering(source);
            assert_eq!(syntax.errors.len(), 1);
            assert_eq!(syntax.errors[0].range(), error.range());
        }
    }

    #[test]
    fn whitespace_cannot_supply_an_argument() {
        for space in [" ", "\t", "\r\n"] {
            let source = format!("@import({space},./base.json)");
            assert!(
                matches!(
                    parse_transformer_statements(&source),
                    Err(ParseError::EmptyArgument { .. })
                ),
                "{source:?}"
            );
        }
    }

    #[test]
    fn options_require_an_authored_value() {
        for empty in ["", " ", "\t"] {
            let source = format!("/* @import<omit={empty}>(./base.json) */{{}}");
            assert!(
                matches!(
                    parse_top_level_comment(&source),
                    Err(ParseError::InvalidOption { .. })
                ),
                "{source:?}"
            );
        }
        let statements = parse_transformer_statements("@custom<text=''>").unwrap();
        assert_eq!(
            statements[0].options["text"],
            TransformerArgument::String(String::new())
        );
    }

    #[test]
    fn an_unquoted_second_equals_cannot_replace_the_option_value() {
        let source = "/* @import<omit=false=true>(./base.json) */{}";
        let error = parse_top_level_comment(source).unwrap_err();
        assert!(matches!(error, ParseError::InvalidOption { .. }));
        assert_eq!(error.range().range().start, source.rfind('=').unwrap());
        let statements = parse_transformer_statements("@custom<text='a=b'>").unwrap();
        assert_eq!(
            statements[0].options["text"],
            TransformerArgument::String("a=b".into())
        );
    }

    #[test]
    fn non_finite_words_stay_text() {
        for word in ["nan", "NaN", "inf", "Infinity", "1e999"] {
            assert_eq!(
                cast_from_string(word),
                TransformerArgument::String(word.into()),
                "{word}"
            );
        }
        assert_eq!(cast_from_string("1.5"), TransformerArgument::Number(1.5));
    }

    #[test]
    fn parses_import_with_options() {
        let stmts =
            parse_transformer_statements("@import<omit=true, array=concat>(./base.json)").unwrap();
        assert_eq!(stmts.len(), 1);
        assert_eq!(stmts[0].identifier, "import");
        assert_eq!(
            stmts[0].arguments,
            vec![TransformerArgument::String("./base.json".into())]
        );
        assert_eq!(
            stmts[0].options.get("omit"),
            Some(&TransformerArgument::Bool(true))
        );
        assert_eq!(
            stmts[0].options.get("array"),
            Some(&TransformerArgument::String("concat".into()))
        );
    }

    #[test]
    fn parses_bare_omit() {
        let stmts = parse_transformer_statements("@omit").unwrap();
        assert_eq!(stmts[0].identifier, "omit");
        assert!(stmts[0].arguments.is_empty());
    }

    #[test]
    fn separates_bare_statements_on_one_line() {
        let source = "@extend @omit @import(./a.json)";
        let stmts = parse_transformer_statements(source).unwrap();
        let names: Vec<_> = stmts.iter().map(|stmt| stmt.identifier.as_str()).collect();
        assert_eq!(names, ["extend", "omit", "import"]);
        let range = stmts[0].range.unwrap();
        assert_eq!(&source[range.range()], "@extend");
    }

    #[test]
    fn parses_editor_quoted_values_without_changing_their_contents() {
        let source =
            r#"@import<mode="a,b > c=1">("./über (copy) @2.json", "C:\\pack\\base.json") @omit"#;
        let statements = parse_transformer_statements(source).unwrap();
        assert_eq!(statements.len(), 2);
        assert_eq!(
            statements[0].arguments[0].as_str(),
            Some("./über (copy) @2.json")
        );
        assert_eq!(
            statements[0].arguments[1].as_str(),
            Some(r"C:\pack\base.json")
        );
        assert_eq!(statements[0].options["mode"].as_str(), Some("a,b > c=1"));
        let range = statements[0].range.unwrap();
        assert_eq!(
            &source[range.range()],
            source.split(" @omit").next().unwrap()
        );
    }

    #[test]
    fn parses_top_level_block_comment() {
        let src = "/**\n * @extend(./parent.json)\n */\n{ \"a\": 1 }\n";
        let stmts = parse_top_level_comment(src).unwrap();
        assert_eq!(stmts.len(), 1);
        assert_eq!(stmts[0].identifier, "extend");
    }

    #[test]
    fn ignore_comments_are_not_statements() {
        let names = |source: &str| {
            parse_top_level_comment(source)
                .unwrap()
                .into_iter()
                .map(|statement| statement.identifier)
                .collect::<Vec<_>>()
        };
        assert_eq!(
            names("/**\n * salp-ignore-file a/b: hits @s and @(\n * @omit\n */\n{}"),
            ["omit"]
        );
        assert!(names("/* salp-ignore a/b: @s */\n{}").is_empty());
        // An ignore above the transformer comment does not hide it.
        assert_eq!(names("// salp-ignore-file a/b\n/* @omit */\n{}"), ["omit"]);
        assert_eq!(
            names("/* salp-ignore-file a/b: @s */\n/* @omit */\n{}"),
            ["omit"]
        );
        let source = "/* salp-ignore a/b: @s */\n{}";
        let comment = TransformerComment::discover(source).unwrap();
        assert_eq!(comment.range, 0..source.find('\n').unwrap());
        assert!(comment.tokens(source).is_empty());
        // Nor does a line comment below it, which holds no statements.
        let source = "/* salp-ignore a/b */\n// note\n{}";
        let comment = TransformerComment::discover(source).unwrap();
        assert_eq!(comment.range, 0..source.find('\n').unwrap());
    }

    #[test]
    fn an_ignores_reason_can_wrap() {
        let names = |source: &str| {
            let comment = TransformerComment::discover(source).unwrap();
            let names = |statements: Vec<TransformerStatement>| {
                statements
                    .into_iter()
                    .map(|statement| statement.identifier)
                    .collect::<Vec<_>>()
            };
            let parsed = names(comment.parse(source).unwrap());
            let recovered = comment.parse_recovering(source);
            assert!(recovered.errors.is_empty(), "{source}");
            assert_eq!(names(recovered.statements), parsed, "{source}");
            parsed
        };
        for (source, expected) in [
            (
                "/* salp-ignore-file a/b: hits\n  another @s */\n/* @omit */\n{}",
                1,
            ),
            ("/* salp-ignore a/b: hits\n * another @s\n */\n{}", 0),
            (
                "/**\n * salp-ignore a/b: hits\r\n * another @s\r\n * @omit\r\n */\n{}",
                1,
            ),
            // An empty line ends the reason.
            (
                "/**\n * salp-ignore a/b: why\n *\n * Not built: @omit\n */\n{}",
                1,
            ),
            // An ignore in another comment has no say here.
            ("// salp-ignore a/b: why\n/* Not built: @omit */\n{}", 1),
        ] {
            assert_eq!(names(source), vec!["omit"; expected], "{source}");
        }
    }

    #[test]
    fn recovery_reports_an_error_below_an_ignore_once() {
        let source = "/*\nsalp-ignore a/b: @s\n@(\n@omit\n*/\n{}";
        let comment = TransformerComment::discover(source).unwrap();
        let syntax = comment.parse_recovering(source);
        assert_eq!(syntax.errors.len(), 1, "{:?}", syntax.errors);
        assert_eq!(syntax.statements.len(), 1);
    }

    #[test]
    fn statements_keep_their_options_and_arguments() {
        let source = "/**\n * @import('./moth.json', \"./wings.json\")\n * @loop<count=4, as=moth>(night)\n * @scale<by=2>\n * @omit\n */\n{}";
        let statements = parse_top_level_comment(source).unwrap();
        let shapes: Vec<_> = statements
            .iter()
            .map(|statement| {
                (
                    statement.identifier.as_str(),
                    statement.options.len(),
                    statement.arguments.len(),
                )
            })
            .collect();
        assert_eq!(
            shapes,
            [
                ("import", 0, 2),
                ("loop", 2, 1),
                ("scale", 1, 0),
                ("omit", 0, 0)
            ]
        );
        assert_eq!(
            statements[1].options.get("as"),
            Some(&TransformerArgument::String("moth".into()))
        );
    }

    #[test]
    fn only_a_comment_above_the_content_has_statements() {
        for source in [
            "",
            "{}",
            "[1]",
            "/**/\n{}",
            "/** A moth. */\n{}",
            "// A moth.\n{}",
            // Options and arguments belong to a name.
            "/** <count=4>(night) */\n{}",
            "{\n\t/** @omit */\n\t\"moth\": 1\n}",
        ] {
            assert!(
                parse_top_level_comment(source).unwrap().is_empty(),
                "{source}"
            );
        }
    }

    #[test]
    fn exposes_actionable_transformer_diagnostic_metadata() {
        let source = "/**\n * @<omit=true>(./base.json)\n */\n{}\n";
        let error = parse_top_level_comment(source).unwrap_err();
        assert_eq!(error.code(), "salp.transformer.syntax.missing_identifier");
        assert!(error.help().contains("@import"));
        let range = error.range();
        assert!(range.start < range.end);
        let diagnostic = error.into_diagnostic("entities/zombie.jsonc", source);
        let rendered = miette::Report::new(diagnostic).to_string();
        assert!(rendered.contains("missing identifier after '@'"));
    }

    #[test]
    fn names_and_escapes_may_have_any_character() {
        let statements = parse_transformer_statements("@importé(a)\n@日本\u{3000}").unwrap();
        assert_eq!(statements[0].identifier, "importé");
        assert_eq!(statements[1].identifier, "日本");
        let source = "@import(\"\\é\", b)";
        let statement = &parse_transformer_statements(source).unwrap()[0];
        assert_eq!(statement.arguments.len(), 2);
        let range = parse_transformer_statements("@omit\u{3000}").unwrap()[0].range;
        assert_eq!(range, Some(TextRange::new(0, 5)));
    }
}
