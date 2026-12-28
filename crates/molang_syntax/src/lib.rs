//! Molang tokens shared by builds and the full parser.
pub mod lexer;

pub const CODE_PARSE: &str = "salp::molang::parse";
pub const CODE_TOKENIZE: &str = "salp::molang::tokenize";
pub fn parse_help(message: &str) -> Option<&'static str> {
    if message == "unterminated string literal" {
        Some("close the string with a matching `'`")
    } else if message == "expected `)`" {
        Some("add the closing parenthesis")
    } else if message == "expected `]`" {
        Some("add the closing bracket")
    } else if message == "expected `}`" {
        Some("add the closing brace")
    } else if message == "expected `;` between statements" {
        Some("separate adjacent statements with `;`")
    } else if message == "property access requires a path" {
        Some("access a named path such as `query.life_time` or `variable.value`")
    } else {
        None
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum MolangIssueKind {
    InvalidCharacter,
    UnterminatedString,
    ExpectedExpression,
    ExpectedProperty,
    ExpectedDigits,
    ExpectedParen,
    ExpectedCloseParen,
    ExpectedCloseBracket,
    ExpectedCloseBrace,
    ExpectedComma,
    ExpectedSeparator,
    PropertyPath,
    PreviewTokens,
    PreviewDepth,
    TooLarge,
}
impl salp_syntax::IssueKind for MolangIssueKind {
    fn code(self) -> &'static str {
        if self == Self::InvalidCharacter {
            CODE_TOKENIZE
        } else {
            CODE_PARSE
        }
    }
    fn message(self) -> &'static str {
        match self {
            Self::InvalidCharacter => "cannot tokenize character",
            Self::UnterminatedString => "unterminated string literal",
            Self::ExpectedExpression => "expected an expression",
            Self::ExpectedProperty => "expected property name",
            Self::ExpectedDigits => "expected digits after leading decimal point",
            Self::ExpectedParen => "expected `(`",
            Self::ExpectedCloseParen => "expected `)`",
            Self::ExpectedCloseBracket => "expected `]`",
            Self::ExpectedCloseBrace => "expected `}`",
            Self::ExpectedComma => "expected `,`",
            Self::ExpectedSeparator => "expected `;` between statements",
            Self::PropertyPath => "property access requires a path",
            Self::PreviewTokens => "preview exceeds 16384 tokens",
            Self::PreviewDepth => "preview nesting exceeds 64 levels",
            Self::TooLarge => "Molang source is larger than 4 GiB",
        }
    }
    fn help(self) -> Option<&'static str> {
        parse_help(self.message())
    }
}
pub type ParseDiagnostic = salp_syntax::Issue<MolangIssueKind>;

/// Format source-dependent context only at a presentation boundary.
pub fn diagnostic_message(source: &str, issue: &ParseDiagnostic) -> String {
    if issue.kind == MolangIssueKind::InvalidCharacter {
        format!("cannot tokenize character `{}`", issue.span.text(source))
    } else {
        issue.message().to_owned()
    }
}

/// Strip only optional whitespace. Keep the spelling of identifiers,
/// numbers and quoted strings. Never rename a variable shared by hosts.
pub fn compact(source: &str, out: &mut String) -> bool {
    use lexer::TokenKind::*;
    if source.len() > u32::MAX as usize || !source.bytes().any(|b| b.is_ascii_whitespace()) {
        return false;
    }
    out.clear();
    let mut issues = Vec::new();
    let mut previous = Eof;
    let mut end = 0;
    let mut copied = 0;
    while end < source.len() {
        let token = lexer::next_runtime(source, end, &mut issues);
        if !issues.is_empty() {
            return false;
        }
        if token.kind == Eof {
            break;
        }
        let range = token.span.range();
        // Removing the gap must not turn a pair of signs into a postfix
        // operator, or combine a keyword with the following identifier.
        if range.start != end {
            // Copy complete runs of tokens, skipping only separator bytes.
            out.push_str(&source[copied..end]);
            copied = range.start;
            if matches!(previous, Ident | Number) && matches!(token.kind, Ident | Number)
                || (matches!(previous, Ident | Number | RParen | RBracket)
                    && matches!(token.kind, Minus | Plus)
                    && source.as_bytes().get(range.end) == source.as_bytes().get(range.start))
                || matches!(
                    (previous, token.kind),
                    (Plus, Plus | PlusPlus)
                        | (Minus, Minus | MinusMinus | Gt)
                        | (Question, Question)
                        | (Bang | Eq | Lt | Gt, Eq)
                        | (Number, Dot)
                        | (Dot, Number)
                )
            {
                out.push(' ');
            }
        }
        previous = token.kind;
        end = range.end;
    }
    if end == 0 || (copied == 0 && end == source.len()) {
        return false;
    }
    out.push_str(&source[copied..end]);
    out != source
}

#[cfg(test)]
mod tests {
    #[test]
    fn keeps_shared_names_signs_and_quoted_whitespace() {
        let mut out = String::new();
        assert!(super::compact(
            " v.shared = q.property('a  b') - -1; return v.shared; ",
            &mut out
        ));
        assert_eq!(out, "v.shared=q.property('a  b')- -1;return v.shared;");
        assert!(!super::compact("v.foo = 'unfinished", &mut out));
        assert!(!super::compact("q.property('a  b')", &mut out));
        assert!(super::compact("q.a+v.b  ", &mut out));
        assert_eq!(out, "q.a+v.b");
        for expr in ["v.x -- -1", "v.x ++ +1"] {
            assert!(super::compact(&format!("  {expr}"), &mut out));
            assert_eq!(out, expr);
        }
    }
}
