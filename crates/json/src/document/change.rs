//! What is the same in two versions of a document, and which values differ.
//!
//! The text around the changes is the same in both versions. A value in it
//! has the same nodes in both, at places that are known without looking for
//! them: nodes are in source order, so those between two changes all moved by
//! the same number of bytes and of nodes.

use std::cell::Cell;

use salp_syntax::{Idx, TextChanges};

use super::{JsonDocument, JsonNode, JsonPathPart, NodeId, INCOMPLETE};

/// Two versions of a document and the text they share.
pub struct DocumentChange<'a> {
    old: &'a JsonDocument,
    new: &'a JsonDocument,
    changes: TextChanges,
    /// The text between the changes, in order.
    same: Vec<Same>,
}

/// Text of the new version that the old one has too.
struct Same {
    start: u32,
    end: u32,
    /// What leads from here to the old version.
    bytes: i64,
    nodes: i64,
}

/// Both versions of a value that holds a change.
#[derive(Clone, Copy)]
pub struct ChangedValue<'a> {
    pub old: JsonNode<'a>,
    pub new: JsonNode<'a>,
    /// The changed value it is in, by its place in the list, and where.
    pub parent: Option<(usize, JsonPathPart<'a>)>,
    pub within: Within,
}

/// Where in a changed value the changes are.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Within {
    /// In other changed values.
    Values,
    /// Between its values, where only spaces and comments are.
    Spaces,
    /// In the value itself: its values may be others, or at other places.
    Itself,
}

impl<'a> DocumentChange<'a> {
    pub fn between(old: &'a JsonDocument, new: &'a JsonDocument) -> Self {
        let changes = old.revision().changes_to(new.revision());
        let changes = changes.unwrap_or_default();
        let mut same = Vec::with_capacity(changes.len() + 1);
        let (mut start, mut old_start) = (0, 0);
        let mut add = |start: u32, end: u32, old_start: u32| {
            let old_end = old_start + (end - start);
            same.push(Same {
                start,
                end,
                bytes: i64::from(old_start) - i64::from(start),
                // Counted at the end: a value that a change begins with may
                // start before this text in one version only.
                nodes: old.nodes_before(old_end) as i64 - new.nodes_before(end) as i64,
            });
        };
        for (at, change) in changes.with_old_starts() {
            add(start, change.start, old_start);
            start = change.new_end;
            old_start = at + (change.old_end - change.start);
        }
        add(start, new.revision().len() as u32, old_start);
        Self {
            old,
            new,
            changes,
            same,
        }
    }

    pub fn changes(&self) -> &TextChanges {
        &self.changes
    }

    /// The old version of `value`, a value of the new one, when no change is
    /// in it. Only a node of the same kind, place and size counts: an edit
    /// that has the rest of the file read differently (an unclosed quote)
    /// leaves none.
    #[inline]
    pub fn unchanged(&self, value: JsonNode<'_>) -> Option<JsonNode<'a>> {
        let span = value.span();
        let at = self.same.partition_point(|same| same.end < span.end);
        let same = self.same.get(at)?;
        if span.start < same.start || same.end < span.end {
            return None;
        }
        let id = usize::try_from(value.id().index() as i64 + same.nodes).ok()?;
        if id >= self.old.node_count() {
            return None;
        }
        let old = self.old.node(NodeId::from_usize(id));
        (old.kind() == value.kind()
            && i64::from(old.span().start) == i64::from(span.start) + same.bytes
            && old.span().len() == span.len()
            && old.subtree_len() == value.subtree_len())
        .then_some(old)
    }

    /// The values that hold a change, each after the one it is in. Everything
    /// else is the same in both versions and at the same place, but what is
    /// in a value that itself changed. `None` for more than `most` of those.
    pub fn values(&self, most: usize) -> Option<Vec<ChangedValue<'a>>> {
        let mut values = Vec::new();
        let (Some(old), Some(new)) = (self.old.root(), self.new.root()) else {
            return Some(values);
        };
        if self.unchanged(new).is_some() {
            return Some(values);
        }
        let changed = |old, new, parent| ChangedValue {
            old,
            new,
            parent,
            within: Within::Itself,
        };
        values.push(changed(old, new, None));
        let (mut at, mut found) = (0, 0);
        while let Some(&ChangedValue { old, new, .. }) = values.get(at) {
            let start = values.len();
            let within = self.look_into(old, new, |old, new, place| {
                values.push(changed(old, new, Some((at, place))));
            });
            if within == Within::Itself {
                values.truncate(start);
                found += 1;
                if found > most {
                    return None;
                }
            }
            values[at].within = within;
            at += 1;
        }
        Some(values)
    }

    /// Compare the values of a value that holds a change.
    fn look_into(
        &self,
        old: JsonNode<'a>,
        new: JsonNode<'a>,
        mut changed: impl FnMut(JsonNode<'a>, JsonNode<'a>, JsonPathPart<'a>),
    ) -> Within {
        let whole = |node: JsonNode<'_>| !node.document().raw(node.id()).has(INCOMPLETE);
        if !whole(old) || !whole(new) {
            return Within::Itself;
        }
        // After the last change, one value that is the same tells that the
        // rest is too. The first may be another without a change in it, as a
        // deletion can end right before it, or have it read as a comment.
        let last = self.same.last().map_or(0, |same| same.start);
        let is_rest_same = Cell::new(false);
        let mut within = Within::Spaces;
        let mut pair = |old: JsonNode<'a>, new: JsonNode<'a>, place| {
            if self
                .unchanged(new)
                .is_some_and(|before| before.id() == old.id())
            {
                is_rest_same.set(new.span().start >= last);
                return true;
            }
            within = Within::Values;
            let alike = old.kind() == new.kind();
            if alike {
                changed(old, new, place);
            }
            alike
        };
        let same = if let (Some(old), Some(new)) = (old.as_object(), new.as_object()) {
            let (mut before, mut after) = (old.members(), new.members());
            old.len() == new.len()
                && std::iter::from_fn(|| Some((before.next()?, after.next()?)))
                    .take_while(|_| !is_rest_same.get())
                    .all(|(old, new)| {
                        let name = new.key.as_str();
                        old.key.as_str() == name
                            && pair(old.value, new.value, JsonPathPart::Property(name))
                    })
        } else if let (Some(old), Some(new)) = (old.as_array(), new.as_array()) {
            old.len() == new.len()
                && old
                    .iter()
                    .zip(new.iter())
                    .take_while(|_| !is_rest_same.get())
                    .enumerate()
                    .all(|(index, (old, new))| pair(old, new, JsonPathPart::ArrayIndex(index)))
        } else {
            false
        };
        if same {
            within
        } else {
            Within::Itself
        }
    }
}

impl JsonDocument {
    /// How many nodes start before `offset`.
    fn nodes_before(&self, offset: u32) -> usize {
        let nodes = &self.arena.nodes;
        nodes.partition_point(|node| self.shift.offset(node.start) < offset)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pointer(values: &[ChangedValue<'_>], mut at: usize) -> String {
        let mut parts = Vec::new();
        while let Some((parent, part)) = values[at].parent {
            parts.push(match part {
                JsonPathPart::Property(name) => format!("/{name}"),
                JsonPathPart::ArrayIndex(index) => format!("/{index}"),
            });
            at = parent;
        }
        parts.reverse();
        parts.concat()
    }

    fn found(old: &str, new: &str, changes: &[(u32, u32, u32)]) -> Vec<(String, Within)> {
        // Only revisions of a larger text remember their edits.
        let pad = |text: &str| format!("{text}{}", " ".repeat(5000));
        let old = JsonDocument::parse(salp_revision::Revision::editable(pad(old)));
        let mut text = old.revision().replace(0..0, " ").unwrap();
        text = text.replace(0..1, "").unwrap();
        let mut list = TextChanges::default();
        let new = pad(new);
        for &(start, old_end, new_end) in changes {
            let typed = &new[start as usize..new_end as usize];
            text = text
                .replace(start as usize..old_end as usize, typed)
                .unwrap();
            list.push(salp_syntax::TextChange {
                start,
                old_end,
                new_end,
            });
        }
        assert_eq!(&*text, new);
        let new = JsonDocument::parse(text);
        let change = DocumentChange::between(&old, &new);
        let values = change.values(8).unwrap();
        (0..values.len())
            .map(|at| (pointer(&values, at), values[at].within))
            .collect()
    }

    #[test]
    fn only_values_that_hold_a_change_are_changed() {
        use Within::{Itself, Spaces, Values};
        let old = r#"{"a":{"b":[1,2,"x"],"c":true},"d":{"e":"y"}}"#;
        let one = |new: &str| {
            let change = salp_syntax::TextChange::between(old, new).unwrap();
            found(old, new, &[(change.start, change.old_end, change.new_end)])
        };
        let list = |values: &[(&str, Within)]| -> Vec<_> {
            let mut values = values.to_vec();
            values
                .drain(..)
                .map(|(at, within)| (at.to_owned(), within))
                .collect()
        };
        assert_eq!(
            one(&old.replace('x', "xx")),
            list(&[
                ("", Values),
                ("/a", Values),
                ("/a/b", Values),
                ("/a/b/2", Itself)
            ])
        );
        assert_eq!(
            one(&old.replace("2,", "2,\n ")),
            list(&[("", Values), ("/a", Values), ("/a/b", Spaces)])
        );
        assert_eq!(
            one(&old.replace("2,", "2,3,")),
            list(&[("", Values), ("/a", Values), ("/a/b", Itself)])
        );
        assert_eq!(
            one(&old.replace("\"c\"", "\"cc\"")),
            list(&[("", Values), ("/a", Itself)])
        );
        assert_eq!(
            one(&old.replace("true", "7")),
            list(&[("", Values), ("/a", Itself)])
        );
        assert_eq!(one(&format!("{old} ")), list(&[]));
        // Before the first digit, where a value starts in one version only.
        let digit = one(&old.replace("[1,2", "[1,72"));
        assert_eq!(digit[3..], list(&[("/a/b/1", Itself)]));
    }

    #[test]
    fn a_deletion_can_change_the_value_after_it() {
        let last = |old: &str, new: &str| {
            let change = salp_syntax::TextChange::between(old, new).unwrap();
            let changes = [(change.start, change.old_end, change.new_end)];
            found(old, new, &changes).pop().unwrap()
        };
        let itself = |at: &str| (at.to_owned(), Within::Itself);
        assert_eq!(last("[1,23,4]", "[1,3,4]"), itself("/1"));
        assert_eq!(last("[1,// 2,\n3]", "[ 2,\n3]"), itself("/0"));
        assert_eq!(last(r#"{ "x\"a":1}"#, r#"{"a":1}"#), itself(""));
        assert_eq!(last("[1, 2,3]", "[1,2,3]"), (String::new(), Within::Spaces));
    }

    /// Whatever the edits, a value called unchanged is the same text and the
    /// same subtree in both versions, and one that changed is never left out.
    #[test]
    fn unchanged_values_are_the_same_in_both_versions() {
        let mut seed = 3usize;
        let mut next = |bound: usize| {
            seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
            (seed >> 33) % bound
        };
        let item = r#"{"name":"a\"b","list":[1,22,{"x":null},[]],"é":{"on":true, "text":"雪"}}"#;
        let source = format!("[{}]", vec![item; 80].join(",\n"));
        let mut old = JsonDocument::parse(salp_revision::Revision::editable(source));
        let (mut kept, mut apart) = (0, 0);
        for _ in 0..1500 {
            let mut text = old.revision().clone();
            let mut changes = TextChanges::default();
            for _ in 0..=next(3) {
                let mut start = next(text.len());
                let mut end = (start + [0, 0, 1, 6][next(4)]).min(text.len());
                while !text.is_char_boundary(start) {
                    start -= 1;
                }
                while !text.is_char_boundary(end) {
                    end += 1;
                }
                let typed = ["x", "1", ",", "\"", "{", "]", "\n", "", " \"k\":1,"][next(9)];
                text = text.replace(start..end, typed).unwrap();
                changes.push(salp_syntax::TextChange {
                    start: start as u32,
                    old_end: end as u32,
                    new_end: (start + typed.len()) as u32,
                });
            }
            text.set_edit(old.revision(), changes);
            let new = JsonDocument::parse(text.clone());
            let spliced = old.reparse_revision(text, None);
            if let Some((spliced, ..)) = &spliced {
                assert!(spliced.records().eq(new.records()));
                assert_eq!(spliced.issues(), new.issues());
            }
            let change = DocumentChange::between(&old, &new);
            apart += usize::from(change.changes().len() > 1 && spliced.is_some());
            for value in new.nodes() {
                let Some(before) = change.unchanged(value) else {
                    continue;
                };
                kept += 1;
                assert_eq!(before.source_text(), value.source_text());
                assert!(before.json_eq(value));
            }
            for value in change.values(usize::MAX).unwrap() {
                if value.within == Within::Spaces {
                    assert!(value.old.json_eq(value.new));
                }
            }
            // Broken text makes way for the next round now and then.
            if next(4) != 0 || new.is_strict() {
                old = spliced.map_or(new, |(document, ..)| document);
            } else {
                old = JsonDocument::parse(salp_revision::Revision::editable(format!(
                    "[{}]",
                    vec![item; 80].join(",\n")
                )));
            }
        }
        assert!(kept > 100_000 && apart > 20, "{kept} {apart}");
    }
}
