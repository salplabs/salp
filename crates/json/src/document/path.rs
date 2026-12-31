//! Source positions to places in a document, and back to sibling names.
//!
//! A [`JsonPath`] holds node ids, so finding a place copies no name and
//! whoever needs the object there does not search for it by name again.

use super::{JsonDocument, JsonKind, JsonNode, JsonObject, Node, NodeId, DUPLICATES, INCOMPLETE};
use crate::JsonPathSegment;

/// One step of a [`JsonPath`], its name borrowed from the document.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JsonPathPart<'d> {
    Property(&'d str),
    ArrayIndex(usize),
}

impl From<JsonPathPart<'_>> for JsonPathSegment {
    fn from(part: JsonPathPart<'_>) -> Self {
        match part {
            JsonPathPart::Property(name) => Self::Property(name.to_owned()),
            JsonPathPart::ArrayIndex(index) => Self::ArrayIndex(index),
        }
    }
}

#[derive(Clone, Copy)]
enum Step {
    /// The member's key node.
    Key(NodeId),
    Item(u32),
}

/// The way from the root to a place in a document.
#[derive(Clone)]
pub struct JsonPath<'d> {
    doc: &'d JsonDocument,
    steps: Vec<Step>,
    object: Option<NodeId>,
    value: Option<NodeId>,
    /// A step may lead through a name its object repeats.
    repeated: bool,
}

impl<'d> JsonPath<'d> {
    pub fn parts(&self) -> impl ExactSizeIterator<Item = JsonPathPart<'d>> + '_ {
        let doc = self.doc;
        self.steps.iter().map(move |step| match *step {
            Step::Key(key) => JsonPathPart::Property(doc.text_of(doc.raw(key))),
            Step::Item(index) => JsonPathPart::ArrayIndex(index as usize),
        })
    }

    /// An owned copy, for places that outlive the document.
    pub fn to_segments(&self) -> Vec<JsonPathSegment> {
        self.parts().map(Into::into).collect()
    }

    /// The place as a JSON Pointer.
    pub fn pointer(&self) -> String {
        use std::fmt::Write;
        let mut pointer = String::new();
        for part in self.parts() {
            pointer.push('/');
            match part {
                JsonPathPart::Property(key) => crate::push_pointer_segment(&mut pointer, key),
                JsonPathPart::ArrayIndex(index) => write!(pointer, "{index}").unwrap(),
            }
        }
        pointer
    }

    /// The innermost object around the place.
    pub fn object(&self) -> Option<JsonObject<'d>> {
        self.node(self.object)?.as_object()
    }

    /// The scalar at the place, when it was found by [`JsonDocument::locate_value`].
    pub fn value(&self) -> Option<JsonNode<'d>> {
        self.node(self.value)
    }

    fn node(&self, id: Option<NodeId>) -> Option<JsonNode<'d>> {
        id.map(|id| JsonNode::new(self.doc, id))
    }

    /// [`JsonDocument::completion_object_keys`] for a path found by
    /// [`JsonDocument::locate_object`]. Unless a name on the way is repeated,
    /// this visits only the members of the object itself.
    pub fn completion_keys(
        &self,
        offset: usize,
        partial: bool,
    ) -> impl Iterator<Item = &'d str> + 'd {
        let (objects, winning) = match self.object() {
            Some(object) if !self.repeated => (vec![object], Some(object.node().id())),
            _ => self.doc.completion_objects(&self.to_segments()),
        };
        completion_names(objects, winning, offset, partial)
    }
}

/// Finds the values at many offsets. While they come in source order, each
/// search goes on where the last one ended, so all of them together pass every
/// value once at most.
pub struct ValueWalk<'d> {
    doc: &'d JsonDocument,
    offset: usize,
    /// How far the walk is in the containers around `offset`, from the root in.
    reached: Vec<Reached>,
}

/// The first child of `parent` that does not end before the offset, and its
/// position. Keys are children too.
#[derive(Clone, Copy)]
struct Reached {
    parent: u32,
    child: u32,
    position: u32,
}

impl Reached {
    fn start(parent: u32) -> Self {
        Self {
            parent,
            child: parent + 1,
            position: 0,
        }
    }
}

impl<'d> ValueWalk<'d> {
    /// [`JsonDocument::locate_value`], starting over for an offset before the
    /// last one.
    pub fn locate(&mut self, offset: usize) -> Option<JsonPath<'d>> {
        if offset < self.offset {
            self.reached.clear();
        }
        self.offset = offset;
        self.doc.locate(offset, true, Some(&mut self.reached))
    }
}

/// Names written before `offset`, and every visible one of `winning`.
fn completion_names<'d>(
    objects: Vec<JsonObject<'d>>,
    winning: Option<NodeId>,
    offset: usize,
    partial: bool,
) -> impl Iterator<Item = &'d str> + 'd {
    objects.into_iter().flat_map(move |object| {
        let is_winning = winning == Some(object.node().id());
        object
            .written_members()
            .filter(move |member| {
                (member.key.span().start as usize) < offset
                    || (is_winning
                        && member.is_visible()
                        && !(partial && member.value.is_string() && member.value.is_incomplete()))
            })
            .map(|member| member.key.as_str())
    })
}

/// A container holds the offsets after its opening delimiter up to its
/// closing one, and an unterminated one everything after its opening.
fn encloses(node: Node, offset: usize) -> bool {
    let (start, end) = (node.start as usize, node.end as usize);
    node.is_container()
        && start < offset
        && (offset < end || (node.has(INCOMPLETE) && offset <= end))
}

impl JsonDocument {
    /// The innermost object enclosing `offset`, as
    /// [`JsonSourceIndex::path_at_offset`](crate::JsonSourceIndex::path_at_offset)
    /// finds it from tokens; `None` outside every object. Recovering parses
    /// answer from the same structure their values have, so a path always
    /// walks their instance.
    pub fn locate_object(&self, offset: usize) -> Option<JsonPath<'_>> {
        self.locate(offset, false, None)
    }

    /// The value at `offset`, as
    /// [`JsonSourceIndex::value_path_at_offset`](crate::JsonSourceIndex::value_path_at_offset)
    /// finds it from tokens: the scalar the offset touches (`None` for an
    /// object member's name), or, between an array's items, that array and
    /// the index the next item takes. `None` elsewhere in an object.
    pub fn locate_value(&self, offset: usize) -> Option<JsonPath<'_>> {
        self.locate(offset, true, None)
    }

    /// [`Self::locate_value`] for many offsets.
    pub fn value_walk(&self) -> ValueWalk<'_> {
        ValueWalk {
            doc: self,
            offset: 0,
            reached: Vec::new(),
        }
    }

    /// `reached` is where an earlier search ended, and then where this one does.
    fn locate(
        &self,
        offset: usize,
        scalars: bool,
        mut reached: Option<&mut Vec<Reached>>,
    ) -> Option<JsonPath<'_>> {
        let holds = |node: Node| {
            if node.is_container() {
                encloses(node, offset)
            } else {
                scalars && node.start as usize <= offset && offset <= node.end as usize
            }
        };
        let mut path = JsonPath {
            doc: self,
            steps: Vec::new(),
            object: None,
            value: None,
            repeated: false,
        };
        let mut id = self.root()?.id();
        let mut node = self.raw(id);
        if !holds(node) {
            return None;
        }
        let mut object_depth = 0;
        loop {
            if !node.is_container() {
                path.value = Some(id);
                break;
            }
            let object = node.kind() == JsonKind::Object;
            if object {
                path.object = Some(id);
                object_depth = path.steps.len();
            }
            let depth = path.steps.len();
            let mut from = reached
                .as_ref()
                .and_then(|reached| reached.get(depth).copied())
                .filter(|from| from.parent == id.0)
                .unwrap_or(Reached::start(id.0));
            let (child, position) = self.child_at(&mut from, offset, holds);
            if let Some(reached) = &mut reached {
                match reached.get_mut(depth) {
                    Some(last) => *last = from,
                    None => reached.push(from),
                }
            }
            let Some(child) = child else {
                if scalars {
                    if object {
                        return None;
                    }
                    path.steps.push(Step::Item(position));
                }
                break;
            };
            let parent = node;
            node = self.raw(NodeId(child));
            if node.kind() == JsonKind::Key {
                return None;
            }
            path.steps.push(if object {
                path.repeated |= parent.has(DUPLICATES);
                Step::Key(NodeId(child - 1))
            } else {
                Step::Item(position)
            });
            id = NodeId(child);
        }
        if !scalars {
            // A path ending inside arrays names the object around them.
            path.object?;
            path.steps.truncate(object_depth);
        }
        Some(path)
    }

    /// The first child that `holds`, with its position; without one, how many
    /// children start before `offset`. It looks from `from` on and moves that
    /// past what ends before `offset`.
    fn child_at(
        &self,
        from: &mut Reached,
        offset: usize,
        holds: impl Fn(Node) -> bool,
    ) -> (Option<u32>, u32) {
        let parent = from.parent;
        let (first, end) = (parent + 1, self.arena.nodes[parent as usize].data);
        // Only a language adapter may place nodes out of source order.
        let ordered = !self.projected;
        if ordered && self.is_flat(parent) {
            let children = &self.arena.nodes[first as usize..end as usize];
            let start = |node: &Node| self.shift.offset(node.start) as usize;
            let past = children.partition_point(|node| start(node) <= offset);
            // Without a gap, one child ends where the next one starts.
            return match (past.saturating_sub(2)..past)
                .find(|&at| holds(children[at].shifted(self.shift)))
            {
                Some(at) => (Some(first + at as u32), at as u32),
                None => {
                    let before = children[..past].partition_point(|node| start(node) < offset);
                    (None, before as u32)
                }
            };
        }
        let Reached {
            mut child,
            mut position,
            ..
        } = *from;
        let mut before = position;
        while child < end {
            #[cfg(test)]
            tests::VISITED.with(|visited| visited.set(visited.get() + 1));
            let node = self.raw(NodeId(child));
            if ordered && node.start as usize > offset {
                break;
            }
            if holds(node) {
                return (Some(child), position);
            }
            position += 1;
            if (node.start as usize) < offset {
                before = position;
            }
            child = self.subtree_end(child);
            if ordered && (node.end as usize) < offset {
                (from.child, from.position) = (child, position);
            }
        }
        (None, before)
    }

    /// [`Self::locate_object`] as an owned path, empty outside every object.
    pub fn object_path_at(&self, offset: usize) -> Vec<JsonPathSegment> {
        self.locate_object(offset)
            .map_or_else(Vec::new, |path| path.to_segments())
    }

    /// [`Self::locate_value`] as an owned path.
    pub fn value_path_at(&self, offset: usize) -> Option<Vec<JsonPathSegment>> {
        self.locate_value(offset).map(|path| path.to_segments())
    }

    /// The member names written before `offset` in every object at the path
    /// of the object enclosing it, so repeated properties merge, as
    /// [`JsonSourceIndex::object_keys_at_offset`](crate::JsonSourceIndex::object_keys_at_offset)
    /// reads them from tokens; outside every object, the root's.
    pub fn object_keys_at(&self, offset: usize) -> Vec<&str> {
        let path = self.object_path_at(offset);
        let mut keys: Vec<_> = self.written_keys_before(&path, offset).collect();
        keys.sort_unstable();
        keys.dedup();
        keys
    }

    /// Iterate names in source order, including duplicates. Completion already
    /// knows the enclosing path and only needs membership, not a sorted list.
    pub fn written_keys_before<'a>(
        &'a self,
        path: &[JsonPathSegment],
        offset: usize,
    ) -> impl Iterator<Item = &'a str> + 'a {
        completion_names(self.objects_at_path(path), None, offset, false)
    }

    /// Iterate the sibling keys of the object at `path` for completion in one
    /// pass: every name written before `offset` across duplicate objects at
    /// `path`, plus every visible member (including those after `offset`) of
    /// the winning object at `path`. When `partial` is true, visible members
    /// after `offset` whose value is an unterminated string are skipped,
    /// matching `JsonInstance::Partial::keys`.
    pub fn completion_object_keys<'a>(
        &'a self,
        path: &[JsonPathSegment],
        offset: usize,
        partial: bool,
    ) -> impl Iterator<Item = &'a str> + 'a {
        let (objects, winning) = self.completion_objects(path);
        completion_names(objects, winning, offset, partial)
    }

    /// Every object at `path`, and the one whose members the document keeps.
    fn completion_objects(
        &self,
        path: &[JsonPathSegment],
    ) -> (Vec<JsonObject<'_>>, Option<NodeId>) {
        let mut repeated = false;
        let winning = path
            .iter()
            .try_fold(self.root(), |node, segment| {
                let node = node?;
                repeated |= node.is_object() && self.raw(node.id()).has(DUPLICATES);
                Some(match segment {
                    JsonPathSegment::Property(key) => node.get(key.as_str()),
                    JsonPathSegment::ArrayIndex(index) => node.at(*index),
                })
            })
            .flatten()
            .and_then(JsonNode::as_object);
        match winning {
            // No other member on the way has the same name.
            Some(object) if !repeated => (vec![object], Some(object.node().id())),
            _ => (
                self.objects_at_path(path),
                winning.map(|object| object.node().id()),
            ),
        }
    }

    fn objects_at_path(&self, path: &[JsonPathSegment]) -> Vec<JsonObject<'_>> {
        let mut level: Vec<JsonNode<'_>> = self.root().into_iter().collect();
        for segment in path {
            let mut next = Vec::with_capacity(level.len());
            for node in level {
                match segment {
                    // Every member of that name, also ones a later
                    // duplicate shadows.
                    JsonPathSegment::Property(key) => {
                        if let Some(object) = node.as_object() {
                            for member in object.written_members() {
                                if member.key.as_str() == key {
                                    next.push(member.value);
                                }
                            }
                        }
                    }
                    JsonPathSegment::ArrayIndex(index) => {
                        if let Some(child) = node.at(*index) {
                            next.push(child);
                        }
                    }
                }
            }
            level = next;
        }
        level.into_iter().filter_map(JsonNode::as_object).collect()
    }

    /// The JSON Pointer of the string value containing `offset`, as
    /// [`json_pointer_at`](crate::json_pointer_at) reads it from tokens;
    /// `None` for member names and other values.
    pub fn string_value_pointer_at(&self, offset: usize) -> Option<String> {
        let path = self.locate_value(offset)?;
        let value = path.value()?;
        if !value.is_string() || offset >= value.span().end as usize {
            return None;
        }
        Some(path.pointer())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    thread_local! {
        /// Children that searches on this thread looked at.
        pub(super) static VISITED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    }

    #[test]
    fn a_walk_passes_each_value_once() {
        let visits = |members: usize| {
            let source: String = (0..members)
                .map(|at| format!("\"group_{at}\": {{\"list\": [[{at}], [\"x\"]]}},"))
                .collect();
            let document = JsonDocument::parse(format!("{{{source} \"last\": 1}}"));
            let mut walk = document.value_walk();
            VISITED.set(0);
            for (at, _) in document.source().match_indices("\"x\"") {
                assert!(walk.locate(at).unwrap().pointer().ends_with("/list/1/0"));
            }
            VISITED.get()
        };
        let (few, many) = (visits(400), visits(4000));
        assert!(many <= 11 * few, "{few} for 400 members, {many} for 4000");
    }

    /// The same answers by visiting every member, without order or strides.
    fn walk(
        document: &JsonDocument,
        offset: usize,
        scalars: bool,
    ) -> Option<(Vec<JsonPathSegment>, Option<NodeId>)> {
        let holds = |node: JsonNode<'_>| {
            let raw = document.raw(node.id());
            if raw.is_container() {
                encloses(raw, offset)
            } else {
                scalars && raw.start as usize <= offset && offset <= raw.end as usize
            }
        };
        let mut node = document.root().filter(|root| holds(*root))?;
        let (mut path, mut object, mut depth) = (Vec::new(), None, 0);
        loop {
            let next = if let Some(members) = node.as_object() {
                (object, depth) = (Some(node.id()), path.len());
                let found = members
                    .written_members()
                    .find(|m| holds(m.key.node()) || holds(m.value));
                if scalars && found.is_none_or(|m| holds(m.key.node())) {
                    return None;
                }
                found.map(|m| (JsonPathSegment::Property(m.key.as_str().into()), m.value))
            } else if let Some(array) = node.as_array() {
                let found = array.iter().enumerate().find(|(_, item)| holds(*item));
                if scalars && found.is_none() {
                    let before = |item: &JsonNode<'_>| (item.span().start as usize) < offset;
                    path.push(JsonPathSegment::ArrayIndex(
                        array.iter().filter(before).count(),
                    ));
                }
                found.map(|(index, item)| (JsonPathSegment::ArrayIndex(index), item))
            } else {
                None
            };
            let Some((segment, child)) = next else { break };
            path.push(segment);
            node = child;
        }
        if !scalars {
            object?;
            path.truncate(depth);
        }
        Some((path, object))
    }

    #[test]
    fn located_places_match_a_plain_walk_at_every_offset() {
        let flat = (0..40)
            .map(|i| format!("\"k{i}\": {i}"))
            .collect::<Vec<_>>()
            .join(", ");
        for source in [
            format!("{{{flat}}}"),
            format!("{{{flat}, \"open"),
            format!("{{\"in\": {{{flat}}}, \"雪\": [1,2,\"é\",{{}},[],null]}}"),
            r#"{"a":1"b":"x""c":{}}"#.into(),
            r#"[1"a""b"{}[]2, , 3]"#.into(),
            r#"{"d":{"x":1},"d":[{"y":2}],"d":{"x":3,"z":{}},"e":}"#.into(),
            "{\"a\": \"open\n \"b\": {\"c\": [1, }, 2]}, \"m\"".into(),
            "[[[], {\"a\": [".into(),
            "\"root\"".into(),
            String::new(),
        ] {
            let document = JsonDocument::parse(source.as_str());
            let mut walk_on = document.value_walk();
            for offset in 0..=source.len() + 1 {
                let at = || format!("{source} at {offset}");
                let object = document.locate_object(offset);
                assert_eq!(
                    object
                        .as_ref()
                        .map(|p| (p.to_segments(), p.object().map(|o| o.node().id()))),
                    walk(&document, offset, false),
                    "{}",
                    at()
                );
                assert_eq!(
                    document.value_path_at(offset),
                    walk(&document, offset, true).map(|found| found.0),
                    "{}",
                    at()
                );
                for start in [offset, offset / 2, offset] {
                    assert_eq!(
                        walk_on.locate(start).map(|path| path.to_segments()),
                        document.value_path_at(start),
                        "{}",
                        at()
                    );
                }
                let path = document.object_path_at(offset);
                for partial in [false, true] {
                    // Search every member on the way, as for repeated names.
                    let winning = path.iter().try_fold(document.root(), |node, step| {
                        Some(match step {
                            JsonPathSegment::Property(key) => node?.get(key.as_str()),
                            JsonPathSegment::ArrayIndex(index) => node?.at(*index),
                        })
                    });
                    let winning = winning.flatten().filter(|node| node.is_object());
                    let expected: Vec<_> = completion_names(
                        document.objects_at_path(&path),
                        winning.map(JsonNode::id),
                        offset,
                        partial,
                    )
                    .collect();
                    let by_path = document.completion_object_keys(&path, offset, partial);
                    assert_eq!(by_path.collect::<Vec<_>>(), expected, "{}", at());
                    if let Some(object) = &object {
                        let located = object.completion_keys(offset, partial);
                        assert_eq!(located.collect::<Vec<_>>(), expected, "{}", at());
                    }
                }
            }
        }
    }
}
