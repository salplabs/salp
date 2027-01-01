//! Syntax analysis shared by Bedrock indexing and language services.
pub mod command;
pub use command::{
    CommandAst, CommandSyntax, NodeId, SyntaxField, SyntaxIssue, SyntaxKind, SyntaxNode,
    SyntaxNodeRef, SyntaxView,
};
mod comments;
pub mod features;
pub mod lang;
mod receivers;
mod script_select;
pub use receivers::LocalObjects;
pub mod tokenize;
pub use comments::{ignore_keyword_at, ignores, insert_ignore};
pub use features::*;
pub use lang::{
    parse as parse_lang, LangDocument, LangEntry, LangIssue, LangIssueKind, LangIssueSeverity,
};
pub use script_select::ScriptSelect;

/// The command `word` names: one slash may come before it. With another one it
/// names no command, as in the game.
pub fn command_name(word: &str) -> &str {
    word.strip_prefix('/').unwrap_or(word)
}

/// Normalize a JSON-hosted command while preserving the decoded source offset.
/// A slash before another one stays, as the rest alone would be a command.
pub fn embedded_command_source(source: &str) -> (&str, usize, bool) {
    let whitespace = source.len() - source.trim_start().len();
    let command = &source[whitespace..];
    let had_slash = command.starts_with('/');
    let offset = whitespace + usize::from(had_slash && !command.starts_with("//"));
    (&source[offset..], offset, had_slash)
}

/// Read one changed line. No break may be inserted or deleted. Include
/// the first byte of the old line ending so deleting the last character
/// after a carriage return handles both CRLF and bare LF correctly.
fn edited_line<T>(
    previous: &salp_revision::Revision,
    source: &salp_revision::Revision,
    line: salp_syntax::Span,
    change: salp_syntax::TextChange,
    parse: impl FnOnce(&str, salp_syntax::SuffixShift) -> T,
) -> Option<T> {
    let shift = change.suffix_shift(previous.len(), source.len())?;
    if change.start < line.start || change.old_end > line.end {
        return None;
    }
    let breaks = |s: &str| memchr::memchr2(b'\n', b'\r', s.as_bytes()).is_some();
    let at = change.start as usize;
    if previous.read(at..change.old_end as usize, breaks)?
        || source.read(at..change.new_end as usize, breaks)?
    {
        return None;
    }
    let start = line.start as usize;
    let end = shift.offset(line.end) as usize;
    source.read(start..end.saturating_add(1).min(source.len()), |raw| {
        let raw = raw.strip_suffix('\n').unwrap_or(raw);
        parse(raw.strip_suffix('\r').unwrap_or(raw), shift)
    })
}

#[test]
fn command_and_translation_edits_only_read_the_changed_line() {
    for command in [false, true] {
        let row = if command {
            "say hello"
        } else {
            "greeting=hello"
        };
        let old = format!(
            "{}\r\n{row}\r\n{}",
            "## padding\n".repeat(512),
            "## suffix\n".repeat(512)
        );
        let at = old.find("hello").unwrap() + 1;
        let mut text = old.clone();
        text.insert(at, '雪');
        let change = salp_syntax::TextChange::between(&old, &text).unwrap();
        let base = salp_revision::Revision::from(old);
        let next = base.replace(at..at, "雪").unwrap();
        if command {
            let doc = CommandDocument::parse(base)
                .reparse(next.clone(), change)
                .unwrap();
            assert!(next.contiguous().is_none());
            assert_eq!(doc.ast(), CommandDocument::parse(text).ast());
        } else {
            let doc = LangDocument::parse(base)
                .reparse(next.clone(), change)
                .unwrap();
            assert!(next.contiguous().is_none());
            assert_eq!(doc, LangDocument::parse(text));
        }
    }
}
