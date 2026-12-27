use crate::transformer::{
    parse_transformer_statements, ParseError, TextRange, TransformerStatement,
};

/// Parse consecutive line comments with a given prefix (e.g. `#` or `##`).
/// Statements may continue across comment lines; every range is a byte
/// offset in `source`.
pub fn parse_line_top_level_comment(
    source: &str,
    comment_chars: &str,
) -> Result<Vec<TransformerStatement>, ParseError> {
    let Some(comment) = LineComment::extract(source, comment_chars) else {
        return Ok(Vec::new());
    };
    let mut statements =
        parse_transformer_statements(&comment.text).map_err(|error| comment.map_error(error))?;
    for statement in &mut statements {
        if let Some(range) = &mut statement.range {
            *range = comment.map_range(*range);
        }
        for range in &mut statement.argument_ranges {
            *range = comment.map_range(*range);
        }
        for (key, value) in statement.option_ranges.values_mut() {
            *key = comment.map_range(*key);
            *value = comment.map_range(*value);
        }
    }
    Ok(statements)
}

/// The bodies of a file's leading line comments joined into one text, with
/// where each line's body starts in that text and in the source.
struct LineComment {
    text: String,
    lines: Vec<(usize, usize)>,
}

impl LineComment {
    fn extract(source: &str, comment_chars: &str) -> Option<Self> {
        let marker = comment_chars.as_bytes();
        let bytes = source.as_bytes();
        let mut comment = Self {
            text: String::new(),
            lines: Vec::new(),
        };
        let mut i = 0;
        while bytes[i..].starts_with(marker) {
            let body_start = i + marker.len();
            let end = source[body_start..]
                .find('\n')
                .map_or(bytes.len(), |at| body_start + at);
            let body = source[body_start..end].trim_start();
            comment.lines.push((comment.text.len(), end - body.len()));
            comment.text.push_str(body);
            if end == bytes.len() {
                break;
            }
            comment.text.push('\n');
            i = end + 1;
        }
        (!comment.text.trim().is_empty()).then_some(comment)
    }

    /// The source offset of `offset` in the joined text.
    fn map(&self, offset: usize) -> usize {
        let line = self.lines.partition_point(|(text, _)| *text <= offset) - 1;
        let (text, source) = self.lines[line];
        source + (offset - text)
    }

    fn map_range(&self, range: TextRange) -> TextRange {
        let start = self.map(range.start as usize);
        let end = if range.end > range.start {
            self.map(range.end as usize - 1) + 1
        } else {
            start
        };
        TextRange::from_usize(start, end)
    }

    fn map_error(&self, mut error: ParseError) -> ParseError {
        let range = match &mut error {
            ParseError::MissingIdentifier { range }
            | ParseError::EmptyArgument { range }
            | ParseError::UnclosedArguments { range }
            | ParseError::UnclosedOptions { range }
            | ParseError::InvalidOption { range } => range,
        };
        *range = self.map_range(*range);
        error
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unclosed_argument_stops_at_the_last_authored_byte() {
        for source in ["# @import(", "# note\n# @import(日本"] {
            let error = parse_line_top_level_comment(source, "#").unwrap_err();
            assert!(matches!(error, ParseError::UnclosedArguments { .. }));
            assert_eq!(
                error.range().range(),
                source.find('(').unwrap()..source.len()
            );
        }
    }

    #[test]
    fn parses_hash_yaml_comments() {
        let src = "# @import(./a.yaml)\n# @omit\nfoo: 1\n";
        let stmts = parse_line_top_level_comment(src, "#").unwrap();
        assert_eq!(stmts.len(), 2);
        assert_eq!(stmts[0].identifier, "import");
        assert_eq!(stmts[1].identifier, "omit");
    }

    #[test]
    fn parses_lang_double_hash() {
        let src = "## @import(./en.lang)\nhello=world\n";
        let stmts = parse_line_top_level_comment(src, "##").unwrap();
        assert_eq!(stmts.len(), 1);
        assert_eq!(stmts[0].identifier, "import");
    }

    #[test]
    fn skips_ignore_lines() {
        let src = "## salp-ignore-file a/b: names @s\n## @import(./en.lang)\nhello=world\n";
        let stmts = parse_line_top_level_comment(src, "##").unwrap();
        assert_eq!(stmts.len(), 1);
        assert_eq!(stmts[0].identifier, "import");
    }

    #[test]
    fn ranges_point_into_the_source() {
        let src = "# note\n#   @import(./a.yaml)\n# @omit(\n#  x)\nfoo: 1\n";
        let stmts = parse_line_top_level_comment(src, "#").unwrap();
        let import = stmts[0].range.unwrap();
        assert_eq!(&src[import.range()], "@import(./a.yaml)");
        let argument = stmts[0].argument_ranges[0];
        assert_eq!(&src[argument.range()], "./a.yaml");
        assert_eq!(stmts[1].identifier, "omit");
        let error = parse_line_top_level_comment("# ok\n#  @(x)\n", "#").unwrap_err();
        assert_eq!(&"# ok\n#  @(x)\n"[error.range().range()], "@");
    }
}
