use camino::Utf8Path;
use globset::{Glob, GlobSet, GlobSetBuilder};
use regex::{Regex, RegexBuilder};

pub use salp_protocol::{SearchDocument, SearchMatch, SearchQuery, SourceReplacement};

/// Search validation failures retain their semantic codes across host transports.
#[derive(Debug, thiserror::Error, miette::Diagnostic)]
pub enum SearchError {
    #[error("stale search revision: expected {expected}, live {live}")]
    StaleRevision { expected: u64, live: u64 },
    #[error("search pattern must not be empty")]
    EmptyPattern,
    #[error("invalid search pattern: {0}")]
    InvalidPattern(#[source] regex::Error),
    #[error("invalid glob `{glob}`: {cause}")]
    InvalidGlob {
        glob: String,
        #[source]
        cause: globset::Error,
    },
    #[error("invalid glob set: {0}")]
    InvalidGlobSet(#[source] globset::Error),
}

impl From<SearchError> for salp_protocol::HostError {
    fn from(value: SearchError) -> Self {
        use salp_protocol::{ErrorCode, HostError};
        let code = match &value {
            SearchError::StaleRevision { .. } => ErrorCode::StaleRevision,
            _ => ErrorCode::InvalidInput,
        };
        let error = HostError::new(code, value.to_string());
        match std::error::Error::source(&value) {
            Some(cause) => error.with_causes([cause.to_string()]),
            None => error,
        }
    }
}

type Result<T> = std::result::Result<T, SearchError>;

/// Bound each result even when a regex matches most of a minified source line.
const MAX_PREVIEW_BYTES: usize = 1024;
const PREVIEW_PREFIX_BYTES: usize = 128;
const PREVIEW_SUFFIX_BYTES: usize = 640;

fn preview(
    line: &str,
    found: std::ops::Range<usize>,
    column: usize,
) -> (String, Option<usize>, Option<bool>) {
    if line.len() <= MAX_PREVIEW_BYTES {
        return (line.to_owned(), None, None);
    }
    let mut start = found.start.saturating_sub(PREVIEW_PREFIX_BYTES);
    while !line.is_char_boundary(start) {
        start += 1;
    }
    let mut end = found
        .end
        .saturating_add(PREVIEW_SUFFIX_BYTES)
        .min(start.saturating_add(MAX_PREVIEW_BYTES))
        .min(line.len());
    while !line.is_char_boundary(end) {
        end -= 1;
    }
    let origin = column - line[start..found.start].encode_utf16().count();
    (
        line[start..end].to_owned(),
        Some(origin),
        (end < line.len()).then_some(true),
    )
}

/// Reject searches whose expected revision no longer matches the live workspace.
pub fn assert_search_revision(query: &SearchQuery, live_revision: u64) -> Result<()> {
    if let Some(expected) = query.expected_revision {
        if expected != live_revision {
            return Err(SearchError::StaleRevision {
                expected,
                live: live_revision,
            });
        }
    }
    Ok(())
}

/// Search immutable effective sources. All positions use editor UTF-16 units.
pub fn find_in_documents(
    documents: &[SearchDocument],
    query: &SearchQuery,
    live_revision: u64,
) -> Result<Vec<SearchMatch>> {
    assert_search_revision(query, live_revision)?;
    find_in_text_sources(
        documents
            .iter()
            .map(|document| (document.path.as_str(), document.source.as_str())),
        query,
    )
}

/// Search `(path, text)` pairs, such as the text of `salp_source::SourceFile`
/// inputs.
pub fn find_in_text_sources<'a>(
    sources: impl IntoIterator<Item = (&'a str, &'a str)>,
    query: &SearchQuery,
) -> Result<Vec<SearchMatch>> {
    find_in_sources(sources, query)
}

impl crate::SourceSnapshot {
    /// Search this captured revision without allocating copies of source text.
    pub fn find(&self, query: &SearchQuery) -> Result<Vec<SearchMatch>> {
        assert_search_revision(query, self.revision)?;
        find_in_sources(
            self.sources()
                .iter()
                .filter_map(|(path, source)| source.text().map(|text| (path.as_str(), text))),
            query,
        )
    }
}

/// Compiled once per query; path filtering can run before filesystem reads.
pub struct SearchMatcher {
    pattern: Regex,
    /// No match can span or see a line break, so texts are searched as a whole
    /// and only lines with a match are looked at.
    within_lines: bool,
    includes: Option<GlobSet>,
    excludes: Option<GlobSet>,
}
impl SearchMatcher {
    pub fn new(query: &SearchQuery) -> Result<Self> {
        Ok(Self {
            pattern: compile_pattern(query)?,
            // Line breaks are no word characters, so `\b` takes them for the
            // end of a text.
            within_lines: !query.regex && !query.pattern.contains(['\r', '\n']),
            includes: compile_globs(&query.include_globs)?,
            excludes: compile_globs(&query.exclude_globs)?,
        })
    }
    pub fn includes_path(&self, path: &Utf8Path) -> bool {
        searched_path(path, self.includes.as_ref(), self.excludes.as_ref())
    }
    pub fn find<'a>(
        &self,
        sources: impl IntoIterator<Item = (&'a str, &'a str)>,
    ) -> Vec<SearchMatch> {
        self.find_cancellable(sources, || Ok::<_, std::convert::Infallible>(()))
            .unwrap()
    }

    /// Search with cooperative cancellation. An error discards partial matches;
    /// callers can supersede expensive work without publishing incomplete results.
    pub fn find_cancellable<'a, E: Send>(
        &self,
        sources: impl IntoIterator<Item = (&'a str, &'a str)>,
        check: impl Fn() -> std::result::Result<(), E> + Sync,
    ) -> std::result::Result<Vec<SearchMatch>, E> {
        let sources = sources.into_iter().collect::<Vec<_>>();
        #[cfg(feature = "native")]
        if sources
            .iter()
            .map(|(_, source)| source.len())
            .sum::<usize>()
            >= PARALLEL_BYTES
        {
            use rayon::prelude::*;
            let found = sources
                .par_chunks(64)
                // Threads that share a regex wait for each other's scratch space.
                .map_init(
                    || self.pattern.clone(),
                    |pattern, chunk| {
                        let mut matches = Vec::new();
                        for &(path, source) in chunk {
                            self.find_in_source(pattern, path, source, &check, &mut matches)?;
                        }
                        Ok(matches)
                    },
                )
                .collect::<std::result::Result<Vec<_>, E>>()?;
            check()?;
            return Ok(found.into_iter().flatten().collect());
        }
        let mut matches = Vec::new();
        for (path, source) in sources {
            self.find_in_source(&self.pattern, path, source, &check, &mut matches)?;
        }
        check()?;
        Ok(matches)
    }

    fn find_in_source<E>(
        &self,
        pattern: &Regex,
        path: &str,
        source: &str,
        check: &impl Fn() -> std::result::Result<(), E>,
        matches: &mut Vec<SearchMatch>,
    ) -> std::result::Result<(), E> {
        check()?;
        if !self.includes_path(Utf8Path::new(path)) {
            return Ok(());
        }
        if !self.within_lines {
            if source.contains('\0') {
                return Ok(());
            }
            for (index, text) in source.lines().enumerate() {
                check()?;
                let mut line = MatchedLine::new(index + 1, text);
                for found in pattern.find_iter(text) {
                    check()?;
                    matches.push(line.add(path, found.range()));
                }
            }
            return Ok(());
        }
        let mut number = 1;
        let mut start = 0;
        let mut line: Option<MatchedLine> = None;
        for found in pattern.find_iter(source) {
            check()?;
            if line.is_none() && source.contains('\0') {
                return Ok(());
            }
            let skipped = &source[start..found.start()];
            let line = match &mut line {
                Some(line) if found.start() < start + line.text.len() => line,
                line => {
                    if let Some(end) = skipped.rfind('\n') {
                        number += skipped.matches('\n').count();
                        start += end + 1;
                    }
                    let text = source[start..].lines().next().unwrap_or_default();
                    line.insert(MatchedLine::new(number, text))
                }
            };
            matches.push(line.add(path, found.start() - start..found.end() - start));
        }
        Ok(())
    }
}

/// Texts of this many bytes in total are searched on all cores.
#[cfg(feature = "native")]
const PARALLEL_BYTES: usize = 256 * 1024;

/// A line whose matches are added from left to right.
struct MatchedLine<'a> {
    number: usize,
    text: &'a str,
    end: usize,
    end_column: usize,
}
impl<'a> MatchedLine<'a> {
    fn new(number: usize, text: &'a str) -> Self {
        Self {
            number,
            text,
            end: 0,
            end_column: 1,
        }
    }

    fn add(&mut self, path: &str, found: std::ops::Range<usize>) -> SearchMatch {
        // Regex matches are ordered, nonoverlapping UTF-8 boundaries.
        // Advance once through each line instead of rescanning every
        // prefix twice (quadratic on minified JSON with many hits).
        let units = |range: std::ops::Range<usize>| self.text[range].encode_utf16().count();
        let column = self.end_column + units(self.end..found.start);
        self.end_column = column + units(found.clone());
        self.end = found.end;
        let (preview, preview_start_column, preview_truncated_end) =
            preview(self.text, found, column);
        SearchMatch {
            path: path.to_owned(),
            line: self.number,
            column,
            end_column: self.end_column,
            preview,
            preview_start_column,
            preview_truncated_end,
        }
    }
}

fn find_in_sources<'a>(
    sources: impl IntoIterator<Item = (&'a str, &'a str)>,
    query: &SearchQuery,
) -> Result<Vec<SearchMatch>> {
    Ok(SearchMatcher::new(query)?.find(sources))
}

/// Plan replacements without writing storage or mutating document state.
pub fn plan_source_replacements(
    documents: &[SearchDocument],
    query: &SearchQuery,
    replacement: &str,
    live_revision: u64,
) -> Result<Vec<SourceReplacement>> {
    assert_search_revision(query, live_revision)?;
    plan_replacements_in_sources(
        documents
            .iter()
            .map(|document| (document.path.as_str(), document.source.as_str())),
        query,
        replacement,
    )
}

impl crate::SourceSnapshot {
    pub fn plan_replacements(
        &self,
        query: &SearchQuery,
        replacement: &str,
    ) -> Result<Vec<SourceReplacement>> {
        assert_search_revision(query, self.revision)?;
        plan_replacements_in_sources(
            self.sources()
                .iter()
                .filter_map(|(path, source)| source.text().map(|text| (path.as_str(), text))),
            query,
            replacement,
        )
    }
}

fn plan_replacements_in_sources<'a>(
    sources: impl IntoIterator<Item = (&'a str, &'a str)>,
    query: &SearchQuery,
    replacement: &str,
) -> Result<Vec<SourceReplacement>> {
    let matcher = SearchMatcher::new(query)?;
    let mut edits = Vec::new();
    for (path, source) in sources {
        if source.contains('\0') || !matcher.includes_path(Utf8Path::new(path)) {
            continue;
        }
        let mut replacements = 0;
        let mut after = String::new();
        let mut start = 0;
        // Match exactly the same slices as find_in_source, copying the
        // untouched spans (including each original line ending) verbatim.
        let mut replace = |text: &str, offset: usize| {
            for captures in matcher.pattern.captures_iter(text) {
                let found = captures.get(0).expect("whole match");
                after.push_str(&source[start..offset + found.start()]);
                if query.regex {
                    captures.expand(replacement, &mut after);
                } else {
                    after.push_str(replacement);
                }
                start = offset + found.end();
                replacements += 1;
            }
        };
        if matcher.within_lines {
            replace(source, 0);
        } else {
            let mut offset = 0;
            for segment in source.split_inclusive('\n') {
                replace(segment.lines().next().unwrap_or_default(), offset);
                offset += segment.len();
            }
        }
        if replacements == 0 {
            continue;
        }
        after.push_str(&source[start..]);
        if after != source {
            edits.push(SourceReplacement {
                path: path.to_owned(),
                before: source.to_owned(),
                after,
                replacements,
            });
        }
    }
    Ok(edits)
}

fn compile_pattern(query: &SearchQuery) -> Result<Regex> {
    if query.pattern.is_empty() {
        return Err(SearchError::EmptyPattern);
    }
    let pattern = if query.regex {
        query.pattern.clone()
    } else {
        regex::escape(&query.pattern)
    };
    let pattern = if query.whole_word {
        format!(r"\b(?:{pattern})\b")
    } else {
        pattern
    };
    RegexBuilder::new(&pattern)
        .case_insensitive(!query.case_sensitive)
        .build()
        .map_err(SearchError::InvalidPattern)
}

fn compile_globs(globs: &[String]) -> Result<Option<GlobSet>> {
    if globs.is_empty() {
        return Ok(None);
    }
    let mut builder = GlobSetBuilder::new();
    for glob in globs {
        builder.add(Glob::new(glob).map_err(|cause| SearchError::InvalidGlob {
            glob: glob.clone(),
            cause,
        })?);
    }
    builder
        .build()
        .map(Some)
        .map_err(SearchError::InvalidGlobSet)
}

fn searched_path(path: &Utf8Path, includes: Option<&GlobSet>, excludes: Option<&GlobSet>) -> bool {
    let path = path.as_std_path();
    includes.is_none_or(|set| set.is_match(path)) && !excludes.is_some_and(|set| set.is_match(path))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn documents() -> Vec<SearchDocument> {
        vec![SearchDocument {
            path: "BP/a.txt".into(),
            source: "😀foo foo\nbar".into(),
        }]
    }

    #[test]
    fn source_search_uses_utf16_and_terminates_for_zero_width_matches() {
        let matches = find_in_documents(
            &documents(),
            &SearchQuery {
                pattern: "foo".into(),
                ..Default::default()
            },
            0,
        )
        .unwrap();
        assert_eq!((matches[0].column, matches[0].end_column), (3, 6));
        let zero = find_in_documents(
            &documents(),
            &SearchQuery {
                pattern: "^".into(),
                regex: true,
                ..Default::default()
            },
            0,
        )
        .unwrap();
        assert_eq!(zero.len(), 2);
        assert!(find_in_documents(&documents(), &SearchQuery::default(), 0).is_err());
    }

    #[test]
    fn forward_columns_match_prefix_scans_for_unicode_and_empty_regex_hits() {
        let source = format!(
            "😀éneedle𐐀needle\r\n{}\nlast 😀",
            "x😀é needle ".repeat(500)
        );
        for pattern in ["needle", "😀", "é", "(?:)", r"\b", "^|$"] {
            let query = SearchQuery {
                pattern: pattern.into(),
                regex: true,
                ..Default::default()
            };
            let matcher = SearchMatcher::new(&query).unwrap();
            let matches = matcher.find([("BP/unicode.json", source.as_str())]);
            let expected: Vec<_> = source
                .lines()
                .enumerate()
                .flat_map(|(line_index, line)| {
                    matcher.pattern.find_iter(line).map(move |found| {
                        (
                            line_index + 1,
                            line[..found.start()].encode_utf16().count() + 1,
                            line[..found.end()].encode_utf16().count() + 1,
                        )
                    })
                })
                .collect();
            let actual: Vec<_> = matches
                .into_iter()
                .map(|hit| {
                    assert_eq!(hit.path, "BP/unicode.json");
                    let line = source.lines().nth(hit.line - 1).unwrap();
                    let units: Vec<_> = line.encode_utf16().collect();
                    let preview_units: Vec<_> = hit.preview.encode_utf16().collect();
                    let origin = hit.preview_start_column.unwrap_or(1) - 1;
                    assert_eq!(preview_units, units[origin..origin + preview_units.len()]);
                    assert!(hit.preview.len() <= MAX_PREVIEW_BYTES);
                    assert_eq!(
                        hit.preview_truncated_end.unwrap_or(false),
                        origin + preview_units.len() < units.len()
                    );
                    assert!(hit.column > origin);
                    (hit.line, hit.column, hit.end_column)
                })
                .collect();
            assert_eq!(actual, expected, "pattern: {pattern}");
        }
    }

    #[test]
    fn whole_texts_and_single_lines_have_the_same_matches() {
        let pieces = [
            "foo",
            "Foo",
            "food",
            " ",
            "\n",
            "\r\n",
            "\r",
            "\n\n",
            "é",
            "😀",
            "_",
            "\"foo\"",
            "ſ",
            "long line with more than a few characters ",
        ];
        let mut state = 7u64;
        let mut next = |count: usize| {
            state = state.wrapping_mul(6364136223846793005).wrapping_add(1);
            (state >> 33) as usize % count
        };
        let mut texts = (0..2_000)
            .map(|_| (0..next(60)).map(|_| pieces[next(pieces.len())]).collect())
            .collect::<Vec<String>>();
        // Enough for several threads.
        texts.push("foo bar\n".repeat(40_000));
        texts.push("foo\0".into());
        let sources = || texts.iter().map(|text| ("BP/a.json", text.as_str()));
        for (pattern, whole_word, case_sensitive) in [
            ("foo", false, false),
            ("foo", true, true),
            ("s", false, false),
            ("\"foo\"", true, false),
            ("😀", false, true),
            ("o ", false, false),
            ("\r", false, false),
            ("foo\n", false, false),
        ] {
            let mut matcher = SearchMatcher::new(&SearchQuery {
                pattern: pattern.into(),
                whole_word,
                case_sensitive,
                ..Default::default()
            })
            .unwrap();
            let found = matcher.find(sources());
            matcher.within_lines = false;
            let by_line = sources()
                .flat_map(|source| matcher.find([source]))
                .collect::<Vec<_>>();
            assert_eq!(found, by_line, "pattern: {pattern:?}");
            assert_eq!(found.is_empty(), pattern.contains('\n'), "{pattern:?}");
        }
    }

    #[test]
    fn long_match_previews_are_bounded_without_changing_replacement_scope() {
        let source = format!("{}needle{}", "😀".repeat(10_000), "é".repeat(10_000));
        let documents = [SearchDocument {
            path: "long.txt".into(),
            source: source.clone(),
        }];
        for pattern in ["needle", ".+", "^", "$"] {
            let query = SearchQuery {
                pattern: pattern.into(),
                regex: true,
                ..Default::default()
            };
            let matches = find_in_documents(&documents, &query, 0).unwrap();
            assert_eq!(matches.len(), 1);
            let hit = &matches[0];
            assert!(hit.preview.len() <= MAX_PREVIEW_BYTES);
            assert!(hit.preview_start_column.is_some());
            if pattern == "needle" {
                assert_eq!((hit.column, hit.end_column), (20_001, 20_007));
                assert!(hit.preview.contains("needle"));
            }
            if pattern == ".+" {
                assert_eq!(hit.end_column, source.encode_utf16().count() + 1);
                assert_eq!(
                    plan_source_replacements(&documents, &query, "replacement", 0).unwrap()[0]
                        .after,
                    "replacement"
                );
            }
        }
    }

    #[test]
    fn cancellable_matching_never_returns_partial_results() {
        let matcher = SearchMatcher::new(&SearchQuery {
            pattern: "foo".into(),
            ..Default::default()
        })
        .unwrap();
        let checks = std::sync::atomic::AtomicUsize::new(1);
        let result = matcher.find_cancellable([("a.txt", "foo foo foo")], || {
            if checks.fetch_add(1, std::sync::atomic::Ordering::Relaxed) == 4 {
                Err("superseded")
            } else {
                Ok(())
            }
        });
        assert_eq!(result.unwrap_err(), "superseded");
        assert_eq!(matcher.find([("a.txt", "foo foo foo")]).len(), 3);
    }

    #[test]
    fn invalid_search_input_preserves_codes_and_parser_causes() {
        let invalid_queries = [
            SearchQuery::default(),
            SearchQuery {
                pattern: "[".into(),
                regex: true,
                ..Default::default()
            },
            SearchQuery {
                pattern: "foo".into(),
                include_globs: vec!["[".into()],
                ..Default::default()
            },
            SearchQuery {
                pattern: "foo".into(),
                exclude_globs: vec!["[".into()],
                ..Default::default()
            },
        ];
        for (index, query) in invalid_queries.iter().enumerate() {
            for error in [
                find_in_documents(&documents(), query, 0).unwrap_err(),
                plan_source_replacements(&documents(), query, "new", 0).unwrap_err(),
            ] {
                let wire = salp_protocol::HostError::from(error);
                assert_eq!(wire.code, salp_protocol::ErrorCode::InvalidInput);
                assert_eq!(wire.causes.is_empty(), index == 0);
            }
        }
    }

    #[test]
    fn source_search_and_replace_enforce_globs() {
        let query = SearchQuery {
            pattern: "foo".into(),
            exclude_globs: vec!["**/*.txt".into()],
            ..Default::default()
        };
        assert!(find_in_documents(&documents(), &query, 0)
            .unwrap()
            .is_empty());
        assert!(plan_source_replacements(&documents(), &query, "new", 0)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn replacement_plans_match_only_the_lines_search_found() {
        let docs = [SearchDocument {
            path: "a.txt".into(),
            source: "foo\r\nfoo\n".into(),
        }];
        let query = SearchQuery {
            pattern: "^(foo)$".into(),
            regex: true,
            ..Default::default()
        };
        let found = find_in_documents(&docs, &query, 0).unwrap();
        assert_eq!(found.len(), 2);
        let plan = plan_source_replacements(&docs, &query, "$1!", 0).unwrap();
        assert_eq!(plan.len(), 1);
        assert_eq!(plan[0].replacements, found.len());
        assert_eq!(plan[0].after, "foo!\r\nfoo!\n");
        for (regex, pattern) in [(true, r"foo\s+foo"), (false, "foo\r\nfoo")] {
            let query = SearchQuery {
                pattern: pattern.into(),
                regex,
                ..Default::default()
            };
            assert!(find_in_documents(&docs, &query, 0).unwrap().is_empty());
            assert!(plan_source_replacements(&docs, &query, "changed", 0)
                .unwrap()
                .is_empty());
        }
    }

    #[test]
    fn only_patterns_fill_in_groups_of_the_replacement() {
        let documents = [SearchDocument {
            path: "a.txt".into(),
            source: "cost: 5".into(),
        }];
        let replaced = |pattern: &str, regex: bool| {
            let query = SearchQuery {
                pattern: pattern.into(),
                regex,
                ..SearchQuery::default()
            };
            plan_source_replacements(&documents, &query, "$1 $name $$", 0).unwrap()[0]
                .after
                .clone()
        };
        assert_eq!(replaced("cost", false), "$1 $name $$: 5");
        assert_eq!(replaced("(?<name>cost)", true), "cost cost $: 5");
    }

    #[test]
    fn replacements_preserve_unsaved_contents_and_never_mutate_the_snapshot() {
        let docs = documents();
        let plan = plan_source_replacements(
            &docs,
            &SearchQuery {
                pattern: "foo".into(),
                ..Default::default()
            },
            "new",
            0,
        )
        .unwrap();
        assert_eq!(plan[0].before, docs[0].source);
        assert_eq!(plan[0].after, "😀new new\nbar");
        assert_eq!(plan[0].replacements, 2);
        assert_eq!(docs[0].source, "😀foo foo\nbar");
    }

    #[test]
    fn search_rejects_stale_expected_revision() {
        let query = SearchQuery {
            pattern: "foo".into(),
            expected_revision: Some(3),
            ..Default::default()
        };
        let err = find_in_documents(&documents(), &query, 4).unwrap_err();
        assert!(matches!(
            err,
            SearchError::StaleRevision {
                expected: 3,
                live: 4
            }
        ));
        let wire = salp_protocol::HostError::from(err);
        assert_eq!(wire.code, salp_protocol::ErrorCode::StaleRevision);
        assert!(plan_source_replacements(&documents(), &query, "x", 4).is_err());
        assert!(find_in_documents(&documents(), &query, 3).is_ok());
    }
}

#[cfg(test)]
mod snapshot_search_tests {
    use super::*;
    use crate::{SourceContent, WorkspaceSources};
    use salp_fs::PathKey;
    use std::collections::BTreeMap;

    #[test]
    fn search_reads_the_captured_revision_after_live_edits() {
        let workspace = WorkspaceSources::default();
        workspace.set_saved("a.txt".into(), Some("before".into()));
        let snapshot = workspace.snapshot(None);
        workspace.set_overlays(
            "editor",
            BTreeMap::from([(PathKey::from("a.txt"), SourceContent::from("after"))]),
        );
        let query = SearchQuery {
            pattern: "before".into(),
            ..Default::default()
        };
        assert_eq!(snapshot.find(&query).unwrap().len(), 1);
        let live = workspace.snapshot(Some("editor"));
        assert!(live.find(&query).unwrap().is_empty());
        let edits = snapshot.plan_replacements(&query, "replacement").unwrap();
        assert_eq!(edits[0].before, "before");
        assert_eq!(edits[0].after, "replacement");
        assert_eq!(live.source(Utf8Path::new("a.txt")), Some("after"));
    }
}
