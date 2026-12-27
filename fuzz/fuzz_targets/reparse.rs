#![no_main]
//! Spliced reparses equal full
//! parses. The input is a document, a NUL byte, then edits of three bytes
//! each: a position, a deletion length and an inserted fragment, applied in
//! sequence so each splice starts from the previous one.

use std::sync::Arc;

use libfuzzer_sys::fuzz_target;
use salp_language_analysis::{CommandAst, LangDocument};
use salp_syntax::TextChange;

const INSERTS: &[&str] = &[
    "", "x", "1", "\"", "{", "}", "[", "]", ",", ":", " ", "\n", "\\", "//", "/*", "*/", "=",
    "\t#", "#", "@", "~", "é", "\r\n", "\"k\": 1,",
];

/// The next text, or `None` once the edits are used up.
fn next_text(text: &str, edit: &[u8]) -> String {
    let mut at = edit[0] as usize * text.len() / 255;
    while !text.is_char_boundary(at) {
        at -= 1;
    }
    let mut end = (at + edit[1] as usize % 4).min(text.len());
    while !text.is_char_boundary(end) {
        end += 1;
    }
    let mut next = text.to_owned();
    next.replace_range(at..end, INSERTS[edit[2] as usize % INSERTS.len()]);
    next
}

fuzz_target!(|data: &[u8]| {
    let Some(split) = data.iter().position(|byte| *byte == 0) else {
        return;
    };
    let Ok(seed) = std::str::from_utf8(&data[..split]) else {
        return;
    };
    let edits = &data[split + 1..];

    let (mut json, mut tokens) = salp_json::JsonDocument::parse_with_tokens(seed);
    let mut lang = LangDocument::parse(seed);
    let mut commands = CommandAst::parse(seed);
    let mut text = seed.to_owned();
    for edit in edits.chunks_exact(3) {
        let next = next_text(&text, edit);
        let Some(change) = TextChange::between(&text, &next) else {
            continue;
        };
        let source: Arc<str> = Arc::from(next.as_str());

        let (full, full_tokens) = salp_json::JsonDocument::parse_with_tokens(Arc::clone(&source));
        if let Some(spliced) = json.reparse(Some(&tokens), Arc::clone(&source), change) {
            assert_eq!(spliced.document.to_buffer(true), full.to_buffer(true));
            assert_eq!(spliced.document.issues(), full.issues());
            assert_eq!(spliced.document.trivia(), full.trivia());
            assert_eq!(spliced.tokens.as_deref(), Some(full_tokens.as_slice()));
        }
        (json, tokens) = (full, full_tokens);

        let full = LangDocument::parse(Arc::clone(&source));
        if let Some(spliced) = lang.reparse(Arc::clone(&source), change) {
            assert_eq!(spliced.records(), full.records());
            assert_eq!(spliced.issues(), full.issues());
            assert_eq!(spliced.trivia(), full.trivia());
        }
        lang = full;

        let full = CommandAst::parse(Arc::clone(&source));
        if let Some(spliced) = commands.reparse(Arc::clone(&source), change) {
            assert!(
                spliced.nodes().eq(full.nodes()),
                "command syntax differs after {change:?}"
            );
            assert_eq!(spliced.issues(), full.issues());
        }
        commands = full;
        text = next;
    }
});
