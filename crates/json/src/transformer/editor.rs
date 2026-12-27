//! Tolerant lexical view of the same directive syntax for editor requests.
//! Offsets always refer to the JSONC host; no stripped or decoded copy is used.
use super::TransformerComment;
use std::ops::Range;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransformerTokenKind {
    Name,
    Option,
    String,
    Number,
    Keyword,
    Operator,
}

#[derive(Debug, Clone)]
pub struct TransformerToken {
    pub range: Range<usize>,
    pub kind: TransformerTokenKind,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransformerCompletion {
    Name {
        range: Range<usize>,
    },
    Option {
        name: String,
        range: Range<usize>,
    },
    Value {
        name: String,
        option: String,
        range: Range<usize>,
    },
    Argument {
        name: String,
        index: usize,
        range: Range<usize>,
    },
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum State {
    Search,
    Name,
    AfterName,
    Option,
    Value,
    Argument,
}

impl TransformerComment {
    pub fn tokens(&self, source: &str) -> Vec<TransformerToken> {
        self.scan(source, self.body.end).0
    }

    pub fn completion(&self, source: &str, offset: usize) -> Option<TransformerCompletion> {
        if !self.body.contains(&offset) && offset != self.body.end {
            return None;
        }
        let mut result = self.scan(source, offset).1;
        if let Some(TransformerCompletion::Argument { range, .. }) = &mut result {
            self.extend_value_range(source, range, false);
        }
        result
    }

    /// Complete a schema value or option over the full token, even when the
    /// caret is before its end.
    pub fn extend_value_range(&self, source: &str, range: &mut Range<usize>, option_key: bool) {
        if let Some(token) = self.tokens(source).into_iter().find(|token| {
            token.range.start == range.start
                && token.range.end > range.end
                && if option_key {
                    token.kind == TransformerTokenKind::Option
                } else {
                    matches!(
                        token.kind,
                        TransformerTokenKind::String
                            | TransformerTokenKind::Number
                            | TransformerTokenKind::Keyword
                    )
                }
        }) {
            range.end = token.range.end;
        }
    }

    fn scan(
        &self,
        source: &str,
        end: usize,
    ) -> (Vec<TransformerToken>, Option<TransformerCompletion>) {
        let mut tokens = Vec::new();
        let mut state = State::Search;
        let mut name = "";
        let mut option = String::new();
        let mut argument_index = 0;
        let mut replace = end..end;
        let bytes = source.as_bytes();
        let mut i = self.body.start;
        while i < end {
            let c = bytes[i];
            if c.is_ascii_whitespace() || c == b'*' && state == State::Search {
                // After options, the strict grammar allows an argument list
                // on the next line. Only a bare name ends at a newline.
                if c == b'\n' && state == State::Name {
                    state = State::Search;
                }
                i += 1;
                if matches!(state, State::Option | State::Value | State::Argument)
                    && !replace.is_empty()
                {
                    // Replacing a completed scalar must consume its trailing
                    // whitespace too, rather than insert a duplicate after it.
                    replace.end = i;
                } else {
                    replace = i..i;
                }
                continue;
            }
            if state == State::Search && (c != b'@' || !self.allows_start(source, i)) {
                i += 1;
                continue;
            }
            if c == b'@' && !matches!(state, State::Argument | State::Value) {
                let start = i;
                i += 1;
                // Complete over the entire name even when the caret is in it.
                while i < self.body.end
                    && (bytes[i].is_ascii_alphanumeric() || b"_-:".contains(&bytes[i]))
                {
                    i += 1;
                }
                name = &source[start + 1..i];
                tokens.push(TransformerToken {
                    range: start..i,
                    kind: TransformerTokenKind::Name,
                });
                replace = start..i;
                state = State::Name;
                continue;
            }
            let next = match c {
                b'<' if matches!(state, State::Name | State::AfterName) => Some(State::Option),
                b'(' if matches!(state, State::Name | State::AfterName) => Some(State::Argument),
                b'=' if state == State::Option => Some(State::Value),
                b',' if matches!(state, State::Option | State::Value) => Some(State::Option),
                b',' if state == State::Argument => Some(State::Argument),
                b'>' if matches!(state, State::Option | State::Value) => Some(State::AfterName),
                b')' if state == State::Argument => Some(State::Search),
                _ => None,
            };
            if let Some(next) = next {
                if next == State::Argument {
                    if c == b'(' {
                        argument_index = 0;
                    } else {
                        argument_index += 1;
                    }
                }
                tokens.push(TransformerToken {
                    range: i..i + 1,
                    kind: TransformerTokenKind::Operator,
                });
                state = next;
                i += 1;
                replace = i..i;
                continue;
            }
            if matches!(state, State::Name | State::AfterName) {
                state = State::Search;
                continue;
            }
            let start = i;
            let quoted = matches!(c, b'\'' | b'"');
            if quoted {
                i += 1;
                while i < end {
                    let next = bytes[i];
                    i += 1;
                    if next == b'\\' && i < end {
                        i += 1;
                    } else if next == c {
                        break;
                    }
                }
            } else {
                while i < end && !bytes[i].is_ascii_whitespace() && !b"=,>)".contains(&bytes[i]) {
                    i += 1;
                }
                // Unexpected punctuation must still make forward progress.
                if i == start {
                    i += 1;
                }
            }
            let text = &source[start..i];
            let kind = if state == State::Option {
                option = text.to_owned();
                TransformerTokenKind::Option
            } else if !quoted && matches!(text, "null" | "true" | "false") {
                TransformerTokenKind::Keyword
            } else if !quoted && text.parse::<f64>().is_ok() {
                TransformerTokenKind::Number
            } else {
                TransformerTokenKind::String
            };
            tokens.push(TransformerToken {
                range: start..i,
                kind,
            });
            replace = start..i;
        }
        let completion = match state {
            State::Name if replace.start < end => {
                Some(TransformerCompletion::Name { range: replace })
            }
            State::Option => Some(TransformerCompletion::Option {
                name: name.to_owned(),
                range: replace,
            }),
            State::Value => Some(TransformerCompletion::Value {
                name: name.to_owned(),
                option,
                range: replace,
            }),
            State::Argument => Some(TransformerCompletion::Argument {
                name: name.to_owned(),
                index: argument_index,
                range: replace,
            }),
            _ => None,
        };
        (tokens, completion)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::parse_top_level_comment;

    #[test]
    fn completing_a_partial_name_replaces_the_whole_name() {
        let source = "/* @omit */";
        let comment = TransformerComment::discover(source).unwrap();
        let caret = source.find("it").unwrap();
        let Some(TransformerCompletion::Name { range }) = comment.completion(source, caret) else {
            panic!("expected name completion");
        };
        let mut edited = source.to_owned();
        edited.replace_range(range, "@omit");
        assert_eq!(edited, source);
    }

    #[test]
    fn discovery_and_strict_parsing_preserve_unicode_byte_ranges() {
        let source = " \n/* 文 😀\n @import(\"./日本.json\")\n */\n{}";
        let comment = TransformerComment::discover(source).unwrap();
        let statement = &parse_top_level_comment(source).unwrap()[0];
        let range = statement.range.unwrap();
        assert_eq!(&source[range.range()], "@import(\"./日本.json\")");
        let arg = statement.argument_ranges[0];
        assert_eq!(&source[arg.range()], "\"./日本.json\"");
        assert_eq!(comment.range.end, source.find("*/").unwrap() + 2);
        for token in comment.tokens(source) {
            assert!(source.get(token.range).is_some());
        }
    }

    #[test]
    fn only_the_executable_header_is_discovered() {
        for source in [
            "// documentation\n/* @omit */\n{}",
            "{ /* @omit */ }",
            "{}\n/* @omit */",
        ] {
            assert!(TransformerComment::discover(source).is_none());
            assert!(parse_top_level_comment(source).unwrap().is_empty());
        }
        let source = "/* docs */ /* @omit */ {}";
        let comment = TransformerComment::discover(source).unwrap();
        assert!(comment.tokens(source).is_empty());
    }

    #[test]
    fn recovery_retains_valid_statements_and_strict_builds_reject_errors() {
        let source = "/* @omit\n @import<broken>\n @extend(./base.json) */ {}";
        assert!(parse_top_level_comment(source).is_err());
        let syntax = TransformerComment::discover(source)
            .unwrap()
            .parse_recovering(source);
        assert_eq!(syntax.errors.len(), 1);
        assert_eq!(
            syntax
                .statements
                .iter()
                .map(|s| s.identifier.as_str())
                .collect::<Vec<_>>(),
            ["omit", "extend"]
        );
        let range = syntax.statements[1].range.unwrap();
        assert_eq!(&source[range.range()], "@extend(./base.json)");
    }

    #[test]
    fn incomplete_headers_include_the_final_character() {
        let source = "/* @im";
        let comment = TransformerComment::discover(source).unwrap();
        assert_eq!(
            comment.completion(source, source.len()),
            Some(TransformerCompletion::Name { range: 3..6 })
        );
        assert_eq!(
            comment.parse_recovering(source).statements[0].identifier,
            "im"
        );
    }

    #[test]
    fn completion_ranges_include_trailing_option_whitespace() {
        for whitespace in [" ", "\t", " \n "] {
            let source = format!("/* @import<array{whitespace}");
            let comment = TransformerComment::discover(&source).unwrap();
            assert_eq!(
                comment.completion(&source, source.len()),
                Some(TransformerCompletion::Option {
                    name: "import".into(),
                    range: source.find("array").unwrap()..source.len(),
                })
            );
            let source = format!("/* @import<array=concat{whitespace}");
            let comment = TransformerComment::discover(&source).unwrap();
            assert_eq!(
                comment.completion(&source, source.len()),
                Some(TransformerCompletion::Value {
                    name: "import".into(),
                    option: "array".into(),
                    range: source.find("concat").unwrap()..source.len(),
                })
            );
        }
        // Whitespace before a token must still leave an empty insertion range.
        for source in ["/* @import< \t", "/* @import<array= \t"] {
            let comment = TransformerComment::discover(source).unwrap();
            let range = match comment.completion(source, source.len()).unwrap() {
                TransformerCompletion::Option { range, .. }
                | TransformerCompletion::Value { range, .. } => range,
                other => panic!("unexpected context: {other:?}"),
            };
            assert_eq!(range, source.len()..source.len());
        }
        let source = "/* @omit ";
        assert_eq!(
            TransformerComment::discover(source)
                .unwrap()
                .completion(source, source.len()),
            None
        );
    }

    #[test]
    fn multiline_option_headers_keep_quoted_arguments_in_context() {
        for newline in ["\n", "\r\n"] {
            let source = format!(
                "/* @import<array=concat>{newline}(\"./@omit.json\"){newline}@omit */ {{}}"
            );
            let statements = parse_top_level_comment(&source).unwrap();
            assert_eq!(statements.len(), 2);
            let comment = TransformerComment::discover(&source).unwrap();
            let names = comment
                .tokens(&source)
                .into_iter()
                .filter(|t| t.kind == TransformerTokenKind::Name)
                .map(|t| source[t.range].to_owned())
                .collect::<Vec<_>>();
            assert_eq!(names, ["@import", "@omit"]);
            let path_cursor = source.find("./@om").unwrap() + "./@om".len();
            assert!(matches!(
                comment.completion(&source, path_cursor),
                Some(TransformerCompletion::Argument { index: 0, .. })
            ));
            assert!(comment
                .tokens(&source)
                .iter()
                .any(|t| t.kind == TransformerTokenKind::String
                    && &source[t.range.clone()] == "\"./@omit.json\""));
        }
    }

    #[test]
    fn completions_follow_lexical_context_and_ignore_quoted_delimiters() {
        for (source, expected) in [
            ("/* @import<ar", "option"),
            ("/* @import<array=con", "value"),
            ("/* @import(\"@fake<ar", "argument"),
            ("/* @import(./folder<ar", "argument"),
            ("/* @import<array=\"a,b\", om", "option"),
            ("/* @import(./x) @ex", "name"),
            ("/* documentation", "none"),
        ] {
            let context = TransformerComment::discover(source)
                .unwrap()
                .completion(source, source.len());
            let actual = match context {
                Some(TransformerCompletion::Name { .. }) => "name",
                Some(TransformerCompletion::Option { .. }) => "option",
                Some(TransformerCompletion::Value { .. }) => "value",
                Some(TransformerCompletion::Argument { .. }) => "argument",
                None => "none",
            };
            assert_eq!(actual, expected, "{source}");
        }
    }
}
