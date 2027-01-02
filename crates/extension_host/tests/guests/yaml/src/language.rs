//! The YAML language: Bedrock schema diagnostics, hover and completion in
//! the editor, and JSON output in builds.

use salp_extension::{
    Candidate, Completion, CompletionEdit, Document, Language, QuickFix, QuickFixRequest, Scalar,
};

use crate::{complete, parse, parse::Node};

pub struct Yaml;

impl Language for Yaml {
    fn project(&self, source: &str, document: &mut Document) {
        transformer_statements(source, document);
        let parsed = parse::parse(source);
        write(&parsed.root, document);
        for issue in parsed.issues {
            document.error(&issue.message, issue.range);
        }
        for range in parsed.repeated {
            document.repeated(range);
        }
    }

    fn scalar(&self, text: &str) -> Option<Scalar> {
        // Characters that could start or end a structure send the edit
        // through a full read.
        let quoted = text.starts_with(['"', '\'']);
        let plain = !text.is_empty()
            && text.trim() == text
            && !text.contains(['[', ']', '{', '}', ',', '#', '"', '\'', '\n', '\r', '\t'])
            && !text.starts_with(['&', '*', '!', '|', '>', '?', '%', '@', '`', ':'])
            && !text.starts_with("- ")
            && !matches!(text, "-" | "---" | "...")
            && !text.ends_with(':')
            && !text.contains(": ");
        if !(plain || quoted && !text.contains(['\n', '\r'])) {
            return None;
        }
        parse::scalar(text).ok()
    }

    fn complete(&self, source: &str, offset: usize) -> Option<Completion> {
        complete::complete(source, offset)
    }

    fn format(&self, completion: &Completion, candidate: Candidate<'_>) -> String {
        self.completion_edit(completion, candidate)
            .map_or_else(String::new, |edit| edit.text)
    }

    fn completion_edit(
        &self,
        completion: &Completion,
        candidate: Candidate<'_>,
    ) -> Option<CompletionEdit> {
        complete::edit(completion, candidate)
    }

    fn quick_fix(&self, source: &str, request: QuickFixRequest<'_>) -> Option<QuickFix> {
        crate::quick_fix::fix(source, request)
    }
}

/// Leading `# @transformer(...)` comment lines, like a JSON file's leading
/// transformer comment.
fn transformer_statements(source: &str, document: &mut Document) {
    let mut start = 0;
    for line in source.split_inclusive('\n') {
        let text = line.trim_start().trim_end_matches(['\r', '\n']);
        let offset = start + (line.len() - line.trim_start().len());
        start += line.len();
        if parse::strip_comment(text).trim_end() == "---" || text.is_empty() {
            continue;
        }
        let Some(comment) = text.strip_prefix('#') else {
            break;
        };
        let body = comment.trim_start_matches('#');
        let at = offset + text.len() - body.len();
        document.transformer_header_line(at..at + body.len());
    }
}

fn write(node: &Node, document: &mut Document) {
    match node {
        Node::Object(members, range) => document.object(range.clone(), |document| {
            for (key, value) in members {
                document.key(&key.name, key.range.clone());
                write(value, document);
            }
        }),
        Node::Array(items, range) => document.array(range.clone(), |document| {
            for item in items {
                write(item, document);
            }
        }),
        Node::Scalar(value, range) => document.value(value.clone(), range.clone()),
        Node::Missing(range) => document.missing(range.clone()),
    }
}
