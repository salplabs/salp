use crate::Span;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum CommentKind {
    /// `// …` or `# …`, excluding the line break.
    Line,
    /// `/* … */`, possibly unterminated at end of input.
    Block,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Comment {
    pub span: Span,
    pub kind: CommentKind,
}

/// Comments kept beside the syntax tree rather than inside it, in source
/// order. Syntax consumers never see them; editor features query by offset.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Trivia {
    comments: Vec<Comment>,
}

impl Trivia {
    #[inline]
    pub fn from_comments(comments: Vec<Comment>) -> Self {
        debug_assert!(comments
            .windows(2)
            .all(|pair| pair[0].span.end <= pair[1].span.start));
        Self { comments }
    }

    /// The `//` and `/* */` comments of a language whose strings are delimited
    /// by `quote`, without parsing it.
    pub fn slash_comments(source: &str, quote: u8) -> Self {
        let bytes = source.as_bytes();
        let mut comments = Vec::new();
        let mut index = 0;
        // Most sources have no slash, and so nothing to tell from a string.
        if memchr::memchr(b'/', bytes).is_none() {
            return Self::default();
        }
        while let Some(found) = memchr::memchr2(quote, b'/', &bytes[index..]) {
            let start = index + found;
            index = start + 1;
            if bytes[start] == quote {
                match string_end(&bytes[index..], quote) {
                    Some(length) => index += length,
                    // An unterminated string runs to the end.
                    None => break,
                }
                continue;
            }
            let (kind, end) = match bytes.get(index) {
                Some(b'/') => (CommentKind::Line, memchr::memchr(b'\n', &bytes[index..])),
                Some(b'*') => (
                    CommentKind::Block,
                    memchr::memmem::find(&bytes[index + 1..], b"*/").map(|at| at + 3),
                ),
                _ => continue,
            };
            index = end.map_or(bytes.len(), |end| index + end);
            comments.push(Comment {
                span: Span::from_usize(start, index),
                kind,
            });
        }
        Self::from_comments(comments)
    }

    #[inline]
    pub fn comments(&self) -> &[Comment] {
        &self.comments
    }

    /// The comment containing `offset`. A line comment also contains the caret
    /// at its end, where typing extends it; a closed block comment does not.
    pub fn comment_at(&self, source: &str, offset: u32) -> Option<&Comment> {
        let index = self
            .comments
            .partition_point(|comment| comment.span.end < offset);
        let comment = self.comments.get(index)?;
        let inside = comment.span.start < offset
            && (offset < comment.span.end
                || match comment.kind {
                    CommentKind::Line => true,
                    CommentKind::Block => !comment.span.text(source).ends_with("*/"),
                });
        inside.then_some(comment)
    }

    /// Comments wholly inside `span`.
    pub fn comments_in(&self, span: Span) -> &[Comment] {
        let start = self
            .comments
            .partition_point(|comment| comment.span.start < span.start);
        let end = self
            .comments
            .partition_point(|comment| comment.span.end <= span.end);
        &self.comments[start..end.max(start)]
    }

    pub fn shrink_to_fit(&mut self) {
        self.comments.shrink_to_fit();
    }
}

/// The length of a string's text after its opening quote, closing one included.
fn string_end(bytes: &[u8], quote: u8) -> Option<usize> {
    let mut index = 0;
    loop {
        index += memchr::memchr2(quote, b'\\', bytes.get(index..)?)?;
        if bytes[index] == quote {
            return Some(index + 1);
        }
        index += 2;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slash_comments_skip_strings() {
        let texts = |source| {
            Trivia::slash_comments(source, b'"')
                .comments()
                .iter()
                .map(|comment| comment.span.text(source))
                .collect::<Vec<_>>()
        };
        assert_eq!(texts(r#""a//b\"/*c" // d"#), ["// d"]);
        assert_eq!(texts(r#""a\\" // b"#), ["// b"]);
        assert_eq!(
            texts("\"\" /**/ 1 / 2 /*/ é */ // \"\n// b"),
            ["/**/", "/*/ é */", "// \"", "// b"]
        );
        for unfinished in ["\"a // b", r#""a\" // b"#, r#"// a "\"#, "/", "\"\\"] {
            let found = texts(unfinished);
            assert_eq!(found.len(), usize::from(unfinished.starts_with("//")));
        }
        assert_eq!(texts("/* a"), ["/* a"]);
    }

    #[test]
    fn locates_comments_by_offset() {
        let source = "a // x\nb /* y */ c /* z";
        let trivia = Trivia::from_comments(vec![
            Comment {
                span: Span::new(2, 6),
                kind: CommentKind::Line,
            },
            Comment {
                span: Span::new(9, 16),
                kind: CommentKind::Block,
            },
            Comment {
                span: Span::new(19, 23),
                kind: CommentKind::Block,
            },
        ]);
        assert!(trivia.comment_at(source, 2).is_none());
        assert!(trivia.comment_at(source, 6).is_some());
        assert!(trivia.comment_at(source, 12).is_some());
        assert!(trivia.comment_at(source, 16).is_none());
        // An unterminated block comment extends to the caret at end of input.
        assert!(trivia.comment_at(source, 23).is_some());
        assert_eq!(trivia.comments_in(Span::new(0, 17)).len(), 2);
        assert_eq!(trivia.comments_in(Span::new(7, 8)).len(), 0);
    }
}
