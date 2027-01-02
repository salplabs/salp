//! Translation lookup, references, and hover.

use crate::analysis::Analysis;
use crate::documents::byte_range_with_index;
use crate::lang;

use lsp_types::{MarkupContent, MarkupKind, Range};

use crate::LineIndex;

impl Analysis {
    /// Translation values for `key` when `scope_uri` belongs to the project.
    pub(crate) fn translation_matches(
        &self,
        scope_uri: &str,
        key: &str,
    ) -> Vec<(String, String, String, Range)> {
        let Some(index) = self.project_index_handle(scope_uri) else {
            return Vec::new();
        };
        let Some(scope) = self
            .relative_path(scope_uri)
            .and_then(|path| lang::translation_scope(&index, &path))
        else {
            return Vec::new();
        };
        self.translation_matches_in(&index, key)
            .into_iter()
            .filter(|(uri, _, _, _)| {
                self.relative_path(uri)
                    .is_some_and(|path| lang::locale_directory(&path) == scope)
            })
            .collect()
    }

    /// `(uri, locale, value, key range)` for every locale defining `key`.
    pub(crate) fn translation_matches_in(
        &self,
        index: &salp_bedrock::BedrockProjectIndex,
        key: &str,
    ) -> Vec<(String, String, String, Range)> {
        let mut matches = index
            .translation_matches(key)
            .iter()
            .filter_map(|entry| {
                let source = self.project_source(entry.path)?;
                let uri = self.project_file_uri(entry.path)?;
                Some((
                    uri,
                    entry.locale.to_owned(),
                    entry.value.to_owned(),
                    lang::lsp_range(&source, entry.key_range.clone()),
                ))
            })
            .collect::<Vec<_>>();
        matches.sort_by(|left, right| left.1.cmp(&right.1).then_with(|| left.0.cmp(&right.0)));
        matches
    }

    pub(crate) fn translation_reference_locations(
        &self,
        scope_uri: &str,
        key: &str,
    ) -> Vec<lsp_types::Location> {
        let project_index = self.project_index_handle(scope_uri);
        let Some(scope) = project_index.as_ref().and_then(|index| {
            self.relative_path(scope_uri)
                .and_then(|path| lang::translation_scope(index, &path))
        }) else {
            return Vec::new();
        };
        self.project_translation_locations(scope_uri, key)
            .into_iter()
            .filter(|location| {
                project_index.as_ref().is_some_and(|index| {
                    self.relative_path(location.uri.as_str())
                        .and_then(|path| lang::translation_scope(index, &path))
                        .as_ref()
                        == Some(&scope)
                })
            })
            .collect()
    }

    /// Rename each matching resource-pack key and its explicit JSON uses.
    pub(super) fn rename_identifier_keys(
        &self,
        uri: &str,
        symbol: &salp_bedrock::TypedSymbol,
        new_name: &str,
        edit: &mut lsp_types::WorkspaceEdit,
    ) -> Option<()> {
        let (Some(catalog), Some(index)) = (&self.bedrock, self.project_index_handle(uri)) else {
            return Some(());
        };
        let templates = symbol.translation_key_templates(catalog);
        if templates.is_empty() || symbol.value == new_name {
            return Some(());
        }
        let Some(scope) = self
            .relative_path(uri)
            .and_then(|path| lang::translation_scope(&index, &path))
        else {
            return Some(());
        };
        let new_id = new_name.strip_prefix("minecraft:").unwrap_or(new_name);
        let old = symbol.value.as_str();
        for template in templates {
            let Some((prefix, suffix)) = template.split_once("{identifier}") else {
                continue;
            };
            let mut matched = false;
            for id in std::iter::once(old).chain(old.strip_prefix("minecraft:")) {
                let key = format!("{prefix}{id}{suffix}");
                let mut matches = index
                    .translation_matches(&key)
                    .into_iter()
                    .filter(|entry| lang::locale_directory(entry.path) == scope)
                    .peekable();
                if matches.peek().is_none() || id == new_id {
                    continue;
                }
                let target = format!("{prefix}{new_id}{suffix}");
                // Both vanilla spellings would collapse into the same key.
                if matched
                    || new_id.is_empty()
                    || !lang::writable_key(&target)
                    || index
                        .translation_matches(&target)
                        .iter()
                        .any(|entry| lang::locale_directory(entry.path) == scope)
                {
                    return None;
                }
                matched = true;
                for location in self.translation_reference_locations(uri, &key) {
                    // Locale definitions get narrower edits below, including duplicates.
                    if crate::Language::detect(location.uri.as_str(), "") == crate::Language::Json {
                        edit.changes
                            .as_mut()?
                            .entry(location.uri)
                            .or_default()
                            .push(lsp_types::TextEdit::new(location.range, target.clone()));
                    }
                }
                for entry in matches {
                    let document = index.language_document(entry.path)?;
                    let file = self.project_file_uri(entry.path)?.parse().ok()?;
                    edit.changes
                        .as_mut()?
                        .entry(file)
                        .or_default()
                        .extend(identifier_edits(
                            document,
                            &key,
                            prefix.len(),
                            id.len(),
                            new_id,
                        ));
                }
            }
        }
        Some(())
    }

    pub(crate) fn translation_hover(
        &self,
        scope_uri: &str,
        key: &str,
        source_range: std::ops::Range<usize>,
    ) -> Option<lsp_types::Hover> {
        let matches = self.translation_matches(scope_uri, key);
        if matches.is_empty() {
            return None;
        }
        let values = matches
            .iter()
            .take(12)
            .map(|(_, locale, value, _)| format!("- **{locale}:** {value}"))
            .collect::<Vec<_>>()
            .join("\n");
        let more = if matches.len() > 12 {
            format!("\n\n…and {} more locale entries.", matches.len() - 12)
        } else {
            String::new()
        };
        let source = self.document(scope_uri)?.text.as_ref();
        Some(lsp_types::Hover {
            contents: lsp_types::HoverContents::Markup(MarkupContent {
                kind: MarkupKind::Markdown,
                value: salp_bedrock_catalog::format_text_card(
                    "Translation",
                    key,
                    &format!("{values}{more}"),
                ),
            }),
            range: Some(byte_range_with_index(
                source,
                source_range,
                &LineIndex::new(source),
            )),
        })
    }
}

/// Include shadowed entries too so the old key cannot reappear.
fn identifier_edits<'a>(
    document: &'a salp_bedrock::LangDocument,
    key: &'a str,
    prefix: usize,
    len: usize,
    replacement: &'a str,
) -> impl Iterator<Item = lsp_types::TextEdit> + 'a {
    let order = document.key_order();
    let first = order.partition_point(|&row| document.entry(row as usize).key() < key);
    let mut positions = salp_text::LinePositions::new(document.source());
    order[first..]
        .iter()
        .map(|&row| document.entry(row as usize))
        .take_while(move |entry| entry.key() == key)
        .map(move |entry| {
            let start = entry.key_range().start + prefix;
            lsp_types::TextEdit::new(
                positions.byte_range_to_lsp(start..start + len),
                replacement.to_owned(),
            )
        })
}
