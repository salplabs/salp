//! Arena-backed Minecraft Bedrock `.lang` documents.

pub use salp_syntax::Severity as LangIssueSeverity;
use salp_syntax::{Comment, CommentKind, Issue, IssueKind, Span, Trivia};
use std::{ops::Range, sync::Arc};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum LangIssueKind {
    Bom,
    MissingSeparator,
    EmptyKey,
    KeyWhitespace,
    DuplicateKey,
    TooLarge,
}
impl IssueKind for LangIssueKind {
    fn code(self) -> &'static str {
        match self {
            Self::Bom => "salp.lang.bom",
            Self::MissingSeparator => "salp.lang.missing_separator",
            Self::EmptyKey => "salp.lang.empty_key",
            Self::KeyWhitespace => "salp.lang.key_whitespace",
            Self::DuplicateKey => "salp.lang.duplicate_key",
            Self::TooLarge => "salp.lang.too_large",
        }
    }
    fn message(self) -> &'static str {
        match self {
            Self::Bom => "Save language files as UTF-8 without a byte order mark.",
            Self::MissingSeparator => {
                "Expected `key=value`. Add an equals sign after the translation key."
            }
            Self::EmptyKey => "Translation keys cannot be empty.",
            Self::KeyWhitespace => "Translation keys should not contain whitespace.",
            Self::DuplicateKey => "Duplicate translation key; the last value wins.",
            Self::TooLarge => "Language document is larger than 4 GiB.",
        }
    }
    fn severity(self) -> LangIssueSeverity {
        match self {
            Self::MissingSeparator | Self::EmptyKey | Self::TooLarge => LangIssueSeverity::Error,
            _ => LangIssueSeverity::Warning,
        }
    }
}
pub type LangIssue = Issue<LangIssueKind>;

/// Four byte spans; an empty comment span denotes no inline comment.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(C)]
pub struct LangEntryRecord {
    pub key: Span,
    pub value: Span,
    pub line: Span,
    pub comment: Span,
}
const _: () = assert!(std::mem::size_of::<LangEntryRecord>() == 32);

/// A borrowed, Copy view of one entry. Text always refers to the document
/// source.
#[derive(Clone, Copy)]
pub struct LangEntry<'d> {
    document: &'d LangDocument,
    record: LangEntryRecord,
}

impl<'d> LangEntry<'d> {
    #[inline]
    pub fn key(self) -> &'d str {
        self.record.key.text(&self.document.source)
    }
    #[inline]
    pub fn value(self) -> &'d str {
        self.record.value.text(&self.document.source)
    }
    #[inline]
    pub fn key_span(self) -> Span {
        self.record.key
    }
    #[inline]
    pub fn value_span(self) -> Span {
        self.record.value
    }
    /// The inline translator comment, from its `#`.
    #[inline]
    pub fn comment_span(self) -> Option<Span> {
        (!self.record.comment.is_empty()).then_some(self.record.comment)
    }
    #[inline]
    pub fn key_range(self) -> Range<usize> {
        self.record.key.range()
    }
    #[inline]
    pub fn value_range(self) -> Range<usize> {
        self.record.value.range()
    }
    #[inline]
    pub fn line_range(self) -> Range<usize> {
        self.record.line.range()
    }
    #[inline]
    pub fn comment_range(self) -> Option<Range<usize>> {
        self.comment_span().map(Span::range)
    }
}

impl std::fmt::Debug for LangEntry<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LangEntry")
            .field("key", &self.key())
            .field("value", &self.value())
            .field("key_range", &self.key_range())
            .field("value_range", &self.value_range())
            .field("line_range", &self.line_range())
            .field("comment_range", &self.comment_range())
            .finish()
    }
}

impl PartialEq for LangEntry<'_> {
    fn eq(&self, other: &Self) -> bool {
        self.record == other.record && self.document.source == other.document.source
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LangDocument {
    source: Arc<str>,
    entries: Vec<LangEntryRecord>,
    issues: Vec<LangIssue>,
    trivia: Trivia,
    key_order: KeyOrder,
}

/// The entries' order by key, computed once, the first time it is read. It
/// derives from the entries, so it takes no part in equality, and a clone,
/// which may go on to change them, starts without it.
#[derive(Debug, Default)]
struct KeyOrder(std::sync::OnceLock<Box<[u32]>>);

impl KeyOrder {
    /// This order for a document whose keys are this one's.
    fn carried(&self) -> Self {
        let order = Self::default();
        if let Some(sorted) = self.0.get() {
            let _ = order.0.set(sorted.clone());
        }
        order
    }
}

impl Clone for KeyOrder {
    fn clone(&self) -> Self {
        Self::default()
    }
}

impl PartialEq for KeyOrder {
    fn eq(&self, _: &Self) -> bool {
        true
    }
}

impl Eq for KeyOrder {}
impl LangDocument {
    pub fn source(&self) -> &str {
        &self.source
    }
    pub fn source_arc(&self) -> &Arc<str> {
        &self.source
    }
    pub fn records(&self) -> &[LangEntryRecord] {
        &self.entries
    }
    pub fn issues(&self) -> &[LangIssue] {
        &self.issues
    }
    pub fn trivia(&self) -> &Trivia {
        &self.trivia
    }
    #[inline]
    pub fn len(&self) -> usize {
        self.entries.len()
    }
    #[inline]
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
    #[inline]
    pub fn entry(&self, index: usize) -> LangEntry<'_> {
        LangEntry {
            document: self,
            record: self.entries[index],
        }
    }
    pub fn entries(
        &self,
    ) -> impl DoubleEndedIterator<Item = LangEntry<'_>> + ExactSizeIterator + '_ {
        self.entries.iter().map(move |&record| LangEntry {
            document: self,
            record,
        })
    }

    /// Every entry's index, sorted by key; entries with one key keep their
    /// document order. Sorted once per document, so the index's cache data
    /// and the project's translations share one sort.
    pub fn key_order(&self) -> &[u32] {
        self.key_order.0.get_or_init(|| {
            let mut order: Box<[u32]> = (0..self.entries.len() as u32).collect();
            // By key, then index: the stable order, sorted unstably.
            order.sort_unstable_by(|&a, &b| {
                self.entry(a as usize)
                    .key()
                    .cmp(self.entry(b as usize).key())
                    .then(a.cmp(&b))
            });
            order
        })
    }
}

#[inline]
fn is_space(byte: u8) -> bool {
    byte.is_ascii_whitespace()
}

/// `char::is_whitespace`, with a byte fast path for ASCII keys.
#[inline]
fn has_whitespace(key: &str) -> bool {
    if key.is_ascii() {
        key.bytes()
            .any(|byte| matches!(byte, b' ' | b'\t' | b'\n' | 0x0b | 0x0c | b'\r'))
    } else {
        key.chars().any(char::is_whitespace)
    }
}

/// Parse a Bedrock language file without changing value whitespace. Inline
/// translator comments start at a tab followed by `#`; other hashes and
/// additional equals signs belong to the value.
pub fn parse(source: &str) -> LangDocument {
    LangDocument::parse(source)
}

impl LangDocument {
    pub fn parse(source: impl Into<Arc<str>>) -> Self {
        let source: Arc<str> = source.into();
        let mut document = LangDocument {
            source: Arc::clone(&source),
            ..Default::default()
        };
        if source.len() > u32::MAX as usize {
            document
                .issues
                .push(Issue::new(LangIssueKind::TooLarge, Span::empty(0)));
            return document;
        }
        let text: &str = &source;
        let bytes = text.as_bytes();
        // One SIMD pass sizes every buffer; most lines are entries.
        let lines = memchr::memchr_iter(b'\n', bytes).count() + 1;
        document.entries.reserve(lines);
        let mut seen =
            salp_syntax::FastSet::<&str>::with_capacity_and_hasher(lines, Default::default());
        let mut comments = Vec::new();
        let bom = text.starts_with('\u{feff}');
        if bom {
            document
                .issues
                .push(Issue::new(LangIssueKind::Bom, Span::new(0, 3)));
        }
        let span = |start: usize, end: usize| Span::new(start as u32, end as u32);

        let mut line_start = 0;
        while line_start < bytes.len() {
            let newline = memchr::memchr(b'\n', &bytes[line_start..]).map(|at| line_start + at);
            let next = newline.map_or(bytes.len(), |at| at + 1);
            let mut line_end = newline.unwrap_or(bytes.len());
            if line_end > line_start && bytes[line_end - 1] == b'\r' {
                line_end -= 1;
            }
            let content_start = if line_start == 0 && bom {
                3
            } else {
                line_start
            };
            line_start = next;

            let mut first = content_start;
            while first < line_end && is_space(bytes[first]) {
                first += 1;
            }
            if first == line_end {
                continue;
            }
            let mut last = line_end;
            while last > first && is_space(bytes[last - 1]) {
                last -= 1;
            }
            if bytes[first] == b'#' || bytes[first..].starts_with(b"//") {
                comments.push(Comment {
                    span: span(first, last),
                    kind: CommentKind::Line,
                });
                continue;
            }

            let Some(equals) =
                memchr::memchr(b'=', &bytes[content_start..line_end]).map(|at| content_start + at)
            else {
                document.issues.push(Issue::new(
                    LangIssueKind::MissingSeparator,
                    span(first, last),
                ));
                continue;
            };
            let mut key_end = equals;
            while key_end > first && is_space(bytes[key_end - 1]) {
                key_end -= 1;
            }
            let key_start = first.min(key_end);
            let comment_start = memchr::memmem::find(&bytes[equals + 1..line_end], b"\t#")
                .map(|offset| equals + 1 + offset);
            let value_end = comment_start.unwrap_or(line_end);
            let comment = match comment_start {
                Some(tab) => {
                    let comment = span(tab + 1, line_end);
                    comments.push(Comment {
                        span: comment,
                        kind: CommentKind::Line,
                    });
                    comment
                }
                None => Span::empty(0),
            };
            if key_start == key_end {
                document.issues.push(Issue::new(
                    LangIssueKind::EmptyKey,
                    span(equals, (equals + 1).min(bytes.len())),
                ));
                continue;
            }

            let key = &text[key_start..key_end];
            if has_whitespace(key) {
                document.issues.push(Issue::new(
                    LangIssueKind::KeyWhitespace,
                    span(key_start, key_end),
                ));
            }
            if !seen.insert(key) {
                document.issues.push(Issue::new(
                    LangIssueKind::DuplicateKey,
                    span(key_start, key_end),
                ));
            }
            document.entries.push(LangEntryRecord {
                key: span(key_start, key_end),
                value: span(equals + 1, value_end),
                line: span(content_start, line_end),
                comment,
            });
        }

        document.trivia = Trivia::from_comments(comments);
        document
    }
}

impl LangDocument {
    /// This document with `change` applied, producing `source`, by parsing
    /// only the edited line: the change lies within one entry's value (after
    /// its `=`) and adds or removes no line break. Every lang issue concerns
    /// a key or a line's structure, so such a change keeps them all; only
    /// the line's record and value comment are rebuilt, and later positions
    /// shift. `None` asks for a full parse.
    pub fn reparse(&self, source: Arc<str>, change: salp_syntax::TextChange) -> Option<Self> {
        let (start, old_end, new_end) = (
            change.start as usize,
            change.old_end as usize,
            change.new_end as usize,
        );
        let breaks = |text: &str| text.bytes().any(|byte| byte == b'\n' || byte == b'\r');
        if breaks(self.source.get(start..old_end)?) || breaks(source.get(start..new_end)?) {
            return None;
        }
        // The entry whose value holds the change.
        let index = self
            .entries
            .partition_point(|entry| entry.line.end < change.start);
        let entry = *self.entries.get(index)?;
        let equals = entry.key.end as usize + self.source[entry.key.end as usize..].find('=')?;
        if start <= equals || old_end > entry.line.end as usize {
            return None;
        }
        let delta = new_end as i64 - old_end as i64;
        let shift = |value: u32| (i64::from(value) + delta) as u32;
        // With its line break, or a `\r` in front of that would count as one.
        let raw = source.get(entry.line.start as usize..)?;
        let line = Self::parse(raw.split_inclusive('\n').next()?);
        let [record] = line.entries[..] else {
            return None;
        };
        let offset = entry.line.start;
        let place = |span: Span| Span::new(span.start + offset, span.end + offset);
        let record = LangEntryRecord {
            key: place(record.key),
            value: place(record.value),
            line: place(record.line),
            comment: if record.comment.is_empty() {
                record.comment
            } else {
                place(record.comment)
            },
        };
        if record.key != entry.key {
            return None;
        }
        let after = |span: Span| Span::new(shift(span.start), shift(span.end));
        let mut entries = Vec::with_capacity(self.entries.len());
        entries.extend_from_slice(&self.entries[..index]);
        entries.push(record);
        entries.extend(
            self.entries[index + 1..]
                .iter()
                .map(|entry| LangEntryRecord {
                    key: after(entry.key),
                    value: after(entry.value),
                    line: after(entry.line),
                    comment: if entry.comment.is_empty() {
                        entry.comment
                    } else {
                        after(entry.comment)
                    },
                }),
        );
        let issues = self
            .issues
            .iter()
            .map(|issue| {
                if issue.span.start >= entry.line.end {
                    Issue::new(issue.kind, after(issue.span))
                } else {
                    *issue
                }
            })
            .collect();
        let comments = self.trivia.comments();
        let split = comments.partition_point(|comment| comment.span.start < entry.line.start);
        let resume = comments.partition_point(|comment| comment.span.start < entry.line.end);
        let mut spliced = Vec::with_capacity(comments.len() + 1);
        spliced.extend_from_slice(&comments[..split]);
        spliced.extend(line.trivia.comments().iter().map(|comment| Comment {
            span: place(comment.span),
            ..*comment
        }));
        spliced.extend(comments[resume..].iter().map(|comment| Comment {
            span: after(comment.span),
            ..*comment
        }));
        Some(Self {
            source,
            entries,
            issues,
            trivia: Trivia::from_comments(spliced),
            // The edit changes one value: every key, and so their order,
            // stays.
            key_order: self.key_order.carried(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_order_sorts_by_key_keeping_file_order_of_one_key() {
        let source = "b=1\na=2\nc=3\na=4\n";
        let document = LangDocument::parse(source);
        let keys = |document: &LangDocument| {
            document
                .key_order()
                .iter()
                .map(|&at| {
                    let entry = document.entry(at as usize);
                    format!("{}={}", entry.key(), entry.value())
                })
                .collect::<Vec<_>>()
        };
        assert_eq!(keys(&document), ["a=2", "a=4", "b=1", "c=3"]);
        // A read order takes no part in equality, and a clone starts afresh.
        assert_eq!(document, LangDocument::parse(source));
        assert!(document.clone().key_order.0.get().is_none());
        // A value edit keeps every key, so its order carries over.
        let edited = "b=1\na=2\nc=33\na=4\n";
        let change = salp_syntax::TextChange::between(source, edited).unwrap();
        let reparsed = document.reparse(Arc::from(edited), change).unwrap();
        assert!(reparsed.key_order.0.get().is_some());
        assert_eq!(keys(&reparsed), ["a=2", "a=4", "b=1", "c=33"]);
    }

    #[test]
    fn edits_keep_carriage_returns_out_of_and_in_line_breaks() {
        for (old, new) in [
            ("a=b\r\r\nc=d\r\n", "a=bx\r\r\nc=d\r\n"),
            ("a=b\rX\nc=d", "a=b\r\nc=d"),
            ("a=b\rX", "a=b\r"),
        ] {
            let change = salp_syntax::TextChange::between(old, new).unwrap();
            let reparsed = parse(old).reparse(Arc::from(new), change).unwrap();
            assert_eq!(reparsed.records(), parse(new).records(), "{new:?}");
        }
    }

    #[test]
    fn parses_comments_equals_and_crlf_ranges() {
        let source = "# comment\r\ntile.demo=Demo=Block\r\n// other\r\n";
        let document = parse(source);
        assert_eq!(document.records().len(), 1);
        assert_eq!(document.entry(0).value(), "Demo=Block");
        assert_eq!(&source[document.entry(0).key_range()], "tile.demo");
        assert!(document.issues().is_empty());
    }

    #[test]
    fn preserves_values_and_separates_only_tab_delimited_comments() {
        let source = "## header\r\nkey=  😀 = #literal  \t### translator\r\nurl=https://example.test/#anchor\nempty=\t# note\n";
        let parsed = parse(source);
        assert_eq!(parsed.entry(0).value(), "  😀 = #literal  ");
        assert_eq!(
            &source[parsed.entry(0).value_range()],
            parsed.entry(0).value()
        );
        assert_eq!(
            &source[parsed.entry(0).comment_range().unwrap()],
            "### translator"
        );
        assert_eq!(parsed.entry(1).value(), "https://example.test/#anchor");
        assert_eq!(parsed.entry(2).value(), "");
        assert_eq!(parsed.trivia().comments().len(), 3);
        assert!(parsed.issues().is_empty());
    }

    #[test]
    fn bom_is_reported_without_corrupting_the_first_key() {
        let source = "\u{feff}key=Value\r\n";
        let parsed = parse(source);
        assert_eq!(parsed.entry(0).key(), "key");
        assert_eq!(parsed.entry(0).key_range(), 3..6);
        assert_eq!(parsed.issues()[0].code(), "salp.lang.bom");
        assert!(parse("\u{feff}").records().is_empty());
    }

    #[test]
    fn reports_malformed_empty_whitespace_and_duplicate_keys() {
        let document = parse("bad line\n =value\ntile.a=One\ntile.a=Two\n");
        assert!(document
            .issues()
            .iter()
            .any(|issue| issue.code() == "salp.lang.missing_separator"));
        assert!(document
            .issues()
            .iter()
            .any(|issue| issue.code() == "salp.lang.empty_key"));
        assert!(document
            .issues()
            .iter()
            .any(|issue| issue.code() == "salp.lang.duplicate_key"));
    }

    /// Value edits splice into the previous parse and agree with a full
    /// parse; other edits are left to a full parse.
    #[test]
    fn value_edits_splice_and_equal_full_parses() {
        let source = "\u{feff}## header\r\ntile.a.name=Alpha\r\nitem.b=Beta\t# note\r\nitem.b=Again\r\nbad line\r\n  spaced key = value\nlast=Value";
        let mut seed = 0x9e37_79b9_u64;
        let mut next = || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };
        let inserts = ["x", "=", "\t#", " ", "é", "#", ""];
        let (mut spliced, mut total) = (0, 0);
        for _ in 0..400 {
            let mut document = LangDocument::parse(source);
            for _ in 0..20 {
                let old = document.source().to_owned();
                let mut at = (next() % (old.len() as u64 + 1)) as usize;
                while !old.is_char_boundary(at) {
                    at -= 1;
                }
                let mut end = (at + (next() % 3) as usize).min(old.len());
                while !old.is_char_boundary(end) {
                    end += 1;
                }
                let mut text = old.clone();
                text.replace_range(at..end, inserts[(next() % inserts.len() as u64) as usize]);
                let Some(change) = salp_syntax::TextChange::between(&old, &text) else {
                    continue;
                };
                total += 1;
                let full = LangDocument::parse(text.as_str());
                match document.reparse(Arc::from(text.as_str()), change) {
                    Some(result) => {
                        spliced += 1;
                        assert_eq!(result.entries, full.entries, "{old:?} -> {text:?}");
                        assert_eq!(result.issues, full.issues, "{old:?} -> {text:?}");
                        assert_eq!(result.trivia, full.trivia, "{old:?} -> {text:?}");
                        document = result;
                    }
                    None => document = full,
                }
            }
        }
        assert!(spliced > total / 10, "{spliced} of {total}");
    }
}
