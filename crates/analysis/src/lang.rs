//! Minecraft Bedrock `.lang` language support.
//!
//! The format is deliberately small: each non-comment line is `key=value` and
//! the value may itself contain `=`. Keeping the parser here independent from
//! the Bedrock JSON catalog makes it usable by native, WASM, and editor hosts.

mod actions;
mod imports;
pub(crate) use actions::code_actions;
pub(crate) use imports::completions as import_completions;

use std::ops::Range as ByteRange;

use lsp_types::{
    DocumentSymbol, FoldingRange, FoldingRangeKind, Hover, HoverContents, MarkupContent,
    MarkupKind, Range, SymbolKind,
};
use salp_bedrock::{LangDocument, LangEntry as BedrockLangEntry, LangIssueSeverity};

use super::LineIndex;

pub(crate) type LangEntry<'a> = BedrockLangEntry<'a>;

pub(crate) fn lsp_range_with_index(
    source: &str,
    range: ByteRange<usize>,
    lines: &LineIndex,
) -> Range {
    Range::new(
        lines.position(source, range.start),
        lines.position(source, range.end),
    )
}

pub(crate) fn lsp_range(source: &str, range: ByteRange<usize>) -> Range {
    lsp_range_with_index(source, range, &LineIndex::new(source))
}

pub(crate) fn entry_at_parsed(document: &LangDocument, offset: usize) -> Option<LangEntry<'_>> {
    document
        .entries()
        .find(|entry| entry.key_range().contains(&offset))
}

pub(crate) fn findings_parsed(document: &LangDocument) -> Vec<crate::Finding> {
    document
        .issues()
        .iter()
        .map(|issue| crate::Finding {
            range: issue.span.range(),
            severity: match issue.severity() {
                LangIssueSeverity::Error => crate::Severity::Error,
                LangIssueSeverity::Warning => crate::Severity::Warning,
            },
            code: Some(issue.code().into()),
            source: Some("salp.lang".into()),
            message: if issue.kind == salp_bedrock::LangIssueKind::DuplicateKey {
                format!(
                    "Duplicate translation key `{}`; the last value wins.",
                    issue.span.text(document.source())
                )
            } else {
                issue.message().into()
            },
            ..Default::default()
        })
        .collect()
}
pub(crate) fn hover_parsed(
    source: &str,
    document: &LangDocument,
    offset: usize,
    lines: &LineIndex,
) -> Option<Hover> {
    let entry = entry_at_parsed(document, offset)?;
    Some(Hover {
        contents: HoverContents::Markup(MarkupContent {
            kind: MarkupKind::Markdown,
            value: salp_bedrock_catalog::format_text_card(
                "Translation",
                entry.key(),
                entry.value(),
            ),
        }),
        range: Some(lsp_range_with_index(source, entry.key_range(), lines)),
    })
}

#[cfg(test)]
pub(crate) fn hover(source: &str, offset: usize) -> Option<Hover> {
    let parsed = LangDocument::parse(source);
    hover_parsed(source, &parsed, offset, &LineIndex::new(source))
}

#[allow(deprecated)]
pub(crate) fn document_symbols_parsed(
    source: &str,
    document: &LangDocument,
    lines: &LineIndex,
) -> Vec<DocumentSymbol> {
    document
        .entries()
        .map(|entry| DocumentSymbol {
            name: entry.key().to_owned(),
            detail: Some(entry.value().to_owned()),
            kind: SymbolKind::STRING,
            tags: None,
            deprecated: None,
            range: lsp_range_with_index(source, entry.line_range(), lines),
            selection_range: lsp_range_with_index(source, entry.key_range(), lines),
            children: None,
        })
        .collect()
}

#[allow(deprecated)]
#[cfg(test)]
pub(crate) fn document_symbols(source: &str) -> Vec<DocumentSymbol> {
    let parsed = LangDocument::parse(source);
    document_symbols_parsed(source, &parsed, &LineIndex::new(source))
}

pub(crate) fn folding_ranges_parsed(
    source: &str,
    _document: &LangDocument,
    _lines: &LineIndex,
) -> Vec<FoldingRange> {
    let mut ranges = Vec::new();
    let mut comment_start = None;
    for (line, raw) in source.split_inclusive('\n').enumerate() {
        let content = raw.trim_end_matches(['\r', '\n']);
        let is_comment =
            content.trim_start().starts_with('#') || content.trim_start().starts_with("//");
        if is_comment {
            comment_start.get_or_insert(line as u32);
        } else if let Some(start) = comment_start.take() {
            if line as u32 > start + 1 {
                ranges.push(FoldingRange {
                    start_line: start,
                    start_character: None,
                    end_line: line as u32 - 1,
                    end_character: None,
                    kind: Some(FoldingRangeKind::Comment),
                    collapsed_text: None,
                });
            }
        }
    }
    if let Some(start) = comment_start {
        let end = source.lines().count().saturating_sub(1) as u32;
        if end > start {
            ranges.push(FoldingRange {
                start_line: start,
                start_character: None,
                end_line: end,
                end_character: None,
                kind: Some(FoldingRangeKind::Comment),
                collapsed_text: None,
            });
        }
    }
    ranges
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_values_with_equals_and_reports_bad_or_duplicate_lines() {
        let source = "# comment\nitem.demo.name=Demo = Item\nbad line\nitem.demo.name=Other\n";
        let parsed = LangDocument::parse(source);
        assert_eq!(parsed.entry(0).value(), "Demo = Item");
        assert_eq!(parsed.records().len(), 2);
        assert!(parsed
            .issues()
            .iter()
            .any(|issue| issue.code() == "salp.lang.missing_separator"));
        assert!(parsed
            .issues()
            .iter()
            .any(|issue| issue.code() == "salp.lang.duplicate_key"));
    }

    #[test]
    fn exposes_hover_and_symbols() {
        let source = "tile.demo.name=Demo Block\n";
        let offset = source.find("demo").unwrap();
        assert!(hover(source, offset).is_some());
        assert_eq!(document_symbols(source)[0].name, "tile.demo.name");
    }

    #[test]
    fn indexed_features_preserve_crlf_and_utf16_ranges() {
        let source = "# 😀 comment\r\ntile.😀.name=Demo = Block\r\nbad line\r\n";
        let parsed = LangDocument::parse(source);
        let lines = LineIndex::new(source);
        let findings = findings_parsed(&parsed);
        let missing = findings
            .iter()
            .find(|finding| finding.code.as_deref() == Some("salp.lang.missing_separator"))
            .unwrap();
        assert_eq!(&source[missing.range.clone()], "bad line");
        let diagnostics = crate::findings_to_lsp(source, &findings);
        assert_eq!(diagnostics[0].range.start, lsp_types::Position::new(2, 0));
        let entry = entry_at_parsed(&parsed, source.find("😀.name").unwrap()).unwrap();
        let hover = hover_parsed(source, &parsed, entry.key_range().start, &lines).unwrap();
        assert_eq!(hover.range.unwrap().start, lsp_types::Position::new(1, 0));
        assert_eq!(
            document_symbols_parsed(source, &parsed, &lines)[0].name,
            "tile.😀.name"
        );
    }
}

/// Mask only the executable consecutive `##` header, preserving byte offsets
/// and line endings so the shared transformer service can analyze it.
pub(crate) fn transformer_source(source: &str) -> Option<String> {
    if !source.starts_with("##") {
        return None;
    }
    let mut header = String::new();
    for line in source
        .split_inclusive('\n')
        .take_while(|line| line.starts_with("##"))
    {
        header.push_str("  ");
        header.push_str(&line[2..]);
    }
    Some(header)
}

pub(crate) fn locale_directory(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(parent, _)| parent)
}

/// The English file in this translation directory is the base. Other packs
/// and nested text directories cannot supply completion or validation data.
pub(crate) fn base_locale(
    index: &salp_bedrock::BedrockProjectIndex,
    path: &str,
) -> Option<std::sync::Arc<LangDocument>> {
    let directory = locale_directory(path);
    let base_path = if directory.is_empty() {
        "en_US.lang".to_owned()
    } else {
        format!("{directory}/en_US.lang")
    };
    if path == base_path {
        return None;
    }
    index.language_document(&base_path).cloned()
}

/// Project checks use the current snapshot for this file and sibling locales
/// from the shared index. Missing translations are intentionally an opt-in
/// action, since Bedrock packs often contain partially translated locales.
pub(crate) fn project_findings(
    uri_path: &str,
    source: &str,
    parsed: Option<&LangDocument>,
    index: &salp_bedrock::BedrockProjectIndex,
) -> Vec<crate::Finding> {
    if parsed.is_none() && uri_path.rsplit('/').next() != Some("languages.json") {
        return Vec::new();
    }
    let Some(path) = index
        .paths()
        .filter(|path| uri_path == *path || uri_path.ends_with(&format!("/{path}")))
        .max_by_key(|path| path.len())
    else {
        return Vec::new();
    };
    let mut diagnostics = Vec::new();
    let mut push = |range: ByteRange<usize>, code: &str, message: String| {
        diagnostics.push(crate::Finding {
            range,
            severity: crate::Severity::Warning,
            code: Some(format!("salp.lang.{code}").into()),
            source: Some("salp.lang".into()),
            message,
            ..Default::default()
        });
    };
    if let Some(parsed) = parsed {
        if let Some(base) = base_locale(index, path) {
            let base = base
                .entries()
                .map(|entry| (entry.key(), entry))
                .collect::<std::collections::BTreeMap<_, _>>();
            for entry in parsed.entries() {
                if let Some(base) = base.get(entry.key()) {
                    if placeholders(entry.value()) != placeholders(base.value()) {
                        push(
                            entry.value_range(),
                            "placeholder_mismatch",
                            format!(
                                "Placeholders for `{}` differ from en_US: expected {:?}.",
                                entry.key(),
                                placeholders(base.value())
                            ),
                        );
                    }
                }
            }
        }
        let directory = locale_directory(path);
        let catalog_path = if directory.is_empty() {
            "languages.json".to_owned()
        } else {
            format!("{directory}/languages.json")
        };
        if let Some(catalog) = index.language_catalog(&catalog_path) {
            let document = salp_json::JsonDocument::parse_strict(catalog, None).ok();
            if let Some(locales) = document
                .as_ref()
                .and_then(salp_json::JsonDocument::root)
                .and_then(salp_json::JsonNode::as_array)
            {
                let locale = path
                    .rsplit('/')
                    .next()
                    .unwrap_or(path)
                    .strip_suffix(".lang")
                    .unwrap_or_default();
                if !locales.iter().any(|value| value.as_str() == Some(locale)) {
                    push(
                        0..0,
                        "unlisted_locale",
                        format!("Locale `{locale}` is not listed in {catalog_path}."),
                    );
                }
            }
        } else if path.rsplit('/').next() == Some("en_US.lang")
            && directory.rsplit('/').next() == Some("texts")
        {
            push(
                0..0,
                "missing_catalog",
                format!("Create {catalog_path} to declare the supported locales."),
            );
        }
    } else if path.rsplit('/').next() == Some("languages.json")
        && locale_directory(path).rsplit('/').next() == Some("texts")
    {
        let document = salp_json::JsonDocument::parse_strict(source, None).ok();
        if let Some(locales) = document
            .as_ref()
            .and_then(salp_json::JsonDocument::root)
            .and_then(salp_json::JsonNode::as_array)
        {
            if !locales.iter().any(|value| value.as_str() == Some("en_US")) {
                push(
                    0..source.len(),
                    "missing_english",
                    "The language catalog should include the en_US fallback locale.".into(),
                );
            }
            let directory = locale_directory(path);
            for locale in locales.iter().filter_map(salp_json::JsonNode::as_str) {
                let language_path = if directory.is_empty() {
                    format!("{locale}.lang")
                } else {
                    format!("{directory}/{locale}.lang")
                };
                if !index.contains_file(&language_path) {
                    push(
                        0..source.len(),
                        "missing_locale_file",
                        format!("Locale `{locale}` has no corresponding {language_path}."),
                    );
                }
            }
        }
    }
    if let Some(parsed) = parsed {
        diagnostics.extend(unreferenced_keys(path, parsed, index));
    }
    diagnostics
}

/// The project's own keys nothing is known to use. Scripts can build a key
/// at runtime and other add-ons can use it, so these are hints, and
/// `salp.check.usedElsewhere` silences them.
fn unreferenced_keys<'a>(
    path: &'a str,
    parsed: &'a LangDocument,
    index: &'a salp_bedrock::BedrockProjectIndex,
) -> impl Iterator<Item = crate::Finding> + 'a {
    use salp_project_config::keep::KeepList;
    let unreferenced = index.unreferenced_translations();
    parsed
        .entries()
        .filter(|entry| {
            unreferenced.contains(entry.key()) && !index.keep().keeps_member(path, entry.key())
        })
        .map(move |entry| {
            let key = entry.key();
            let mut message = format!("No known use of translation key \"{key}\".");
            if index.has_scripts() {
                message.push_str(" Scripts in this project may still use it at runtime.");
            }
            crate::Finding {
                range: entry.key_range(),
                severity: crate::Severity::Hint,
                code: Some("salp.lang.unreferenced_key".into()),
                source: Some("salp.lang".into()),
                message,
                help: Some(format!(
                    "If scripts or another add-on use it, add `{}` to `salp.check.usedElsewhere` in config.json.",
                    serde_json::Value::from(KeepList::member_pattern(path, key))
                ).into()),
                ..Default::default()
            }
        })
}

/// Count recognized substitution tokens. Literal %% is escaped. Indexed
/// substitutions may be reordered by translators, so compare multisets.
fn placeholders(value: &str) -> std::collections::BTreeMap<String, usize> {
    let mut result = std::collections::BTreeMap::new();
    let bytes = value.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'%' {
            i += 1;
            continue;
        }
        let start = i;
        i += 1;
        if bytes.get(i) == Some(&b'%') {
            i += 1;
            continue;
        }
        while bytes.get(i).is_some_and(u8::is_ascii_digit) {
            i += 1;
        }
        let indexed = i > start + 1;
        if indexed && bytes.get(i) == Some(&b'$') {
            i += 1;
        }
        if bytes.get(i).is_some_and(|b| matches!(b, b's' | b'd')) {
            i += 1;
        } else if !indexed || bytes.get(i.saturating_sub(1)) == Some(&b'$') {
            continue;
        }
        *result.entry(value[start..i].to_owned()).or_default() += 1;
    }
    result
}

/// Header prefixes have been masked, leaving a region with original offsets.
pub(crate) fn transformer_region(header: &str) -> salp_json::TransformerComment {
    salp_json::TransformerComment::masked_header(header.len())
}

#[cfg(test)]
mod locale_tests {
    use super::*;

    #[test]
    fn placeholders_preserve_counts_indices_and_escaped_percentages() {
        assert_eq!(placeholders("%1$s has %2$d"), placeholders("%2$d für %1$s"));
        assert_eq!(
            placeholders("%s %% %d %1 %s"),
            std::collections::BTreeMap::from([
                ("%s".into(), 2),
                ("%d".into(), 1),
                ("%1".into(), 1),
            ])
        );
        assert!(placeholders("100% complete; %%s; 😀").is_empty());
        assert_ne!(placeholders("%s %s"), placeholders("%s"));
    }
}

/// Locale definitions belong to a translation directory. Pack metadata uses
/// the texts beside that pack's manifest. Gameplay references use the
/// configured resource pack only: behavior-pack `.lang` files do not localize
/// item/block/UI strings in game. This keeps common metadata keys such as
/// `pack.name` separate across packs during hover and rename.
pub(crate) fn translation_scope(
    index: &salp_bedrock::BedrockProjectIndex,
    path: &str,
) -> Option<String> {
    if path.to_ascii_lowercase().ends_with(".lang") {
        return Some(locale_directory(path).to_owned());
    }
    if path.rsplit('/').next() == Some("manifest.json") {
        let parent = locale_directory(path);
        return Some(if parent.is_empty() {
            "texts".into()
        } else {
            format!("{parent}/texts")
        });
    }
    let roots = index.pack_roots();
    if let Some(root) = roots.resource_pack.as_deref() {
        return Some(if root.is_empty() {
            "texts".into()
        } else {
            format!("{}/texts", root.trim_end_matches('/'))
        });
    }
    // A configured BP/SP/WT without an RP must not treat that pack's texts as
    // gameplay localization. Unconfigured projects still allow a single texts
    // directory when it is unambiguous.
    if roots.behavior_pack.is_some() || roots.skin_pack.is_some() || roots.world_template.is_some()
    {
        return None;
    }
    let directories = index
        .language_files()
        .iter()
        .map(|file| locale_directory(&file.path).to_owned())
        .collect::<std::collections::BTreeSet<_>>();
    (directories.len() == 1).then(|| directories.into_iter().next().unwrap())
}

/// Whether writing this key before '=' defines exactly that key in a .lang file.
pub(crate) fn writable_key(key: &str) -> bool {
    !key.is_empty()
        && !key.contains(|c: char| c.is_whitespace() || c == '=')
        && !key.starts_with(['#', '\u{feff}'])
        && !key.starts_with("//")
}
