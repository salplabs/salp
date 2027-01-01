//! The comments of any file Salp lints, for its `salp-ignore` comments.

use oxc::{
    allocator::Allocator,
    parser::Parser,
    span::{GetSpan, SourceType},
};
use salp_syntax::{
    is_ecmascript_line_break, is_file_rule, is_ignore_line, is_syntax_rule, mentions_ignore,
    Comment, CommentKind, Ignores, Span, Trivia, IGNORE_KEYWORDS,
};
use std::ops::Range;

/// The `salp-ignore` comments of the file at `path`, or `None` without any.
/// `trivia` is what the file's parser kept; without it, the comments are read
/// here. Either way one search of the text rules out nearly every file, faster
/// than a look at each of its comments.
pub fn ignores<'a>(path: &str, source: &'a str, trivia: Option<&Trivia>) -> Option<Ignores<'a>> {
    let no_comments = trivia.is_some_and(|trivia| trivia.comments().is_empty());
    if no_comments || !mentions_ignore(source) || source.len() > u32::MAX as usize {
        return None;
    }
    let parsed;
    let trivia = match trivia {
        Some(trivia) => trivia,
        None => {
            parsed = comments(path, source);
            &parsed
        }
    };
    let ignores = if script_type(path).is_some() {
        Ignores::parse_ecmascript(source, trivia)
    } else {
        Ignores::parse(source, trivia)
    };
    (!ignores.is_empty()).then_some(ignores)
}

/// The text that silences the finding of `rule` starting at `start`, and where
/// to insert it: a comment line above the finding's, indented like it. `None`
/// if the rule can't be ignored on one line, the language's comments are not
/// known, a script does not parse or a comment is not possible there, such as
/// inside a template literal.
pub fn insert_ignore(
    path: &str,
    source: &str,
    rule: &str,
    start: usize,
) -> Option<(usize, String)> {
    if is_syntax_rule(rule) || is_file_rule(rule) {
        return None;
    }
    let marker = line_marker(path)?;
    let before = source.get(..start)?;
    let script = script_type(path);
    let line_break = |c| c == '\n' || script.is_some() && is_ecmascript_line_break(c);
    let at = match before.rmatch_indices(line_break).next() {
        Some((offset, newline)) => offset + newline.len(),
        None if source.starts_with('\u{feff}') => '\u{feff}'.len_utf8(),
        None => 0,
    };
    let remainder = &source[at..];
    let line = remainder.split_inclusive(line_break).next().unwrap_or("");
    let indent = &line[..line.len() - line.trim_start_matches([' ', '\t']).len()];
    // The last line has no line break to copy, so take the one before it.
    let previous = &source[..at];
    let with_newline = if line.ends_with(line_break) {
        line
    } else {
        previous
    };
    let newline = if with_newline.ends_with("\r\n")
        || line.ends_with('\r') && remainder[line.len()..].starts_with('\n')
    {
        "\r\n"
    } else {
        with_newline
            .rmatch_indices(line_break)
            .next()
            .map_or("\n", |(_, newline)| newline)
    };
    let text = format!("{indent}{marker} salp-ignore {rule}{newline}");
    let edited = [previous, &text, &source[at..]].concat();
    let trivia = match script {
        // Without a parse, a line in a template literal looks like a comment.
        Some(kind) => Trivia::from_comments(parsed_script_comments(&edited, kind)?.0),
        None => comments(path, &edited),
    };
    let silenced = ignores(path, &edited, Some(&trivia))?.silence(rule, Some(start + text.len()));
    (start >= at && silenced).then_some((at, text))
}

/// The word around `offset` if it is `salp-ignore` or `salp-ignore-file`, or
/// the start of one, and a comment can contain it there.
///
/// Only the whole file shows whether that place is in a comment or a string, so
/// this is checked last.
pub fn ignore_keyword_at(
    path: &str,
    source: &salp_revision::Revision,
    offset: usize,
) -> Option<Range<usize>> {
    let in_word = |c: char| c.is_alphanumeric() || matches!(c, '-' | '_');
    let longest = IGNORE_KEYWORDS.iter().map(|key| key.len()).max()?;
    let keyword = |word: Range<usize>| {
        IGNORE_KEYWORDS.iter().any(|key| {
            key.get(..word.len())
                .is_some_and(|prefix| source.matches_at(word.start, prefix))
        })
    };
    let start = source.with_chunks_in(0..offset, |chunks| {
        let mut before = chunks
            .rev()
            .flat_map(|chunk| chunk.chars().rev())
            .peekable();
        let mut at = offset;
        let mut start = offset;
        while let Some(c) = before.next_if(|&c| in_word(c)) {
            at -= c.len_utf8();
            // Leading dashes can belong to the comment marker.
            if c != '-' {
                if offset - at > longest {
                    return None;
                }
                start = at;
            }
        }
        if start == offset || !keyword(start..offset) {
            return None;
        }
        if start == at
            && !matches!(
                before.find(|c| !c.is_whitespace()),
                Some('/' | '*' | '#' | '-' | ';')
            )
        {
            return None;
        }
        Some(start)
    })??;
    let end = source.with_chunks_in(offset..source.len(), |chunks| {
        let rest = chunks
            .flat_map(str::chars)
            .take_while(|&c| in_word(c))
            .take(longest);
        offset + rest.map(char::len_utf8).sum::<usize>()
    })?;
    let range = start..end;
    if end > offset && !keyword(range.clone()) {
        return None;
    }
    // Whether it is in a comment shows once the keyword is there.
    let edited = [&source[..start], IGNORE_KEYWORDS[0], &source[range.end..]].concat();
    let part = ignores(path, &edited, None)?.part_at(start)?;
    (part.rule.is_none() && part.range.start == start).then_some(range)
}

/// What starts a comment line in the file at `path`.
fn line_marker(path: &str) -> Option<&'static str> {
    match extension(path).as_str() {
        "json" | "jsonc" | "material" | "molang" => Some("//"),
        "mcfunction" | "yaml" | "yml" => Some("#"),
        "lang" => Some("##"),
        _ => script_type(path).map(|_| "//"),
    }
}

fn script_type(path: &str) -> Option<SourceType> {
    // Oxc only knows the extensions in lower case.
    SourceType::from_path(without_query(path).to_ascii_lowercase()).ok()
}

fn without_query(path: &str) -> &str {
    path.split('?').next().unwrap_or(path)
}

fn extension(path: &str) -> String {
    let path = without_query(path);
    let extension = path.rsplit_once('.').map_or("", |(_, extension)| extension);
    extension.to_ascii_lowercase()
}

fn comments(path: &str, source: &str) -> Trivia {
    match extension(path).as_str() {
        "json" | "jsonc" | "material" => Trivia::slash_comments(source, b'"'),
        "molang" => Trivia::slash_comments(source, b'\''),
        "mcfunction" => command_comments(source),
        "lang" => crate::parse_lang(source).trivia().clone(),
        "yaml" | "yml" => yaml_comments(source),
        _ => match script_type(path) {
            // Keep covering findings while a script is being typed.
            Some(kind) => {
                let (mut comments, end) = parsed_script_comments(source, kind).unwrap_or_default();
                if end < source.len() {
                    let unread = whole_line_comments(source, "//");
                    let unread = unread.comments().iter();
                    comments.extend(unread.filter(|comment| comment.span.start as usize >= end));
                }
                Trivia::from_comments(comments)
            }
            None => other_comments(source),
        },
    }
}

/// The comments of a script and where they end: with a syntax error, the parser
/// may stop there without a word and leave the rest unread. `None` if it can't
/// tell what the script is made of.
fn parsed_script_comments(source: &str, kind: SourceType) -> Option<(Vec<Comment>, usize)> {
    let allocator = Allocator::default();
    let parsed = Parser::new(&allocator, source, kind).parse();
    if parsed.fatal_error {
        return None;
    }
    let program = &parsed.program;
    let end = if parsed.diagnostics.is_empty() {
        source.len()
    } else {
        let directive = program.directives.last().map(|last| last.span.end);
        let statement = program.body.last().map(|last| last.span().end);
        let comment = program.comments.last().map(|last| last.span.end);
        directive.max(statement).max(comment).unwrap_or(0) as usize
    };
    let comments = program.comments.iter().map(|comment| Comment {
        span: Span::new(comment.span.start, comment.span.end),
        kind: if comment.is_line() {
            CommentKind::Line
        } else {
            CommentKind::Block
        },
    });
    Some((comments.collect(), end))
}

fn command_comments(source: &str) -> Trivia {
    line_comments(source, |line| {
        let start = crate::tokenize::strip_command_comment(line).len();
        (start < line.len()).then_some(start)
    })
}

/// A hash inside a literal or folded block belongs to the scalar. Its
/// indentation is explicit in the header or set by the first nonblank line.
fn yaml_comments(source: &str) -> Trivia {
    if memchr::memchr2(b'|', b'>', source.as_bytes()).is_none() {
        return whole_line_comments(source, "#");
    }
    let mut block = None;
    line_comments(source, |line| {
        let text = line.trim_start();
        if text.is_empty() {
            return None;
        }
        let indent = line.len() - text.len();
        if let Some((minimum, infer)) = block {
            let marker = || matches!(text.split_whitespace().next(), Some("---" | "..."));
            if indent >= minimum && !(indent == 0 && marker()) {
                if infer {
                    block = Some((indent, false));
                }
                return None;
            }
            block = None;
        }
        if text.starts_with('#') {
            return Some(indent);
        }
        memchr::memchr2(b'|', b'>', text.as_bytes())?;
        // A compact sequence can itself contain a compact sequence or
        // mapping. Their last indicator sets the scalar's parent indent.
        let mut entry = text;
        let mut base = indent;
        while let Some(rest) = entry.strip_prefix("- ") {
            entry = rest.trim_start();
            if entry.starts_with(['|', '>', '&', '!']) {
                break;
            }
            base = indent + text.len() - entry.len();
        }
        let header = yaml_before_comment(entry).trim_end();
        let (prefix, modifiers) = header.rsplit_once(['|', '>'])?;
        if !prefix.is_empty() && !prefix.ends_with(char::is_whitespace) {
            return None;
        }
        let mut prefix = prefix.trim_end();
        while let Some((before, last)) = prefix.rsplit_once(char::is_whitespace) {
            if !last.starts_with(['&', '!']) {
                break;
            }
            prefix = before.trim_end();
        }
        if !matches!(prefix, "" | "---")
            && !prefix.ends_with(':')
            && !prefix.starts_with(['&', '!'])
        {
            return None;
        }
        let mut width = None;
        let mut chomp = false;
        for byte in modifiers.bytes() {
            match byte {
                b'1'..=b'9' if width.is_none() => width = Some(usize::from(byte - b'0')),
                b'+' | b'-' if !chomp => chomp = true,
                _ => return None,
            }
        }
        // A header on its own line is already indented past its parent.
        let standalone = entry.len() == text.len() && !prefix.ends_with(':');
        let minimum = match width {
            None if standalone => indent,
            Some(width) if standalone => indent.saturating_sub(1) + width,
            _ => base + width.unwrap_or(1),
        };
        block = Some((minimum, width.is_none()));
        None
    })
}

/// In a quoted mapping key even a space followed by a hash is data.
fn yaml_before_comment(entry: &str) -> &str {
    let mut quote = None;
    let mut escaped = false;
    let mut space = true;
    for (i, byte) in entry.bytes().enumerate() {
        if let Some(end) = quote {
            if !escaped && byte == end {
                quote = None;
            }
            escaped = !escaped && end == b'"' && byte == b'\\';
        } else if space {
            match byte {
                b'#' => return &entry[..i],
                b'"' | b'\'' => quote = Some(byte),
                _ => {}
            }
        }
        space = byte.is_ascii_whitespace();
    }
    entry
}

fn whole_line_comments(source: &str, marker: &str) -> Trivia {
    line_comments(source, |line| {
        let text = line.trim_start();
        text.starts_with(marker).then_some(line.len() - text.len())
    })
}

/// Extension languages and other text files: the first marker an ignore uses.
fn other_comments(source: &str) -> Trivia {
    ["#", "//", "--", ";"]
        .into_iter()
        .find(|marker| {
            source
                .lines()
                .any(|line| line.trim_start().starts_with(marker) && is_ignore_line(line))
        })
        .map_or_else(Trivia::default, |marker| {
            whole_line_comments(source, marker)
        })
}

/// One comment per line, from where `start` finds it to the line's end.
fn line_comments(source: &str, mut start: impl FnMut(&str) -> Option<usize>) -> Trivia {
    let mut comments = Vec::new();
    let mut offset = 0;
    for full in source.split_inclusive('\n') {
        let line = full.trim_end_matches(['\n', '\r']);
        if let Some(start) = start(line) {
            comments.push(Comment {
                span: Span::from_usize(offset + start, offset + line.len()),
                kind: CommentKind::Line,
            });
        }
        offset += full.len();
    }
    Trivia::from_comments(comments)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Whether `target` in `source` is covered by an ignore of `a/b`.
    fn covered(path: &str, source: &str, target: &str) -> bool {
        ignores(path, source, None)
            .is_some_and(|mut ignores| ignores.silence("a/b", Some(source.find(target).unwrap())))
    }

    #[test]
    fn yaml_block_after_quoted_key_has_no_comment() {
        let source = "\"description #1\": |\n  # salp-ignore-file a/b\nother: hit\n";
        assert!(!covered("x.yaml", source, "hit"));
    }

    #[test]
    fn yaml_block_in_nested_sequences_has_no_comment() {
        let source = "items:\n  - - |\n      # salp-ignore-file a/b\nother: hit\n";
        assert!(!covered("x.yaml", source, "hit"));
    }

    #[test]
    fn yaml_block_ends_at_the_nested_key_indent() {
        let source = "items:\n  - - description: |\n      # salp-ignore a/b\n      other: hit\n";
        assert!(covered("x.yaml", source, "hit"));
    }

    #[test]
    fn yaml_block_scalar_lines_are_not_ignore_comments() {
        for header in [
            "description: |",
            "description: >- # folded",
            "description: |-\t# literal",
            "description: |2+",
            "- |",
            "description: &description |",
            "- description: >-",
        ] {
            let source = format!("{header}\n\n    # salp-ignore-file a/b\nother: hit\n");
            assert!(!covered("x.yaml", &source, "hit"), "{source}");
        }
        for header in ["|", "description:\n  |"] {
            let source = format!("{header}\n  # salp-ignore-file a/b\n  hit\n");
            assert!(!covered("x.yaml", &source, "hit"), "{source}");
        }
        let source = "description: |\n  text\n# salp-ignore a/b\nother: hit\n";
        assert!(covered("x.yml", source, "hit"));
        let source = "nested:\n  description: |2\n    text\n  # salp-ignore a/b\n  other: hit\n";
        assert!(covered("x.yaml", source, "hit"));
        let source = "--- |\ntext\n--- # next\n# salp-ignore a/b\nother: hit\n";
        assert!(covered("x.yaml", source, "hit"));
        let source = "description: |\n  hi\n  there\n";
        assert!(insert_ignore("x.yaml", source, "a/b", source.find("there").unwrap()).is_none());
    }

    #[test]
    fn every_language_uses_its_own_comments() {
        for (path, source) in [
            ("x.json", "{\n// salp-ignore a/b\n\"hit\": 1 }"),
            ("x.material", "{\n/* salp-ignore a/b */\n\"hit\": 1 }"),
            ("x.molang", "// salp-ignore a/b\nhit"),
            ("x.mcfunction", "# salp-ignore a/b: @s\r\nhit @s\r\n"),
            ("x.lang", "## salp-ignore a/b\nhit=1"),
            ("x.yaml", "a:\n  # salp-ignore a/b\n  hit: 1"),
            ("x.ts", "// salp-ignore a/b\nhit()"),
            ("x.js", "/** salp-ignore a/b */ hit()"),
            ("notes.txt", "// salp-ignore a/b\nhit"),
            ("x.notes", "; salp-ignore a/b\nhit"),
        ] {
            assert!(covered(path, source, "hit"), "{path}");
        }
    }

    #[test]
    fn a_keyword_and_its_marker_can_span_edits() {
        let before = format!("{}// ", " ".repeat(8192));
        let start = before.len();
        let at = start + 2;
        let source = salp_revision::Revision::from(format!("{before}sap-ignore\n"))
            .replace(at..at, "l")
            .unwrap();
        let expected = start..start + "salp-ignore".len();
        assert_eq!(ignore_keyword_at("x.json", &source, at + 1), Some(expected));
    }

    #[test]
    fn a_keyword_can_start_a_comment_in_every_language() {
        let keyword =
            |path: &str, text: &str, offset| ignore_keyword_at(path, &text.into(), offset);
        for (path, source) in [
            ("x.json", "{\n// s|\n\"a\": 1 }"),
            ("x.json", "{ \"a\": 1, /* salp-ig| */ \"b\": 2 }"),
            ("x.json", "/*\n * salp| */"),
            ("x.molang", "//s|\n1"),
            ("x.mcfunction", "# salp-i|gnore a/b\nsay hi"),
            ("x.lang", "## salp|\na=b"),
            ("x.yaml", "a:\n  # salp-ignore-f|\n  b: 1"),
            ("x.ts", "// salp|\nif ("),
            ("x.notes", "--s|\ntext"),
        ] {
            let offset = source.find('|').unwrap();
            let text = source.replace('|', "");
            let range = keyword(path, &text, offset).expect(source);
            assert!("salp-ignore-file".starts_with(&text[range]), "{source}");
        }
        for (path, source) in [
            ("x.json", "// |"),
            ("x.json", "// see s|"),
            ("x.json", "// so|"),
            ("x.json", "{ \"a\": \"// s|\" }"),
            ("x.ts", "a / s|"),
            ("x.ts", "`\n// s|`"),
            ("x.yaml", "- s|"),
            ("x.yaml", "a: |\n  # s|"),
        ] {
            let offset = source.rfind('|').unwrap();
            let text = [&source[..offset], &source[offset + 1..]].concat();
            assert_eq!(keyword(path, &text, offset), None, "{source}");
        }
    }

    #[test]
    fn script_ignores_stop_at_each_ecmascript_line_terminator() {
        for separator in ["\r", "\u{2028}", "\u{2029}", "\r\n", "\n"] {
            let source = format!("/* salp-ignore a/b */\nfirst();{separator}second();");
            for path in ["main.js", "main.ts"] {
                assert!(covered(path, &source, "first"));
                assert!(!covered(path, &source, "second"), "{path}: {separator:?}");
            }
        }
        let source = "/* salp-ignore a/b */\n[\"first\u{2028}second\"]";
        assert!(covered("main.json", source, "second"));
    }

    #[test]
    fn scripts_with_an_upper_case_extension_use_script_comments() {
        for path in ["main.JS", "main.Ts", "main.TSX", "main.MJS"] {
            let source = "const text = `\n// salp-ignore a/b\nhit`;";
            assert!(!covered(path, source, "hit"), "{path}");
            let source = "/* salp-ignore a/b */\nfirst();\u{2028}second();";
            assert!(covered(path, source, "first"), "{path}");
            assert!(!covered(path, source, "second"), "{path}");
            let (at, text) = insert_ignore(path, "hit();", "a/b", 0).unwrap();
            assert_eq!((at, text.as_str()), (0, "// salp-ignore a/b\n"), "{path}");
        }
    }

    #[test]
    fn insert_ignore_follows_non_lf_script_lines() {
        for separator in ["\r", "\u{2028}", "\u{2029}", "\r\n"] {
            let source = format!("first();{separator}  second();");
            let start = source.find("second").unwrap();
            let (at, text) = insert_ignore("main.js", &source, "a/b", start).unwrap();
            assert_eq!(at, "first();".len() + separator.len());
            assert_eq!(text, format!("  // salp-ignore a/b{separator}"));
        }
    }

    #[test]
    fn text_in_strings_is_not_a_comment() {
        assert!(!covered("x.json", "[\"// salp-ignore a/b\",\nhit]", "hit"));
        assert!(!covered("x.ts", "`\n// salp-ignore a/b\n${hit}`", "hit"));
        assert!(!covered(
            "x.mcfunction",
            "say \"# salp-ignore a/b\"\nhit",
            "hit"
        ));
        // A quote in a regular expression opens no string.
        assert!(covered(
            "x.ts",
            "/[\"`]/;\n// salp-ignore a/b\nhit()",
            "hit"
        ));
    }

    #[test]
    fn unfinished_scripts_keep_their_ignores() {
        assert!(covered("x.ts", "// salp-ignore a/b\nhit(;\nif (", "hit"));
        // The parser stops at each of these, some without calling it fatal.
        for typed in [
            "'abc",
            "\"a\\",
            "# a",
            "`abc",
            "`${",
            "let a = 'b",
            "a.#",
            "}",
        ] {
            for before in [
                "",
                "'use x'; hit(1);\n",
                "hit(1); /* a */\n",
                "function f() {\n",
            ] {
                let source = format!("{before}{typed}\n  // salp-ignore a/b\n  hit();\n");
                assert!(covered("x.ts", &source, "hit();"), "{source}");
            }
        }
        // What was read before still counts as the parser read it.
        let read = "`\n// salp-ignore a/b\n${hit}`;\n'abc\n";
        assert!(!covered("x.ts", read, "hit"));
        // A comment can't be inserted where nothing was read.
        assert_eq!(inserted("x.ts", "'abc\nhit()"), None);
    }

    /// `source` with an ignore of `a/b` inserted for `hit`.
    fn inserted(path: &str, source: &str) -> Option<String> {
        let (at, text) = insert_ignore(path, source, "a/b", source.find("hit").unwrap())?;
        Some([&source[..at], &text, &source[at..]].concat())
    }

    #[test]
    fn inserted_ignores_use_the_languages_comment_and_indentation() {
        for (path, source, expected) in [
            (
                "x.json",
                "{\n\t\"hit\": 1 }",
                "{\n\t// salp-ignore a/b\n\t\"hit\": 1 }",
            ),
            (
                "x.json",
                "{\"hit\": 1 }",
                "// salp-ignore a/b\n{\"hit\": 1 }",
            ),
            (
                "x.material",
                "{\r\n  \"hit\"",
                "{\r\n  // salp-ignore a/b\r\n  \"hit\"",
            ),
            ("x.molang", "hit", "// salp-ignore a/b\nhit"),
            (
                "x.mcfunction",
                "say\r\nhit\r\n",
                "say\r\n# salp-ignore a/b\r\nhit\r\n",
            ),
            (
                "x.lang",
                "\u{feff}hit=1\n",
                "\u{feff}## salp-ignore a/b\nhit=1\n",
            ),
            (
                "x.yaml",
                "a:\n  hit: 1\n",
                "a:\n  # salp-ignore a/b\n  hit: 1\n",
            ),
            ("x.ts?v=1", "hit()", "// salp-ignore a/b\nhit()"),
            (
                "x.json",
                "{\n// salp-ignore a/c: why\n\"hit\": 1 }",
                "{\n// salp-ignore a/c: why\n// salp-ignore a/b\n\"hit\": 1 }",
            ),
        ] {
            assert_eq!(inserted(path, source).as_deref(), Some(expected), "{path}");
        }
    }

    #[test]
    fn no_ignore_is_inserted_where_it_would_not_work() {
        for (path, source) in [
            ("x.ts", "`\n${hit}`"),
            ("x.tsx", "<a>\n{hit}\n</a>"),
            ("x.notes", "hit"),
            ("x.ts", "const a = `\n${hit}`;\nb(;\nif ("),
        ] {
            assert_eq!(inserted(path, source), None, "{source}");
        }
        for rule in ["std/json/syntax", "std/check/unused-ignore"] {
            assert_eq!(insert_ignore("x.json", "{}", rule, 0), None, "{rule}");
        }
        assert_eq!(insert_ignore("x.lang", "\u{feff}a=1", "a/b", 0), None);
    }
}
