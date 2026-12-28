//! Document lifecycle and watched-file events.

use crate::outbound::Encoding;
use crate::Dispatcher;
use salp_analysis::PublishDiagnostics;

use lsp_types::{
    DidChangeTextDocumentParams, DidCloseTextDocumentParams, DidOpenTextDocumentParams,
    DidSaveTextDocumentParams,
};
use serde_json::Value;

impl Dispatcher {
    pub(crate) fn did_open(&mut self, params: DidOpenTextDocumentParams) -> Vec<Value> {
        let item = params.text_document;
        let uri = item.uri.to_string();
        if let Some(path) = self.analysis.project_relative_path(&uri) {
            self.workspace_diagnostics.document_opened(&path);
        }
        // Opening a tab (including restored tabs at startup) is not active typing:
        // cancel in-flight background jobs so open_document does not block waiting for
        // database handles, but do not arm the 400ms closed-file idle gate or debounce
        // its first diagnostics pass.
        self.forget_completions(&uri);
        self.diagnostics.cancel_in_flight(&uri);
        let mut responses = self.semantic_tokens.cancel_document(&uri);
        self.workspace_diagnostics.yield_to_edit();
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
        responses
    }

    pub(crate) fn did_change(&mut self, params: DidChangeTextDocumentParams) -> Vec<Value> {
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
            return Vec::new();
        };
        let mut responses = self.before_edit(&uri);
        self.analysis
            .apply_document_change(change, self.defer_diagnostics);
        responses.extend(self.after_edit(uri, version));
        responses
    }

    pub(crate) fn did_save(&mut self, params: DidSaveTextDocumentParams) -> Vec<Value> {
        let uri = params.text_document.uri.to_string();
        let Some(document) = self.analysis.document_info(&uri) else {
            return Vec::new();
        };
        let (language_id, version) = (document.language_id.clone(), document.version);
        let responses = match params.text {
            Some(text) if text != document.text.as_ref() => {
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
        responses
    }

    /// Stop what works on the text before the edit. The edit would wait for
    /// the database handles of running jobs. Answers their requests.
    fn before_edit(&mut self, uri: &str) -> Vec<Value> {
        self.forget_completions(uri);
        self.last_edit = Some(web_time::Instant::now());
        self.diagnostics.cancel_in_flight(uri);
        self.workspace_diagnostics.yield_to_edit();
        self.semantic_tokens.cancel_document(uri)
    }
    fn update_document(
        &mut self,
        uri: String,
        language_id: String,
        version: i32,
        text: String,
    ) -> Vec<Value> {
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

    pub(crate) fn did_close(&mut self, params: DidCloseTextDocumentParams) -> Vec<Value> {
        let uri = params.text_document.uri.to_string();
        self.forget_document(&uri);
        if !self.analysis.is_open(&uri) {
            return Vec::new();
        }
        // Closing commits the disk version back into Salsa. Cancel queued
        // jobs before that write waits for their database handles.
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
                .filter(|_| self.workspace_diagnostics.enabled())
                .and_then(|path| Some((self.analysis.project_file_uri(&path)?, path)))
                .filter(|(file, _)| self.analysis.contains_project_file(file));
            if let Some((file, path)) = project_file {
                self.workspace_diagnostics.document_closed(&path);
                // The workspace can replace the editor's diagnostics only
                // when it publishes under the same URI.
                if file == uri {
                    return responses;
                }
            }
            responses.push(
                Encoding::Value
                    .publish(&uri, None, &PublishDiagnostics::default())
                    .into_value(),
            );
        }
        responses
    }
}
