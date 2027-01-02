use crate::Analysis;
use salp_fs::PathKey;
use salp_revision::Revision;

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
    /// Only case-insensitive hosts can discover another spelling during replay.
    pub editor_spelling: Option<String>,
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

/// The final editor contribution of a path. Closing the last alias restores
/// the saved input, which can be absent after a deletion.
pub enum Binding {
    Open(Revision),
    Closed(Option<Revision>),
}

impl Binding {
    pub fn effective(&self) -> Option<&Revision> {
        match self {
            Self::Open(text) => Some(text),
            Self::Closed(saved) => saved.as_ref(),
        }
    }

    pub fn into_overlay(self) -> Option<Revision> {
        match self {
            Self::Open(text) => Some(text),
            Self::Closed(_) => None,
        }
    }
}

/// Saves retain message order. Each affected path has one final binding.
#[derive(Default)]
#[must_use]
pub struct DocumentChanges {
    pub saves: Vec<DocumentSave>,
    pub files: Vec<(PathKey, Binding)>,
}

impl Analysis {
    pub fn document_changes(&self, root: &str, events: Vec<DocumentEvent>) -> DocumentChanges {
        let mut changes = DocumentChanges::default();
        // A single edit is already the winner, even before a project exists.
        if let [DocumentEvent::Edited(uri)] = events.as_slice() {
            if let Some((path, text)) = self.project_document_revision(uri.as_str()) {
                changes
                    .files
                    .push((PathKey::new(path), Binding::Open(text.clone())));
            } else if let Some(path) = self.document_path(root, uri.as_str()) {
                let text = self.document_revision(uri.as_str()).expect("open editor");
                changes
                    .files
                    .push((path.into(), Binding::Open(text.clone())));
            }
            return changes;
        }
        for event in events {
            let path = match event {
                DocumentEvent::Edited(uri) => self.document_path(root, uri.as_str()),
                DocumentEvent::Closed(uri, path) => {
                    path.or_else(|| self.workspace_relative_path(root, uri.as_str()))
                }
                DocumentEvent::Saved { uri, path, text } => {
                    let Some(spelling) = self.workspace_relative_path(root, uri.as_str()) else {
                        continue;
                    };
                    let path = path.unwrap_or_else(|| spelling.clone());
                    changes.saves.push(DocumentSave {
                        path: path.clone(),
                        editor_spelling: self.case_insensitive_paths().then_some(spelling),
                        text,
                    });
                    Some(path)
                }
            };
            if let Some(path) = path {
                changes.files.push((path.into(), Binding::Closed(None)));
            }
        }
        self.resolve(root, &mut changes);
        changes
    }

    /// Retain the paths a new snapshot may retire, without retaining their text.
    pub fn document_paths<'a>(&'a self, root: &'a str) -> impl Iterator<Item = PathKey> + 'a {
        self.documents
            .keys()
            .filter_map(|uri| self.document_path(root, uri).map(Into::into))
    }

    pub fn replaced_documents(&self, root: &str, previous: Vec<PathKey>) -> DocumentChanges {
        let mut changes = DocumentChanges::default();
        changes.files.extend(
            previous
                .into_iter()
                .chain(self.document_paths(root))
                .map(|path| (path, Binding::Closed(None))),
        );
        self.resolve(root, &mut changes);
        changes
    }

    fn resolve(&self, root: &str, changes: &mut DocumentChanges) {
        let files = &mut changes.files;
        files.sort_unstable_by(|a, b| a.0.cmp(&b.0));
        files.dedup_by(|a, b| a.0 == b.0);
        for (path, binding) in files {
            if let Some(project) = &self.project {
                if !path.as_str().is_empty() {
                    *binding = match project.overlay(path.as_str()) {
                        Some(text) => Binding::Open(text.clone()),
                        None if path.as_str() == "config.json" => {
                            Binding::Closed(self.project_config_source().map(Into::into))
                        }
                        None => Binding::Closed(project.saved_source(path.as_str()).cloned()),
                    };
                    continue;
                }
            }
            if let Some(doc) = self
                .documents
                .values()
                .filter(|doc| {
                    self.workspace_relative_path(root, &doc.uri).as_deref() == Some(path.as_str())
                })
                .max_by_key(|doc| doc.edited)
            {
                *binding = Binding::Open(doc.text.clone());
            }
        }
    }
}

/// A watcher write and any editors it moved. Folder deletions borrow the
/// already collected paths from the index batch.
#[must_use]
pub struct WatchedFile<'a> {
    pub path: String,
    pub saved: Option<Revision>,
    pub documents: DocumentChanges,
    affected: &'a [String],
}

impl WatchedFile<'_> {
    /// Disk changes visible to readers. Configuration is also read directly
    /// from disk when an editor still has it open.
    pub fn visible(&self) -> impl Iterator<Item = (&str, Option<&Revision>)> {
        let files = &self.documents.files;
        let open = move |path: &str| {
            if files.is_empty() {
                return false;
            }
            let path = salp_fs::canonical_path_str(path);
            files
                .binary_search_by(|(key, _)| key.as_path_str().cmp(salp_fs::PathStr::new(&path)))
                .is_ok_and(|at| matches!(files[at].1, Binding::Open(_)))
        };
        let path = self.path.as_str();
        let saved = self.saved.as_ref();
        self.affected
            .iter()
            .map(String::as_str)
            .filter(move |other| saved.is_none() && *other != path && !open(other))
            .map(|other| (other, None))
            .chain((path == "config.json" || !open(path)).then_some((path, saved)))
    }
}

impl Analysis {
    pub fn write_watched_file<'a>(
        &mut self,
        batch: &'a mut crate::WorkspaceChanges,
        path: String,
        saved: Option<Revision>,
        revision: Option<u64>,
    ) -> WatchedFile<'a> {
        let first = batch.files().len();
        let was_open = self
            .project
            .as_ref()
            .is_some_and(|p| p.overlay(&path).is_some());
        self.write_workspace_file(batch, &path, saved.clone(), revision);
        let affected = &batch.files()[first..];
        let mut documents = DocumentChanges::default();
        if let Some(project) = &self.project {
            for other in affected.iter().filter(|other| **other != path) {
                if let Some(text) = project.overlay(other) {
                    documents
                        .files
                        .push((PathKey::new(other), Binding::Open(text.clone())));
                }
            }
            if was_open {
                let binding = project
                    .overlay(&path)
                    .cloned()
                    .map_or_else(|| Binding::Closed(saved.clone()), Binding::Open);
                documents.files.push((PathKey::new(&path), binding));
            }
        }
        documents.files.sort_unstable_by(|a, b| a.0.cmp(&b.0));
        WatchedFile {
            path,
            saved,
            documents,
            affected,
        }
    }
}
