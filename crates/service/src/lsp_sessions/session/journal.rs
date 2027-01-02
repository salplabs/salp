use std::collections::BTreeMap;
use std::sync::Arc;

use salp_lsp::Dispatcher;
use salp_workspace::SourceContent;

/// A file change kept for replay: its saved text or bytes, `None` once deleted.
pub(crate) type Journaled = Option<SourceContent>;

#[derive(Debug)]
struct Write {
    source: SourceContent,
    seed_only: bool,
    shared: bool,
}

struct Deletion {
    seed_only: bool,
    // A provisional editor save may have named the scanned file with different casing.
    resolve_spelling: bool,
}

struct PendingSave {
    sources: Option<Arc<salp_workspace::WorkspaceSources>>,
    editor: String,
    write: Write,
}

impl Drop for PendingSave {
    fn drop(&mut self) {
        if let Some(sources) = &self.sources {
            sources.release_pending_save(&self.editor.to_ascii_lowercase());
        }
    }
}

/// Watcher changes keep exact spellings, including both sides of a
/// case-only rename. A later write supersedes a pending editor save even
/// when it uses another spelling, but deleting the old spelling does not.
#[derive(Default)]
pub(crate) struct FileJournal {
    // A replacement file can share its path with a deleted folder. Each
    // deletion has its own seed_only flag, independent of later writes.
    deletions: BTreeMap<salp_fs::PathKey, Deletion>,
    writes: BTreeMap<salp_fs::PathKey, Write>,
    folded_saves: BTreeMap<String, PendingSave>,
}

impl FileJournal {
    /// A seed may already have writes when the first reload starts. Keep
    /// those only until the seed finishes or a recapture replaces it.
    pub(super) fn begin_reload(&mut self) {
        for deletion in self.deletions.values_mut() {
            deletion.seed_only = true;
        }
        for write in self
            .writes
            .values_mut()
            .chain(self.folded_saves.values_mut().map(|save| &mut save.write))
        {
            write.seed_only = true;
        }
    }

    pub(super) fn end_seed(&mut self) {
        self.deletions.retain(|_, deletion| !deletion.seed_only);
        self.writes.retain(|_, write| !write.seed_only);
        self.folded_saves.retain(|_, save| !save.write.seed_only);
    }

    pub(in crate::lsp_sessions) fn is_empty(&self) -> bool {
        self.deletions.is_empty() && self.writes.is_empty() && self.folded_saves.is_empty()
    }

    pub(super) fn save(
        &mut self,
        save: &salp_analysis::DocumentSave,
        sources: Option<&Arc<salp_workspace::WorkspaceSources>>,
    ) {
        let write = Write {
            source: SourceContent::Text(save.text.clone()),
            seed_only: false,
            shared: true,
        };
        let Some(editor) = &save.editor_spelling else {
            self.writes.insert(salp_fs::PathKey::new(&save.path), write);
            return;
        };
        self.writes.remove(&salp_fs::PathKey::new(editor));
        let key = editor.to_ascii_lowercase();
        if let Some(previous) = self.folded_saves.get_mut(&key) {
            previous.editor.clone_from(editor);
            previous.write = write;
            return;
        }
        if let Some(sources) = sources {
            sources.track_pending_save(&key);
        }
        self.folded_saves.insert(
            key,
            PendingSave {
                sources: sources.cloned(),
                editor: editor.clone(),
                write,
            },
        );
    }

    pub(super) fn insert(&mut self, path: String, source: Journaled, shared: bool) {
        let path = salp_fs::PathKey::from(path);
        let mut resolve_spelling = false;
        // A later deletion supersedes writes below the folder from editors and watchers.
        if source.is_none() {
            if matches!(path.as_str(), "" | ".") {
                return;
            }
            salp_fs::remove_subtree(&mut self.writes, &path);
            resolve_spelling = self
                .deletions
                .get(&path)
                .is_some_and(|d| d.resolve_spelling);
            salp_fs::remove_subtree(&mut self.deletions, &path);
        }
        if !self.folded_saves.is_empty() {
            let key = path.as_str().to_ascii_lowercase();
            if source.is_none() {
                self.folded_saves
                    .retain(|_, save| !salp_fs::is_below(&save.editor, path.as_str()));
            }
            if source.is_some()
                || self
                    .folded_saves
                    .get(&key)
                    .is_some_and(|save| save.editor == path.as_str())
            {
                resolve_spelling |= self.folded_saves.remove(&key).is_some();
            }
        }
        if let Some(source) = source {
            self.writes.insert(
                path,
                Write {
                    source,
                    seed_only: false,
                    shared,
                },
            );
        } else {
            self.deletions.insert(
                path,
                Deletion {
                    seed_only: false,
                    resolve_spelling,
                },
            );
        }
    }
}

impl FileJournal {
    pub(super) fn replay(
        &mut self,
        server: &mut Dispatcher,
        sources: Option<&salp_workspace::WorkspaceSources>,
    ) {
        let mut batch = salp_analysis::WorkspaceChanges::default();
        for (path, deletion) in &self.deletions {
            let resolved = deletion
                .resolve_spelling
                .then(|| server.analysis().project_spelling(path.as_str()));
            server.write_workspace_file(
                &mut batch,
                resolved.as_deref().unwrap_or(path.as_str()),
                None,
                None,
            );
        }
        for (path, write) in &self.writes {
            let source = match sources {
                Some(sources) if write.shared => {
                    sources.reconcile_save(None, path.as_str().into(), &write.source)
                }
                _ => Some(write.source.clone()),
            };
            Self::replay_file_change(server, &mut batch, path.as_str(), source);
        }
        for (key, save) in &self.folded_saves {
            let live = server.analysis().project_spelling(&save.editor);
            let source = match sources {
                Some(sources) => {
                    sources.reconcile_save(Some(key), live.as_str().into(), &save.write.source)
                }
                None => Some(save.write.source.clone()),
            };
            Self::replay_file_change(server, &mut batch, &live, source);
        }
        server.commit_workspace_changes(batch);
    }

    fn replay_file_change(
        server: &mut Dispatcher,
        changes: &mut salp_analysis::WorkspaceChanges,
        path: &str,
        source: Journaled,
    ) {
        match source {
            None => server.write_workspace_file(changes, path, None, None),
            Some(SourceContent::Text(text)) => {
                server.write_workspace_file(changes, path, Some(text), None)
            }
            Some(SourceContent::Binary(bytes)) => {
                server.write_workspace_binary(changes, path, Some(bytes), None)
            }
        }
    }
}
