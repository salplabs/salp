//! Allowed values as metadata sinks receive them: read where they are
//! stored, and copied only by the sinks whose results must own them.

use super::*;

/// A value or description a schema offers: a node of a chunk, or a member
/// (or description) of a project reference set.
#[derive(Debug, Clone, Copy)]
pub(super) enum MetadataValue<'a> {
    Node(Schema<'a>),
    Text(&'a str),
}

impl<'a> MetadataValue<'a> {
    pub(super) fn as_str(self) -> Option<&'a str> {
        match self {
            Self::Node(node) => node.as_str(),
            Self::Text(text) => Some(text),
        }
    }

    pub(super) fn to_value(self) -> Value {
        match self {
            Self::Node(node) => node.to_value(),
            Self::Text(text) => Value::String(text.to_owned()),
        }
    }

    /// The label completion shows: a string as is, anything else as JSON.
    pub(super) fn display(self) -> Cow<'a, str> {
        match self.as_str() {
            Some(text) => Cow::Borrowed(text),
            None => Cow::Owned(schema_completion_value_display(&self.to_value())),
        }
    }

    /// Whether [`Self::display`] is `label`, without formatting strings.
    pub(super) fn displays_as(self, label: &str) -> bool {
        match self.as_str() {
            Some(text) => text == label,
            None => self.display() == label,
        }
    }

    /// A hash equal for equal values, whatever form either side takes.
    pub(super) fn hash(self) -> u64 {
        let mut hasher = salp_syntax::FastHasher::default();
        match self {
            Self::Node(node) => hash_node(node, &mut hasher),
            Self::Text(text) => hash_text(text, &mut hasher),
        }
        hasher.finish()
    }

    /// JSON equality, as `serde_json` compares values.
    #[cfg(test)]
    fn equals(self, other: MetadataValue<'_>) -> bool {
        match (self, other) {
            (Self::Node(left), MetadataValue::Node(right)) => left.same(right),
            (Self::Text(left), MetadataValue::Text(right)) => left == right,
            (Self::Node(node), MetadataValue::Text(text)) => node.as_str() == Some(text),
            (Self::Text(text), MetadataValue::Node(node)) => node.as_str() == Some(text),
        }
    }

    pub(super) fn equals_value(self, value: &Value) -> bool {
        match self {
            Self::Node(node) => node.equals(value),
            Self::Text(text) => value.as_str() == Some(text),
        }
    }
}

fn hash_text(text: &str, hasher: &mut impl Hasher) {
    3u8.hash(hasher);
    text.hash(hasher);
}

/// Equal numbers share a representation, so their `f64`s agree; `-0.0`
/// equals `0.0`.
fn hash_number(value: Option<f64>, hasher: &mut impl Hasher) {
    2u8.hash(hasher);
    let value = value.unwrap_or_default();
    (if value == 0.0 { 0 } else { value.to_bits() }).hash(hasher);
}

/// Objects compare regardless of member order, so only their size hashes.
fn hash_node(node: Schema<'_>, hasher: &mut impl Hasher) {
    match node.kind() {
        Kind::Null => 0u8.hash(hasher),
        Kind::Bool(value) => (1u8, value).hash(hasher),
        Kind::Number(number) => hash_number(number.as_f64(), hasher),
        Kind::String(text) => hash_text(text, hasher),
        Kind::Array(items) => {
            (4u8, items.len()).hash(hasher);
            items.iter().for_each(|item| hash_node(item, hasher));
        }
        Kind::Object(members) => (5u8, members.len()).hash(hasher),
    }
}

const NO_VALUE: u32 = u32::MAX;

/// Deduplicates a sink's values by hash, comparing colliding values where
/// the sink stores them, so no key is copied per value.
#[derive(Debug, Default)]
pub(super) struct ValueIndex {
    /// The latest value per hash.
    heads: salp_syntax::FastMap<u64, u32>,
    /// The value recorded before each one under the same hash.
    next: Vec<u32>,
}

impl ValueIndex {
    /// The stored value under `hash` that `same` accepts.
    pub(super) fn find(&self, hash: u64, mut same: impl FnMut(usize) -> bool) -> Option<usize> {
        let mut at = *self.heads.get(&hash)?;
        while at != NO_VALUE {
            if same(at as usize) {
                return Some(at as usize);
            }
            at = self.next[at as usize];
        }
        None
    }

    /// Record the next value, `index`, under `hash`.
    pub(super) fn insert(&mut self, hash: u64, index: usize) {
        debug_assert_eq!(index, self.next.len());
        let previous = self.heads.insert(hash, index as u32);
        self.next.push(previous.unwrap_or(NO_VALUE));
    }
}

/// A string of a [`CompletionValueOptions`] chunk, by where its text lies.
#[derive(Debug, Clone, Copy)]
pub(super) struct Span {
    chunk: u32,
    start: u32,
    end: u32,
}

/// A candidate's value: a string read from a chunk, or an owned value.
#[derive(Debug, Clone)]
pub(super) enum CandidateValue {
    Text(Span),
    Json { value: Value, display: Arc<str> },
}

/// A candidate's description: a string read from a chunk, or an owned one.
#[derive(Debug, Clone)]
pub(super) enum CandidateText {
    Text(Span),
    Owned(Arc<str>),
}

#[derive(Debug, Clone)]
pub(super) struct CompletionValueCandidate {
    pub(super) value: CandidateValue,
    pub(super) description: Option<CandidateText>,
}

/// Cached completion candidates, sorted by display. Strings stay in the
/// chunks they were authored in, which this table keeps alive.
#[derive(Debug, Default)]
pub(super) struct CompletionValueOptions {
    /// The bundle's chunks the items' strings are spans of.
    pub(super) chunks: Vec<Arc<schema_ir::Chunk>>,
    pub(super) items: Vec<CompletionValueCandidate>,
}

/// A stored candidate value: borrowed text, or owned JSON.
#[derive(Debug, Clone, Copy)]
pub(super) enum CandidateValueRef<'a> {
    Text(&'a str),
    Json(&'a Value),
}

impl<'a> CandidateValueRef<'a> {
    fn as_str(self) -> Option<&'a str> {
        match self {
            Self::Text(text) => Some(text),
            Self::Json(value) => value.as_str(),
        }
    }

    fn equals(self, other: MetadataValue<'_>) -> bool {
        match self {
            Self::Text(text) => other.as_str() == Some(text),
            Self::Json(value) => other.equals_value(value),
        }
    }
}

impl CompletionValueOptions {
    #[inline]
    fn text(&self, at: Span) -> &str {
        self.chunks[at.chunk as usize]
            .strings()
            .get(at.start as usize..at.end as usize)
            .unwrap_or_default()
    }

    pub(super) fn len(&self) -> usize {
        self.items.len()
    }

    /// Every candidate's display, value and description, in display order.
    pub(super) fn entries(
        &self,
    ) -> impl Iterator<Item = (&str, CandidateValueRef<'_>, Option<&str>)> + '_ {
        let strings: smallvec::SmallVec<[&str; 4]> =
            self.chunks.iter().map(|chunk| chunk.strings()).collect();
        let text = move |at: Span| {
            strings[at.chunk as usize]
                .get(at.start as usize..at.end as usize)
                .unwrap_or_default()
        };
        self.items.iter().map(move |candidate| {
            let (display, value) = match &candidate.value {
                CandidateValue::Text(at) => {
                    let value = text(*at);
                    (value, CandidateValueRef::Text(value))
                }
                CandidateValue::Json { value, display } => {
                    (&**display, CandidateValueRef::Json(value))
                }
            };
            let description = candidate
                .description
                .as_ref()
                .map(|description| match description {
                    CandidateText::Text(at) => text(*at),
                    CandidateText::Owned(description) => description,
                });
            (display, value, description)
        })
    }

    #[inline]
    pub(super) fn value<'s>(
        &'s self,
        candidate: &'s CompletionValueCandidate,
    ) -> CandidateValueRef<'s> {
        match &candidate.value {
            CandidateValue::Text(at) => CandidateValueRef::Text(self.text(*at)),
            CandidateValue::Json { value, .. } => CandidateValueRef::Json(value),
        }
    }

    #[inline]
    pub(super) fn display<'s>(&'s self, candidate: &'s CompletionValueCandidate) -> &'s str {
        match &candidate.value {
            CandidateValue::Text(at) => self.text(*at),
            CandidateValue::Json { display, .. } => display,
        }
    }
}

/// Builds [`CompletionValueOptions`]: string values and descriptions of the
/// bundle's chunks, which live for the process anyway, are recorded where
/// they are stored; everything else is copied, so a cached table never
/// keeps a context's projection alive.
pub(super) struct CompletionValueOptionsBuilder<'c> {
    schemas: &'c EmbeddedSchemas,
    options: CompletionValueOptions,
    /// The `options.chunks` entry per chunk address seen, or `None` for a
    /// chunk whose strings are copied.
    slots: Vec<(usize, Option<u32>)>,
    /// Deduplicates non-string values only, numbered densely in push order.
    index: ValueIndex,
    /// The `options.items` position of each value `index` numbers.
    indexed_items: Vec<u32>,
}

impl<'c> CompletionValueOptionsBuilder<'c> {
    pub(super) fn new(schemas: &'c EmbeddedSchemas) -> Self {
        Self {
            schemas,
            options: CompletionValueOptions::default(),
            slots: Vec::new(),
            index: ValueIndex::default(),
            indexed_items: Vec::new(),
        }
    }

    /// `node`, a string of a bundled chunk, as a span of it.
    fn span(&mut self, node: Schema<'_>) -> Option<Span> {
        let (holder, range) = node.string_span()?;
        let address = holder as *const schema_ir::Chunk as usize;
        let chunk = match self.slots.iter().find(|(seen, _)| *seen == address) {
            Some((_, slot)) => (*slot)?,
            None => {
                // Each chunk is looked up once, found or not.
                let owned = holder
                    .is_bundled()
                    .then(|| self.schemas.own(node))
                    .flatten();
                let slot = owned.map(|owned| {
                    debug_assert_eq!(Arc::as_ptr(owned.chunk()) as usize, address);
                    self.options.chunks.push(Arc::clone(owned.chunk()));
                    self.options.chunks.len() as u32 - 1
                });
                self.slots.push((address, slot));
                slot?
            }
        };
        Some(Span {
            chunk,
            start: range.start,
            end: range.end,
        })
    }

    fn text(&mut self, text: MetadataValue<'_>) -> Option<CandidateText> {
        if let MetadataValue::Node(node) = text {
            if let Some(at) = self.span(node) {
                return Some(CandidateText::Text(at));
            }
        }
        text.as_str()
            .map(|text| CandidateText::Owned(Arc::from(text)))
    }

    pub(super) fn push(
        &mut self,
        value: MetadataValue<'_>,
        description: Option<MetadataValue<'_>>,
    ) {
        if value.as_str().is_some() {
            // Strings are deduplicated by `finish`'s sort instead: equal
            // strings display alike and end up adjacent. Large `enum`s are
            // all strings, so they never touch the hash index.
            self.push_new(value, description);
            return;
        }
        let hash = value.hash();
        let options = &self.options;
        let indexed_items = &self.indexed_items;
        let found = self
            .index
            .find(hash, |id| {
                let item = &options.items[indexed_items[id] as usize];
                options.value(item).equals(value)
            })
            .map(|id| indexed_items[id] as usize);
        if let Some(index) = found {
            if self.options.items[index].description.is_none() {
                let description = description.and_then(|text| self.text(text));
                self.options.items[index].description = description;
            }
            return;
        }
        self.index.insert(hash, self.indexed_items.len());
        self.indexed_items.push(self.options.items.len() as u32);
        self.push_new(value, description);
    }

    fn push_new(&mut self, value: MetadataValue<'_>, description: Option<MetadataValue<'_>>) {
        let stored = match value {
            MetadataValue::Node(node) => self.span(node).map(CandidateValue::Text),
            MetadataValue::Text(_) => None,
        }
        .unwrap_or_else(|| {
            let value = value.to_value();
            CandidateValue::Json {
                display: Arc::from(schema_completion_value_display(&value)),
                value,
            }
        });
        let description = description.and_then(|text| self.text(text));
        self.options.items.push(CompletionValueCandidate {
            value: stored,
            description,
        });
    }

    /// Sorts the candidates by display and drops repeated strings. The sort
    /// is stable, so among equal displays the first pushed string is kept,
    /// taking a later copy's description when it has none, as a lookup at
    /// push time did. Schema `enum`s are usually sorted already, which the
    /// sort detects as a single run.
    pub(super) fn finish(self) -> CompletionValueOptions {
        let mut options = self.options;
        let mut items: Vec<Option<CompletionValueCandidate>> = std::mem::take(&mut options.items)
            .into_iter()
            .map(Some)
            .collect();
        // Resolve each display once; the sort and the run scan compare them
        // many times.
        let (order, merges) = {
            let shown: Vec<(&str, bool)> = items
                .iter()
                .map(|item| {
                    let item = item.as_ref().expect("every item is present");
                    let is_string = options.value(item).as_str().is_some();
                    (options.display(item), is_string)
                })
                .collect();
            let mut order: Vec<u32> = (0..shown.len() as u32).collect();
            if !shown.windows(2).all(|pair| pair[0].0 <= pair[1].0) {
                order.sort_by(|&left, &right| shown[left as usize].0.cmp(shown[right as usize].0));
            }
            // Each dropped string with the kept one of its run of equal
            // displays.
            let mut merges = Vec::new();
            let mut run: Option<(&str, Option<u32>)> = None;
            order.retain(|&at| {
                let (display, is_string) = shown[at as usize];
                let kept_string = match run {
                    Some((shown, kept)) if shown == display => kept,
                    _ => None,
                };
                if let (true, Some(kept)) = (is_string, kept_string) {
                    merges.push((kept, at));
                    return false;
                }
                run = Some((display, if is_string { Some(at) } else { kept_string }));
                true
            });
            (order, merges)
        };
        for (kept, dropped) in merges {
            if items[kept as usize]
                .as_ref()
                .is_some_and(|kept| kept.description.is_none())
            {
                let description = items[dropped as usize]
                    .as_mut()
                    .and_then(|dropped| dropped.description.take());
                if let Some(kept) = items[kept as usize].as_mut() {
                    kept.description = description;
                }
            }
        }
        options.items = order
            .into_iter()
            .map(|at| items[at as usize].take().expect("each item is kept once"))
            .collect();
        options
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn equal_values_hash_alike_in_every_form() {
        let nodes = SchemaArc::from_value(&json!([
            "a", 1, 1.0, -0.0, 0, {"x": 1, "y": [true, null]}, {"y": [true, null], "x": 1}, "b"
        ]));
        let items = nodes.get().as_array().unwrap();
        let node = |index| MetadataValue::Node(items.get(index).unwrap());
        assert_eq!(node(0).hash(), MetadataValue::Text("a").hash());
        assert!(node(0).equals(MetadataValue::Text("a")));
        assert!(MetadataValue::Text("a").equals(node(0)));
        assert!(!node(0).equals(node(7)));
        assert!(node(3).equals_value(&json!(0.0)));
        assert_eq!(node(5).hash(), node(6).hash());
        assert!(node(5).equals(node(6)));
        let mut index = ValueIndex::default();
        let stored = [node(0), node(1), node(2), node(3), node(5)];
        for (at, value) in stored.iter().enumerate() {
            assert_eq!(
                index.find(value.hash(), |found| stored[found].equals(*value)),
                None
            );
            index.insert(value.hash(), at);
        }
        for (probe, expected) in [
            (0, Some(0)),
            (1, Some(1)),
            (2, Some(2)),
            (4, None),
            (6, Some(4)),
            (7, None),
        ] {
            let probe = node(probe);
            assert_eq!(
                index.find(probe.hash(), |found| stored[found].equals(probe)),
                expected,
            );
        }
        assert_eq!(MetadataValue::Node(items.get(1).unwrap()).display(), "1");
        assert!(node(5).displays_as(r#"{"x":1,"y":[true,null]}"#));
    }

    /// Strings dedupe in `finish`, other values at push; either way the first
    /// pushed copy is kept and a later copy only fills a missing description.
    #[test]
    fn options_keep_the_first_copy_of_each_value_in_display_order() {
        let schemas = EmbeddedSchemas::bundled().unwrap();
        let nodes =
            SchemaArc::from_value(&json!([1, "1", 1.0, {"x": 1, "y": 2}, {"y": 2, "x": 1}]));
        let items = nodes.get().as_array().unwrap();
        let node = |index| MetadataValue::Node(items.get(index).unwrap());
        let text = MetadataValue::Text;
        let mut builder = CompletionValueOptionsBuilder::new(&schemas);
        builder.push(text("b"), None);
        builder.push(text("a"), Some(text("first a")));
        builder.push(node(0), None);
        builder.push(text("b"), Some(text("b, described later")));
        builder.push(node(1), Some(text("the string")));
        builder.push(node(2), Some(text("1.0 stays apart")));
        builder.push(text("a"), Some(text("second a")));
        builder.push(node(3), None);
        builder.push(node(4), Some(text("same object")));
        builder.push(text("b"), Some(text("third b")));
        let options = builder.finish();
        let entries: Vec<_> = options
            .entries()
            .map(|(display, value, description)| {
                let value = match value {
                    CandidateValueRef::Text(text) => json!(text),
                    CandidateValueRef::Json(value) => value.clone(),
                };
                (display.to_owned(), value, description.map(str::to_owned))
            })
            .collect();
        let entry = |display: &str, value: Value, description: Option<&str>| {
            (display.to_owned(), value, description.map(str::to_owned))
        };
        assert_eq!(
            entries,
            [
                entry("1", json!(1), None),
                entry("1", json!("1"), Some("the string")),
                entry("1.0", json!(1.0), Some("1.0 stays apart")),
                entry("a", json!("a"), Some("first a")),
                entry("b", json!("b"), Some("b, described later")),
                entry(
                    r#"{"x":1,"y":2}"#,
                    json!({"x": 1, "y": 2}),
                    Some("same object")
                ),
            ]
        );
    }
}
