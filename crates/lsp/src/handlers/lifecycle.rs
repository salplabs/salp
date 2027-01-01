//! Document lifecycle and watched-file events.

use crate::outbound::Encoding;
use crate::{Dispatcher, DocumentEvent};
use salp_analysis::PublishDiagnostics;

use lsp_types::{
    DidChangeTextDocumentParams, DidCloseTextDocumentParams, DidOpenTextDocumentParams,
    DidSaveTextDocumentParams,
};
use serde_json::Value;

impl Dispatcher {
    pub(crate) fn did_open(
        &mut self,
        params: DidOpenTextDocumentParams,
    ) -> (Vec<Value>, Option<DocumentEvent>) {
        let item = params.text_document;
        let uri = item.uri.to_string();
        if let Some(path) = self.analysis.project_relative_path(&uri) {
            self.workspace_diagnostics.document_opened(&path);
        }
        // Opening a tab (including restored tabs at startup) is not typing: it
        // keeps no closed file waiting, and its own first check starts at once.
        self.forget_completions(&uri);
        let mut responses = self.semantic_tokens.cancel_document(&uri);
        self.analysis.open_document(
            uri.clone(),
            item.language_id,
            item.version,
            item.text,
            self.defer_diagnostics,
        );
        if self.defer_diagnostics {
            self.diagnostics.schedule_immediate(uri, item.version);
        } else {
            responses.extend(self.publish_diagnostics_at(&uri, Some(item.version)));
        }
        (responses, Some(DocumentEvent::Opened(item.uri)))
    }

    pub(crate) fn did_change(
        &mut self,
        params: DidChangeTextDocumentParams,
    ) -> (Vec<Value>, Option<DocumentEvent>) {
        let uri = params.text_document.uri.to_string();
        let version = params.text_document.version;
        let changes = params
            .content_changes
            .into_iter()
            .map(|change| salp_analysis::DocumentContentChange {
                range: change.range.map(|range| {
                    (
                        (range.start.line, range.start.character),
                        (range.end.line, range.end.character),
                    )
                }),
                text: change.text,
            })
            .collect();
        let Some(change) = self
            .analysis
            .prepare_document_change(&uri, version, changes)
        else {
            return (Vec::new(), None);
        };
        let mut responses = self.before_edit(&uri);
        self.analysis
            .apply_document_change(change, self.defer_diagnostics);
        responses.extend(self.after_edit(uri, version));
        (
            responses,
            Some(DocumentEvent::Changed(params.text_document.uri)),
        )
    }

    pub(crate) fn did_save(
        &mut self,
        params: DidSaveTextDocumentParams,
    ) -> (Vec<Value>, Option<DocumentEvent>) {
        let uri = params.text_document.uri.to_string();
        let Some(document) = self.analysis.document_info(&uri) else {
            return (Vec::new(), None);
        };
        let (language_id, version) = (document.language_id.clone(), document.version);
        let responses = match params.text {
            Some(text) if !document.text.equals(&text) => {
                self.update_document(uri.clone(), language_id, version, text)
            }
            _ if self.defer_diagnostics => {
                self.diagnostics.schedule(uri.clone(), version);
                Vec::new()
            }
            _ => self.publish_diagnostics_at(&uri, Some(version)),
        };
        // A save changes one disk contribution; config saves retarget the
        // project settings.
        if self.analysis.record_saved_document(&uri) {
            self.project_changed();
        }
        (
            responses,
            Some(DocumentEvent::Saved(params.text_document.uri)),
        )
    }

    /// Answer the token requests for the text before the edit.
    fn before_edit(&mut self, uri: &str) -> Vec<Value> {
        self.last_edit = Some(web_time::Instant::now());
        self.semantic_tokens.cancel_document(uri)
    }
    fn update_document(
        &mut self,
        uri: String,
        language_id: String,
        version: i32,
        text: String,
    ) -> Vec<Value> {
        // The text changes, but not its version.
        self.forget_completions(&uri);
        let mut responses = self.before_edit(&uri);
        self.analysis.open_document(
            uri.clone(),
            language_id,
            version,
            text,
            self.defer_diagnostics,
        );
        responses.extend(self.after_edit(uri, version));
        responses
    }
    fn after_edit(&mut self, uri: String, version: i32) -> Vec<Value> {
        if self.defer_diagnostics {
            self.diagnostics.schedule(uri, version);
            Vec::new()
        } else {
            self.publish_diagnostics_at(&uri, Some(version))
        }
    }
    fn publish_diagnostics_at(&self, uri: &str, expected_version: Option<i32>) -> Vec<Value> {
        self.analysis
            .findings_at(uri, expected_version)
            .map(|(version, file)| {
                Encoding::Value
                    .publish(
                        uri,
                        Some(version),
                        &PublishDiagnostics::new(&file.source, &file.findings),
                    )
                    .into_value()
            })
            .into_iter()
            .collect()
    }

    pub(crate) fn did_close(
        &mut self,
        params: DidCloseTextDocumentParams,
    ) -> (Vec<Value>, Option<DocumentEvent>) {
        let uri = params.text_document.uri.to_string();
        self.forget_document(&uri);
        if !self.analysis.is_open(&uri) {
            return (Vec::new(), None);
        }
        // Cancel work for the overlay before publishing the disk version.
        self.diagnostics.cancel_document(&uri);
        let mut responses = self.semantic_tokens.cancel_document(&uri);
        // The file an editor shares can have another spelling than its URI.
        let project_path = self.analysis.project_relative_path(&uri);
        let (language, changed) = self
            .analysis
            .close_document(&uri)
            .expect("document is open");
        if changed {
            self.project_changed();
        }
        if language.is_supported() {
            let project_file = project_path
                .as_deref()
                .filter(|_| self.workspace_diagnostics.enabled())
                .and_then(|path| Some((self.analysis.project_file_uri(path)?, path)))
                .filter(|(file, _)| self.analysis.contains_project_file(file));
            // The workspace can replace diagnostics only under the same URI.
            let replaced = project_file.is_some_and(|(file, path)| {
                self.workspace_diagnostics.document_closed(path);
                file == uri
            });
            if !replaced {
                responses.push(
                    Encoding::Value
                        .publish(&uri, None, &PublishDiagnostics::default())
                        .into_value(),
                );
            }
        }
        (
            responses,
            Some(DocumentEvent::Closed(
                params.text_document.uri,
                project_path,
            )),
        )
    }
}
