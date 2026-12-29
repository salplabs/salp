//! Queries that never follow a symbol into another document.
use crate::analysis::Analysis;
use crate::documents::{byte_range_with_index, is_word_byte, word_starts_at, Document};
use lsp_types::{
    DocumentHighlight, LinkedEditingRanges, Range, SelectionRange, SelectionRangeParams,
    TextDocumentPositionParams,
};

const MOST: usize = 256;
const WINDOW: usize = 65536;

// Bound work before extracting a potentially enormous identifier.
fn word_at(text: &str, at: usize) -> Option<(&str, std::ops::Range<usize>)> {
    let bytes = text.as_bytes();
    let mut start = at;
    let mut end = at;
    while start > 0 && is_word_byte(bytes[start - 1]) {
        start -= 1;
        if end - start > 256 {
            return None;
        }
    }
    while end < bytes.len() && is_word_byte(bytes[end]) {
        end += 1;
        if end - start > 256 {
            return None;
        }
    }
    (start < end).then(|| (&text[start..end], start..end))
}
fn local_names(doc: &Document, offset: usize) -> Option<Vec<Range>> {
    let snap = doc.effective_snapshot();
    let (parsed, host) = if let Some(parsed) = snap.molang() {
        (parsed.as_ref(), None)
    } else {
        // A large document must never start a full scan for a caret request.
        let entries = if doc.text.len() <= WINDOW {
            snap.embedded_molang()
        } else {
            snap.scanned_embedded_molang()?
        };
        let entry = entries
            .iter()
            .find(|e| e.embedded.contains_host_offset(offset))?;
        (entry.parsed.as_ref(), Some(&entry.embedded))
    };
    let expr = &parsed.expression;
    if expr.source().len() > WINDOW {
        return None;
    }
    let map = |span: std::ops::Range<usize>| match host {
        Some(h) => h.edit_span_for(span),
        None => Some(span),
    };
    let mut spans = expr.temporary_names();
    let span = spans.find_map(|s| map(s).filter(|r| r.start <= offset && offset <= r.end))?;
    let name = doc.text.get(span)?;
    if !crate::molang_variables::is_variable_name(name) {
        return None;
    }
    let mut ranges = Vec::new();
    for s in expr.temporary_names() {
        if !expr.source().get(s.clone())?.eq_ignore_ascii_case(name) {
            continue;
        }
        let r = map(s)?;
        // Different spelling or a JSON escape cannot be mirrored byte-for-byte.
        if ranges.len() >= MOST || doc.text.get(r.clone())? != name {
            return None;
        }
        ranges.push(byte_range_with_index(&doc.text, r, &snap.line_index))
    }
    ranges.sort_unstable_by_key(|r| r.start);
    ranges.dedup();
    (ranges.len() > 1).then_some(ranges)
}

impl Analysis {
    pub fn linked_ranges(&self, p: TextDocumentPositionParams) -> Option<LinkedEditingRanges> {
        let (doc, at) = self.document_and_offset(p.text_document.uri.as_str(), p.position)?;
        Some(LinkedEditingRanges {
            ranges: local_names(doc, at)?,
            word_pattern: Some("[A-Za-z_][A-Za-z0-9_]*".into()),
        })
    }
    pub fn document_highlights(&self, p: TextDocumentPositionParams) -> Vec<DocumentHighlight> {
        let Some((doc, at)) = self.document_and_offset(p.text_document.uri.as_str(), p.position)
        else {
            return vec![];
        };
        let highlight = |range| DocumentHighlight {
            range,
            kind: Some(lsp_types::DocumentHighlightKind::TEXT),
        };
        if let Some(names) = local_names(doc, at) {
            return names.into_iter().map(highlight).collect();
        }
        let text = &doc.text;
        let Some((word, _)) = word_at(text, at) else {
            return vec![];
        };
        if word.len() > 256 || !word.bytes().any(|b| b.is_ascii_alphabetic()) {
            return vec![];
        }
        let snap = doc.effective_snapshot();
        let lo = text.floor_char_boundary(at.saturating_sub(WINDOW));
        let hi = text.ceil_char_boundary((at + WINDOW).min(text.len()));
        text[lo..hi]
            .match_indices(word)
            .filter_map(|(i, _)| {
                let start = lo + i;
                let end = start + word.len();
                (word_starts_at(doc.language, text.as_bytes(), start)
                    && !text.as_bytes().get(end).is_some_and(|&c| is_word_byte(c)))
                .then(|| highlight(byte_range_with_index(text, start..end, &snap.line_index)))
            })
            .take(MOST)
            .collect()
    }

    pub fn selection_ranges(&self, p: SelectionRangeParams) -> Vec<SelectionRange> {
        let Some(doc) = self.document(p.text_document.uri.as_str()) else {
            return vec![];
        };
        let snap = doc.effective_snapshot();
        let text = &doc.text;
        p.positions
            .into_iter()
            .map(|pos| {
                let offset = snap.position_to_offset(text, pos);
                let mut result = SelectionRange {
                    range: byte_range_with_index(text, 0..text.len(), &snap.line_index),
                    parent: None,
                };
                let mut add = |range: std::ops::Range<usize>| {
                    if range.start <= offset && offset <= range.end && range.end <= text.len() {
                        let range = byte_range_with_index(text, range, &snap.line_index);
                        if range != result.range
                            && result.range.start <= range.start
                            && result.range.end >= range.end
                        {
                            let parent = std::mem::replace(
                                &mut result,
                                SelectionRange {
                                    range,
                                    parent: None,
                                },
                            );
                            result.parent = Some(Box::new(parent))
                        }
                    }
                };
                let mut node = snap.json_root();
                for _ in 0..64 {
                    let Some(n) = node else { break };
                    add(n.span().range());
                    node = if let Some(obj) = n.as_object() {
                        obj.written_members().find_map(|m| {
                            let span = m.span().range();
                            if !span.contains(&offset) {
                                return None;
                            }
                            add(span);
                            Some(if offset < m.value.span().start as usize {
                                m.key.node()
                            } else {
                                m.value
                            })
                        })
                    } else if let Some(array) = n.as_array() {
                        array.iter().find(|v| v.span().range().contains(&offset))
                    } else {
                        None
                    };
                }
                let start = text[..offset].rfind('\n').map_or(0, |i| i + 1);
                let end = text[offset..].find('\n').map_or(text.len(), |i| offset + i);
                add(start..end);
                if let Some((_, span)) = word_at(text, offset) {
                    add(span)
                }
                result
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lsp_types::{Position, TextDocumentIdentifier};
    #[test]
    fn temporary_scope() {
        let mut a = Analysis::try_new().unwrap();
        let uri = "file:///test.molang";
        for (i, (src, count)) in [
            ("t.foo=1;return temp.foo;", 2),
            ("v.foo=1;return variable.foo;", 0),
            ("t.foo=1;return 't.foo';", 0),
            ("t.foo=1;return t.Foo;", 0),
            ("t.foo=1;return q.owner->t.foo;", 0),
        ]
        .into_iter()
        .enumerate()
        {
            a.open_document(uri.into(), "molang".into(), i as i32 + 1, src.into(), false);
            let p = TextDocumentPositionParams::new(
                TextDocumentIdentifier::new(uri.parse().unwrap()),
                Position::new(0, 3),
            );
            assert_eq!(
                a.linked_ranges(p.clone()).map_or(0, |x| x.ranges.len()),
                count,
                "{src}"
            );
            if count > 0 {
                assert_eq!(a.document_highlights(p).len(), count)
            }
        }
    }
    #[test]
    fn selection_uses_utf16_and_contains_each_child() {
        let mut a = Analysis::try_new().unwrap();
        let uri = "file:///a.json";
        a.open_document(
            uri.into(),
            "json".into(),
            1,
            r#"["😀",{"k":"word"}]"#.into(),
            false,
        );
        let mut selected=a.selection_ranges(serde_json::from_value(serde_json::json!({"textDocument":{"uri":uri},"positions":[{"line":0,"character":13}]})).unwrap()).pop().unwrap();
        assert_eq!(selected.range.start.character, 12);
        let mut levels = 1;
        while let Some(parent) = selected.parent {
            assert!(
                parent.range.start <= selected.range.start
                    && selected.range.end <= parent.range.end
            );
            selected = *parent;
            levels += 1;
        }
        assert!(levels >= 4);
    }
}
