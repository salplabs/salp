//! The one JSON parse per source revision.
//!
//! Build loading, project indexing and editor analysis read the same
//! [`JsonParse`] of a [`SourceFile`]: one arena document whose source is the
//! input's own allocation. The parser always recovers; strict and tolerant
//! consumers decide acceptance from the recorded issues instead of parsing
//! again. The editor token stream is scanned on first use, and only in a
//! database made [`Database::with_editor_tokens`], so a build-only database
//! never pays for tokens.
//!
//! A file holds at most the parse of its current text, shared by every
//! snapshot of that revision and dropped with the last of them. An edited file
//! also holds the parse the edit started from and, while it is broken, that of
//! its last valid version.

use std::sync::{Arc, OnceLock};

use salp_json::{JsonDocument, JsonSourceIndex};

use crate::{Database, SourceFile};

/// A previous revision's parse an editor change starts from, exactly as one
/// parse produced it: a JSON document with its tokens, or another
/// frontend's document (commands, lang) that its own query downcasts.
#[derive(Clone)]
pub struct ParseBase(Arc<Base>);

// Source inputs exist for every workspace file. Only edited files need
// the previous parse, so keep its fields out of the input's fixed size.
struct Base {
    document: Arc<dyn std::any::Any + Send + Sync>,
    tokens: Option<JsonSourceIndex>,
    /// The last valid JSON up to `document`: itself, or an earlier version
    /// since the editor opened the file.
    valid: Option<Arc<JsonDocument>>,
}

impl ParseBase {
    /// A JSON parse and, where editors attached, its tokens.
    pub fn json(document: Arc<JsonDocument>, tokens: Option<JsonSourceIndex>) -> Self {
        let valid = document.is_tolerant().then(|| Arc::clone(&document));
        Self(Arc::new(Base {
            document,
            tokens,
            valid,
        }))
    }

    /// Another frontend's parse.
    pub fn document<T: Send + Sync + 'static>(document: Arc<T>) -> Self {
        Self(Arc::new(Base {
            document,
            tokens: None,
            valid: None,
        }))
    }

    /// This parse, made after `older` of the same open file. While this one
    /// is broken, the last valid version is the older one's.
    pub fn after(self, older: Option<&Self>) -> Self {
        let Some(valid) = older.and_then(|older| older.0.valid.as_ref()) else {
            return self;
        };
        if self.0.valid.is_some() {
            return self;
        }
        Self(Arc::new(Base {
            document: Arc::clone(&self.0.document),
            tokens: self.0.tokens.clone(),
            valid: Some(Arc::clone(valid)),
        }))
    }

    /// The base parse as `T`, if it is one.
    pub fn downcast<T: Send + Sync + 'static>(&self) -> Option<Arc<T>> {
        Arc::clone(&self.0.document).downcast::<T>().ok()
    }
}

impl std::fmt::Debug for ParseBase {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ParseBase").finish_non_exhaustive()
    }
}

impl PartialEq for ParseBase {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0.document, &other.0.document)
            && self.0.tokens.is_some() == other.0.tokens.is_some()
    }
}
impl Eq for ParseBase {}

/// One recovered parse of a JSON source revision.
#[derive(Debug, Clone)]
pub struct JsonParse {
    document: Arc<JsonDocument>,
    tokens: Option<OnceLock<JsonSourceIndex>>,
    /// Bytes parsed for this revision when it was spliced into the previous
    /// parse; `None` for a full parse.
    reparsed_bytes: Option<usize>,
}

impl JsonParse {
    /// Bytes parsed when this revision was spliced; `None` for a full parse.
    /// For probes checking that an edit is spliced.
    #[doc(hidden)]
    pub fn reparsed_bytes(&self) -> Option<usize> {
        self.reparsed_bytes
    }

    /// The recovered document; its source is the input's allocation.
    pub fn document(&self) -> &Arc<JsonDocument> {
        &self.document
    }

    /// The editor token index, when this database records tokens.
    pub fn tokens(&self) -> Option<&JsonSourceIndex> {
        // The workspace index reads the arena alone. Leave the token
        // stream and the two editor metadata allocations out of that path.
        Some(
            self.tokens
                .as_ref()?
                .get_or_init(|| JsonSourceIndex::lazy(self.document.revision().clone())),
        )
    }
}

/// Equal text parses equally, so a consumer comparing parses can keep what it
/// derived from unchanged text. Pointer equality answers the common case without a scan.
impl PartialEq for JsonParse {
    fn eq(&self, other: &Self) -> bool {
        self.tokens.is_some() == other.tokens.is_some()
            && (Arc::ptr_eq(&self.document, &other.document)
                || self.document.revision() == other.document.revision())
    }
}
impl Eq for JsonParse {}

/// Parse `file` once for every consumer of this revision, in this database and
/// its snapshots. Readers of the same file wait for one parse; writers do not.
pub fn json_parse(db: &Database, file: SourceFile) -> &JsonParse {
    file.parse(db, || {
        let source = file.revision(db);
        let tokens = db.editor_tokens();
        let spliced = file
            .parse_base(db)
            .as_ref()
            .and_then(|base| splice(base, source, tokens));
        spliced.unwrap_or_else(|| JsonParse {
            document: Arc::new(JsonDocument::parse(source.clone())),
            tokens: tokens.then(OnceLock::new),
            reparsed_bytes: None,
        })
    })
}

/// The last valid version of `file` while an edit has it broken: what its
/// names are read from until it is valid again. `None` for valid text, and for
/// text that no editor has had valid since it opened the file.
pub fn last_valid_json(db: &Database, file: SourceFile) -> Option<&Arc<JsonDocument>> {
    let valid = file.parse_base(db).as_ref()?.0.valid.as_ref()?;
    (!json_parse(db, file).document().is_tolerant()).then_some(valid)
}

/// The document of `file`: the shared [`json_parse`] when editors read it too,
/// else a parse that leaves nothing in the database.
pub fn json_document(db: &Database, file: SourceFile) -> Arc<JsonDocument> {
    if db.editor_tokens() {
        return Arc::clone(json_parse(db, file).document());
    }
    Arc::new(JsonDocument::parse(file.revision(db).clone()))
}

/// The document of `file` for a reader that takes what it needs and moves on,
/// such as an index over every file. A parse someone holds is reused. An
/// edited file is parsed or spliced once and kept, as [`json_parse`] does.
/// Any other parse belongs to the caller alone, so reading a closed file
/// leaves nothing behind. This does not wait for a parse still being made.
pub fn json_read(db: &Database, file: SourceFile) -> Arc<JsonDocument> {
    if let Some(parse) = file.held_parse(db) {
        return Arc::clone(parse.document());
    }
    if *file.overlay(db) || file.parse_base(db).is_some() {
        return Arc::clone(json_parse(db, file).document());
    }
    Arc::new(JsonDocument::parse(file.revision(db).clone()))
}

/// The new revision as a splice of the change into the base parse; `None`
/// when the change needs a full parse (or tokens are wanted but the base has
/// none).
fn splice(base: &ParseBase, source: &salp_revision::Revision, tokens: bool) -> Option<JsonParse> {
    let document = base.downcast::<JsonDocument>()?;
    let index = if tokens {
        Some(base.0.tokens.as_ref()?)
    } else {
        None
    };
    let (document, tokens, bytes) = document.reparse_revision(source.clone(), index)?;
    Some(JsonParse {
        document: Arc::new(document),
        tokens: tokens.map(OnceLock::from),
        reparsed_bytes: Some(bytes),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saved_json_and_its_parse_keep_the_editor_revision() {
        let mut db = crate::Database::new().with_editor_tokens();
        let mut inputs = crate::SourceInputs::new();
        let source = salp_revision::Revision::editable(format!(r#"["{}"]"#, "a".repeat(90_000)));
        let rev = source.replace(3..3, "雪").unwrap();
        drop(source);
        inputs.set_revision_after(&mut db, "a.json", rev.clone(), None);
        let file = inputs.file("a.json").unwrap();
        assert!(file.revision(&db).same(&rev));
        inputs.set_disk(&mut db, "a.json", Some(rev.clone()));
        inputs.close_editor(&mut db, "a.json");
        let mut chunks = 0;
        file.revision(&db).for_each_chunk(|_| chunks += 1);
        assert_eq!(chunks, 3);
        let parsed = json_parse(&db, file);
        assert!(parsed.document().revision().same(&rev));
        assert_eq!(parsed.tokens().unwrap().tokens().len(), 3);
        assert_eq!(parsed.document().source().as_ptr(), rev.as_ptr());
    }

    #[test]
    fn reading_a_closed_file_keeps_no_parse() {
        let mut db = crate::Database::new().with_editor_tokens();
        let file = SourceFile::new(&mut db, "a.json".into(), "[42]".into(), false);
        let read = json_read(&db, file);
        assert!(file.held_parse(&db).is_none());
        let gone = Arc::downgrade(&read);
        drop(read);
        assert!(gone.upgrade().is_none());

        // A parse someone holds is reused.
        let held = Arc::clone(json_parse(&db, file).document());
        assert!(Arc::ptr_eq(&held, &json_read(&db, file)));

        // An edited file keeps its parse, so it is spliced once.
        let base = ParseBase::json(held, json_parse(&db, file).tokens().cloned());
        file.set_revision(&mut db, "[43]".into());
        crate::set_parse_base(&mut db, file, Some(base));
        let spliced = json_read(&db, file);
        let parse = file.held_parse(&db).unwrap();
        assert!(Arc::ptr_eq(&spliced, parse.document()));

        file.set_revision(&mut db, "[44]".into());
        file.set_overlay(&mut db, true);
        json_read(&db, file);
        assert!(file.held_parse(&db).is_some());
    }

    #[test]
    fn reading_an_arena_does_not_allocate_editor_indexes() {
        let mut db = crate::Database::new().with_editor_tokens();
        let file = SourceFile::new(&mut db, "a.json".into(), "[42]".into(), false);
        let document = json_document(&db, file);
        let parsed = json_parse(&db, file);
        assert!(Arc::ptr_eq(&document, parsed.document()));
        assert!(parsed.tokens.as_ref().unwrap().get().is_none());
        let index = parsed.tokens().unwrap();
        assert_eq!(index.tokens().len(), 3);
        assert!(std::ptr::eq(index, json_parse(&db, file).tokens().unwrap()));
    }
}
