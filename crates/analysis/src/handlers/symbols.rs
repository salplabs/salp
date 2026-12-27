//! `workspace/symbol`: identifiers declared across the project and
//! mcfunction functions, matched against a fuzzy query.

use std::collections::BTreeMap;

use crate::queries::function_workspace_index;
use lsp_types::{Location, OneOf, SymbolKind, Uri, WorkspaceSymbol, WorkspaceSymbolParams};

use crate::analysis::Analysis;
use crate::LineIndex;

/// Results beyond this are dropped; clients refine the query instead.
const MAX_WORKSPACE_SYMBOLS: usize = 200;

impl Analysis {
    pub fn workspace_symbols(&self, params: WorkspaceSymbolParams) -> Vec<WorkspaceSymbol> {
        let Some(project) = self.project.as_ref() else {
            return Vec::new();
        };
        let query = params.query.trim().to_lowercase();
        let index = self.project_index();
        let functions = function_workspace_index(&self.db, project.input);

        // Rank by name alone, and look up where a symbol is written only for
        // the few that are returned.
        let mut matches: Vec<Match> = Vec::new();
        let mut consider = |name, path, kind| {
            if let Some(score) = fuzzy_score(&query, name) {
                matches.push(Match {
                    score,
                    name,
                    path,
                    kind,
                });
            }
        };
        if let Some(index) = &index {
            index.for_each_declared_identifier(|path, kind, identifier| {
                consider(identifier, path, Declared::Identifier(symbol_kind(kind)));
            });
        }
        for definition in functions.index.definitions() {
            let kind = Declared::Function(definition.range);
            consider(&definition.name, &definition.path, kind);
        }
        matches.sort_by(|left, right| {
            (right.score.cmp(&left.score))
                .then_with(|| left.name.len().cmp(&right.name.len()))
                .then_with(|| left.name.cmp(right.name))
                .then_with(|| left.path.cmp(right.path))
        });

        // Several identifiers usually come from one file; index each source's
        // lines once.
        let mut line_indexes: BTreeMap<&str, LineIndex> = BTreeMap::new();
        matches
            .into_iter()
            .filter_map(|found| {
                let (kind, range) = match found.kind {
                    Declared::Function(range) => (SymbolKind::FUNCTION, range),
                    Declared::Identifier(kind) => {
                        // The parse the project index keeps for the declaring file.
                        let parsed = self.project_json(found.path)?;
                        let source = parsed.source().as_ref();
                        let start = identifier_offset(&parsed.document, found.name).unwrap_or(0);
                        let end = (start + found.name.len()).min(source.len());
                        let lines = line_indexes
                            .entry(found.path)
                            .or_insert_with(|| LineIndex::new(source));
                        let range = lsp_types::Range::new(
                            lines.position(source, start),
                            lines.position(source, end),
                        );
                        (kind, range)
                    }
                };
                let uri = parse_uri(&project.file_uri(found.path))?;
                let location = Location::new(uri, range);
                Some(symbol(found.name, kind, found.path, location))
            })
            .take(MAX_WORKSPACE_SYMBOLS)
            .collect()
    }
}

/// A symbol whose name fits the query.
struct Match<'a> {
    score: u32,
    name: &'a str,
    path: &'a str,
    kind: Declared,
}

enum Declared {
    /// An identifier in a JSON file, which is searched for its place.
    Identifier(SymbolKind),
    Function(lsp_types::Range),
}

fn symbol(name: &str, kind: SymbolKind, path: &str, location: Location) -> WorkspaceSymbol {
    WorkspaceSymbol {
        name: name.to_owned(),
        kind,
        tags: None,
        container_name: Some(path.to_owned()),
        location: OneOf::Left(location),
        data: None,
    }
}

fn parse_uri(value: &str) -> Option<Uri> {
    value.parse().ok()
}

fn symbol_kind(kind: &str) -> SymbolKind {
    match kind {
        "entity" => SymbolKind::CLASS,
        "block" => SymbolKind::STRUCT,
        "item" => SymbolKind::OBJECT,
        "animation" => SymbolKind::EVENT,
        "animationController" => SymbolKind::ENUM,
        "geometry" => SymbolKind::INTERFACE,
        "particle" | "feature" | "featureRule" => SymbolKind::MODULE,
        "terrainTexture" => SymbolKind::FILE,
        _ => SymbolKind::CONSTANT,
    }
}

/// Where a declared identifier is written, from JSON string tokens (never
/// comments), in order of preference: an `"identifier": "<id>"` value, a key
/// named after it (animations, controllers, terrain textures), the first part
/// of a legacy `"geometry.a:geometry.b"` key, then any string with its text.
fn identifier_offset(document: &salp_json::JsonDocument, identifier: &str) -> Option<usize> {
    use salp_json::JsonKind;
    let legacy_prefix = format!("{identifier}:");
    // Candidates by preference; nodes are in source order and a member's
    // value follows its name.
    let mut found: [Option<salp_json::JsonNode<'_>>; 4] = [None; 4];
    let mut previous: Option<salp_json::JsonNode<'_>> = None;
    for node in document.nodes() {
        if let Some(text) = node.text() {
            let key = node.kind() == JsonKind::Key;
            let rank = if text == identifier
                && !key
                && previous.is_some_and(|name| {
                    name.kind() == JsonKind::Key && name.text() == Some("identifier")
                }) {
                Some(0)
            } else if key && text == identifier {
                Some(1)
            } else if key && text.starts_with(&legacy_prefix) {
                Some(2)
            } else {
                (text == identifier).then_some(3)
            };
            if let Some(rank) = rank {
                found[rank].get_or_insert(node);
                if rank == 0 {
                    break;
                }
            }
        }
        previous = Some(node);
    }
    let node = found.into_iter().flatten().next()?;
    Some(node.span().start as usize + 1)
}

/// Case-insensitive subsequence match. Higher is better: exact and prefix
/// matches first, then contiguous runs and matches at word starts. An empty
/// query matches everything equally.
fn fuzzy_score(query: &str, candidate: &str) -> Option<u32> {
    if query.is_empty() {
        return Some(0);
    }
    let lower = candidate.to_lowercase();
    if lower == query {
        return Some(10_000);
    }
    // The part after a namespace (`pack:zombie`) counts as a prefix too.
    let short = lower.rsplit(':').next().unwrap_or(&lower);
    if lower.starts_with(query) || short.starts_with(query) {
        return Some(5_000 - lower.len().min(1_000) as u32);
    }
    if let Some(position) = lower.find(query) {
        return Some(2_500 - position.min(1_000) as u32);
    }
    let candidate_chars: Vec<char> = lower.chars().collect();
    let mut score = 0u32;
    let mut previous: Option<usize> = None;
    let mut next = 0usize;
    for wanted in query.chars() {
        let found =
            (next..candidate_chars.len()).find(|&index| candidate_chars[index] == wanted)?;
        score += 10;
        if previous.is_some_and(|previous| previous + 1 == found) {
            score += 15;
        }
        if found == 0 || matches!(candidate_chars[found - 1], ':' | '.' | '_' | '/' | '-') {
            score += 20;
        }
        previous = Some(found);
        next = found + 1;
    }
    Some(score)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fuzzy_ranks_exact_prefix_substring_then_subsequence() {
        let exact = fuzzy_score("pack:zombie", "pack:zombie").unwrap();
        let prefix = fuzzy_score("zom", "pack:zombie").unwrap();
        let substring = fuzzy_score("mbi", "pack:zombie").unwrap();
        let subsequence = fuzzy_score("pzb", "pack:zombie").unwrap();
        assert!(exact > prefix && prefix > substring && substring > subsequence);
        assert_eq!(fuzzy_score("zx", "pack:zombie"), None);
        assert_eq!(fuzzy_score("", "anything"), Some(0));
    }

    #[test]
    fn finds_identifier_in_strings_and_legacy_geometry_keys() {
        let source = r#"{"description": {"identifier": "pack:zombie"}}"#;
        let offset = |source: &str, identifier| {
            identifier_offset(&salp_json::JsonDocument::parse(source), identifier)
        };
        assert_eq!(offset(source, "pack:zombie"), Some(32));
        let legacy = r#"{"geometry.a:geometry.b": {}}"#;
        assert_eq!(offset(legacy, "geometry.a"), Some(2));
        // Comments and earlier references do not count as the declaration.
        let referenced = r#"{
  // "demo:zombie"
  "references": ["demo:zombie"],
  "description": {"identifier": "demo:zombie"}
}"#;
        assert_eq!(
            offset(referenced, "demo:zombie"),
            referenced.rfind("demo:zombie")
        );
    }
}
