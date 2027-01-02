use std::collections::BTreeMap;

use salp_lsp::Dispatcher;
use salp_workspace::SourceContent;

/// A file change kept for replay: its saved text or bytes, `None` once deleted.
pub(crate) type Journaled = Option<SourceContent>;

#[derive(Debug)]
struct Write {
    source: SourceContent,
    seed_only: bool,
}

#[derive(Debug)]
struct PendingSave {
    editor: String,
    published: String,
    write: Write,
}

/// Watcher changes keep exact spellings, including both sides of a
/// case-only rename. A later write supersedes a pending editor save even
/// when it uses another spelling, but deleting the old spelling does not.
#[derive(Debug, Default)]
pub(crate) struct FileJournal {
    // A replacement file can share its path with a deleted folder. Each
    // deletion has its own seed_only flag, independent of later writes.
    deletions: BTreeMap<salp_fs::PathKey, bool>,
    writes: BTreeMap<salp_fs::PathKey, Write>,
    folded_saves: BTreeMap<String, PendingSave>,
}

impl FileJournal {
    /// A seed may already have writes when the first reload starts. Keep
    /// those only until the seed finishes or a recapture replaces it.
    pub(super) fn begin_reload(&mut self) {
        for seed_only in self.deletions.values_mut() {
            *seed_only = true;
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
        self.deletions.retain(|_, seed_only| !*seed_only);
        self.writes.retain(|_, write| !write.seed_only);
        self.folded_saves.retain(|_, save| !save.write.seed_only);
    }

    pub(in crate::lsp_sessions) fn is_empty(&self) -> bool {
        self.deletions.is_empty() && self.writes.is_empty() && self.folded_saves.is_empty()
    }

    /// Return the exact path to retire alongside this save in the build snapshot.
    pub(super) fn save(&mut self, save: &salp_analysis::DocumentSave) -> Option<String> {
        let write = Write {
            source: SourceContent::Text(save.text.clone()),
            seed_only: false,
        };
        let Some(editor) = &save.editor_spelling else {
            self.writes.insert(salp_fs::PathKey::new(&save.path), write);
            return None;
        };
        self.writes.remove(&salp_fs::PathKey::new(editor));
        let previous = self.folded_saves.insert(
            editor.to_ascii_lowercase(),
            PendingSave {
                editor: editor.clone(),
                published: save.path.clone(),
                write,
            },
        )?;
        (previous.published != save.path).then_some(previous.published)
    }

    /// Returns the other spelling of a save that this change supersedes.
    pub(super) fn insert(&mut self, path: String, source: Journaled) -> Option<String> {
        let mut superseded = None;
        let path = salp_fs::PathKey::from(path);
        // A later deletion supersedes writes below the folder from editors and watchers.
        if source.is_none() {
            if matches!(path.as_str(), "" | ".") {
                return None;
            }
            salp_fs::remove_subtree(&mut self.writes, &path);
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
                superseded = self
                    .folded_saves
                    .remove(&key)
                    .map(|save| save.published)
                    .filter(|saved| saved != path.as_str());
            }
        }
        if let Some(source) = source {
            self.writes.insert(
                path,
                Write {
                    source,
                    seed_only: false,
                },
            );
        } else {
            self.deletions.insert(path, false);
        }
        superseded
    }
}

impl FileJournal {
    pub(super) fn replay(
        &mut self,
        server: &mut Dispatcher,
        sources: Option<&salp_workspace::WorkspaceSources>,
    ) {
        let mut batch = salp_analysis::WorkspaceChanges::default();
        for path in self.deletions.keys() {
            server.write_workspace_file(&mut batch, path.as_str(), None, None);
        }
        for (path, write) in &self.writes {
            let source = &write.source;
            Self::replay_file_change(server, &mut batch, path.as_str(), source);
        }
        for save in self.folded_saves.values_mut() {
            let source = &save.write.source;
            // The editor saved before the scan knew the file's own spelling.
            let live = server.analysis().project_spelling(&save.editor);
            if live != save.published {
                if let Some(sources) = sources {
                    let old = std::mem::replace(&mut save.published, live.clone());
                    sources.respell_saved(old.into(), live.clone().into(), source.clone());
                }
            }
            Self::replay_file_change(server, &mut batch, &live, source);
        }
        server.commit_workspace_changes(batch);
    }

    fn replay_file_change(
        server: &mut Dispatcher,
        changes: &mut salp_analysis::WorkspaceChanges,
        path: &str,
        source: &SourceContent,
    ) {
        match source {
            SourceContent::Text(text) => {
                server.write_workspace_file(changes, path, Some(text.clone()), None)
            }
            SourceContent::Binary(bytes) => {
                server.write_workspace_binary(changes, path, Some(bytes.clone()), None)
            }
        }
    }
}
