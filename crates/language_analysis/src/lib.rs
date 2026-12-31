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
