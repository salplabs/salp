//! Construct semantic nodes with authored spans, without manufacturing and
//! parsing JSON text. Language adapters own parsing and recovery.
use salp_syntax::Idx;
use std::sync::Arc;

use super::{
    JsonDocument, JsonIssue, JsonIssueKind, JsonKind, Node, Span, COUNT_SATURATED, DUPLICATES,
    ESCAPED, FLOAT, MAX_NESTING, SHADOWED,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectionError(pub String);

impl std::fmt::Display for ProjectionError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for ProjectionError {}

struct Frame {
    id: usize,
    object: bool,
    expecting_value: bool,
    count: u32,
    /// The latest name, until its value follows.
    key: Option<(usize, usize)>,
    /// Every name with the node of its latest member that has a value.
    keys: indexmap::IndexMap<Box<str>, Option<usize>>,
}

/// A checked semantic document builder. Strings/keys/numbers use decoded
/// storage; every node's span addresses the original language's UTF-8 source.
pub struct DocumentBuilder {
    source: salp_revision::Revision,
    arena: super::Arena,
    issues: Vec<JsonIssue>,
    frames: Vec<Frame>,
}

impl DocumentBuilder {
    pub fn new(source: impl Into<salp_revision::Revision>) -> Result<Self, ProjectionError> {
        let source = source.into();
        u32::try_from(source.len()).map_err(|_| ProjectionError("source exceeds 4 GiB".into()))?;
        Ok(Self {
            source,
            arena: super::Arena::default(),
            issues: Vec::new(),
            frames: Vec::new(),
        })
    }

    fn check_span(&self, span: Span) -> Result<(), ProjectionError> {
        if self.source.get(span.range()).is_none() {
            return Err(ProjectionError("invalid authored source range".into()));
        }
        if let Some(parent) = self.frames.last() {
            if !self.arena.nodes[parent.id].span().covers(span) {
                return Err(ProjectionError("node lies outside its parent".into()));
            }
        }
        Ok(())
    }

    fn push(
        &mut self,
        kind: JsonKind,
        span: Span,
        text: Option<&str>,
    ) -> Result<usize, ProjectionError> {
        self.check_span(span)?;
        if let Some(frame) = self.frames.last_mut() {
            if frame.object {
                if (kind == JsonKind::Key) == frame.expecting_value {
                    return Err(ProjectionError(
                        "objects require alternating keys and values".into(),
                    ));
                }
                frame.expecting_value = !frame.expecting_value;
                // As in parsed documents, a member without a value neither
                // counts nor shadows an earlier one.
                let key = if kind == JsonKind::Key {
                    None
                } else {
                    frame.key.take()
                };
                if let Some((name, id)) = key.filter(|_| kind != JsonKind::Missing) {
                    if let Some(previous) = frame.keys[name].replace(id) {
                        self.arena.nodes[previous].info |= (SHADOWED as u32) << 4;
                        self.arena.nodes[frame.id].info |= (DUPLICATES as u32) << 4;
                    } else {
                        frame.count += 1;
                    }
                }
            } else if kind == JsonKind::Key {
                return Err(ProjectionError("array cannot contain a member key".into()));
            } else {
                frame.count += 1;
            }
        } else if !self.arena.nodes.is_empty() || kind == JsonKind::Key {
            return Err(ProjectionError(
                "document requires exactly one root value".into(),
            ));
        }
        let mut node = Node {
            start: span.start,
            end: span.end,
            data: 0,
            info: kind as u32,
        };
        if let Some(text) = text {
            node.info |= (ESCAPED as u32) << 4;
            node.data = self.arena.escapes.len() as u32;
            let start = self.arena.strings.len() as u32;
            self.arena.strings.push_str(text);
            self.arena
                .escapes
                .push(Span::new(start, self.arena.strings.len() as u32));
            if kind == JsonKind::Number && text.contains(['.', 'e', 'E']) {
                node.info |= (FLOAT as u32) << 4;
            }
        }
        let id = self.arena.nodes.len();
        self.arena.nodes.push(node);
        Ok(id)
    }

    pub fn object(&mut self, span: Span) -> Result<(), ProjectionError> {
        self.container(JsonKind::Object, span)
    }

    pub fn array(&mut self, span: Span) -> Result<(), ProjectionError> {
        self.container(JsonKind::Array, span)
    }

    fn container(&mut self, kind: JsonKind, span: Span) -> Result<(), ProjectionError> {
        if self.frames.len() >= MAX_NESTING {
            return Err(ProjectionError("projection exceeds maximum nesting".into()));
        }
        let id = self.push(kind, span, None)?;
        self.frames.push(Frame {
            id,
            object: kind == JsonKind::Object,
            expecting_value: false,
            count: 0,
            key: None,
            keys: indexmap::IndexMap::new(),
        });
        Ok(())
    }

    pub fn close(&mut self) -> Result<(), ProjectionError> {
        let frame = self
            .frames
            .pop_if(|frame| !frame.expecting_value)
            .ok_or_else(|| {
                ProjectionError(if self.frames.is_empty() {
                    "unexpected container close".into()
                } else {
                    "member key has no value; emit a missing value".into()
                })
            })?;
        let end = self.arena.nodes.len() as u32;
        let node = &mut self.arena.nodes[frame.id];
        node.data = end;
        node.info |= frame.count.min(COUNT_SATURATED) << 8;
        Ok(())
    }

    pub fn key(&mut self, name: &str, span: Span) -> Result<(), ProjectionError> {
        let id = self.push(JsonKind::Key, span, Some(name))?;
        let frame = self.frames.last_mut().expect("key requires an object");
        let slot = if let Some(slot) = frame.keys.get_index_of(name) {
            self.issues
                .push(JsonIssue::new(JsonIssueKind::DuplicateKey, span));
            slot
        } else {
            frame.keys.insert_full(name.into(), None).0
        };
        frame.key = Some((slot, id));
        Ok(())
    }

    pub fn string(&mut self, value: &str, span: Span) -> Result<(), ProjectionError> {
        self.push(JsonKind::String, span, Some(value)).map(|_| ())
    }

    pub fn number(&mut self, value: f64, span: Span) -> Result<(), ProjectionError> {
        if !value.is_finite() {
            return Err(ProjectionError("projection numbers must be finite".into()));
        }
        let mut text = value.to_string();
        super::js::tie_to_even(value, &mut text);
        self.push(JsonKind::Number, span, Some(&text)).map(|_| ())
    }

    /// Keep a JSON number's text and integer/float distinction as supplied.
    pub fn number_literal(&mut self, value: &str, span: Span) -> Result<(), ProjectionError> {
        if value.trim() != value || serde_json::from_str::<serde_json::Number>(value).is_err() {
            return Err(ProjectionError("invalid JSON number literal".into()));
        }
        self.push(JsonKind::Number, span, Some(value)).map(|_| ())
    }

    pub fn boolean(&mut self, value: bool, span: Span) -> Result<(), ProjectionError> {
        self.push(
            if value {
                JsonKind::True
            } else {
                JsonKind::False
            },
            span,
            None,
        )
        .map(|_| ())
    }

    pub fn null(&mut self, span: Span) -> Result<(), ProjectionError> {
        self.push(JsonKind::Null, span, None).map(|_| ())
    }

    pub fn missing(&mut self, span: Span) -> Result<(), ProjectionError> {
        self.push(JsonKind::Missing, span, None).map(|_| ())
    }

    pub fn finish(self) -> Result<JsonDocument, ProjectionError> {
        if !self.frames.is_empty() || self.arena.nodes.is_empty() {
            return Err(ProjectionError("unfinished semantic document".into()));
        }
        Ok(JsonDocument {
            source: self.source,
            projected: true,
            shift: Default::default(),
            arena: Arc::new(self.arena),
            notes: super::Notes::shared(Default::default(), self.issues),
        })
    }
}

impl JsonDocument {
    /// Replace one projected scalar and shift authored ranges. The replacement
    /// parser supplies a complete scalar document for exactly that token. The
    /// language adapter must separately prove that the edit preserves grammar
    /// structure; this method checks source identity, bounds and node shape.
    pub fn replace_projected_scalar(
        &self,
        id: super::NodeId,
        source: salp_revision::Revision,
        replacement: &JsonDocument,
    ) -> Option<Self> {
        if !self.projected
            || !replacement.projected
            || !self.issues().is_empty()
            || !replacement.issues().is_empty()
            || replacement.arena.nodes.len() != 1
            || source.len() > u32::MAX as usize
        {
            return None;
        }
        let old = *self.arena.nodes.get(id.index())?;
        let new = replacement.arena.nodes[0];
        let scalar = |kind| {
            matches!(
                kind,
                JsonKind::Null
                    | JsonKind::True
                    | JsonKind::False
                    | JsonKind::String
                    | JsonKind::Number
            )
        };
        if !scalar(old.kind())
            || !scalar(new.kind())
            || old.start == old.end
            || new.span() != Span::from_usize(0, replacement.source.len())
        {
            return None;
        }
        let range = old.span().range();
        let new_end = range.start.checked_add(replacement.source.len())?;
        if source.get(..range.start)? != self.source.get(..range.start)?
            || source.get(range.start..new_end)? != replacement.source.as_ref()
            || source.get(new_end..)? != self.source.get(range.end..)?
        {
            return None;
        }
        let delta = source.len() as i64 - self.source.len() as i64;
        let shift = |offset: u32| u32::try_from(offset as i64 + delta).ok();
        let mut arena = self.arena.as_ref().clone();
        for (index, node) in arena.nodes.iter_mut().enumerate() {
            if index == id.index() {
                node.end = new_end as u32;
            } else if index < id.index()
                && matches!(node.kind(), JsonKind::Object | JsonKind::Array)
                && node.data as usize > id.index()
            {
                node.end = shift(node.end)?;
            } else if node.start >= old.end {
                node.start = shift(node.start)?;
                node.end = shift(node.end)?;
            } else if node.end > old.start {
                // Another node was read from the same text.
                return None;
            }
        }
        let mut node = new;
        node.start = old.start;
        node.end = new_end as u32;
        if node.has(ESCAPED) {
            let text = replacement.text_of(new);
            node.data = arena.escapes.len() as u32;
            let start = u32::try_from(arena.strings.len()).ok()?;
            arena.strings.push_str(text);
            arena
                .escapes
                .push(Span::new(start, u32::try_from(arena.strings.len()).ok()?));
        }
        arena.nodes[id.index()] = node;
        // Empty decoded strings still append a span. Bound the slot count
        // separately since the decoded bytes alone may never grow.
        if arena.escapes.len() > arena.nodes.len().saturating_mul(2)
            || arena.strings.len() > source.len().saturating_mul(2).saturating_add(65_536)
        {
            let mut strings = String::new();
            let mut escapes = Vec::new();
            for node in &mut arena.nodes {
                if node.has(ESCAPED)
                    && matches!(
                        node.kind(),
                        JsonKind::String | JsonKind::Key | JsonKind::Number
                    )
                {
                    let range = arena.escapes[node.data as usize].range();
                    let start = strings.len() as u32;
                    strings.push_str(&arena.strings[range]);
                    node.data = escapes.len() as u32;
                    escapes.push(Span::new(start, strings.len() as u32));
                }
            }
            arena.strings = strings;
            arena.escapes = escapes;
        }
        Some(Self {
            source,
            projected: true,
            shift: Default::default(),
            arena: Arc::new(arena),
            notes: None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{JsonWriteOptions, NodeId};

    #[test]
    fn semantic_values_keep_authored_ranges_without_json_source() {
        let source = "nom: 'é😀'\nvalue: +1.0\nempty:";
        let mut builder = DocumentBuilder::new(source).unwrap();
        builder.object(Span::from_usize(0, source.len())).unwrap();
        builder.key("nom", Span::new(0, 3)).unwrap();
        builder.string("é😀", Span::new(5, 13)).unwrap();
        builder.key("value", Span::new(14, 19)).unwrap();
        builder.number(1.0, Span::new(21, 25)).unwrap();
        builder.key("empty", Span::new(26, 31)).unwrap();
        builder.missing(Span::empty(source.len() as u32)).unwrap();
        builder.close().unwrap();
        let document = builder.finish().unwrap();
        let root = document.root().unwrap();
        assert_eq!(root.get("nom").unwrap().as_str(), Some("é😀"));
        assert_eq!(root.get("nom").unwrap().source_text(), "'é😀'");
        assert_eq!(root.get("value").unwrap().as_f64(), Some(1.0));
        assert_eq!(root.get("value").unwrap().source_text(), "+1.0");
        assert!(root.get("empty").is_none());
        assert_eq!(
            root.to_json_string(JsonWriteOptions::default()),
            "{\"nom\":\"é😀\",\"value\":1}"
        );
        assert_eq!(
            document.node(NodeId::ROOT).span().end as usize,
            source.len()
        );
    }

    #[test]
    fn rejects_invalid_structure_ranges_and_numbers() {
        let mut builder = DocumentBuilder::new("é").unwrap();
        assert!(builder.string("x", Span::new(0, 1)).is_err());
        assert!(builder.number(f64::INFINITY, Span::new(0, 2)).is_err());
        builder.object(Span::new(0, 2)).unwrap();
        assert!(builder.string("x", Span::new(0, 2)).is_err());
        builder.key("x", Span::new(0, 2)).unwrap();
        assert!(builder.close().is_err());
        assert!(DocumentBuilder::new("").unwrap().finish().is_err());
    }

    #[test]
    fn duplicate_keys_keep_last_value_and_authored_diagnostic() {
        let mut builder = DocumentBuilder::new("a: 1\na: 2").unwrap();
        builder.object(Span::new(0, 9)).unwrap();
        for (start, value) in [(0, 1.0), (5, 2.0)] {
            builder.key("a", Span::new(start, start + 1)).unwrap();
            builder
                .number(value, Span::new(start + 3, start + 4))
                .unwrap();
        }
        builder.close().unwrap();
        let document = builder.finish().unwrap();
        assert_eq!(
            document.root().unwrap().get("a").unwrap().as_f64(),
            Some(2.0)
        );
        assert_eq!(document.issues()[0].span, Span::new(5, 6));
    }

    /// An object of `members`, where 0 stands for a missing value.
    fn projected(members: &[(&str, u32)]) -> JsonDocument {
        let mut builder = DocumentBuilder::new("source").unwrap();
        let span = Span::new(0, 6);
        builder.object(span).unwrap();
        for &(name, value) in members {
            builder.key(name, span).unwrap();
            match value {
                0 => builder.missing(span).unwrap(),
                value => builder.number(value.into(), span).unwrap(),
            }
        }
        builder.close().unwrap();
        builder.finish().unwrap()
    }

    #[test]
    fn members_count_and_compare_as_in_parsed_documents() {
        type Case = (&'static [(&'static str, u32)], &'static str);
        let cases: [Case; 6] = [
            (&[("a", 0)], "{}"),
            (&[("a", 1), ("a", 2)], r#"{"a":2}"#),
            (&[("a", 1), ("a", 0)], r#"{"a":1}"#),
            (&[("a", 0), ("a", 1)], r#"{"a":1}"#),
            (&[("a", 1), ("b", 0), ("c", 3)], r#"{"a":1,"c":3}"#),
            (&[("a", 1), ("b", 2), ("a", 3)], r#"{"a":3,"b":2}"#),
        ];
        for (members, text) in cases {
            let document = projected(members);
            let root = document.root().unwrap();
            assert_eq!(root.to_json_string(JsonWriteOptions::default()), text);
            let object = root.as_object().unwrap();
            assert_eq!(object.len(), object.members().count(), "{text}");
            for (_, other) in cases {
                let parsed = JsonDocument::parse(other);
                let parsed = parsed.root().unwrap();
                assert_eq!(root.json_eq(parsed), text == other, "{text} {other}");
                assert_eq!(parsed.json_eq(root), text == other, "{other} {text}");
            }
        }
    }

    #[test]
    fn a_member_without_a_value_can_still_be_completed() {
        let mut builder = DocumentBuilder::new("a").unwrap();
        builder.object(Span::new(0, 1)).unwrap();
        builder.key("a", Span::new(0, 1)).unwrap();
        assert!(builder.close().is_err());
        builder.missing(Span::new(1, 1)).unwrap();
        builder.close().unwrap();
        assert!(builder.finish().is_ok());
    }

    #[test]
    fn numbers_between_two_decimals_get_the_even_digit() {
        let mut builder = DocumentBuilder::new("x").unwrap();
        builder
            .number(-(2037147245094021.0 + 0.25), Span::new(0, 1))
            .unwrap();
        let document = builder.finish().unwrap();
        assert_eq!(
            document.root().unwrap().number_text(),
            Some("-2037147245094021.2")
        );
    }

    #[test]
    fn projected_empty_strings_do_not_retain_a_span_per_edit() {
        let scalar = |source: &str| {
            let mut builder = DocumentBuilder::new(source).unwrap();
            let span = Span::from_usize(0, source.len());
            if source == "null" {
                builder.null(span).unwrap();
            } else {
                builder.string("", span).unwrap();
            }
            builder.finish().unwrap()
        };
        let empty = scalar("''");
        let null = scalar("null");
        let mut current = scalar("null");
        for next in [&empty, &null].into_iter().cycle().take(129) {
            current = current
                .replace_projected_scalar(NodeId::ROOT, next.revision().clone(), next)
                .unwrap();
            assert!(current.root().unwrap().json_eq(next.root().unwrap()));
        }
        assert!(current.escaped_strings().1.len() <= 2 * current.node_count());
    }

    /// `{abc}` has one range for the key and its value.
    #[test]
    fn a_value_that_shares_its_text_is_not_replaced_alone() {
        let scalar = |source: &str| {
            let mut builder = DocumentBuilder::new(source).unwrap();
            let span = Span::from_usize(0, source.len());
            builder.string(source, span).unwrap();
            builder.finish().unwrap()
        };
        let mut builder = DocumentBuilder::new("{abc}").unwrap();
        builder.object(Span::new(0, 5)).unwrap();
        builder.key("abc", Span::new(1, 4)).unwrap();
        builder.string("abc", Span::new(1, 4)).unwrap();
        builder.close().unwrap();
        let document = builder.finish().unwrap();
        let value = document.root().unwrap().get("abc").unwrap().id();
        assert!(document
            .replace_projected_scalar(value, "{x}".into(), &scalar("x"))
            .is_none());
    }
}
