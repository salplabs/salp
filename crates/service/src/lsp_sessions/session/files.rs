use salp_analysis::{DocumentEvent, OpenDocuments};
use salp_lsp::Dispatcher;
use salp_revision::Revision;
use salp_workspace::WorkspaceSources;
use std::sync::Arc;

use super::journal::{FileJournal, Journaled};
use super::types::TypeAcquisition;

pub(super) enum Change<'a> {
    Editors(Vec<DocumentEvent>),
    Snapshot(String),
    Saved {
        path: &'a str,
        text: Option<&'a Revision>,
        installed: bool,
        affected: &'a [String],
    },
}

pub(in crate::lsp_sessions) struct SessionFiles {
    pub(in crate::lsp_sessions) root_uri: String,
    sources: Option<(Arc<WorkspaceSources>, String)>,
    open: OpenDocuments,
    pub(in crate::lsp_sessions) journal: Option<FileJournal>,
}

impl SessionFiles {
    pub(super) fn new(root_uri: String) -> Self {
        Self {
            root_uri,
            sources: None,
            open: OpenDocuments::default(),
            journal: Some(FileJournal::default()),
        }
    }

    pub(super) fn sources(&self) -> Option<&WorkspaceSources> {
        self.sources.as_ref().map(|(sources, _)| sources.as_ref())
    }

    pub(super) fn replay(&mut self, server: &mut Dispatcher, reloading: bool) {
        if let Some(journal) = &self.journal {
            journal.replay(server, self.sources());
        }
        self.end_seed(reloading);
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

    pub(super) fn apply(
        &mut self,
        server: &mut Dispatcher,
        types: &mut TypeAcquisition,
        change: Change<'_>,
    ) {
        let changes = match change {
            Change::Editors(events) => self.open.apply(server.analysis(), &self.root_uri, events),
            Change::Snapshot(root) => {
                self.root_uri = root;
                self.open.rebind(server.analysis(), &self.root_uri, None)
            }
            Change::Saved {
                path,
                text,
                installed,
                affected,
            } => {
                let edits = self
                    .open
                    .rebind(server.analysis(), &self.root_uri, Some(path));
                // A folder deletion also removes imports in its closed descendants.
                // Open files publish their surviving text with the other edits below.
                if installed {
                    types.installed_package_changed();
                } else {
                    if text.is_none() {
                        for removed in affected {
                            if removed != path && !edits.has_overlay(removed) {
                                types.compare(server.analysis(), removed, None);
                            }
                        }
                    }
                    if path == "config.json" || !edits.has_overlay(path) {
                        types.compare(server.analysis(), path, text);
                    }
                }
                edits
            }
        };
        for save in changes.saves {
            if let Some(journal) = &mut self.journal {
                if server.analysis().case_insensitive_paths() {
                    journal.save(&save.spelling, &save.text);
                } else {
                    self.journal_file_change(
                        save.spelling,
                        Some(salp_workspace::SourceContent::Text(save.text.clone())),
                    );
                }
            }
            if let Some((sources, _)) = &self.sources {
                sources.set_saved(
                    save.path.into(),
                    Some(salp_workspace::SourceContent::Text(save.text)),
                );
            }
        }
        if changes.files.is_empty() {
            return;
        }
        for (path, text) in &changes.files {
            types.edited(server, path.as_str(), text.as_ref());
        }
        if let Some((sources, owner)) = &self.sources {
            sources.update_overlays(
                owner,
                changes
                    .files
                    .into_iter()
                    .map(|(path, text)| (path, text.map(salp_workspace::SourceContent::Text))),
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
