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
                Some((uri.to_owned(), text_hash(file.revision(&self.db))))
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

/// FNV-1a over UTF-16, as `textHash` of the editor computes it for the text it
/// would show. `\r\n` counts as `\n`, as an editor keeps no more of it. A single
/// `\r` counts as itself: it ends a line there but not here, so positions behind
/// it differ.
fn text_hash(text: &str) -> u32 {
    let mut units = text.encode_utf16().peekable();
    let mut hash = 0x811c_9dc5_u32;
    while let Some(unit) = units.next() {
        if unit != u16::from(b'\r') || units.peek() != Some(&u16::from(b'\n')) {
            hash = (hash ^ u32::from(unit)).wrapping_mul(0x0100_0193);
        }
    }
    hash
}

#[cfg(test)]
mod tests {
    use super::text_hash;

    /// The editor's test has the same numbers.
    #[test]
    fn hashes_match_the_editor() {
        assert_eq!(text_hash(""), 0x811c_9dc5);
        assert_eq!(text_hash("a\n\u{e9}\u{1f642}"), 0xeffd_e8a2);
        assert_eq!(text_hash("a\r\n\u{e9}\u{1f642}"), 0xeffd_e8a2);
        // These move what comes after them.
        assert_ne!(text_hash("\u{feff}a"), text_hash("a"));
        assert_ne!(text_hash("a\rb"), text_hash("a\nb"));
        assert_ne!(text_hash("a\rb"), text_hash("ab"));
    }
}
