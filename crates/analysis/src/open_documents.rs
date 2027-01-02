use std::cmp::Ordering;

use crate::Analysis;
use salp_fs::PathKey;
use salp_revision::Revision;

/// The URIs of the open documents with the file each one shows, to find all
/// documents of a changed file. Two URIs can name one file, for example in
/// another case or with other escapes. The list is sorted by path, and paths
/// that only differ in case are next to each other.
#[derive(Default)]
pub struct OpenDocuments {
    bindings: Vec<(PathKey, String)>,
}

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
    fn bind(&mut self, uri: &str, path: Option<&PathKey>) -> Option<PathKey> {
        let find = |documents: &[(PathKey, String)], path| {
            documents.binary_search_by(|(held, other)| {
                order(held, path).then_with(|| (**other).cmp(uri))
            })
        };
        if path.is_some_and(|path| find(&self.bindings, path).is_ok()) {
            return None;
        }
        let held = self.bindings.iter().position(|(_, other)| other == uri);
        let left = held.map(|at| self.bindings.remove(at).0);
        if let Some(path) = path {
            let at = find(&self.bindings, path).unwrap_or_else(|at| at);
            self.bindings.insert(at, (path.clone(), uri.to_owned()));
        }
        left
    }

    /// The URIs of the documents at `path` or in that folder, ignoring case.
    fn spelled_like<'a>(
        &'a self,
        path: &'a str,
    ) -> impl Iterator<Item = (&'a PathKey, &'a str)> + 'a {
        let from = self
            .bindings
            .partition_point(|(held, _)| folded(held.as_str()).lt(folded(path)));
        let rest = |held: &'a PathKey| {
            let (start, rest) = held.as_str().as_bytes().split_at_checked(path.len())?;
            start.eq_ignore_ascii_case(path.as_bytes()).then_some(rest)
        };
        self.bindings[from..]
            .iter()
            .map_while(move |(held, uri)| Some((rest(held)?, held, uri)))
            .filter(|(rest, ..)| matches!(rest, [] | [b'/', ..]))
            .map(|(_, held, uri)| (held, uri.as_str()))
    }

    /// The unsaved text of the file at `path`. If several documents show it,
    /// this is the text that the project uses for the file, which is the one
    /// typed last.
    fn text(&self, analysis: &Analysis, path: &PathKey) -> Option<Revision> {
        let from = self
            .bindings
            .partition_point(|(held, _)| order(held, path).is_lt());
        let documents = &self.bindings[from..];
        let documents = &documents[..documents.partition_point(|(held, _)| held == path)];
        let ((_, uri), others) = documents.split_last()?;
        if others.is_empty() {
            return analysis.document_revision(uri).cloned();
        }
        if analysis.project.is_some() {
            // A case-only rename can retire an input. An editor left at its
            // old spelling can only supply its own text.
            return analysis
                .project_document_revision(uri)
                .map(|(_, text)| text.clone())
                .or_else(|| analysis.document_revision(uri).cloned());
        }
        // Until the first snapshot, aliases have separate detached inputs.
        documents
            .iter()
            .filter_map(|(_, uri)| analysis.documents.get(uri))
            .max_by_key(|document| document.edited)
            .map(|document| document.text.clone())
    }
}

/// Capture a save before another message can replace or close the document.
/// An editor can open and close within one batch. Keep the path it left
/// because that input can have changed the binding of another editor.
#[derive(Debug)]
pub enum DocumentEvent {
    Edited(lsp_types::Uri),
    Closed(lsp_types::Uri, Option<String>),
    Saved {
        uri: lsp_types::Uri,
        path: Option<String>,
        text: Revision,
    },
}

/// A save belongs to the editor that sent it, even when another editor
/// supplies the overlay. Replay uses the spelling the editor sent.
pub struct DocumentSave {
    pub path: String,
    pub spelling: String,
    pub text: Revision,
}

impl Analysis {
    pub fn document_path(&self, root: &str, uri: &str) -> Option<String> {
        self.project_document_revision(uri)
            .map(|(path, _)| path.to_owned())
            .or_else(|| {
                self.documents.get(uri)?;
                self.workspace_relative_path(root, uri)
            })
    }

    pub fn saved_event(&self, uri: lsp_types::Uri) -> Option<DocumentEvent> {
        Some(DocumentEvent::Saved {
            path: self
                .project_document_revision(uri.as_str())
                .map(|(path, _)| path.to_owned()),
            text: self.document_revision(uri.as_str())?.clone(),
            uri,
        })
    }
}

/// Saves retain message order. The overlay list includes the paths left by
/// closes and moves, with the surviving text or None to restore the disk.
#[derive(Default)]
#[must_use]
pub struct DocumentChanges {
    pub saves: Vec<DocumentSave>,
    pub files: Vec<(PathKey, Option<Revision>)>,
}

impl DocumentChanges {
    pub fn has_overlay(&self, path: &str) -> bool {
        if self.files.is_empty() {
            return false;
        }
        let path = salp_fs::canonical_path_str(path);
        let key = salp_fs::PathStr::new(&path);
        self.files
            .binary_search_by(|(held, _)| held.as_path_str().cmp(key))
            .is_ok_and(|at| self.files[at].1.is_some())
    }
}

impl OpenDocuments {
    pub fn apply(
        &mut self,
        analysis: &Analysis,
        root: &str,
        events: Vec<DocumentEvent>,
    ) -> DocumentChanges {
        let mut changes = DocumentChanges::default();
        for event in events {
            let uri = match event {
                DocumentEvent::Edited(uri) => uri,
                DocumentEvent::Closed(uri, path) => {
                    if let Some(path) = path {
                        changes.files.push((PathKey::from(path), None));
                    }
                    uri
                }
                DocumentEvent::Saved { uri, path, text } => {
                    if let Some(spelling) = analysis.workspace_relative_path(root, uri.as_str()) {
                        let path = path.unwrap_or_else(|| spelling.clone());
                        changes.files.push((PathKey::new(&path), None));
                        changes.saves.push(DocumentSave {
                            path,
                            spelling,
                            text,
                        });
                    }
                    uri
                }
            };
            self.refresh(analysis, root, uri.as_str(), &mut changes);
        }
        self.resolve(analysis, changes)
    }

    fn refresh(
        &mut self,
        analysis: &Analysis,
        root: &str,
        uri: &str,
        changes: &mut DocumentChanges,
    ) {
        let path = analysis.document_path(root, uri).map(PathKey::from);
        if let Some(old) = self.bind(uri, path.as_ref()) {
            changes.files.push((old, None));
        }
        if let Some(path) = path {
            changes.files.push((path, None));
        }
    }

    fn resolve(&mut self, analysis: &Analysis, mut changes: DocumentChanges) -> DocumentChanges {
        let files = &mut changes.files;
        if analysis.case_insensitive_paths() {
            let mut rebound = Vec::new();
            for (path, _) in files.iter() {
                for (held, uri) in self.spelled_like(path.as_str()) {
                    if let Some((live, _)) = analysis.project_document_revision(uri) {
                        if live != held.as_str() {
                            rebound.push((uri.to_owned(), PathKey::new(live)));
                        }
                    }
                }
            }
            for (uri, path) in rebound {
                if let Some(old) = self.bind(&uri, Some(&path)) {
                    files.push((old, None));
                    files.push((path, None));
                }
            }
        }
        files.sort_unstable_by(|a, b| a.0.cmp(&b.0));
        files.dedup_by(|a, b| a.0 == b.0);
        for (path, text) in files {
            *text = self.text(analysis, path);
        }
        changes
    }

    /// A snapshot can change every binding. A watcher can only change
    /// bindings at its path or below it.
    pub fn rebind(
        &mut self,
        analysis: &Analysis,
        root: &str,
        path: Option<&str>,
    ) -> DocumentChanges {
        let uris: Vec<_> = match path {
            Some(path) => self
                .spelled_like(path)
                .map(|(_, uri)| uri.to_owned())
                .collect(),
            None => analysis
                .open_documents()
                .map(|(uri, _)| uri.to_owned())
                .collect(),
        };
        let mut changes = DocumentChanges::default();
        for uri in uris {
            self.refresh(analysis, root, &uri, &mut changes);
        }
        self.resolve(analysis, changes)
    }
}
