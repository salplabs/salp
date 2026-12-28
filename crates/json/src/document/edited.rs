//! JSON edited over shared documents.
//!
//! An [`EditedValue`] is the result of native edits (merges) to parsed
//! documents. Every untouched subtree stays a [`DocRef`] into its shared
//! arena, including subtrees inserted from other documents. An edited object
//! from a document is a [`PatchedObject`]: its base node plus only the members
//! an edit touched or appended, so an edit costs the keys it merges, not the
//! members of the objects on its path. Reading an untouched part reads the
//! arena directly, writing it copies its literals verbatim, and no edit
//! materializes a whole document.
//!
//! Values are never chained: a reference always names a parsed document, and
//! editing an edited value patches its own containers in place, so repeated
//! edits keep at most the documents they read alive.

use std::collections::HashMap;
use std::sync::Arc;

use indexmap::IndexMap;
use serde_json::Value;

use super::view::{JsonEntries, MemberLookup};
use super::write::{write_node, JsonWriteOptions, StringWriter};
use super::{JsonDocument, JsonNode, NodeId};
use crate::read::{JsonRead, JsonView};

/// An untouched subtree of a shared document.
#[derive(Debug, Clone)]
pub struct DocRef {
    document: Arc<JsonDocument>,
    node: NodeId,
}

impl DocRef {
    /// The root of `document`; `None` for an empty or comment-only source.
    pub fn root(document: Arc<JsonDocument>) -> Option<Self> {
        document.root()?;
        Some(Self {
            document,
            node: NodeId::ROOT,
        })
    }

    pub fn node(&self) -> JsonNode<'_> {
        self.document.node(self.node)
    }

    pub fn document(&self) -> &Arc<JsonDocument> {
        &self.document
    }

    fn at(document: &Arc<JsonDocument>, node: JsonNode<'_>) -> Self {
        Self {
            document: Arc::clone(document),
            node: node.id(),
        }
    }
}

/// An object of a shared document with the members edits touched or added.
/// Base members keep their position; appended members follow in order.
#[derive(Debug, Clone)]
pub struct PatchedObject {
    base: DocRef,
    /// Replacements for base members, by key.
    overrides: HashMap<Box<str>, EditedValue>,
    /// Members the base does not have, in insertion order.
    appended: IndexMap<Box<str>, EditedValue>,
}

/// A JSON value whose untouched parts are shared document subtrees.
#[derive(Debug, Clone)]
pub enum EditedValue {
    /// An untouched subtree, read and written from its arena.
    Node(DocRef),
    /// An owned value (from a `serde_json` producer).
    Value(Value),
    /// An object from a document with patched members.
    Patched(Box<PatchedObject>),
    /// An object built by edits (or opened from an owned value).
    Object(IndexMap<Box<str>, EditedValue>),
    /// An opened array.
    Array(Vec<EditedValue>),
}

/// One member of an edited object: patched, or an untouched base node.
#[derive(Debug, Clone, Copy)]
pub enum Member<'a> {
    Edited(&'a EditedValue),
    Node(&'a Arc<JsonDocument>, JsonNode<'a>),
}

impl<'a> Member<'a> {
    pub fn view(self) -> JsonView<'a> {
        match self {
            Self::Edited(value) => value.view(),
            Self::Node(_, node) => JsonView::Node(node),
        }
    }

    fn source(self) -> EditSource<'a> {
        match self {
            Self::Edited(value) => EditSource::edited(value),
            Self::Node(document, node) => EditSource::Node(document, node),
        }
    }
}

/// Members of an edited object in `serde_json` order.
pub struct Members<'a> {
    base: Option<BaseMembers<'a>>,
    rest: indexmap::map::Iter<'a, Box<str>, EditedValue>,
}

/// The base members of a [`PatchedObject`], with its replacements.
struct BaseMembers<'a> {
    document: &'a Arc<JsonDocument>,
    entries: JsonEntries<'a>,
    overrides: &'a HashMap<Box<str>, EditedValue>,
}

impl<'a> Iterator for Members<'a> {
    type Item = (&'a str, Member<'a>);

    fn next(&mut self) -> Option<Self::Item> {
        if let Some(base) = &mut self.base {
            if let Some(member) = base.entries.next() {
                let key = member.key.as_str();
                return Some(match base.overrides.get(key) {
                    Some(value) => (key, Member::Edited(value)),
                    None => (key, Member::Node(base.document, member.value)),
                });
            }
            self.base = None;
        }
        self.rest
            .next()
            .map(|(key, value)| (key.as_ref(), Member::Edited(value)))
    }
}

/// The read side of a merge: a document subtree (shared on insertion), a
/// `serde_json` value (copied on insertion, as before), or an edited value.
#[derive(Debug, Clone, Copy)]
pub enum EditSource<'a> {
    Node(&'a Arc<JsonDocument>, JsonNode<'a>),
    Value(&'a Value),
    Edited(&'a EditedValue),
}

impl<'a> EditSource<'a> {
    /// The root of a shared document; `null` for an empty source.
    pub fn document(document: &'a Arc<JsonDocument>) -> Self {
        static NULL: Value = Value::Null;
        match document.root() {
            Some(root) => Self::Node(document, root),
            None => Self::Value(&NULL),
        }
    }

    /// The source for an edited value, resolving references to their node.
    pub fn edited(value: &'a EditedValue) -> Self {
        match value {
            EditedValue::Node(doc) => Self::Node(&doc.document, doc.node()),
            EditedValue::Value(value) => Self::Value(value),
            edited => Self::Edited(edited),
        }
    }

    fn is_object(self) -> bool {
        match self {
            Self::Node(_, node) => node.is_object(),
            Self::Value(value) => value.is_object(),
            Self::Edited(edited) => edited.is_object(),
        }
    }

    fn is_array(self) -> bool {
        match self {
            Self::Node(_, node) => node.is_array(),
            Self::Value(value) => value.is_array(),
            Self::Edited(edited) => matches!(edited, EditedValue::Array(_)),
        }
    }

    /// Members as `serde_json` orders them (a duplicated key once, at its
    /// first position, with its last value).
    fn for_each_member(self, mut visit: impl FnMut(&'a str, EditSource<'a>)) {
        match self {
            Self::Node(doc, node) => {
                for (key, child) in JsonRead::entries(node) {
                    visit(key, Self::Node(doc, child));
                }
            }
            Self::Value(value) => {
                for (key, child) in JsonRead::entries(value) {
                    visit(key, Self::Value(child));
                }
            }
            Self::Edited(edited) => {
                for (key, member) in edited.members().into_iter().flatten() {
                    visit(key, member.source());
                }
            }
        }
    }

    fn for_each_element(self, mut visit: impl FnMut(EditSource<'a>)) {
        match self {
            Self::Node(doc, node) => node
                .as_array()
                .into_iter()
                .flatten()
                .for_each(|child| visit(Self::Node(doc, child))),
            Self::Value(value) => value
                .as_array()
                .into_iter()
                .flatten()
                .for_each(|child| visit(Self::Value(child))),
            Self::Edited(EditedValue::Array(elements)) => {
                elements.iter().for_each(|child| visit(Self::edited(child)));
            }
            Self::Edited(_) => {}
        }
    }

    /// The value to insert: a document subtree is shared, not copied.
    fn to_edited(self) -> EditedValue {
        match self {
            Self::Node(document, node) => EditedValue::Node(DocRef::at(document, node)),
            Self::Value(value) => EditedValue::Value(value.clone()),
            Self::Edited(edited) => edited.clone(),
        }
    }
}

impl EditedValue {
    /// An edited view of a whole document; `null` for an empty source.
    pub fn document(document: Arc<JsonDocument>) -> Self {
        DocRef::root(document).map_or(Self::Value(Value::Null), Self::Node)
    }

    pub fn empty_object() -> Self {
        Self::Object(IndexMap::new())
    }

    fn is_object(&self) -> bool {
        match self {
            Self::Node(doc) => doc.node().is_object(),
            Self::Value(value) => value.is_object(),
            Self::Patched(_) | Self::Object(_) => true,
            Self::Array(_) => false,
        }
    }

    /// Members of an edited object (`Patched` or `Object`) in order.
    pub fn members(&self) -> Option<Members<'_>> {
        match self {
            Self::Patched(patched) => Some(Members {
                base: Some(BaseMembers {
                    document: &patched.base.document,
                    entries: patched.base.node().as_object()?.entries(),
                    overrides: &patched.overrides,
                }),
                rest: patched.appended.iter(),
            }),
            Self::Object(members) => Some(Members {
                base: None,
                rest: members.iter(),
            }),
            _ => None,
        }
    }

    /// Member `key` of an edited object.
    pub fn member(&self, key: &str) -> Option<Member<'_>> {
        match self {
            Self::Patched(patched) => {
                if let Some(value) = patched
                    .appended
                    .get(key)
                    .or_else(|| patched.overrides.get(key))
                {
                    return Some(Member::Edited(value));
                }
                let node = patched.base.node().as_object()?.get(key)?;
                Some(Member::Node(&patched.base.document, node))
            }
            Self::Object(members) => members.get(key).map(Member::Edited),
            _ => None,
        }
    }

    /// Member count of an edited object.
    pub fn object_len(&self) -> Option<usize> {
        match self {
            Self::Patched(patched) => {
                Some(patched.base.node().as_object()?.len() + patched.appended.len())
            }
            Self::Object(members) => Some(members.len()),
            _ => None,
        }
    }

    /// Deep-merge `source` into this value in place: objects merge by key,
    /// arrays concatenate (or are replaced when `replace_arrays`), anything
    /// else is replaced. Only the keys `source` holds are visited; inserted
    /// document subtrees are shared.
    pub fn merge(&mut self, source: EditSource<'_>, replace_arrays: bool) {
        if source.is_object() && self.open_object() {
            match self {
                Self::Patched(patched) => {
                    let base = patched.base.clone();
                    let object = base.node().as_object().expect("a patched object");
                    let mut members = MemberLookup::new(object);
                    source.for_each_member(|key, child| {
                        patched.merge_member(&mut members, key, child, replace_arrays)
                    });
                }
                Self::Object(members) => {
                    source.for_each_member(|key, child| match members.get_mut(key) {
                        Some(target) => target.merge(child, replace_arrays),
                        None => {
                            members.insert(key.into(), child.to_edited());
                        }
                    })
                }
                _ => unreachable!("opened object"),
            }
            return;
        }
        if source.is_array() && self.open_array() {
            let Self::Array(elements) = self else {
                unreachable!("opened array");
            };
            if replace_arrays {
                elements.clear();
            }
            source.for_each_element(|child| elements.push(child.to_edited()));
            return;
        }
        *self = source.to_edited();
    }

    /// Prepare an object target for member edits; `false` if it is no object.
    /// A document object is patched in O(1); an owned object is opened.
    fn open_object(&mut self) -> bool {
        let opened = match self {
            Self::Patched(_) | Self::Object(_) => return true,
            Self::Node(doc) if doc.node().is_object() => Self::Patched(Box::new(PatchedObject {
                base: doc.clone(),
                overrides: HashMap::new(),
                appended: IndexMap::new(),
            })),
            Self::Value(Value::Object(object)) => Self::Object(
                std::mem::take(object)
                    .into_iter()
                    .map(|(key, value)| (key.into_boxed_str(), Self::Value(value)))
                    .collect(),
            ),
            _ => return false,
        };
        *self = opened;
        true
    }

    fn open_array(&mut self) -> bool {
        let opened = match self {
            Self::Array(_) => return true,
            Self::Node(doc) if doc.node().is_array() => {
                let node = doc.node();
                node.as_array()
                    .into_iter()
                    .flatten()
                    .map(|child| Self::Node(DocRef::at(&doc.document, child)))
                    .collect()
            }
            Self::Value(Value::Array(array)) => {
                std::mem::take(array).into_iter().map(Self::Value).collect()
            }
            _ => return false,
        };
        *self = Self::Array(opened);
        true
    }

    /// Read access in whichever form each part is held.
    pub fn view(&self) -> JsonView<'_> {
        match self {
            Self::Node(doc) => JsonView::Node(doc.node()),
            Self::Value(value) => JsonView::Value(value),
            edited => JsonView::Edited(edited),
        }
    }

    /// Append this value as JSON text in the document writer's format:
    /// untouched subtrees keep their literals verbatim.
    pub fn write_json(&self, out: &mut String, options: JsonWriteOptions) {
        self.write_with_strings(out, options, ());
    }

    pub fn write_with_strings(
        &self,
        out: &mut String,
        options: JsonWriteOptions,
        strings: impl StringWriter,
    ) {
        write_edited(self, out, options, 0, options.omit_root_schema, strings);
    }

    pub fn to_json_string(&self, options: JsonWriteOptions) -> String {
        let mut out = String::new();
        self.write_json(&mut out, options);
        out
    }

    pub fn to_value(&self) -> Value {
        match self {
            Self::Node(doc) => JsonRead::to_value(doc.node()),
            Self::Value(value) => value.clone(),
            Self::Array(elements) => Value::Array(elements.iter().map(Self::to_value).collect()),
            object => Value::Object(
                object
                    .members()
                    .into_iter()
                    .flatten()
                    .map(|(key, member)| (key.to_owned(), member.view().to_value()))
                    .collect(),
            ),
        }
    }

    /// Patched or opened containers and owned values, excluding shared
    /// subtrees: what an edit added on top of the documents it reads.
    pub fn opened_len(&self) -> usize {
        match self {
            Self::Node(_) => 0,
            Self::Value(_) => 1,
            Self::Patched(patched) => {
                1 + patched
                    .overrides
                    .values()
                    .chain(patched.appended.values())
                    .map(Self::opened_len)
                    .sum::<usize>()
            }
            Self::Object(members) => 1 + members.values().map(Self::opened_len).sum::<usize>(),
            Self::Array(elements) => 1 + elements.iter().map(Self::opened_len).sum::<usize>(),
        }
    }
}

impl PatchedObject {
    /// `members` finds those of the base.
    fn merge_member(
        &mut self,
        members: &mut MemberLookup<'_>,
        key: &str,
        source: EditSource<'_>,
        replace_arrays: bool,
    ) {
        if let Some(target) = self.appended.get_mut(key) {
            return target.merge(source, replace_arrays);
        }
        if let Some(target) = self.overrides.get_mut(key) {
            return target.merge(source, replace_arrays);
        }
        match members.get(key) {
            Some(node) => {
                let mut target = EditedValue::Node(DocRef::at(&self.base.document, node));
                target.merge(source, replace_arrays);
                self.overrides.insert(key.into(), target);
            }
            None => {
                self.appended.insert(key.into(), source.to_edited());
            }
        }
    }
}

fn newline(out: &mut String, depth: usize) {
    out.push('\n');
    for _ in 0..depth {
        out.push('\t');
    }
}

fn write_edited(
    value: &EditedValue,
    out: &mut String,
    options: JsonWriteOptions,
    depth: usize,
    omit_schema: bool,
    strings: impl StringWriter,
) {
    match value {
        EditedValue::Node(doc) => write_node(doc.node(), out, options, depth, omit_schema, strings),
        EditedValue::Value(value) => write_value(value, out, options, depth, omit_schema, strings),
        EditedValue::Array(elements) => write_elements(
            elements.iter(),
            out,
            options,
            depth,
            |value, out, depth, index| {
                write_edited(value, out, options, depth, false, strings.index(index))
            },
        ),
        object => write_members(
            object.members().into_iter().flatten(),
            out,
            options,
            depth,
            omit_schema,
            |member, out, depth, key| match member {
                Member::Edited(value) => {
                    write_edited(value, out, options, depth, false, strings.key(key))
                }
                Member::Node(_, node) => {
                    write_node(node, out, options, depth, false, strings.key(key))
                }
            },
        ),
    }
}

/// `serde_json` values in the document writer's format (tabs, `": "`).
fn write_value(
    value: &Value,
    out: &mut String,
    options: JsonWriteOptions,
    depth: usize,
    omit_schema: bool,
    strings: impl StringWriter,
) {
    match value {
        Value::Object(object) => write_members(
            object.iter(),
            out,
            options,
            depth,
            omit_schema,
            |value, out, depth, key| {
                write_value(value, out, options, depth, false, strings.key(key))
            },
        ),
        Value::Array(array) => write_elements(
            array.iter(),
            out,
            options,
            depth,
            |value, out, depth, index| {
                write_value(value, out, options, depth, false, strings.index(index))
            },
        ),
        Value::String(s) => {
            if !strings.active() || !strings.replace(s, out) {
                write_quoted(s, out);
            }
        }
        scalar => out.push_str(&scalar.to_string()),
    }
}

fn write_members<K: AsRef<str>, T>(
    members: impl Iterator<Item = (K, T)>,
    out: &mut String,
    options: JsonWriteOptions,
    depth: usize,
    omit_schema: bool,
    write: impl Fn(T, &mut String, usize, &str),
) {
    out.push('{');
    let mut first = true;
    for (key, value) in members {
        let key = key.as_ref();
        if omit_schema && key == "$schema" {
            continue;
        }
        if !first {
            out.push(',');
        }
        if options.pretty {
            newline(out, depth + 1);
        }
        write_quoted(key, out);
        out.push_str(if options.pretty { ": " } else { ":" });
        write(value, out, depth + 1, key);
        first = false;
    }
    if options.pretty && !first {
        newline(out, depth);
    }
    out.push('}');
}

/// Append a quoted JSON string, copying plain text without allocating.
pub fn write_quoted(key: &str, out: &mut String) {
    if key
        .bytes()
        .all(|byte| byte >= 0x20 && byte != b'"' && byte != b'\\')
    {
        out.push('"');
        out.push_str(key);
        out.push('"');
    } else {
        super::js::write_js_string(key, out);
    }
}

fn write_elements<T>(
    elements: impl Iterator<Item = T>,
    out: &mut String,
    options: JsonWriteOptions,
    depth: usize,
    write: impl Fn(T, &mut String, usize, usize),
) {
    out.push('[');
    let mut first = true;
    for (index, value) in elements.enumerate() {
        if !first {
            out.push(',');
        }
        if options.pretty {
            newline(out, depth + 1);
        }
        write(value, out, depth + 1, index);
        first = false;
    }
    if options.pretty && !first {
        newline(out, depth);
    }
    out.push(']');
}
