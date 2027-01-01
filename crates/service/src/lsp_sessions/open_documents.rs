use std::cmp::Ordering;

use salp_analysis::Analysis;
use salp_fs::PathKey;
use salp_revision::Revision;

/// The URIs of the open documents with the file each one shows, to find all
/// documents of a changed file. Two URIs can name one file, for example in
/// another case or with other escapes. The list is sorted by path, and paths
/// that only differ in case are next to each other.
#[derive(Default)]
pub(super) struct OpenDocuments(Vec<(PathKey, String)>);

fn folded(path: &str) -> impl Iterator<Item = u8> + '_ {
    path.bytes().map(|byte| byte.to_ascii_lowercase())
}

fn order(held: &PathKey, path: &PathKey) -> Ordering {
    folded(held.as_str())
        .cmp(folded(path.as_str()))
        .then_with(|| held.cmp(path))
}

impl OpenDocuments {
    /// Record that `uri` shows the file `path`, or `None` once it is closed.
    /// Returns the previous file if it was a different one.
    pub(super) fn bind(&mut self, uri: &str, path: Option<&PathKey>) -> Option<PathKey> {
        let find = |documents: &[(PathKey, String)], path| {
            documents.binary_search_by(|(held, other)| {
                order(held, path).then_with(|| (**other).cmp(uri))
            })
        };
        if path.is_some_and(|path| find(&self.0, path).is_ok()) {
            return None;
        }
        let held = self.0.iter().position(|(_, other)| other == uri);
        let left = held.map(|at| self.0.remove(at).0);
        if let Some(path) = path {
            let at = find(&self.0, path).unwrap_or_else(|at| at);
            self.0.insert(at, (path.clone(), uri.to_owned()));
        }
        left
    }

    /// The URIs of the documents at `path` or in that folder, ignoring case.
    pub(super) fn spelled_like<'a>(&'a self, path: &'a str) -> impl Iterator<Item = String> + 'a {
        let from = self
            .0
            .partition_point(|(held, _)| folded(held.as_str()).lt(folded(path)));
        let rest = |held: &'a PathKey| {
            let (start, rest) = held.as_str().as_bytes().split_at_checked(path.len())?;
            start.eq_ignore_ascii_case(path.as_bytes()).then_some(rest)
        };
        self.0[from..]
            .iter()
            .map_while(move |(held, uri)| Some((rest(held)?, uri)))
            .filter(|(rest, _)| matches!(rest, [] | [b'/', ..]))
            .map(|(_, uri)| uri.clone())
    }

    /// The unsaved text of the file at `path`. If several documents show it,
    /// this is the text that the project uses for the file, which is the one
    /// typed last.
    pub(super) fn text(&self, analysis: &Analysis, path: &PathKey) -> Option<Revision> {
        let from = self
            .0
            .partition_point(|(held, _)| order(held, path).is_lt());
        let documents = &self.0[from..];
        let documents = &documents[..documents.partition_point(|(held, _)| held == path)];
        let ((_, uri), others) = documents.split_last()?;
        let shared = match others {
            [] => None,
            _ => analysis.project_document_revision(uri),
        };
        match shared {
            Some((_, text)) => Some(text.clone()),
            None => analysis.document_revision(uri).cloned(),
        }
    }
}
