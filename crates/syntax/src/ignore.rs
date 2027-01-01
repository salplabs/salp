//! `salp-ignore` comments: which findings they silence and which of them
//! silence nothing.
//!
//! ```jsonc
//! // salp-ignore std/molang/unknown-query, std/entity/*: set by another add-on
//! // salp-ignore-file my-plugin/no-todo
//! ```
//!
//! A `salp-ignore` comment covers findings that start on the next line with
//! anything but comments on it; `salp-ignore-file` covers the whole file.

use std::ops::Range;

use crate::{Comment, CommentKind, Trivia};

/// What every ignore comment contains.
const IGNORE_MARKER: &str = "salp-ignore";
/// What starts an ignore of the next line and one of the whole file.
pub const IGNORE_KEYWORDS: [&str; 2] = [IGNORE_MARKER, "salp-ignore-file"];
/// Reports ignores that silence nothing.
pub const UNUSED_IGNORE_RULE: &str = "std/check/unused-ignore";
/// Project-wide checks report these, so no pass over a single file's text can
/// tell whether an ignore for them is used.
const PROJECT_WIDE_RULES: &[&str] = &["std/asset/unreferenced", "std/plugin/error"];
/// Reported at the start of a file for what it says or lacks as a whole, so no
/// comment stands above them. A pass over the file's text reports them.
const FILE_RULES: &[&str] = &[
    "std/lang/missing-catalog",
    "std/lang/missing-english",
    "std/lang/missing-locale-file",
    "std/lang/unlisted-locale",
];
/// Rules in [`STD_GROUPS`] that only `salp.check.rules` can change.
const CONFIG_ONLY_RULES: &[&str] = &["std/plugin/load", "std/typescript/acquisition"];
/// The groups of Salp's rules that a comment can ignore, for suggesting the
/// `std/` an ignore left out or misspelled.
const STD_GROUPS: &[&str] = &[
    "asset",
    "check",
    "controller",
    "entity",
    "geometry",
    "json",
    "lang",
    "material",
    "mcfunction",
    "molang",
    "plugin",
    "schema",
    "transformer",
    "typescript",
];

/// Whether findings of `rule` are about the whole file, so that only a
/// `salp-ignore-file` silences them.
pub fn is_file_rule(rule: &str) -> bool {
    rule == UNUSED_IGNORE_RULE || PROJECT_WIDE_RULES.contains(&rule) || FILE_RULES.contains(&rule)
}

/// Whether `rule` reports text that does not parse. Such findings cannot be
/// ignored: what else is wrong with the text is unknown until they are fixed.
pub fn is_syntax_rule(rule: &str) -> bool {
    rule.ends_with("/syntax") || matches!(rule, "std/molang/parse" | "std/molang/tokenize")
}

/// Whether a character ends a line in ECMAScript source.
pub fn is_ecmascript_line_break(c: char) -> bool {
    matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}')
}

/// Whether `text` could hold an ignore, for skipping files without one.
pub fn mentions_ignore(text: &str) -> bool {
    memchr::memmem::find(text.as_bytes(), IGNORE_MARKER.as_bytes()).is_some()
}

/// Whether one line of a comment, with or without its markers, is an ignore.
/// Its text is never anything else, such as a transformer statement.
pub fn is_ignore_line(line: &str) -> bool {
    Keyword::read(line.trim_start_matches(starts_comment)).is_some()
}

/// Whether `c` may stand before the keyword of an ignore on its line.
fn starts_comment(c: char) -> bool {
    c.is_whitespace() || matches!(c, '/' | '*' | '#' | '-' | ';' | '\u{feff}')
}

/// `salp-ignore` or `salp-ignore-file`.
struct Keyword {
    whole_file: bool,
    length: usize,
}

impl Keyword {
    fn read(text: &str) -> Option<Self> {
        let rest = text.strip_prefix(IGNORE_MARKER)?;
        let (whole_file, rest) = match rest.strip_prefix("-file") {
            Some(rest) => (true, rest),
            None => (false, rest),
        };
        let ends = !rest.starts_with(|c: char| c.is_alphanumeric() || matches!(c, '-' | '_'));
        ends.then_some(Self {
            whole_file,
            length: text.len() - rest.len(),
        })
    }
}

/// Which findings a pass produced, and so which ignores it can judge.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IgnorePass {
    /// Salp's own rules (`std/…`). Also judges ignores naming no rule at all
    /// or a rule of an extension that is not installed.
    Language,
    /// [`IgnorePass::Language`] when findings may be missing. Only ignores for
    /// extensions that are not installed silence nothing whatever is missing.
    IncompleteLanguage,
    /// Extension rules. Also judges ignores for extensions that are not
    /// installed, since the language pass may not run or not read the file.
    /// Where both ran, drop its reports that the language pass has too.
    Plugin,
}

#[derive(Debug, Clone)]
struct Ignore<'a> {
    /// A rule id or a group such as `std/molang/*`; empty when none is named.
    rule: &'a str,
    /// Whether `rule` has the form of a rule id or a group.
    names_rule: bool,
    /// Where to report the ignore.
    range: Range<usize>,
    whole_file: bool,
    /// Covers findings that start here, the end included.
    covers: Range<usize>,
    used: bool,
}

impl Ignore<'_> {
    fn matches(&self, rule: &str) -> bool {
        match self.rule.strip_suffix("/*") {
            Some(group) => rule
                .strip_prefix(group)
                .is_some_and(|rest| rest.starts_with('/')),
            None => self.rule == rule,
        }
    }

    /// Marks the ignore used if it silences findings of `rule` where it covers.
    fn silence(&mut self, rule: &str) -> bool {
        let silenced = self.names_rule && self.matches(rule);
        self.used |= silenced;
        silenced
    }

    /// The line it covers; `None` for a `salp-ignore-file`.
    fn line(&self) -> Option<Range<usize>> {
        (!self.whole_file).then(|| self.covers.clone())
    }

    /// The part before the slash if it is neither `std` nor one of the
    /// `installed` extensions. Without that list, nothing is known to be missing.
    fn missing_extension(&self, installed: Option<&[String]>) -> Option<&str> {
        let (extension, _) = self.rule.split_once('/')?;
        let missing =
            self.names_rule && extension != "std" && !installed?.iter().any(|id| id == extension);
        missing.then_some(extension)
    }

    fn judged_by(&self, pass: IgnorePass, installed: Option<&[String]>) -> bool {
        if self.whole_file && self.matches_file_rule() {
            return false;
        }
        let own = !self.names_rule || self.rule.starts_with("std/");
        match pass {
            IgnorePass::Language => own || self.missing_extension(installed).is_some(),
            IgnorePass::IncompleteLanguage => self.missing_extension(installed).is_some(),
            IgnorePass::Plugin => !own,
        }
    }

    /// The `std` rule an ignore for a missing extension probably means:
    /// `molang/x` and `sdt/molang/x` are `std/molang/x`. `None` if no comment
    /// can ignore that rule.
    fn std_rule(&self) -> Option<String> {
        let in_group = |rule: &str| {
            rule.split_once('/')
                .is_some_and(|(group, _)| STD_GROUPS.contains(&group))
        };
        let rest = self.rule.split_once('/')?.1;
        let rule = [self.rule, rest].into_iter().find(|rule| in_group(rule))?;
        Some(format!("std/{rule}"))
            .filter(|rule| !is_syntax_rule(rule) && !CONFIG_ONLY_RULES.contains(&rule.as_str()))
    }

    /// Whether the ignore may silence what no pass over the file's text reports.
    fn matches_file_rule(&self) -> bool {
        PROJECT_WIDE_RULES
            .iter()
            .chain([&UNUSED_IGNORE_RULE])
            .any(|rule| self.matches(rule))
    }

    fn unused_message(&self, installed: Option<&[String]>) -> String {
        let rule = self.rule;
        if rule.is_empty() {
            "Name the rule to ignore, such as `salp-ignore std/molang/unknown-query`.".into()
        } else if rule.contains(char::is_whitespace) {
            "Separate rules with commas and put a colon before the reason.".into()
        } else if !self.names_rule {
            format!(
                "`{rule}` is not a rule id. Use a full id such as `std/molang/unknown-query` or a group such as `std/molang/*`."
            )
        } else if let Some(extension) = self.missing_extension(installed) {
            match self.std_rule() {
                Some(std) => {
                    format!("No extension `{extension}` is installed. Did you mean `{std}`?")
                }
                None => format!(
                    "No extension `{extension}` is installed. Remove this ignore or check the rule id."
                ),
            }
        } else if is_syntax_rule(rule) {
            format!("`{rule}` reports syntax errors, which can't be ignored.")
        } else if is_file_rule(rule) {
            format!("`{rule}` is about the whole file. Use `salp-ignore-file {rule}`.")
        } else {
            let place = if self.whole_file {
                "in this file"
            } else {
                "on the next line"
            };
            format!(
                "Nothing {place} is reported as `{rule}`. Remove this ignore or check the rule id."
            )
        }
    }
}

/// An ignore that silences nothing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnusedIgnore {
    pub range: Range<usize>,
    pub message: String,
}

/// What an ignore comment says at one position.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IgnorePart<'a> {
    /// A rule id or a group such as `std/molang/*`; `None` at the keyword.
    pub rule: Option<&'a str>,
    pub range: Range<usize>,
    /// The line it covers; `None` for a `salp-ignore-file`.
    pub line: Option<Range<usize>>,
}

/// A place in an ignore comment where a rule can be written.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IgnoreSlot<'a> {
    /// The rule that is there already; empty if none is.
    pub range: Range<usize>,
    /// The other rules the comment names.
    pub others: Vec<&'a str>,
    /// The line the comment covers; `None` for a `salp-ignore-file`.
    pub line: Option<Range<usize>>,
}

/// A `salp-ignore` or `salp-ignore-file` with its rules.
#[derive(Debug)]
struct Directive<'a> {
    /// The keyword itself, naming no rule.
    keyword: Ignore<'a>,
    /// Where the rules after it end: at a colon or the line's end.
    end: usize,
}

/// The ignores of one file.
#[derive(Debug, Default)]
pub struct Ignores<'a> {
    directives: Vec<Directive<'a>>,
    file: Vec<Ignore<'a>>,
    /// Comments and so the lines they cover are in source order, and two of
    /// these are the same line or apart.
    lines: Vec<Ignore<'a>>,
}

impl<'a> Ignores<'a> {
    pub fn parse(source: &'a str, trivia: &Trivia) -> Self {
        Self::parse_with_line_break(source, trivia, |c| c == '\n')
    }

    pub fn parse_ecmascript(source: &'a str, trivia: &Trivia) -> Self {
        Self::parse_with_line_break(source, trivia, is_ecmascript_line_break)
    }

    fn parse_with_line_break(
        source: &'a str,
        trivia: &Trivia,
        line_break: fn(char) -> bool,
    ) -> Self {
        let marker = memchr::memmem::Finder::new(IGNORE_MARKER);
        let mut ignores = Self::default();
        // What the comments before `next` cover, as they follow each other.
        let (mut next, mut line) = (0, 0..0);
        for (index, comment) in trivia.comments().iter().enumerate() {
            let text = comment.span.text(source);
            let mut searched = 0;
            while let Some(found) = marker.find(&text.as_bytes()[searched..]) {
                let at = searched + found;
                searched = at + IGNORE_MARKER.len();
                let Some(keyword) = Keyword::read(&text[at..]) else {
                    continue;
                };
                // Only what can start a comment line may stand before it.
                let before = text[..at].chars().rev();
                let before = before.skip_while(|&c| starts_comment(c) && !line_break(c));
                if !before.take(1).all(line_break) {
                    continue;
                }
                let covers = if keyword.whole_file {
                    0..source.len()
                } else {
                    if index >= next {
                        let comments = &trivia.comments()[index..];
                        let (count, covered) = covered_line(source, comments, line_break);
                        (next, line) = (index + count, covered);
                    }
                    line.start.max(comment.span.end as usize)..line.end
                };
                let rules = &text[at + keyword.length..];
                let rules = rules.strip_suffix("*/").unwrap_or(rules);
                let rules = rules.split(|c| c == ':' || line_break(c)).next();
                let rules = rules
                    .unwrap_or("")
                    .trim_end_matches(is_ecmascript_line_break);
                let start = comment.span.start as usize + at;
                let mut end = start + keyword.length + rules.len();
                // Some parsers leave out the white space that ends a comment.
                if comment.kind == CommentKind::Line && end == comment.span.end as usize {
                    let rest = &source[end..];
                    end += rest.len() - rest.trim_start_matches([' ', '\t']).len();
                }
                ignores.add(
                    rules,
                    end,
                    Ignore {
                        rule: "",
                        names_rule: false,
                        range: start..start + keyword.length,
                        whole_file: keyword.whole_file,
                        covers,
                        used: false,
                    },
                );
            }
        }
        ignores
    }

    /// Adds the ignores of the comma-separated `rules` right after `keyword`.
    /// Another rule can be written up to `end`.
    fn add(&mut self, rules: &'a str, end: usize, keyword: Ignore<'a>) {
        let ignores = if keyword.whole_file {
            &mut self.file
        } else {
            &mut self.lines
        };
        let known = ignores.len();
        let mut at = keyword.range.end;
        for part in rules.split(',') {
            let rule = part.trim_start();
            let start = at + (part.len() - rule.len());
            let rule = rule.trim_end();
            if !rule.is_empty() {
                ignores.push(Ignore {
                    rule,
                    names_rule: rule.contains('/') && !rule.contains(char::is_whitespace),
                    range: start..start + rule.len(),
                    ..keyword.clone()
                });
            }
            at += part.len() + 1;
        }
        if ignores.len() == known {
            ignores.push(keyword.clone());
        }
        self.directives.push(Directive { keyword, end });
    }

    pub fn is_empty(&self) -> bool {
        self.file.is_empty() && self.lines.is_empty()
    }

    /// The keyword or rule of an ignore comment at `offset`.
    pub fn part_at(&self, offset: usize) -> Option<IgnorePart<'a>> {
        let keywords = self.directives.iter().map(|it| (None, &it.keyword));
        let ignores = self.file.iter().chain(&self.lines);
        let (rule, ignore) = keywords
            .chain(ignores.map(|ignore| (Some(ignore.rule), ignore)))
            .find(|(_, ignore)| ignore.range.contains(&offset))?;
        Some(IgnorePart {
            rule,
            range: ignore.range.clone(),
            line: ignore.line(),
        })
    }

    /// Where a rule written at `offset` goes. `None` outside of the rules of a
    /// comment, and beside a rule without a comma in between. `source` is the
    /// text the ignores were read from.
    pub fn slot_at(&self, source: &'a str, offset: usize) -> Option<IgnoreSlot<'a>> {
        let mut directives = self.directives.iter();
        let Directive { keyword, end } =
            directives.find(|it| it.keyword.range.end < offset && offset <= it.end)?;
        let list = keyword.range.end;
        let (before, after) = (&source[list..offset], &source[offset..*end]);
        let (listed, before) = before.rsplit_once(',').unwrap_or(("", before));
        let (after, more) = after.split_once(',').unwrap_or((after, ""));
        let start = offset - before.trim_start().len();
        let end = offset + after.trim_end().len();
        // White space next to the offset is between it and a rule.
        let apart = source[start..end].contains(char::is_whitespace);
        if apart || start == list {
            return None;
        }
        let others = listed.split(',').chain(more.split(',')).map(str::trim);
        Some(IgnoreSlot {
            range: start..end,
            others: others.filter(|rule| !rule.is_empty()).collect(),
            line: keyword.line(),
        })
    }

    /// Forgets the rule written at `range`, as if the comment didn't name it.
    pub fn remove(&mut self, range: &Range<usize>) {
        self.file.retain(|ignore| ignore.range != *range);
        self.lines.retain(|ignore| ignore.range != *range);
    }

    /// Whether a comment silences a finding of `rule` starting at `start`.
    /// Only a `salp-ignore-file` silences a finding without a position.
    pub fn silence(&mut self, rule: &str, start: Option<usize>) -> bool {
        if is_syntax_rule(rule) {
            return false;
        }
        let mut silenced = false;
        for ignore in &mut self.file {
            silenced |= ignore.silence(rule);
        }
        if let Some(start) = start {
            let first = self
                .lines
                .partition_point(|ignore| ignore.covers.end < start);
            for ignore in &mut self.lines[first..] {
                if ignore.covers.start > start {
                    break;
                }
                silenced |= ignore.silence(rule);
            }
        }
        silenced
    }

    /// The ignores `pass` can judge that silenced none of the findings given
    /// to [`Ignores::silence`]. Call it once every finding of the pass was.
    /// `installed` holds the ids of the installed extensions, if known.
    pub fn unused(&self, pass: IgnorePass, installed: Option<&[String]>) -> Vec<UnusedIgnore> {
        let mut file = self.file.iter();
        if file.any(|ignore| ignore.matches(UNUSED_IGNORE_RULE)) {
            return Vec::new();
        }
        let mut unused = Vec::new();
        for ignore in self.file.iter().chain(&self.lines) {
            if !ignore.used && ignore.judged_by(pass, installed) {
                unused.push(UnusedIgnore {
                    range: ignore.range.clone(),
                    message: ignore.unused_message(installed),
                });
            }
        }
        unused
    }
}

/// The first line after the first of `comments` that holds more than comments,
/// and how many of them stand before it.
fn covered_line(
    source: &str,
    comments: &[Comment],
    line_break: fn(char) -> bool,
) -> (usize, Range<usize>) {
    let end = comments[0].span.end as usize;
    let mut content = end;
    let mut count = 0;
    for comment in comments {
        if count > 0 && comment.span.start as usize != content {
            break;
        }
        count += 1;
        content = comment.span.end as usize;
        content += source[content..].len() - source[content..].trim_start().len();
    }
    let line_start = source[end..content]
        .rmatch_indices(line_break)
        .next()
        .map_or(end, |(at, separator)| end + at + separator.len());
    let line_end = source[content..]
        .find(line_break)
        .map_or(source.len(), |at| content + at);
    (count, line_start..line_end)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ignores(source: &str) -> Ignores<'_> {
        Ignores::parse(source, &Trivia::slash_comments(source, b'"'))
    }

    fn at(source: &str, text: &str) -> Option<usize> {
        Some(source.find(text).unwrap())
    }

    #[test]
    fn covers_the_next_line_with_content() {
        let source =
            "{\n  // salp-ignore a/b, a/c: why, really\n  // note\n\n  \"x\": 1,\n  \"y\": 2\n}";
        let mut found = ignores(source);
        assert!(found.silence("a/b", at(source, "\"x\"")));
        assert!(found.silence("a/b", at(source, "1,")));
        assert!(!found.silence("a/b", at(source, "\"y\"")));
        assert!(!found.silence("a/d", at(source, "\"x\"")));
        assert!(!found.silence("a/b", None));
        let unused = found.unused(IgnorePass::Plugin, None);
        assert_eq!(unused.len(), 1);
        assert_eq!(&source[unused[0].range.clone()], "a/c");
        assert!(found.unused(IgnorePass::Language, None).is_empty());
    }

    #[test]
    fn block_comments_cover_content_after_them_on_their_line() {
        let source = "{ \"w\": 0, /* salp-ignore a/b */ \"x\": 1,\r\n\"y\": 2 }";
        let mut found = ignores(source);
        assert!(!found.silence("a/b", at(source, "\"w\"")));
        assert!(found.silence("a/b", at(source, "\"x\"")));
        assert!(!found.silence("a/b", at(source, "\"y\"")));
    }

    #[test]
    fn ignores_that_follow_each_other_cover_the_same_line() {
        let source = "// salp-ignore a/b\n/* salp-ignore a/c */ /* salp-ignore a/d */ x\n\
                      // salp-ignore a/e\ny";
        let mut found = ignores(source);
        for rule in ["a/b", "a/c", "a/d"] {
            assert!(!found.silence(rule, at(source, "y")), "{rule}");
            assert!(found.silence(rule, at(source, "x")), "{rule}");
        }
        assert!(!found.silence("a/c", at(source, "/* salp-ignore a/c")));
        assert!(!found.silence("a/e", at(source, "x")));
        assert!(found.silence("a/e", at(source, "y")));
    }

    #[test]
    fn plugin_syntax_findings_cannot_be_silenced() {
        let source = "// salp-ignore-file demo/syntax\n{}";
        let mut found = ignores(source);
        assert!(!found.silence("demo/syntax", None));
        let unused = found.unused(IgnorePass::Plugin, None);
        assert_eq!(unused.len(), 1);
        assert!(unused[0].message.contains("can't be ignored"));

        let source = "// salp-ignore demo/*\n{}";
        let mut found = ignores(source);
        assert!(!found.silence("demo/syntax", at(source, "{")));
        assert!(found.silence("demo/style", at(source, "{")));
    }

    #[test]
    fn groups_match_their_rules_only() {
        let source = "/**\n * salp-ignore-file a/*\n * salp-ignore *\n */\nx";
        let mut found = ignores(source);
        assert!(found.silence("a/b", None));
        assert!(found.silence("a/b/c", at(source, "x")));
        assert!(!found.silence("ab/c", at(source, "x")));
        let unused = found.unused(IgnorePass::Language, None);
        assert_eq!(unused.len(), 1);
        assert_eq!(&source[unused[0].range.clone()], "*");
    }

    #[test]
    fn malformed_ignores_silence_nothing_and_say_why() {
        for (source, message) in [
            ("// salp-ignore\nx", "Name the rule"),
            ("// salp-ignore: because\nx", "Name the rule"),
            ("// salp-ignore , \nx", "Name the rule"),
            (
                "// salp-ignore std/asset/unreferenced\nx",
                "Use `salp-ignore-file",
            ),
            (
                "// salp-ignore std/lang/unlisted-locale\nx",
                "Use `salp-ignore-file",
            ),
            (
                "// salp-ignore std/check/unused-ignore\nx",
                "Use `salp-ignore-file",
            ),
            ("// salp-ignore std/*\nx", "on the next line"),
            ("// salp-ignore a/b because\nx", "Separate rules"),
            ("// salp-ignore unknown-query\nx", "not a rule id"),
            ("// salp-ignore std/json/syntax\nx", "can't be ignored"),
            ("// salp-ignore std/a/b\nx", "on the next line"),
            ("// salp-ignore-file std/a/b\nx", "in this file"),
        ] {
            let unused = ignores(source).unused(IgnorePass::Language, None);
            assert_eq!(unused.len(), 1, "{source}");
            assert!(unused[0].message.contains(message), "{unused:?}");
        }
    }

    #[test]
    fn either_pass_judges_ignores_for_missing_extensions() {
        let installed = ["todo".to_owned()];
        let judge = |rule: &str, pass, installed: Option<&[String]>| {
            let source = format!("// salp-ignore {rule}\nx");
            let unused = ignores(&source).unused(pass, installed);
            unused.into_iter().next().map(|unused| unused.message)
        };
        for (rule, message) in [
            ("molang/unknown-query", "mean `std/molang/unknown-query`?"),
            ("molang/*", "mean `std/molang/*`?"),
            ("sdt/molang/parsed", "mean `std/molang/parsed`?"),
            ("json/syntax", "`json` is installed. Remove"),
            (
                "typescript/acquisition",
                "`typescript` is installed. Remove",
            ),
            ("tood/no-todo", "`tood` is installed. Remove"),
        ] {
            let found = judge(rule, IgnorePass::Language, Some(&installed)).unwrap();
            assert!(found.contains(message), "{found}");
            let incomplete = judge(rule, IgnorePass::IncompleteLanguage, Some(&installed));
            assert_eq!(incomplete.as_ref(), Some(&found));
            let plugin = judge(rule, IgnorePass::Plugin, Some(&installed));
            assert_eq!(plugin, Some(found));
            // Without a list, only the extension pass can tell.
            assert_eq!(judge(rule, IgnorePass::Language, None), None);
            assert!(judge(rule, IgnorePass::Plugin, None).is_some());
        }
        let rule = "todo/no-tood";
        assert_eq!(judge(rule, IgnorePass::Language, Some(&installed)), None);
        assert!(judge(rule, IgnorePass::Plugin, Some(&installed)).is_some());
    }

    #[test]
    fn unused_reports_can_be_turned_off_for_a_file() {
        let source = "// salp-ignore-file std/check/unused-ignore\n// salp-ignore std/a/b\nx";
        assert!(ignores(source)
            .unused(IgnorePass::Language, None)
            .is_empty());
    }

    #[test]
    fn a_rule_can_be_written_behind_the_keyword_and_commas() {
        // The caret is at `|`, and `[` and `]` are around what a rule replaces.
        for (marked, others) in [
            ("// salp-ignore [|]\nx", vec![]),
            ("// salp-ignore [std/mo|lang]\r\nx", vec![]),
            ("// salp-ignore a/b,[|], c/d : why\nx", vec!["a/b", "c/d"]),
            ("// salp-ignore a/b, [c|]: why\nx", vec!["a/b"]),
            ("/* salp-ignore-file [a/|] */ x", vec![]),
            ("/* salp-ignore [|]", vec![]),
        ] {
            let text = marked.replace(['[', ']'], "");
            let offset = text.find('|').unwrap();
            let source = text.replace('|', "");
            let start = marked.find('[').unwrap();
            let end = marked.find(']').unwrap() - 2;
            let slot = ignores(&source).slot_at(&source, offset).expect(marked);
            assert_eq!(slot.range, start..end, "{marked}");
            assert_eq!(slot.others, others, "{marked}");
            assert_eq!(slot.line.is_none(), marked.contains("-file"), "{marked}");
        }
        for marked in [
            "// salp-ig|nore a/b\nx",
            "// salp-ignore|\nx",
            "// salp-ignore/|\nx",
            "// salp-ignore a/b |\nx",
            "// salp-ignore | a/b\nx",
            "// salp-ignore a/b beca|use\nx",
            "// salp-ignore a/b: wh|y\nx",
            "// salp-ignore a/b\nx|",
        ] {
            let offset = marked.find('|').unwrap();
            let source = marked.replace('|', "");
            assert_eq!(ignores(&source).slot_at(&source, offset), None, "{marked}");
        }
    }

    #[test]
    fn the_part_at_a_position_is_its_keyword_or_rule() {
        let source = "// salp-ignore a/b, a/*: why\nx\n// salp-ignore-file a/c";
        let ignores = ignores(source);
        let part = |text: &str| {
            let part = ignores.part_at(at(source, text).unwrap())?;
            Some((part.rule, &source[part.range], part.line))
        };
        let x = at(source, "x\n").unwrap();
        assert_eq!(
            part("salp-ignore a"),
            Some((None, "salp-ignore", Some(x..x + 1)))
        );
        assert_eq!(part("a/b"), Some((Some("a/b"), "a/b", Some(x..x + 1))));
        assert_eq!(part("a/*"), Some((Some("a/*"), "a/*", Some(x..x + 1))));
        assert_eq!(part("a/c"), Some((Some("a/c"), "a/c", None)));
        for nothing in ["// ", ", a", "why", "x\n"] {
            assert_eq!(part(nothing), None, "{nothing}");
        }
    }

    #[test]
    fn ignores_of_project_wide_rules_are_not_judged() {
        let source = "// salp-ignore-file std/asset/unreferenced\nx";
        assert!(ignores(source)
            .unused(IgnorePass::Language, None)
            .is_empty());
    }

    #[test]
    fn prose_and_strings_are_not_ignores() {
        assert!(ignores("// salp-ignored a/b\nx").is_empty());
        assert!(ignores("// use salp-ignore a/b\nx").is_empty());
        assert!(ignores("\"// salp-ignore a/b\"\nx").is_empty());
        let source = "// salp-ignore a/b: unlike salp-ignore a/c\nx";
        assert!(ignores(source).silence("a/b", at(source, "x")));
        assert!(!ignores(source).silence("a/c", at(source, "x")));
    }
}
