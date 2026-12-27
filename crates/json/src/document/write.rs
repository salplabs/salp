//! Writing JSON straight from the arena.
//!
//! Scalars are copied verbatim from the source: strings keep their escapes
//! and numbers their literal text, so writing never re-escapes or
//! re-formats a value. Only structure (whitespace, comments, trailing commas,
//! duplicate keys) changes. Values equal those of the source; bytes differ
//! from a `serde_json` round trip only where that would rewrite a literal
//! (`1.50` → `1.5`, `"é"` → `"é"`).

use super::{JsonKind, JsonNode, Node};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct JsonWriteOptions {
    /// One tab per level, `"key": value`, as the development emitter writes.
    /// Compact otherwise.
    pub pretty: bool,
    /// Drop a top-level `$schema` member, as release pack output does.
    pub omit_root_schema: bool,
}

/// A path cursor carried through the existing writer. Copies descend
/// independently, so siblings need no path restoration or allocation.
pub trait StringWriter: Copy {
    fn key(self, key: &str) -> Self;
    fn index(self, index: usize) -> Self;
    fn active(self) -> bool;
    /// Append a quoted replacement, or return false to keep the literal.
    fn replace(self, value: &str, out: &mut String) -> bool;
}

impl StringWriter for () {
    fn key(self, _: &str) -> Self {}
    fn index(self, _: usize) -> Self {}
    fn active(self) -> bool {
        false
    }
    fn replace(self, _: &str, _: &mut String) -> bool {
        false
    }
}

impl JsonNode<'_> {
    /// Append this value as JSON text.
    pub fn write_json(self, out: &mut String, options: JsonWriteOptions) {
        self.write_with_strings(out, options, ());
    }

    pub fn write_with_strings(
        self,
        out: &mut String,
        options: JsonWriteOptions,
        strings: impl StringWriter,
    ) {
        out.reserve(self.span().len() as usize + BLOCK);
        write_node(self, out, options, 0, options.omit_root_schema, strings);
    }

    /// This value as JSON text.
    pub fn to_json_string(self, options: JsonWriteOptions) -> String {
        let mut out = String::new();
        self.write_json(&mut out, options);
        out
    }
}

/// Short text is copied as a block of this size whatever its length, which
/// takes no call and no branch on the length.
const BLOCK: usize = 32;

/// Append `node` as written in `source`.
#[inline(always)]
fn push_source(out: &mut String, source: &str, node: Node) {
    let (start, end) = (node.start as usize, node.end as usize);
    let len = end - start;
    if len <= BLOCK {
        if let Some(block) = source.as_bytes().get(start..start + BLOCK) {
            debug_assert!(source.is_char_boundary(start) && source.is_char_boundary(end));
            // SAFETY: nodes start and end on character boundaries of the
            // source, so what is left after truncating is valid UTF-8.
            let bytes = unsafe { out.as_mut_vec() };
            let written = bytes.len() + len;
            bytes.extend_from_slice(block);
            bytes.truncate(written);
            return;
        }
    }
    out.push_str(&source[start..end]);
}

fn newline(out: &mut String, depth: usize) {
    out.push('\n');
    for _ in 0..depth {
        out.push('\t');
    }
}

/// Leaves are written in place; only containers recurse.
#[inline(always)]
pub(super) fn write_node(
    node: JsonNode<'_>,
    out: &mut String,
    options: JsonWriteOptions,
    depth: usize,
    omit_schema: bool,
    strings: impl StringWriter,
) {
    let document = node.document();
    let raw = document.raw(node.id());
    match raw.kind() {
        JsonKind::Object | JsonKind::Array => {
            write_container(node, out, options, depth, omit_schema, strings);
        }
        JsonKind::String if strings.active() && strings.replace(node.decoded_text(), out) => {}
        JsonKind::Missing => out.push_str("null"),
        _ if document.is_projected() => write_projected(node, out),
        // Strict documents hold only valid literals; copy them as written.
        _ => push_source(out, document.source(), raw),
    }
}

/// A projected document's spans address the authored source, not JSON text.
fn write_projected(node: JsonNode<'_>, out: &mut String) {
    match node.kind() {
        JsonKind::True => out.push_str("true"),
        JsonKind::False => out.push_str("false"),
        JsonKind::Number => out.push_str(node.number_text().expect("number node")),
        JsonKind::String | JsonKind::Key => {
            out.push_str(&serde_json::to_string(node.text().expect("text node")).expect("string"));
        }
        _ => out.push_str("null"),
    }
}

fn write_container(
    node: JsonNode<'_>,
    out: &mut String,
    options: JsonWriteOptions,
    depth: usize,
    omit_schema: bool,
    strings: impl StringWriter,
) {
    let mut first = true;
    if let Some(array) = node.as_array() {
        out.push('[');
        for (index, item) in array.iter().enumerate() {
            if !first {
                out.push(',');
            }
            if options.pretty {
                newline(out, depth + 1);
            }
            write_node(item, out, options, depth + 1, false, strings.index(index));
            first = false;
        }
        if options.pretty && !first {
            newline(out, depth);
        }
        out.push(']');
        return;
    }
    out.push('{');
    for member in node.as_object().expect("a container").entries() {
        if omit_schema && member.key.as_str() == "$schema" {
            continue;
        }
        if !first {
            out.push(',');
        }
        if options.pretty {
            newline(out, depth + 1);
        }
        write_node(member.key.node(), out, options, depth + 1, false, ());
        out.push_str(if options.pretty { ": " } else { ":" });
        write_node(
            member.value,
            out,
            options,
            depth + 1,
            false,
            strings.key(member.key.as_str()),
        );
        first = false;
    }
    if options.pretty && !first {
        newline(out, depth);
    }
    out.push('}');
}
