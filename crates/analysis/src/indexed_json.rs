//! A project JSON file as the index names things in it.
//!
//! The index keeps the names of a file that typing has broken as they were in
//! its last valid version. Where they are is looked up in that version, and
//! what was edited since moves the place.

use std::ops::Range;
use std::sync::Arc;

use salp_json::{JsonDocument, TextChanges};
use salp_revision::Revision;
use salp_source::{json_parse, last_valid_json, Database, SourceFile};
use salp_syntax::Span;

use crate::handlers::navigation::typed_value_range;

pub(crate) struct IndexedJson {
    /// What the pointers and ranges of the index are of.
    pub document: Arc<JsonDocument>,
    /// The text now.
    pub source: Revision,
    /// What made `source` from the text of `document`.
    edits: TextChanges,
}

impl IndexedJson {
    pub fn read(db: &Database, file: SourceFile) -> Self {
        let Some(valid) = last_valid_json(db, file) else {
            return Self::of(Arc::clone(json_parse(db, file).document()));
        };
        let source = file.revision(db).clone();
        Self {
            document: Arc::clone(valid),
            edits: valid.revision().changes_to(&source).unwrap_or_default(),
            source,
        }
    }

    /// A file whose names are those of its text now.
    pub fn of(document: Arc<JsonDocument>) -> Self {
        Self {
            source: document.revision().clone(),
            document,
            edits: TextChanges::default(),
        }
    }

    /// Where `range` of `document` is in the text now. A name an edit is in or
    /// right beside may be another one by now, so it has no place.
    pub fn place(&self, range: Range<usize>) -> Option<Range<usize>> {
        if self.edits.is_empty() {
            return Some(range);
        }
        let around = Span::new(range.start.saturating_sub(1) as u32, range.end as u32 + 1);
        let start =
            self.edits.moved(around)?.start as usize + (range.start - around.start as usize);
        Some(start..start + range.len())
    }

    /// Where the name `value` at `pointer` is in the text now.
    pub fn place_of(&self, pointer: &str, value: &str) -> Option<Range<usize>> {
        self.place(typed_value_range(&self.document, pointer, value)?)
    }
}
