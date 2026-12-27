//! The one JSON parse per source revision.
//!
//! Build loading, project indexing and editor analysis read the same
//! [`JsonParse`] of a [`SourceFile`]: one arena document whose source is the
//! input's own allocation. The parser always recovers; strict and tolerant
//! consumers decide acceptance from the recorded issues instead of parsing
//! again. The editor token stream is recorded in the same pass, and only in a
//! database whose [`ParseOptions`] asks for it, so a build-only database never
//! pays for tokens. A database without [`ParseOptions`] has one parse consumer
//! (the build loader), so [`json_document`] parses inline there instead of
//! memoizing a second entry per file.

use std::sync::Arc;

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
pub struct ParseBase {
    document: Arc<dyn std::any::Any + Send + Sync>,
    tokens: Option<JsonSourceIndex>,
}

impl ParseBase {
    /// A JSON parse and, where editors attached, its tokens.
    pub fn json(document: Arc<JsonDocument>, tokens: Option<JsonSourceIndex>) -> Self {
        Self { document, tokens }
    }

    /// Another frontend's parse.
    pub fn document<T: Send + Sync + 'static>(document: Arc<T>) -> Self {
        Self {
            document,
            tokens: None,
        }
    }

    /// The base parse as `T`, if it is one.
    pub fn downcast<T: Send + Sync + 'static>(&self) -> Option<Arc<T>> {
        Arc::clone(&self.document).downcast::<T>().ok()
    }
}

impl std::fmt::Debug for ParseBase {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ParseBase").finish_non_exhaustive()
    }
}

impl PartialEq for ParseBase {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.document, &other.document)
            && self.tokens.is_some() == other.tokens.is_some()
    }
}
impl Eq for ParseBase {}

/// One recovered parse of a JSON source revision.
#[derive(Debug, Clone, salsa::SalsaValue)]
pub struct JsonParse {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    document: Arc<JsonDocument>,
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    tokens: Option<JsonSourceIndex>,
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
        self.tokens.as_ref()
    }
}

/// Equal text parses equally, so a revision with unchanged text backdates
/// every consumer. Pointer equality answers the common case without a scan.
impl PartialEq for JsonParse {
    fn eq(&self, other: &Self) -> bool {
        self.tokens.is_some() == other.tokens.is_some()
            && (Arc::ptr_eq(&self.document, &other.document)
                || self.document.source() == other.document.source())
    }
}
impl Eq for JsonParse {}

/// Parse `file` once for every consumer in this database.
#[salsa::tracked(returns(ref))]
pub fn json_parse(db: &dyn salsa::Database, file: SourceFile) -> JsonParse {
    let source = Arc::clone(file.content(db));
    let tokens = ParseOptions::try_get(db).is_some_and(|options| *options.editor_tokens(db));
    let store = crate::SharedArtifacts::try_get(db).map(|shared| Arc::clone(shared.store(db)));
    let parse = file
        .parse_base(db)
        .as_ref()
        .and_then(|base| splice(base, &source, tokens))
        .or_else(|| {
            // Another engine of this root already parsed this allocation.
            let document = store.as_ref()?.json(&source)?;
            let tokens =
                tokens.then(|| JsonSourceIndex::lazy(Arc::clone(document.shared_source())));
            Some(JsonParse {
                document,
                tokens,
                reparsed_bytes: None,
            })
        })
        .unwrap_or_else(|| JsonParse {
            // Editors read the tokens of the files they open or fix; the
            // rest never scan them.
            tokens: tokens.then(|| JsonSourceIndex::lazy(Arc::clone(&source))),
            document: Arc::new(JsonDocument::parse(source)),
            reparsed_bytes: None,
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
    let source = file.content(db);
    let store = crate::SharedArtifacts::try_get(db).map(|shared| shared.store(db));
    if let Some(document) = store.and_then(|store| store.json(source)) {
        return document;
    }
    let document = Arc::new(JsonDocument::parse(Arc::clone(source)));
    if let Some(store) = store {
        store.insert_json(&document);
    }
    document
}

/// The new revision as a splice of the change into the base parse; `None`
/// when the change needs a full parse (or tokens are wanted but the base has
/// none).
fn splice(base: &ParseBase, source: &Arc<str>, tokens: bool) -> Option<JsonParse> {
    let document = base.downcast::<JsonDocument>()?;
    let change = salp_json::TextChange::between(document.source(), source)?;
    let base_tokens = match (tokens, &base.tokens) {
        (true, Some(index)) => Some(index.tokens()),
        (true, None) => return None,
        (false, _) => None,
    };
    let result = document.reparse(base_tokens, Arc::clone(source), change)?;
    Some(JsonParse {
        document: Arc::new(result.document),
        tokens: result.tokens.map(JsonSourceIndex::from_tokens),
        reparsed_bytes: Some(result.reparsed_bytes),
    })
}
