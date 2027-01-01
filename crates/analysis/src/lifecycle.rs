//! Document edits own their source inputs and incremental indexes here.
use crate::analysis::IncrementalSnapshotState;
use crate::{Analysis, Language, LineIndex};
use lsp_types::Position;
use salp_revision::Revision;
use salp_syntax::{TextChange, TextChanges};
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
    previous: crate::documents::DocumentStamp,
    text: Revision,
    incremental: IncrementalSnapshotState,
}

/// Pegea sends separate replacements from right to left, so all their
/// positions still refer to the original text. Read them in text order.
/// A change that may depend on an earlier one needs the sequential path.
fn replace_all(
    text: &Revision,
    lines: &LineIndex,
    changes: &[DocumentContentChange],
) -> Option<Revision> {
    let offset = |(line, column)| lines.offset(text.len(), Position::new(line, column));
    let mut parts = Vec::with_capacity(2 * changes.len() + 1);
    let mut from = 0;
    for change in changes.iter().rev() {
        let (start, end) = change.range?;
        let (start, end) = (offset(start), offset(end));
        if start > end || (!parts.is_empty() && start <= from) {
            return None;
        }
        parts.push(&text[from..start]);
        parts.push(&change.text);
        from = end;
    }
    parts.push(&text[from..]);
    Some(Revision::editable_from_parts(&parts))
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
        // A second view can reopen the same bytes. Keep the immutable text
        // and indexes, but install a fresh document for outstanding requests.
        let (text, indexes) = match self.documents.get(&uri) {
            Some(old) if old.text.equals(&text) => {
                drop(text);
                let snapshot = &old.snapshot;
                (
                    old.text.clone(),
                    Some(IncrementalSnapshotState {
                        line_index: snapshot.line_index.clone(),
                        json_index: snapshot.json_index().cloned(),
                    }),
                )
            }
            // All deferred parsers can borrow a window into the editor buffer.
            _ if defer => (Revision::editable(text), None),
            _ => (text.into(), None),
        };
        self.install_document(uri, language_id, version, text, indexes, defer);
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
        let editor = document.effective_snapshot();
        let mut text = document.text.clone();
        let mut line_index = editor.line_index.clone();
        let mut json_index = editor.json_index().cloned();
        let mut edits = Some(TextChanges::default());
        // Small batches keep their incremental indexes. For Replace All, build
        // each index once instead of shifting its suffix after every match.
        let mut changes = changes;
        if changes.len() > 16 {
            if let Some(next) = replace_all(&text, &line_index, &changes) {
                if next != text {
                    line_index = LineIndex::new(&next);
                    json_index = None;
                    text = next;
                    edits = None;
                }
                changes.clear();
            }
        }
        for change in changes {
            if let Some(((start_line, start_character), (end_line, end_character))) = change.range {
                let start =
                    line_index.offset(text.len(), Position::new(start_line, start_character));
                let end = line_index.offset(text.len(), Position::new(end_line, end_character));
                let replacement = change.text;
                if end.checked_sub(start)? == replacement.len()
                    && text.read(start..end, |old| old == replacement)?
                {
                    continue;
                }
                let next = text.replace(start..end, &replacement)?;
                let inserted = replacement.len();
                if !line_index.edit_ascii_row(start, end, &replacement) {
                    let rows = line_index.changed_lines(next.len(), start, end, inserted);
                    next.read(rows, |segment| {
                        line_index.update_lines(segment, next.len(), start, end, inserted)
                    })?;
                }
                json_index = json_index
                    .and_then(|index| index.edit_revision(&text, &next, start..end, &replacement));
                if let Some(edits) = &mut edits {
                    edits.push(TextChange {
                        start: u32::try_from(start).ok()?,
                        old_end: u32::try_from(end).ok()?,
                        new_end: u32::try_from(start + inserted).ok()?,
                    });
                }
                text = next;
            } else if !text.equals(&change.text) {
                line_index = LineIndex::new(&change.text);
                text = change.text.into();
                json_index = None;
                edits = None;
            }
        }
        if let Some(edits) = edits {
            text.set_edit(&document.text, edits);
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
            previous: document.stamp(),
            text,
            incremental,
        })
    }
    /// Apply only while the original document remains installed, even across version reuse.
    pub fn apply_document_change(&mut self, change: DocumentChange, defer: bool) -> bool {
        if !self
            .documents
            .get(&change.uri)
            .is_some_and(|doc| change.previous.matches(doc))
        {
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
        text: Revision,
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
            text.clone(),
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
            let tokens = salp_source::json_parse(&self.db, input.file).tokens();
            let tokens = Some(tokens.clone());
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
        self.release_detached(uri);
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
    fn replace_all_prepares_one_buffer_and_indexes_the_changed_lines() {
        let mut analysis = Analysis::try_new().unwrap();
        let uri = "file:///document.lang";
        let line = format!("😀old={}\r\n", "x".repeat(140));
        analysis.open_document(uri.into(), "lang".into(), 1, line.repeat(1000), true);
        let edits = (0..1000)
            .rev()
            .map(|line| DocumentContentChange {
                range: Some(((line, 2), (line, 5))),
                text: "new\nmore".into(),
            })
            .collect();
        let change = analysis.prepare_document_change(uri, 2, edits).unwrap();
        let expected = line.replace("old", "new\nmore").repeat(1000);
        assert!(change.text.equals(&expected));
        assert!(change.text.contiguous().is_some());
        assert_eq!(
            change
                .incremental
                .line_index
                .offset(expected.len(), Position::new(1999, 4)),
            expected.rfind('=').unwrap()
        );
    }

    #[test]
    fn changes_in_inserted_text_use_intermediate_positions() {
        let mut analysis = Analysis::try_new().unwrap();
        let uri = "file:///document.lang";
        analysis.open_document(uri.into(), "lang".into(), 1, "x".into(), true);
        let edits = (0..100)
            .map(|i| DocumentContentChange {
                range: Some(((0, i), (0, i + 1))),
                text: "ab".into(),
            })
            .collect();
        let change = analysis.prepare_document_change(uri, 2, edits).unwrap();
        assert_eq!(&*change.text, format!("{}b", "a".repeat(100)));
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
        assert!(before.source.same(&reopened.source));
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
            assert!(original.same(&current.text));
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
