//! Import argument completion is scoped to the executable header and uses the
//! same paths as the project index; no filesystem reads are needed in WASM.
use lsp_types::{CompletionItem, CompletionItemKind, CompletionTextEdit, TextEdit};
use salp_json::{transformer::TransformerTokenKind, FuzzyQuery};

use crate::{analysis::Analysis, features::CompletionRequest};

pub(crate) fn completions(
    analysis: &Analysis,
    request: &CompletionRequest<'_>,
    header: &str,
    offset: usize,
) -> Option<Vec<CompletionItem>> {
    let comment = super::transformer_region(header);
    if offset < comment.body.start || offset > comment.body.end {
        return None;
    }
    let tokens = comment.tokens(header);
    let name_index = tokens
        .iter()
        .rposition(|token| token.kind == TransformerTokenKind::Name && token.range.end <= offset)?;
    let name = &tokens[name_index];
    if header.get(name.range.clone())? != "@import" {
        return None;
    }
    // Use lexical delimiters, so punctuation inside quoted paths is data.
    let arguments = &tokens[name_index + 1..];
    let open_index = arguments.iter().position(|token| {
        token.kind == TransformerTokenKind::Operator && &header[token.range.clone()] == "("
    })?;
    let open = &arguments[open_index];
    if offset < open.range.end {
        return None;
    }
    let arguments = &arguments[open_index + 1..];
    if arguments.iter().any(|token| {
        token.kind == TransformerTokenKind::Operator
            && &header[token.range.clone()] == ")"
            && token.range.start < offset
    }) {
        return None;
    }
    let separator = arguments
        .iter()
        .rev()
        .find(|token| {
            token.kind == TransformerTokenKind::Operator
                && &header[token.range.clone()] == ","
                && token.range.end <= offset
        })
        .unwrap_or(open);
    let argument = arguments.iter().find(|token| {
        token.range.start >= separator.range.end
            && token.range.start <= offset
            && offset <= token.range.end
            && token.kind == TransformerTokenKind::String
    });
    let (start, end, quote) = if let Some(argument) = argument {
        let raw = &header[argument.range.clone()];
        let quote = raw
            .as_bytes()
            .first()
            .copied()
            .filter(|byte| matches!(byte, b'\'' | b'"'));
        let start = argument.range.start + usize::from(quote.is_some());
        let closed =
            quote.is_some_and(|quote| raw.len() > 1 && raw.as_bytes().last() == Some(&quote));
        let end = argument.range.end - usize::from(closed);
        if offset < start || offset > end {
            return None;
        }
        (start, end, quote)
    } else {
        // Do not insert another value into whitespace before an existing
        // argument. A completion edit must replace the argument being edited.
        if arguments.iter().any(|token| {
            token.kind == TransformerTokenKind::String
                && token.range.start > offset
                && header[offset..token.range.start].trim().is_empty()
        }) {
            return None;
        }
        // Only whitespace may separate the argument boundary and the cursor.
        if !header.get(separator.range.end..offset)?.trim().is_empty() {
            return None;
        }
        (offset, offset, None)
    };
    let raw_prefix = header.get(start..offset)?;
    let prefix = match quote {
        // Double-quoted paths follow the strict parser's JSON escaping rules.
        Some(b'"') => salp_json::decode_string_literal(&format!("\"{raw_prefix}\""))
            .map(std::borrow::Cow::into_owned)?,
        // Single-quoted values are literal in the executable grammar.
        _ => raw_prefix.to_owned(),
    };
    let current = analysis.relative_path(request.uri)?;
    let directory = super::locale_directory(&current);
    let index = analysis.project_index_handle(request.uri)?;
    let query = FuzzyQuery::new(&prefix);
    let mut items = Vec::new();
    for path in index
        .paths()
        .filter(|path| path.ends_with(".lang") && *path != current)
    {
        let relative = relative_import(directory, path);
        let Some(score) = query.score(&relative) else {
            continue;
        };
        let insert = match quote {
            Some(b'"') => {
                let quoted = serde_json::to_string(&relative).ok()?;
                quoted[1..quoted.len() - 1].to_owned()
            }
            // The strict parser preserves single-quoted contents literally.
            // Do not offer an insertion that would close the quoted value.
            Some(b'\'') if relative.contains('\'') => continue,
            Some(_) => relative.clone(),
            None if relative
                .chars()
                .any(|c| c.is_whitespace() || matches!(c, ',' | ')' | '\'' | '"')) =>
            {
                serde_json::to_string(&relative).ok()?
            }
            None => relative.clone(),
        };
        let item = CompletionItem {
            label: relative,
            kind: Some(CompletionItemKind::FILE),
            text_edit: Some(CompletionTextEdit::Edit(TextEdit::new(
                super::lsp_range_with_index(
                    &request.document.text,
                    start..end,
                    &request.document.effective_snapshot().line_index,
                ),
                insert,
            ))),
            ..Default::default()
        };
        items.push((score, item));
    }
    items.sort_by(|(a, x), (b, y)| b.cmp(a).then_with(|| x.label.cmp(&y.label)));
    Some(items.into_iter().map(|(_, item)| item).collect())
}

fn relative_import(directory: &str, path: &str) -> String {
    let from = directory
        .split('/')
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>();
    let to = path.split('/').collect::<Vec<_>>();
    let shared = from.iter().zip(&to).take_while(|(a, b)| a == b).count();
    let up = "../".repeat(from.len() - shared);
    format!(
        "{}{}",
        if up.is_empty() { "./" } else { &up },
        to[shared..].join("/")
    )
}
