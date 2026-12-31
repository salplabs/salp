//! Module content and transformer application types shared by engine and std.

use std::borrow::Cow;
use std::collections::BTreeMap;
use std::sync::Arc;

use crate::LangText;
use salp_fs::SharedSource;
use salp_json::{EditedValue, JsonDocument, JsonRead, JsonView, TransformerStatement};
use salp_revision::Revision;
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ContentKind {
    Json,
    Lang,
    JavaScript,
    Bytes,
}

#[derive(Debug, Clone)]
pub enum ModuleContent {
    /// Lang text as shared segments: the source and any imports, by reference.
    Lang(Arc<LangText>),
    JavaScript(Arc<[u8]>),
    /// Bytes no loader looks into, shared with the source they were read as.
    Bytes(SharedSource),
    /// Loaded JSON as its text, whose syntax the loader accepted. A reader
    /// parses it with [`Self::open_json`] and drops the parse when it is done.
    Source {
        text: Revision,
        /// Emit the authored bytes unchanged (development builds without
        /// transformers).
        passthrough: bool,
    },
    /// Parsed JSON nothing has written to yet, which extensions and
    /// transformers hand on: read through document views and encoded straight
    /// from the arena. The first write turns it into [`Self::Edited`].
    Document {
        document: Arc<JsonDocument>,
        /// As in [`Self::Source`].
        passthrough: bool,
    },
    /// JSON a transform edited or produced: untouched parts stay shared
    /// document subtrees, read and encoded from their arenas; a `serde_json`
    /// producer's value is held as [`EditedValue::Value`].
    Edited(Arc<EditedValue>),
}

/// JSON content open for reading.
#[derive(Debug)]
pub enum OpenJson<'a> {
    Document(Cow<'a, Arc<JsonDocument>>),
    Edited(&'a EditedValue),
}

impl OpenJson<'_> {
    /// A document without a root reads as `null`.
    pub fn view(&self) -> JsonView<'_> {
        match self {
            Self::Document(document) => document
                .root()
                .map_or(JsonView::Value(&Value::Null), JsonView::Node),
            Self::Edited(value) => value.view(),
        }
    }

    /// A read source for merging into an [`EditedValue`]: document subtrees
    /// are shared on insertion, values copied.
    pub fn edit_source(&self) -> salp_json::EditSource<'_> {
        match self {
            Self::Document(document) => salp_json::EditSource::document(document),
            Self::Edited(value) => salp_json::EditSource::edited(value),
        }
    }
}

impl ModuleContent {
    pub fn kind(&self) -> ContentKind {
        match self {
            Self::Source { .. } | Self::Document { .. } | Self::Edited(_) => ContentKind::Json,
            Self::Lang(_) => ContentKind::Lang,
            Self::JavaScript(_) => ContentKind::JavaScript,
            Self::Bytes(_) => ContentKind::Bytes,
        }
    }

    /// JSON content in whichever form it is held, parsed when it is text.
    pub fn open_json(&self) -> Option<OpenJson<'_>> {
        match self {
            Self::Source { text, .. } => Some(OpenJson::Document(Cow::Owned(Arc::new(
                JsonDocument::parse(text.clone()),
            )))),
            Self::Document { document, .. } => Some(OpenJson::Document(Cow::Borrowed(document))),
            Self::Edited(value) => Some(OpenJson::Edited(value)),
            _ => None,
        }
    }

    /// The content with source text parsed, for several readers to share.
    pub fn opened(&self) -> Self {
        match self {
            Self::Source { text, passthrough } => {
                Self::document(JsonDocument::parse(text.clone()), *passthrough)
            }
            other => other.clone(),
        }
    }

    /// Unwritten JSON as its text alone, which keeps no parse.
    pub fn closed(&self) -> Self {
        match self {
            Self::Document {
                document,
                passthrough,
            } => Self::Source {
                text: document.revision().clone(),
                passthrough: *passthrough,
            },
            other => other.clone(),
        }
    }

    /// The text of JSON nothing has written to.
    pub fn json_text(&self) -> Option<&Revision> {
        match self {
            Self::Source { text, .. } => Some(text),
            Self::Document { document, .. } => Some(document.revision()),
            _ => None,
        }
    }

    /// Whether both hold the same content in the same formatting. Neither is
    /// parsed.
    pub fn same_content(&self, other: &Self) -> bool {
        self.shares_content_with(other)
            || self.kind() == other.kind() && self.raw_bytes() == other.raw_bytes()
    }

    /// An owned copy of JSON content, for APIs that take a `serde_json`
    /// value; reads should use [`Self::open_json`].
    pub fn to_json(&self) -> Option<Value> {
        self.open_json().map(|json| json.view().to_value())
    }

    pub fn into_json(self) -> Option<Value> {
        match self {
            Self::Edited(value) => Some(match Arc::try_unwrap(value) {
                Ok(EditedValue::Value(value)) => value,
                Ok(value) => value.to_value(),
                Err(value) => value.to_value(),
            }),
            other => other.to_json(),
        }
    }

    /// Compact JSON or original bytes, without applying loader-specific formatting.
    /// Non-JSON content is borrowed so hashing and encoding need not allocate.
    pub fn raw_bytes(&self) -> Cow<'_, [u8]> {
        match self {
            Self::Lang(value) => match value.to_text() {
                Cow::Borrowed(text) => Cow::Borrowed(text.as_bytes()),
                Cow::Owned(text) => Cow::Owned(text.into_bytes()),
            },
            Self::JavaScript(value) => Cow::Borrowed(value.as_ref()),
            Self::Bytes(bytes) => Cow::Borrowed(bytes.bytes()),
            Self::Source { text, .. } => Cow::Borrowed(text.as_bytes()),
            Self::Document { document, .. } => Cow::Borrowed(document.source().as_bytes()),
            Self::Edited(value) => Cow::Owned(
                value
                    .to_json_string(salp_json::JsonWriteOptions::default())
                    .into_bytes(),
            ),
        }
    }

    /// Whether two snapshots share the immutable storage that a finalizer reads.
    pub fn shares_content_with(&self, other: &Self) -> bool {
        if let (Some(a), Some(b)) = (self.json_text(), other.json_text()) {
            return a.same(b);
        }
        match (self, other) {
            (Self::Edited(a), Self::Edited(b)) => Arc::ptr_eq(a, b),
            (Self::Bytes(a), Self::Bytes(b)) => a.same(b),
            (Self::JavaScript(a), Self::JavaScript(b)) => Arc::ptr_eq(a, b),
            (Self::Lang(a), Self::Lang(b)) => Arc::ptr_eq(a, b),
            _ => false,
        }
    }

    /// Transformed JSON as compact text; non-JSON content as its original bytes.
    pub fn transformed_bytes(&self) -> Cow<'_, [u8]> {
        match self {
            Self::Source { .. } => Cow::Owned(self.opened().transformed_bytes().into_owned()),
            Self::Document { document, .. } => Cow::Owned(document.root().map_or_else(
                || b"null".to_vec(),
                |root| {
                    root.to_json_string(salp_json::JsonWriteOptions::default())
                        .into_bytes()
                },
            )),
            _ => self.raw_bytes(),
        }
    }

    pub fn json(value: Value) -> Self {
        Self::edited(EditedValue::Value(value))
    }

    pub fn document(document: JsonDocument, passthrough: bool) -> Self {
        Self::shared_document(Arc::new(document), passthrough)
    }

    /// A document shared with its other readers.
    pub fn shared_document(document: Arc<JsonDocument>, passthrough: bool) -> Self {
        Self::Document {
            document,
            passthrough,
        }
    }

    pub fn lang(value: impl Into<String>) -> Self {
        Self::Lang(Arc::new(LangText::from(value.into())))
    }

    /// Lang content sharing `text` (the source input's allocation).
    pub fn shared_lang(text: impl Into<salp_revision::Revision>) -> Self {
        Self::Lang(Arc::new(LangText::shared(text)))
    }

    pub fn javascript(value: impl Into<String>) -> Self {
        Self::JavaScript(Arc::from(value.into().into_bytes()))
    }

    pub fn bytes(value: impl Into<Vec<u8>>) -> Self {
        Self::Bytes(SharedSource::Binary(Arc::from(value.into())))
    }

    /// Borrow JavaScript content as UTF-8 text (`None` for other variants).
    pub fn as_javascript_str(&self) -> Option<&str> {
        match self {
            Self::JavaScript(bytes) => {
                Some(std::str::from_utf8(bytes).expect("JavaScript content is valid UTF-8"))
            }
            _ => None,
        }
    }

    /// JSON for a native edit: a document or a value opens without copying
    /// its untouched subtrees; `None` for other kinds.
    pub fn into_edited(self) -> Option<EditedValue> {
        match self {
            Self::Source { text, .. } => {
                Some(EditedValue::document(Arc::new(JsonDocument::parse(text))))
            }
            Self::Document { document, .. } => Some(EditedValue::document(document)),
            Self::Edited(value) => {
                Some(Arc::try_unwrap(value).unwrap_or_else(|value| (*value).clone()))
            }
            _ => None,
        }
    }

    pub fn edited(value: EditedValue) -> Self {
        Self::Edited(Arc::new(value))
    }

    /// Mutable `serde_json` access for callers that need it; a document or
    /// an edited value becomes a value on its first write. Native edits use
    /// [`Self::into_edited`] instead, which copies nothing untouched.
    pub fn make_json_mut(&mut self) -> Option<&mut Value> {
        let held = matches!(self, Self::Edited(value) if matches!(**value, EditedValue::Value(_)));
        if !held {
            let value = self.to_json()?;
            *self = Self::json(value);
        }
        match self {
            Self::Edited(value) => match Arc::make_mut(value) {
                EditedValue::Value(value) => Some(value),
                _ => None,
            },
            _ => None,
        }
    }

    /// Mutable lang segments; detaching clones the segment list, not the text.
    pub fn make_lang_mut(&mut self) -> Option<&mut LangText> {
        match self {
            Self::Lang(value) => Some(Arc::make_mut(value)),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, serde::Serialize)]
pub struct AppliedTransformer {
    pub name: String,
    /// Legacy arguments, or prepared dependency paths for schema-backed hooks.
    pub arguments: Vec<String>,
    pub argument_values: Option<Vec<Value>>,
    pub options: BTreeMap<String, Value>,
}

impl AppliedTransformer {
    pub fn from_statement(stmt: &TransformerStatement) -> Self {
        let options = stmt
            .options
            .iter()
            .map(|(key, value)| (key.clone(), value.to_json()))
            .collect();
        let argument_values = Some(stmt.arguments.iter().map(|value| value.to_json()).collect());
        let arguments = stmt
            .arguments
            .iter()
            .map(|a| match a {
                salp_json::TransformerArgument::String(s) => s.clone(),
                salp_json::TransformerArgument::Number(n) => n.to_string(),
                salp_json::TransformerArgument::Bool(b) => b.to_string(),
                salp_json::TransformerArgument::Null => "null".into(),
            })
            .collect();
        Self {
            name: stmt.identifier.clone(),
            arguments,
            argument_values,
            options,
        }
    }
}

pub use salp_project_config::extension::resolve_transformer_path as resolve_relative;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn documents_read_without_materializing_or_rewriting_source_bytes() {
        let source = "{ /* comment */ \"value\": 1 }";
        let content = ModuleContent::document(JsonDocument::parse(source), true);
        assert!(matches!(content.raw_bytes(), Cow::Borrowed(_)));
        let open = content.open_json().unwrap();
        let JsonView::Node(root) = open.view() else {
            panic!("a loaded document reads as its own nodes");
        };
        assert_eq!(root.get("value").unwrap().as_u64(), Some(1));
        assert_eq!(content.clone().into_json(), Some(json!({"value": 1})));
        assert_eq!(content.to_json(), Some(json!({"value": 1})));
        assert_eq!(content.raw_bytes().as_ref(), source.as_bytes());
    }

    #[test]
    fn a_first_write_turns_a_document_into_json() {
        let mut content = ModuleContent::document(JsonDocument::parse(r#"{"value":1}"#), false);
        content.make_json_mut().unwrap()["value"] = json!(2);
        assert!(
            matches!(&content, ModuleContent::Edited(value) if matches!(**value, EditedValue::Value(_)))
        );
        assert_eq!(content.to_json(), Some(json!({"value": 2})));
    }
}
