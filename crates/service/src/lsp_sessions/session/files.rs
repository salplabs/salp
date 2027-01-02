use salp_analysis::DocumentChanges;
use salp_lsp::Dispatcher;
use salp_workspace::WorkspaceSources;
use std::sync::Arc;

use super::journal::{FileJournal, Journaled};
use super::types::TypeAcquisition;

pub(in crate::lsp_sessions) struct SessionFiles {
    pub(in crate::lsp_sessions) root_uri: String,
    sources: Option<(Arc<WorkspaceSources>, String)>,
    pub(in crate::lsp_sessions) journal: Option<FileJournal>,
}

impl SessionFiles {
    pub(super) fn new(root_uri: String) -> Self {
        Self {
            root_uri,
            sources: None,
            journal: Some(FileJournal::default()),
        }
    }

    pub(super) fn sources(&self) -> Option<&WorkspaceSources> {
        self.sources.as_ref().map(|(sources, _)| sources.as_ref())
    }

    pub(super) fn replay(&mut self, server: &mut Dispatcher) {
        if let Some(journal) = &mut self.journal {
            let sources = self.sources.as_ref().map(|(sources, _)| sources.as_ref());
            journal.replay(server, sources);
        }
    }

    pub(super) fn end_seed(&mut self, reloading: bool) {
        if reloading {
            if let Some(journal) = &mut self.journal {
                journal.end_seed();
            }
        } else {
            self.journal = None;
        }
    }

    pub(in crate::lsp_sessions) fn bind_sources(
        &mut self,
        sources: Arc<salp_workspace::WorkspaceSources>,
        owner: String,
    ) {
        if let Some(source) = sources
            .snapshot(None)
            .source(camino::Utf8Path::new("config.json"))
        {
            if let Ok(config) = salp_project_config::parse_project_config(source) {
                sources.set_config_from_source(
                    camino::Utf8Path::new("config.json"),
                    source,
                    config,
                );
            }
        }
        self.sources = Some((sources, owner));
    }

    pub(super) fn publish(
        &mut self,
        server: &mut Dispatcher,
        types: &mut TypeAcquisition,
        changes: DocumentChanges,
    ) {
        if changes.files.is_empty() {
            return;
        }
        for (path, text) in &changes.files {
            types.edited(server.analysis(), path.as_str(), text.effective());
        }
        let saves: Vec<_> = changes
            .saves
            .into_iter()
            .map(|save| {
                let retired = self
                    .journal
                    .as_mut()
                    .and_then(|journal| journal.save(&save));
                (retired, save.path, save.text)
            })
            .collect();
        if let Some((sources, owner)) = &self.sources {
            sources.publish_documents(
                owner,
                saves.into_iter().flat_map(|(retired, path, text)| {
                    retired
                        .into_iter()
                        .map(|old| (old.into(), None))
                        .chain(std::iter::once((path.into(), Some(text))))
                }),
                changes
                    .files
                    .into_iter()
                    .map(|(path, binding)| (path, binding.into_overlay())),
            );
            server.share_edits();
        }
    }

    pub(super) fn journal_file_change(&mut self, path: String, source: Journaled) {
        if let Some(journal) = &mut self.journal {
            if let (Some(saved), Some((sources, _))) = (journal.insert(path, source), &self.sources)
            {
                sources.set_saved(saved.into(), None);
            }
        }
    }

    pub(super) fn close(&mut self) {
        self.journal = None;
        if let Some((sources, owner)) = self.sources.take() {
            sources.set_overlays(&owner, Default::default());
        }
    }
}

impl Drop for SessionFiles {
    fn drop(&mut self) {
        self.close();
    }
}
