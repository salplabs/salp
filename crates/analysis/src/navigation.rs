//! Cross-file navigation for references and rename.
//!
//! Every lookup scans the committed sources for the needle and computes LSP
//! ranges only in files that contain it. Nothing is kept between lookups.

use lsp_types::{Location, Range};
use memchr::memmem::Finder;
use salp_text::LinePositions;

use crate::documents::{is_word_byte, word_starts_at, Language};
use crate::queries::{ProjectWorkspaceInput, SalpDatabase, SourceFile};

/// Every project location of `word` as a whole word.
pub(crate) fn word_locations(
    db: &SalpDatabase,
    workspace: ProjectWorkspaceInput,
    word: &str,
) -> Vec<Location> {
    if word.is_empty() || !word.bytes().all(is_word_byte) {
        return Vec::new();
    }
    let matcher = WordMatcher {
        finder: Finder::new(word),
    };
    locations(db, workspace, &matcher)
}

/// `.lang` keys and JSON string values equal to `key`.
pub(crate) fn translation_locations(
    db: &SalpDatabase,
    workspace: ProjectWorkspaceInput,
    key: &str,
) -> Vec<Location> {
    let short = [
        (b'"', '"'),
        (b'\\', '\\'),
        (b'/', '/'),
        (b'b', '\u{8}'),
        (b'f', '\u{c}'),
        (b'n', '\n'),
        (b'r', '\r'),
        (b't', '\t'),
    ];
    let short = short
        .into_iter()
        .filter(|(_, spelled)| key.contains(*spelled));
    let matcher = TranslationMatcher {
        key,
        finder: Finder::new(key),
        escapes: short.fold(0, |bits, (escape, _)| bits | 1 << escape),
    };
    locations(db, workspace, &matcher)
}

/// Files a thread takes at a time, about half a megabyte of text.
#[cfg(not(target_arch = "wasm32"))]
const PAGE: usize = 256;
#[cfg(not(target_arch = "wasm32"))]
const MAX_THREADS: usize = 8;
/// With fewer files for each, starting the threads takes longer than they save.
#[cfg(not(target_arch = "wasm32"))]
const MIN_THREAD_FILES: usize = 2048;

/// Matches in project file order.
fn locations(
    db: &SalpDatabase,
    workspace: ProjectWorkspaceInput,
    matcher: &dyn FileMatcher,
) -> Vec<Location> {
    let files = workspace.files(db);
    let root = workspace.root_uri(db);
    let scan = |files: &[SourceFile]| {
        let mut found = Vec::new();
        for &file in files {
            scan_file(db, root, file, matcher, &mut found);
        }
        found
    };
    #[cfg(not(target_arch = "wasm32"))]
    {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let threads = std::thread::available_parallelism()
            .map_or(1, |count| count.get())
            .min(MAX_THREADS)
            .min(files.len() / MIN_THREAD_FILES);
        if threads > 1 {
            let next = AtomicUsize::new(0);
            let work = || {
                let mut pages = Vec::new();
                loop {
                    let page = next.fetch_add(1, Ordering::Relaxed);
                    let Some(files) = files.chunks(PAGE).nth(page) else {
                        return pages;
                    };
                    let found = scan(files);
                    if !found.is_empty() {
                        pages.push((page, found));
                    }
                }
            };
            let mut pages = std::thread::scope(|scope| {
                let others = (1..threads).map(|_| scope.spawn(work)).collect::<Vec<_>>();
                let mut pages = work();
                for other in others {
                    pages.extend(other.join().expect("search thread"));
                }
                pages
            });
            pages.sort_unstable_by_key(|(page, _)| *page);
            return pages.into_iter().flat_map(|(_, found)| found).collect();
        }
    }
    scan(files)
}

fn scan_file(
    db: &SalpDatabase,
    root: &str,
    file: SourceFile,
    matcher: &dyn FileMatcher,
    found: &mut Vec<Location>,
) {
    let source = file.revision(db);
    if !matcher.may_match(source) {
        return;
    }
    let uri = crate::workspace::join_workspace_uri(root, file.path(db));
    let language = Language::detect(&uri, "");
    if !language.is_supported() {
        return;
    }
    let ranges = matcher.ranges(db, file, language, source);
    if ranges.is_empty() {
        return;
    }
    if let Ok(uri) = uri.parse::<lsp_types::Uri>() {
        found.extend(
            ranges
                .into_iter()
                .map(|range| Location::new(uri.clone(), range)),
        );
    }
}

/// Ranges of a needle in one supported file; empty when it does not occur.
trait FileMatcher: Sync {
    /// A cheap check of the text; files that fail it have no matches.
    fn may_match(&self, source: &str) -> bool;
    /// Matches in `source`, the text of `file`.
    fn ranges(
        &self,
        db: &SalpDatabase,
        file: SourceFile,
        language: Language,
        source: &str,
    ) -> Vec<Range>;
}

/// Occurrences of a word as a maximal run of word bytes.
struct WordMatcher<'a> {
    finder: Finder<'a>,
}

impl FileMatcher for WordMatcher<'_> {
    fn may_match(&self, source: &str) -> bool {
        self.finder.find(source.as_bytes()).is_some()
    }

    fn ranges(
        &self,
        _db: &SalpDatabase,
        _file: SourceFile,
        language: Language,
        source: &str,
    ) -> Vec<Range> {
        let bytes = source.as_bytes();
        let len = self.finder.needle().len();
        let mut positions = LinePositions::new(source);
        let mut ranges = Vec::new();
        // Matches lie inside one run of word bytes, so a whole-word match
        // never overlaps a rejected one and non-overlapping search suffices.
        for start in self.finder.find_iter(bytes) {
            let end = start + len;
            let before = word_starts_at(language, bytes, start);
            let after = end == bytes.len() || !is_word_byte(bytes[end]);
            if before && after {
                ranges.push(positions.byte_range_to_lsp(start..end));
            }
        }
        ranges
    }
}

/// `.lang` keys and decoded JSON string values equal to a key.
struct TranslationMatcher<'a> {
    key: &'a str,
    finder: Finder<'a>,
    /// The short escapes that spell a character of the key, a bit for each
    /// letter after the backslash.
    escapes: u128,
}

impl TranslationMatcher<'_> {
    /// Whether an escape in `source` spells a character of the key, so that
    /// a JSON string can equal the key without containing it. Backslashes
    /// outside strings cannot shift the pairs: a quote or a line end always
    /// follows them before the next string starts.
    fn may_be_escaped(&self, source: &str) -> bool {
        let bytes = source.as_bytes();
        if self.key.contains(char::REPLACEMENT_CHARACTER) {
            // Every malformed escape reads as this one.
            return memchr::memchr(b'\\', bytes).is_some();
        }
        let mut at = 0;
        while let Some(offset) = memchr::memchr(b'\\', &bytes[at..]) {
            let escape = at + offset + 1;
            let Some(&kind) = bytes.get(escape) else {
                return false;
            };
            at = escape + 1;
            if kind != b'u' {
                if kind.is_ascii() && self.escapes >> kind & 1 != 0 {
                    return true;
                }
                continue;
            }
            let digits = source.get(at..at + 4);
            let spelled = match digits.and_then(|digits| u32::from_str_radix(digits, 16).ok()) {
                // Half of a character outside the basic plane.
                Some(0xD800..=0xDFFF) => self.key.chars().find(|c| *c > '\u{FFFF}'),
                Some(code) => char::from_u32(code),
                None => None,
            };
            if spelled.is_some_and(|spelled| self.key.contains(spelled)) {
                return true;
            }
        }
        false
    }

    /// `.lang` entries are line-local, so only lines containing the key are
    /// parsed. Slices start at the preceding newline, so only the first line
    /// of the file can start with a byte order mark, as in a whole-file parse.
    fn lang_ranges(&self, source: &str) -> Vec<Range> {
        let bytes = source.as_bytes();
        let mut positions = LinePositions::new(source);
        let mut ranges = Vec::new();
        let mut next_line = 0;
        for offset in self.finder.find_iter(bytes) {
            if offset < next_line {
                continue;
            }
            let slice_start = memchr::memrchr(b'\n', &bytes[..offset]).unwrap_or(0);
            next_line = memchr::memchr(b'\n', &bytes[offset..])
                .map_or(bytes.len(), |index| offset + index + 1);
            for entry in salp_bedrock::parse_lang(&source[slice_start..next_line]).entries() {
                if entry.key() != self.key {
                    continue;
                }
                let key_range =
                    slice_start + entry.key_range().start..slice_start + entry.key_range().end;
                ranges.push(positions.byte_range_to_lsp(key_range));
            }
        }
        ranges
    }

    /// String values equal to the key.
    fn json_ranges(&self, source: &str, document: &salp_json::JsonDocument) -> Vec<Range> {
        let mut positions = LinePositions::new(source);
        document
            .nodes()
            .filter(|node| node.as_str() == Some(self.key))
            .map(|node| {
                let span = node.span().range();
                let end = span.end - usize::from(!node.is_incomplete());
                positions.byte_range_to_lsp(span.start + 1..end)
            })
            .collect()
    }
}

impl FileMatcher for TranslationMatcher<'_> {
    /// `.lang` keys are source slices, and a JSON string without escapes
    /// decodes to its raw contents.
    fn may_match(&self, source: &str) -> bool {
        self.finder.find(source.as_bytes()).is_some() || self.may_be_escaped(source)
    }

    fn ranges(
        &self,
        db: &SalpDatabase,
        file: SourceFile,
        language: Language,
        source: &str,
    ) -> Vec<Range> {
        match language {
            Language::Lang => self.lang_ranges(source),
            // Closed files keep no parse of theirs.
            Language::Json => self.json_ranges(source, &salp_source::json_read(db, file)),
            _ => Vec::new(),
        }
    }
}

#[cfg(test)]
mod tests;
