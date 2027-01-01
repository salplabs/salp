//! What an edit of closed files was made for. They have no version, and the
//! index can be a moment behind the disk.

use std::collections::BTreeMap;

use lsp_types::{DocumentChangeOperation, DocumentChanges, ResourceOp, WorkspaceEdit};
use serde::Serialize;

use crate::analysis::Analysis;

/// A workspace edit for Salp's editors, which refuse it for a closed file that
/// has another text by now. Others ignore `sources`.
#[derive(Serialize)]
pub struct SourcedEdit {
    #[serde(flatten)]
    edit: WorkspaceEdit,
    /// [`text_hash`] of each closed file, by its URI before the edit.
    sources: BTreeMap<String, u32>,
}

impl Analysis {
    pub fn with_sources(&self, edit: Option<WorkspaceEdit>) -> Option<SourcedEdit> {
        let edit = edit?;
        let sources = edited_uris(&edit)
            .filter(|uri| self.document(uri).is_none())
            .filter_map(|uri| {
                let file = self.project_source_file(uri)?;
                Some((
                    uri.to_owned(),
                    text_hash(&file.revision(&self.db).to_string()),
                ))
            })
            .collect();
        Some(SourcedEdit { edit, sources })
    }
}

fn edited_uris(edit: &WorkspaceEdit) -> impl Iterator<Item = &str> {
    let (texts, steps) = match &edit.document_changes {
        Some(DocumentChanges::Edits(texts)) => (texts.as_slice(), &[][..]),
        Some(DocumentChanges::Operations(steps)) => (&[][..], steps.as_slice()),
        None => (&[][..], &[][..]),
    };
    let steps = steps.iter().filter_map(|step| match step {
        DocumentChangeOperation::Edit(text) => Some(&text.text_document.uri),
        DocumentChangeOperation::Op(ResourceOp::Rename(file)) => Some(&file.old_uri),
        DocumentChangeOperation::Op(_) => None,
    });
    let changes = edit.changes.iter().flat_map(|changes| changes.keys());
    changes
        .chain(texts.iter().map(|text| &text.text_document.uri))
        .chain(steps)
        .map(|uri| uri.as_str())
}

/// FNV-1a over UTF-16, as `textHash` of the editor computes it. A byte order
/// mark and carriage returns don't count, as not every reader keeps them.
fn text_hash(text: &str) -> u32 {
    text.strip_prefix('\u{feff}')
        .unwrap_or(text)
        .encode_utf16()
        .filter(|unit| *unit != u16::from(b'\r'))
        .fold(0x811c_9dc5, |hash, unit| {
            (hash ^ u32::from(unit)).wrapping_mul(0x0100_0193)
        })
}

#[cfg(test)]
mod tests {
    use super::text_hash;

    /// The editor's test has the same numbers.
    #[test]
    fn hashes_match_the_editor() {
        assert_eq!(text_hash(""), 0x811c_9dc5);
        assert_eq!(
            text_hash("\u{feff}a\r\n\u{e9}\u{1f642}"),
            text_hash("a\n\u{e9}\u{1f642}")
        );
        assert_eq!(text_hash("a\n\u{e9}\u{1f642}"), 0xeffd_e8a2);
    }
}
