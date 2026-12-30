//! The one JSON parse per source revision.
//!
//! Build loading, project indexing and editor analysis read the same
//! [`JsonParse`] of a [`SourceFile`]: one arena document whose source is the
//! input's own allocation. The parser always recovers; strict and tolerant
//! consumers decide acceptance from the recorded issues instead of parsing
//! again. The editor token stream is scanned on first use, and only in a
//! database whose [`ParseOptions`] asks for it, so a build-only database never
//! pays for tokens. A database without [`ParseOptions`] has one parse consumer
//! (the build loader), so [`json_document`] parses inline there instead of
//! memoizing a second entry per file.

use std::sync::{Arc, OnceLock};

use salp_json::{JsonDocument, JsonSourceIndex};

use crate::SourceFile;

/// Per-database parse settings. Present when more than one query group reads
/// parses; absent in a build-only database.
#[salsa::input(singleton, debug)]
pub struct ParseOptions {
    /// Record the editor token stream with each parse.
    pub editor_tokens: bool,
}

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
}

impl ParseBase {
    /// A JSON parse and, where editors attached, its tokens.
    pub fn json(document: Arc<JsonDocument>, tokens: Option<JsonSourceIndex>) -> Self {
        Self(Arc::new(Base { document, tokens }))
    }

    /// Another frontend's parse.
    pub fn document<T: Send + Sync + 'static>(document: Arc<T>) -> Self {
        Self(Arc::new(Base {
            document,
            tokens: None,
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
#[derive(Debug, Clone, salsa::SalsaValue)]
pub struct JsonParse {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    document: Arc<JsonDocument>,
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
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

/// Equal text parses equally, so a revision with unchanged text backdates
/// every consumer. Pointer equality answers the common case without a scan.
impl PartialEq for JsonParse {
    fn eq(&self, other: &Self) -> bool {
        self.tokens.is_some() == other.tokens.is_some()
            && (Arc::ptr_eq(&self.document, &other.document)
                || self.document.revision() == other.document.revision())
    }
}
impl Eq for JsonParse {}

/// Parse `file` once for every consumer in this database.
#[salsa::tracked(returns(ref))]
pub fn json_parse(db: &dyn salsa::Database, file: SourceFile) -> JsonParse {
    let source = file.revision(db);
    let tokens = ParseOptions::try_get(db).is_some_and(|options| *options.editor_tokens(db));
    let store = crate::SharedArtifacts::try_get(db).map(|shared| Arc::clone(shared.store(db)));
    let parse = file
        .parse_base(db)
        .as_ref()
        .and_then(|base| splice(base, source, tokens))
        .unwrap_or_else(|| {
            let document = store
                .as_ref()
                .and_then(|store| store.json(source))
                .unwrap_or_else(|| Arc::new(JsonDocument::parse(source.clone())));
            JsonParse {
                document,
                tokens: tokens.then(OnceLock::new),
                reparsed_bytes: None,
            }
        });
    if let Some(store) = store {
        store.insert_json(&parse.document);
    }
    parse
}

/// The document of `file` for a single consumer: the shared [`json_parse`]
/// when other query groups read it too, else an inline parse that keeps the
/// input's allocation without a second memo.
pub fn json_document(db: &dyn salsa::Database, file: SourceFile) -> Arc<JsonDocument> {
    if ParseOptions::try_get(db).is_some() {
        return Arc::clone(json_parse(db, file).document());
    }
    let source = file.revision(db);
    let store = crate::SharedArtifacts::try_get(db).map(|shared| shared.store(db));
    if let Some(document) = store.and_then(|store| store.json(source)) {
        return document;
    }
    let document = Arc::new(JsonDocument::parse(source.clone()));
    if let Some(store) = store {
        store.insert_json(&document);
    }
    document
}

/// The new revision as a splice of the change into the base parse; `None`
/// when the change needs a full parse (or tokens are wanted but the base has
/// none).
fn splice(base: &ParseBase, source: &crate::Revision, tokens: bool) -> Option<JsonParse> {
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
        let source = crate::Revision::editable(format!(r#"["{}"]"#, "a".repeat(90_000)));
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
    fn reading_an_arena_does_not_allocate_editor_indexes() {
        let db = crate::Database::new().with_editor_tokens();
        let file = SourceFile::new(&db, "a.json".into(), Arc::from("[42]"), false);
        let document = json_document(&db, file);
        let parsed = json_parse(&db, file);
        assert!(Arc::ptr_eq(&document, parsed.document()));
        assert!(parsed.tokens.as_ref().unwrap().get().is_none());
        let index = parsed.tokens().unwrap();
        assert_eq!(index.tokens().len(), 3);
        assert!(std::ptr::eq(index, json_parse(&db, file).tokens().unwrap()));
    }
}
