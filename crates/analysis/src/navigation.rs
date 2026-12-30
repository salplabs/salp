//! Cross-file navigation for references and rename.
//!
//! Lookups are search-first: a new lookup scans the committed sources for the
//! needle and computes LSP ranges only in files that contain it. The searches
//! asked last keep their compact per-file ranges, and repeating one scans only
//! the files that changed since. `Location`s are built when results are
//! returned.

use std::collections::{HashMap, VecDeque};
use std::sync::Arc;

use lsp_types::{Location, Range, Uri};
use memchr::memmem::Finder;
use salp_text::LinePositions;

use crate::documents::{is_word_byte, word_starts_at, Language};
use crate::queries::{ProjectWorkspaceInput, SalpDatabase, SourceFile};

/// Searches kept for a repeat: finding references, preparing a rename and
/// renaming ask for the same names in turn.
const KEPT_SEARCHES: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Needle {
    /// A whole word.
    Word,
    /// `.lang` keys and JSON string values.
    Translation,
}

#[derive(Debug)]
struct FileMatches {
    /// The file's place in the project's list.
    at: usize,
    uri: Uri,
    ranges: Box<[Range]>,
}

/// One needle's matches in project file order.
#[derive(Debug)]
struct Search {
    kind: Needle,
    text: String,
    /// The files searched, shared with the other searches of that list.
    files: Arc<[SourceFile]>,
    /// The database generation they were searched at.
    seen: u64,
    matches: Vec<FileMatches>,
}

/// The searches of one project.
#[derive(Debug, Default)]
pub(crate) struct Searches {
    root_uri: String,
    files: Arc<[SourceFile]>,
    /// The latest first.
    kept: VecDeque<Search>,
}

impl Searches {
    /// Every project location of `word` as a whole word.
    pub(crate) fn word_locations(
        &mut self,
        db: &SalpDatabase,
        workspace: ProjectWorkspaceInput,
        word: &str,
    ) -> Vec<Location> {
        let matcher = WordMatcher::new(word);
        if matcher.finder.is_none() {
            return Vec::new();
        }
        self.locations(db, workspace, Needle::Word, word, &matcher)
    }

    /// `.lang` keys and JSON string values equal to `key`.
    pub(crate) fn translation_locations(
        &mut self,
        db: &SalpDatabase,
        workspace: ProjectWorkspaceInput,
        key: &str,
    ) -> Vec<Location> {
        let matcher = TranslationMatcher::new(key);
        self.locations(db, workspace, Needle::Translation, key, &matcher)
    }

    fn locations<M: FileMatcher>(
        &mut self,
        db: &SalpDatabase,
        workspace: ProjectWorkspaceInput,
        kind: Needle,
        text: &str,
        matcher: &M,
    ) -> Vec<Location> {
        let root = workspace.root_uri(db);
        if self.root_uri != *root {
            self.root_uri.clone_from(root);
            self.kept.clear();
        }
        let files = workspace.files(db);
        if self.files[..] != files[..] {
            self.files = files.as_slice().into();
        }
        let held = self
            .kept
            .iter()
            .position(|search| search.kind == kind && search.text == text)
            .and_then(|at| self.kept.remove(at));
        let scan = |at: usize| scan_file(db, root, at, self.files[at], matcher);
        let search = match held {
            Some(mut search) => {
                search.refresh(db, &self.files, scan);
                search
            }
            None => Search {
                kind,
                text: text.to_owned(),
                files: Arc::clone(&self.files),
                seen: db.generation(),
                matches: (0..self.files.len()).filter_map(scan).collect(),
            },
        };
        let locations = search
            .matches
            .iter()
            .flat_map(|file| {
                file.ranges
                    .iter()
                    .map(|range| Location::new(file.uri.clone(), *range))
            })
            .collect();
        self.kept.truncate(KEPT_SEARCHES - 1);
        self.kept.push_front(search);
        locations
    }
}

impl Search {
    /// Search what changed since the last time: files with another text or
    /// path, and those that were not in the list.
    fn refresh(
        &mut self,
        db: &SalpDatabase,
        files: &Arc<[SourceFile]>,
        scan: impl Fn(usize) -> Option<FileMatches>,
    ) {
        if !Arc::ptr_eq(&self.files, files) {
            let mut searched = vec![false; db.len()];
            for file in self.files.iter() {
                searched[file.index()] = true;
            }
            let mut held = std::mem::take(&mut self.matches)
                .into_iter()
                .map(|matches| (self.files[matches.at], matches))
                .collect::<HashMap<_, _>>();
            self.matches = files
                .iter()
                .enumerate()
                .filter_map(|(at, file)| {
                    if searched[file.index()] && file.generation(db) <= self.seen {
                        let matches = held.remove(file)?;
                        return Some(FileMatches { at, ..matches });
                    }
                    scan(at)
                })
                .collect();
            self.files = Arc::clone(files);
        } else if self.seen != db.generation() {
            let mut changed = db.changed_since(self.seen).collect::<Vec<_>>();
            changed.sort_unstable();
            // Finding the places of a few files walks the list once.
            let places = files.iter().enumerate();
            for (at, _) in places.filter(|(_, file)| changed.binary_search(file).is_ok()) {
                let held = self.matches.binary_search_by_key(&at, |matches| matches.at);
                match (held, scan(at)) {
                    (Ok(held), Some(matches)) => self.matches[held] = matches,
                    (Ok(held), None) => drop(self.matches.remove(held)),
                    (Err(held), Some(matches)) => self.matches.insert(held, matches),
                    (Err(_), None) => {}
                }
            }
        }
        self.seen = db.generation();
    }
}

fn scan_file<M: FileMatcher>(
    db: &SalpDatabase,
    root: &str,
    at: usize,
    file: SourceFile,
    matcher: &M,
) -> Option<FileMatches> {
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
        .then(|| crate::queries::parsed_document(db, file));
    let ranges = matcher.ranges(
        language,
        source,
        parsed.map(|parsed| parsed.document.as_ref()),
    );
    if ranges.is_empty() {
        return None;
    }
    Some(FileMatches {
        at,
        uri: uri.parse().ok()?,
        ranges: ranges.into(),
    })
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
