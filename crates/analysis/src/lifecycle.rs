//! Document edits own their source inputs and incremental indexes here.
use crate::analysis::IncrementalSnapshotState;
use crate::{Analysis, Language, LineIndex};
use lsp_types::Position;
use std::borrow::Cow;
use std::sync::Arc;

/// UTF-16 line/character position shared by editor hosts.
pub type SourcePosition = (u32, u32);
/// Inclusive-start / exclusive-end span in UTF-16 positions.
pub type SourceRange = (SourcePosition, SourcePosition);

/// Host document edit before analysis indexes it. Ranges are UTF-16 positions.
#[derive(Debug, Clone)]
pub struct DocumentContentChange {
    /// `None` replaces the whole document.
    pub range: Option<SourceRange>,
    pub text: String,
}

/// A validated edit, prepared without changing analysis state. Its indexes remain opaque.
pub struct DocumentChange {
    uri: String,
    language_id: String,
    version: i32,
    previous_version: i32,
    previous_source: Arc<str>,
    text: Arc<str>,
    incremental: IncrementalSnapshotState,
}

/// Concatenate valid UTF-8 directly in its final shared allocation.
fn join_revision(prefix: &str, inserted: &str, suffix: &str) -> Arc<str> {
    let len = prefix
        .len()
        .checked_add(inserted.len())
        .and_then(|n| n.checked_add(suffix.len()))
        .expect("document length overflow");
    let mut bytes = Arc::<[u8]>::new_uninit_slice(len);
    let (left, rest) = Arc::get_mut(&mut bytes).unwrap().split_at_mut(prefix.len());
    let (middle, right) = rest.split_at_mut(inserted.len());
    left.write_copy_of_slice(prefix.as_bytes());
    middle.write_copy_of_slice(inserted.as_bytes());
    right.write_copy_of_slice(suffix.as_bytes());
    // SAFETY: the three disjoint slices cover the allocation, each filled
    // from a str. str and [u8] have identical layout and length metadata.
    unsafe { Arc::from_raw(Arc::into_raw(bytes.assume_init()) as *const str) }
}

impl Analysis {
    pub fn open_document(
        &mut self,
        uri: String,
        language_id: String,
        version: i32,
        text: String,
        defer: bool,
    ) {
        // A second view can reopen the same bytes. Share only immutable
        // indexes. A fresh source identity invalidates pending changes even
        // when the client reuses the version.
        let indexes = self
            .documents
            .get(&uri)
            .filter(|old| old.text.as_ref() == text)
            .map(|old| {
                let snapshot = &old.snapshot;
                IncrementalSnapshotState {
                    line_index: snapshot.line_index.clone(),
                    json_index: snapshot.json_index().cloned(),
                }
            });
        self.install_document(uri, language_id, version, text.into(), indexes, defer);
    }
    /// Apply ordered edits. Stale versions and invalid byte boundaries leave the document intact.
    pub fn prepare_document_change(
        &self,
        uri: &str,
        version: i32,
        changes: Vec<DocumentContentChange>,
    ) -> Option<DocumentChange> {
        let document = self.documents.get(uri)?;
        if version <= document.version {
            return None;
        }
        // A single splice writes directly into the next immutable revision.
        // For ordered batches keep one mutable buffer across intermediate edits.
        let editor = document.effective_snapshot();
        let mut text = Cow::Borrowed(document.text.as_ref());
        let single = changes.len() == 1;
        let mut spliced = None;
        let mut line_index = editor.line_index.clone();
        let mut json_index = editor.json_index().cloned();
        for change in changes {
            if let Some(((start_line, start_character), (end_line, end_character))) = change.range {
                let start =
                    line_index.offset(text.len(), Position::new(start_line, start_character));
                let end = line_index.offset(text.len(), Position::new(end_line, end_character));
                if start > end || !text.is_char_boundary(start) || !text.is_char_boundary(end) {
                    return None;
                }
                let replacement = change.text;
                if text[start..end] == replacement {
                    continue;
                }
                let inserted_len = replacement.len();
                let updated: &str = if single {
                    spliced.insert(join_revision(&text[..start], &replacement, &text[end..]))
                } else {
                    text.to_mut().replace_range(start..end, &replacement);
                    text.as_ref()
                };
                line_index.update_after_replace(updated, start, end, inserted_len);
                json_index = json_index
                    .and_then(|index| index.try_apply_replace(updated, start..end, inserted_len));
            } else if change.text != text {
                // Hosts may resend an unchanged full document to advance the
                // version; keep both indexes in that case.
                text = Cow::Owned(change.text);
                line_index = LineIndex::new(&text);
                json_index = None;
            }
        }
        let incremental = IncrementalSnapshotState {
            line_index,
            json_index,
        };
        let language_id = document.language_id.clone();
        Some(DocumentChange {
            uri: uri.to_owned(),
            language_id,
            version,
            previous_version: document.version,
            previous_source: Arc::clone(&document.text),
            text: spliced.unwrap_or_else(|| match text {
                Cow::Borrowed(_) => Arc::clone(&document.text),
                Cow::Owned(text) => Arc::from(text),
            }),
            incremental,
        })
    }
    /// Apply only while the original document remains installed, even across version reuse.
    pub fn apply_document_change(&mut self, change: DocumentChange, defer: bool) -> bool {
        if self.documents.get(&change.uri).is_none_or(|document| {
            // A new open always owns a fresh allocation. A no-op change
            // can reuse its source because its version strictly advances.
            document.version != change.previous_version
                || !Arc::ptr_eq(&document.text, &change.previous_source)
        }) {
            return false;
        }
        self.install_document(
            change.uri,
            change.language_id,
            change.version,
            change.text,
            Some(change.incremental),
            defer,
        );
        true
    }
    fn install_document(
        &mut self,
        uri: String,
        language_id: String,
        version: i32,
        text: Arc<str>,
        incremental: Option<IncrementalSnapshotState>,
        defer: bool,
    ) {
        // The previous version's parse (completed analysis or shared deferred
        // JSON parse) is the base the new revision's parse splices into.
        let previous = self.documents.get(&uri);
        let base = previous.and_then(|previous| {
            let snapshot = previous.effective_snapshot();
            if let Some(document) = snapshot.cached_json_document() {
                return Some(salp_source::ParseBase::json(
                    Arc::clone(document),
                    snapshot.json_index().cloned(),
                ));
            }
            if let Some(document) = snapshot.mcfunction_index() {
                return Some(salp_source::ParseBase::document(Arc::clone(document)));
            }
            snapshot
                .lang()
                .map(|document| salp_source::ParseBase::document(Arc::clone(document)))
        });
        // One input per resource: inside the project this is the overlay of
        // the project's input, so the index and this view share its parse.
        // The document and the input share this version's one allocation.
        let input = self.write_document_input(
            &uri,
            Arc::clone(&text),
            base,
            Self::overlay_due(defer),
            previous.is_none(),
        );
        // A JSON view whose tokens could not be updated in place takes them
        // from the revision's shared parse (a splice after most edits)
        // instead of lexing the text a second time.
        let mut incremental = incremental;
        if Language::detect(&uri, &language_id) == Language::Json
            && incremental
                .as_ref()
                .is_none_or(|state| state.json_index.is_none())
        {
            let tokens = salp_source::json_parse(&self.db, input.file)
                .tokens()
                .cloned();
            match incremental.as_mut() {
                Some(state) => state.json_index = tokens,
                None => {
                    incremental = Some(IncrementalSnapshotState {
                        line_index: crate::LineIndex::new(&text),
                        json_index: tokens,
                    })
                }
            }
        }
        let document =
            self.new_document(&uri, language_id, version, text, incremental, Some(input));
        // Analyze now unless it can wait for a pause: synchronous hosts and
        // Molang, whose parse is cheap enough that completion and signature
        // help never have to wait for it.
        if !defer || document.language == Language::Molang {
            document.ensure_analysis_with_db(&self.bedrock, Some(&self.db), Some(input.file));
        }
        self.documents.insert(uri, document);
        if !defer {
            self.commit_project(None);
        }
    }
    /// Remove an editor overlay and report whether committed project inputs changed.
    pub fn close_document(&mut self, uri: &str) -> Option<(Language, bool)> {
        let document = self.documents.remove(uri)?;
        let changed = self.remove_document_overlay(&document);
        Some((document.language, changed))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn replacement(text: &str) -> Vec<DocumentContentChange> {
        vec![DocumentContentChange {
            range: None,
            text: text.into(),
        }]
    }

    #[test]
    fn identical_open_shares_tokens_but_rejects_pending_changes() {
        let mut analysis = Analysis::try_new().unwrap();
        let uri = "file:///document.json";
        let open = |analysis: &mut Analysis, source: &str| {
            analysis.open_document(uri.into(), "json".into(), 1, source.into(), true);
        };
        let source = r#"{"note":"😀"}"#;
        open(&mut analysis, source);
        let before = analysis.document(uri).unwrap().snapshot.clone();
        let stale = analysis
            .prepare_document_change(uri, 2, replacement("null"))
            .unwrap();
        open(&mut analysis, source);
        let reopened = &analysis.document(uri).unwrap().snapshot;
        assert!(std::ptr::eq(
            before.json_tokens().unwrap(),
            reopened.json_tokens().unwrap()
        ));
        assert!(!analysis.apply_document_change(stale, true));
        open(&mut analysis, "[1,2]");
        assert_ne!(
            before.json_tokens(),
            analysis.document(uri).unwrap().snapshot.json_tokens()
        );
    }

    #[test]
    fn prepared_changes_reject_reopened_documents_at_the_same_version() {
        let mut analysis = Analysis::try_new().unwrap();
        let uri = "file:///document.molang";
        analysis.open_document(uri.into(), "molang".into(), 1, "1".into(), true);
        let stale = analysis
            .prepare_document_change(uri, 2, replacement("2"))
            .unwrap();
        analysis.close_document(uri).unwrap();
        analysis.open_document(uri.into(), "molang".into(), 1, "1".into(), true);

        assert!(!analysis.apply_document_change(stale, true));
        assert_eq!(analysis.document_info(uri).unwrap().text.as_ref(), "1");
    }

    #[test]
    fn prepared_changes_reject_replaced_documents_at_the_same_version() {
        let mut analysis = Analysis::try_new().unwrap();
        let uri = "file:///document.molang";
        analysis.open_document(uri.into(), "molang".into(), 1, "1".into(), true);
        let stale = analysis
            .prepare_document_change(uri, 2, replacement("2"))
            .unwrap();
        analysis.open_document(uri.into(), "molang".into(), 1, "3".into(), true);

        assert!(!analysis.apply_document_change(stale, true));
        assert_eq!(analysis.document_info(uri).unwrap().text.as_ref(), "3");
    }

    #[test]
    fn prepared_changes_reject_documents_from_another_analysis() {
        let mut original = Analysis::try_new().unwrap();
        let mut other = Analysis::try_new().unwrap();
        let uri = "file:///document.molang";
        original.open_document(uri.into(), "molang".into(), 1, "1".into(), true);
        other.open_document(uri.into(), "molang".into(), 1, "1".into(), true);
        let change = original
            .prepare_document_change(uri, 2, replacement("2"))
            .unwrap();

        assert!(!other.apply_document_change(change, true));
        assert_eq!(other.document_info(uri).unwrap().text.as_ref(), "1");
    }

    #[test]
    fn unchanged_edits_advance_the_version_without_copying_the_source() {
        let mut analysis = Analysis::try_new().unwrap();
        let uri = "file:///noop.json";
        let source = r#"["😀"]"#;
        analysis.open_document(uri.into(), "json".into(), 1, source.into(), true);
        let original = analysis.document_info(uri).unwrap().text;
        let stale = analysis
            .prepare_document_change(uri, 4, replacement("[]"))
            .unwrap();
        for (version, changes) in [
            (2, replacement(source)),
            (
                3,
                vec![DocumentContentChange {
                    range: Some(((0, 2), (0, 4))),
                    text: "😀".into(),
                }],
            ),
        ] {
            let change = analysis
                .prepare_document_change(uri, version, changes)
                .unwrap();
            assert!(analysis.apply_document_change(change, true));
            let current = analysis.document_info(uri).unwrap();
            assert_eq!(current.version, version);
            assert!(Arc::ptr_eq(&original, &current.text));
        }
        assert!(!analysis.apply_document_change(stale, true));
    }

    #[test]
    fn prepared_changes_apply_only_to_their_original_version() {
        let mut analysis = Analysis::try_new().unwrap();
        let uri = "file:///document.molang";
        analysis.open_document(uri.into(), "molang".into(), 1, "1".into(), true);
        let first = analysis
            .prepare_document_change(uri, 2, replacement("2"))
            .unwrap();
        let stale = analysis
            .prepare_document_change(uri, 3, replacement("3"))
            .unwrap();
        assert_eq!(analysis.document_info(uri).unwrap().text.as_ref(), "1");
        assert!(analysis.apply_document_change(first, true));
        assert!(!analysis.apply_document_change(stale, true));
        assert_eq!(analysis.document_info(uri).unwrap().text.as_ref(), "2");
        assert!(analysis
            .prepare_document_change(uri, 2, replacement("stale"))
            .is_none());
    }
}
