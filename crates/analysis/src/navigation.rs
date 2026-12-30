//! Cross-file navigation for references and rename.
//!
//! Lookups are search-first: a cold lookup scans the committed sources for
//! the needle and computes LSP ranges only in files that contain it. Matches
//! are memoized per needle as compact per-file ranges; `Location`s are built
//! when results are returned.

use std::sync::Arc;

use lsp_types::{Location, Range, Uri};
use memchr::memmem::Finder;
use salp_text::LinePositions;

use crate::documents::{is_word_byte, word_starts_at, Language};
use crate::queries::ProjectWorkspaceInput;

/// Files per memoized scan, so an edit rescans one chunk, not the project.
const CHUNK_FILES: usize = 64;

/// Memoized matches for one needle in project file order, by chunk.
#[derive(Debug, Clone, PartialEq, Eq, Hash, salsa::SalsaValue)]
pub(crate) struct NavigationMatchesView {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    chunks: Arc<[Arc<[FileMatches]>]>,
}

/// Matches in one chunk of project files.
#[derive(Debug, Clone, PartialEq, Eq, Hash, salsa::SalsaValue)]
pub(crate) struct ChunkMatchesView {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    matches: Arc<[FileMatches]>,
}

#[derive(Debug, PartialEq, Eq, Hash)]
struct FileMatches {
    uri: String,
    ranges: Box<[Range]>,
}

/// Every project location of `word` as a whole word.
pub(crate) fn word_locations(
    db: &dyn crate::queries::Db,
    workspace: ProjectWorkspaceInput,
    word: &str,
) -> Vec<Location> {
    locations(word_matches(db, workspace, word.to_owned()))
}

/// `.lang` keys and JSON string values equal to `key`.
pub(crate) fn translation_locations(
    db: &dyn crate::queries::Db,
    workspace: ProjectWorkspaceInput,
    key: &str,
) -> Vec<Location> {
    locations(translation_matches(db, workspace, key.to_owned()))
}

fn locations(view: &NavigationMatchesView) -> Vec<Location> {
    let mut locations = Vec::new();
    for file in view.chunks.iter().flat_map(|chunk| chunk.iter()) {
        let Ok(uri) = file.uri.parse::<Uri>() else {
            continue;
        };
        locations.extend(
            file.ranges
                .iter()
                .map(|range| Location::new(uri.clone(), *range)),
        );
    }
    locations
}

#[salsa::tracked(lru = 256)]
fn word_matches(
    db: &dyn crate::queries::Db,
    workspace: ProjectWorkspaceInput,
    word: String,
) -> NavigationMatchesView {
    if WordMatcher::new(&word).finder.is_none() {
        return NavigationMatchesView {
            chunks: Arc::new([]),
        };
    }
    collect_chunks(db, workspace, |chunk| {
        word_chunk_matches(db, workspace, chunk, word.clone())
            .matches
            .clone()
    })
}

#[salsa::tracked(lru = 256)]
fn translation_matches(
    db: &dyn crate::queries::Db,
    workspace: ProjectWorkspaceInput,
    key: String,
) -> NavigationMatchesView {
    collect_chunks(db, workspace, |chunk| {
        translation_chunk_matches(db, workspace, chunk, key.clone())
            .matches
            .clone()
    })
}

#[salsa::tracked(lru = 16384)]
fn word_chunk_matches(
    db: &dyn crate::queries::Db,
    workspace: ProjectWorkspaceInput,
    chunk: u32,
    word: String,
) -> ChunkMatchesView {
    scan_chunk(db, workspace, chunk, &WordMatcher::new(&word))
}

#[salsa::tracked(lru = 16384)]
fn translation_chunk_matches(
    db: &dyn crate::queries::Db,
    workspace: ProjectWorkspaceInput,
    chunk: u32,
    key: String,
) -> ChunkMatchesView {
    scan_chunk(db, workspace, chunk, &TranslationMatcher::new(&key))
}

fn collect_chunks(
    db: &dyn crate::queries::Db,
    workspace: ProjectWorkspaceInput,
    chunk_matches: impl Fn(u32) -> Arc<[FileMatches]>,
) -> NavigationMatchesView {
    let chunk_count = workspace.files(db).len().div_ceil(CHUNK_FILES);
    let chunks = (0..chunk_count)
        .map(|chunk| chunk_matches(u32::try_from(chunk).unwrap_or(u32::MAX)))
        .filter(|matches| !matches.is_empty())
        .collect();
    NavigationMatchesView { chunks }
}

/// Ranges of a needle in one supported file; empty when it does not occur.
trait FileMatcher {
    /// A cheap substring check; files that fail it have no matches.
    fn may_match(&self, source: &str) -> bool;
    /// Whether matches in JSON files are read from their structure.
    const READS_JSON: bool = false;
    /// Matches in `source`; JSON files come with the parse the project
    /// index keeps for them when the matcher reads JSON.
    fn ranges(
        &self,
        language: Language,
        source: &str,
        document: Option<&salp_json::JsonDocument>,
    ) -> Vec<Range>;
}

fn scan_chunk<M: FileMatcher>(
    db: &dyn crate::queries::Db,
    workspace: ProjectWorkspaceInput,
    chunk: u32,
    matcher: &M,
) -> ChunkMatchesView {
    let files = workspace.files(db);
    let start = (chunk as usize)
        .saturating_mul(CHUNK_FILES)
        .min(files.len());
    let end = start.saturating_add(CHUNK_FILES).min(files.len());
    let root = workspace.root_uri(db);
    let matches = files[start..end]
        .iter()
        .filter_map(|file| {
            let source = file.revision(db);
            if !matcher.may_match(source) {
                return None;
            }
            let uri = crate::workspace::join_workspace_uri(root, file.path(db));
            let language = Language::detect(&uri, "");
            if !language.is_supported() {
                return None;
            }
            let parsed = (M::READS_JSON && language == Language::Json)
                .then(|| salp_bedrock::index_queries::parsed_document(db, *file));
            let ranges = matcher.ranges(
                language,
                source,
                parsed.as_ref().map(|parsed| parsed.document.as_ref()),
            );
            (!ranges.is_empty()).then(|| FileMatches {
                uri,
                ranges: ranges.into(),
            })
        })
        .collect();
    ChunkMatchesView { matches }
}

/// Occurrences of a word as a maximal run of word bytes.
struct WordMatcher<'a> {
    /// `None` when the needle cannot be a word, so nothing matches.
    finder: Option<Finder<'a>>,
}

impl<'a> WordMatcher<'a> {
    fn new(word: &'a str) -> Self {
        let is_word = !word.is_empty() && word.bytes().all(is_word_byte);
        Self {
            finder: is_word.then(|| Finder::new(word)),
        }
    }
}

impl FileMatcher for WordMatcher<'_> {
    fn may_match(&self, source: &str) -> bool {
        self.finder
            .as_ref()
            .is_some_and(|finder| finder.find(source.as_bytes()).is_some())
    }

    fn ranges(
        &self,
        language: Language,
        source: &str,
        _document: Option<&salp_json::JsonDocument>,
    ) -> Vec<Range> {
        let Some(finder) = &self.finder else {
            return Vec::new();
        };
        let bytes = source.as_bytes();
        let len = finder.needle().len();
        let mut positions = LinePositions::new(source);
        let mut ranges = Vec::new();
        // Matches lie inside one run of word bytes, so a whole-word match
        // never overlaps a rejected one and non-overlapping search suffices.
        for start in finder.find_iter(bytes) {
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
}

impl<'a> TranslationMatcher<'a> {
    fn new(key: &'a str) -> Self {
        Self {
            key,
            finder: Finder::new(key),
        }
    }

    fn contains_key(&self, text: &str) -> bool {
        self.finder.find(text.as_bytes()).is_some()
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

    /// String values equal to the key, read from the project index's parse
    /// of the file: decoded text, so escapes need no extra pass.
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
    const READS_JSON: bool = true;

    /// `.lang` keys are source slices, and a JSON string without escapes
    /// decodes to its raw contents.
    fn may_match(&self, source: &str) -> bool {
        self.contains_key(source) || memchr::memchr(b'\\', source.as_bytes()).is_some()
    }

    fn ranges(
        &self,
        language: Language,
        source: &str,
        document: Option<&salp_json::JsonDocument>,
    ) -> Vec<Range> {
        match (language, document) {
            (Language::Lang, _) => self.lang_ranges(source),
            (Language::Json, Some(document)) => self.json_ranges(source, document),
            _ => Vec::new(),
        }
    }
}

#[cfg(test)]
mod tests;
