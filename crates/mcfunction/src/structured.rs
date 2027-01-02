//! Cursor-aware completion for selector maps and block-state lists.

use crate::complete::{
    complete, completion_specs_to_items, names_of, selector_value_completions, type_completions,
    Documentation,
};
use crate::position::{byte_to_lsp_character, lsp_character_to_byte_offset};
use crate::regions::ArgumentRegions;
use crate::{ArgumentType, CommandArgument, CommandCatalog, SchemaValueProvider};
use lsp_types::{CompletionItem, CompletionItemKind, CompletionList, Position, Range};
use salp_bedrock_catalog::MENU_PAGE;
use salp_json::fuzzy_completion_score;

/// Structured arguments have a grammar inside one command token. Resolve that
/// token through the same command/subcommand catalog as ordinary completion.
#[allow(clippy::too_many_arguments)]
pub(crate) fn structured_completions(
    line: &str,
    position: Position,
    prefix: &str,
    tokens: &[crate::tokenize::Token],
    syntax: crate::SyntaxView<'_>,
    token_origin: usize,
    catalog: &CommandCatalog,
    schema: &dyn SchemaValueProvider,
    docs: Documentation<'_>,
) -> Option<CompletionList> {
    // Avoid catalog/schema resolution for ordinary command tokens.
    let raw = prefix.get(tokens.last()?.start..)?;
    if !raw.starts_with('@') && !raw.starts_with('[') {
        return None;
    }
    let cursor = lsp_character_to_byte_offset(line, position.character);
    let regions = ArgumentRegions::new(tokens, cursor - prefix.len(), catalog, schema);
    let region = regions.at_cursor(cursor)?;
    let raw = region.prefix(line, cursor)?;
    let arguments = &region.arguments;
    let value_node =
        syntax.value_at(token_origin + region.range.start - (cursor - prefix.len()))?;
    let source = syntax.source();
    let absolute_cursor = token_origin + prefix.len();
    let selector = raw.starts_with('@');
    let (mut list, fragment_start) = if selector {
        if tokens.len() > 1
            && !arguments
                .iter()
                .any(|arg| arg.argument_type() == ArgumentType::Selector)
        {
            return None;
        }
        let Some(open) = raw.find('[') else {
            return Some(complete(completion_specs_to_items(
                catalog.selector_completions(),
                Some(raw),
                None,
                docs,
            )));
        };
        let body = OpenFields::new(
            value_node.child(crate::SyntaxKind::List)?,
            source,
            absolute_cursor,
        )?;
        let (list, start) = selector_fields(
            body,
            Some(catalog.selector_arguments()),
            None,
            None,
            catalog,
            schema,
            docs,
        )?;
        (list, open + 1 + start)
    } else {
        if !arguments
            .iter()
            .any(|arg| arg.argument_type() == ArgumentType::BlockState)
        {
            return None;
        }
        // State names and values have no deferred documentation. The client
        // already has their complete edits, so resolution needs no state map.
        if schema.completion_label().is_some() {
            return Some(complete(Vec::new()));
        }
        let body_view = OpenFields::new(value_node, source, absolute_cursor)?;
        let body = body_view.body();
        let block = region.preceding_token?.word;
        let states = schema.block_states(block);
        let (segment_start, active) = body_view.active_segment();
        let segment = &body[segment_start..];
        if let Some(equals) = body_view.equals(active, segment_start) {
            let name = segment[..equals].trim().trim_matches('"');
            let value_start = segment_start + equals + 1 + segment[equals + 1..].len()
                - segment[equals + 1..].trim_start().len();
            let query = body[value_start..].trim_matches('"');
            let items = states
                .get(name)
                .into_iter()
                .flatten()
                .filter_map(|value| {
                    if let Some(text) = value.as_str() {
                        fuzzy_completion_score(text, query)?;
                        return Some(value.to_string());
                    }
                    let label = value.to_string();
                    fuzzy_completion_score(&label, query).map(|_| label)
                })
                .map(|label| CompletionItem {
                    insert_text: Some(label.clone()),
                    label,
                    kind: Some(CompletionItemKind::VALUE),
                    ..Default::default()
                })
                .collect();
            (complete(items), 1 + value_start)
        } else {
            let start = segment_start + segment.len() - segment.trim_start().len();
            let query = body[start..].trim_matches('"');
            let items = states
                .keys()
                .filter(|name| {
                    fuzzy_completion_score(name, query).is_some()
                        && !body_view.previous().any(|segment| {
                            segment
                                .split('=')
                                .next()
                                .unwrap_or("")
                                .trim()
                                .trim_matches('"')
                                == name.as_str()
                        })
                })
                .map(|name| CompletionItem {
                    label: name.clone(),
                    kind: Some(CompletionItemKind::PROPERTY),
                    insert_text: Some(format!("{}=", serde_json::to_string(name).unwrap())),
                    ..Default::default()
                })
                .collect();
            (complete(items), 1 + start)
        }
    };
    let start = region.range.start + fragment_start;
    let mut end = cursor;
    // Replace the rest of a partly typed name/value, keeping all delimiters and
    // neighbouring fields. This also covers completion in the middle of a word.
    if line[start..].starts_with('"') {
        let mut escaped = false;
        for (offset, ch) in line[start + 1..].char_indices() {
            if ch == '"' && !escaped {
                end = cursor.max(start + 1 + offset + ch.len_utf8());
                break;
            }
            escaped = ch == '\\' && !escaped;
        }
    } else {
        for ch in line[cursor..].chars() {
            if matches!(ch, '=' | ',' | ']' | '}' | ' ' | '\t') {
                break;
            }
            end += ch.len_utf8();
            if ch == '"' {
                break;
            }
        }
    }
    for item in &mut list.items {
        let mut new_text = item
            .insert_text
            .clone()
            .unwrap_or_else(|| item.label.clone());
        if line[start..].starts_with('"') && !new_text.starts_with('"') {
            new_text = if item.kind == Some(CompletionItemKind::PROPERTY) {
                let (name, suffix) = new_text.split_once('=').unwrap_or((&new_text, ""));
                format!("{}={suffix}", serde_json::to_string(name).unwrap())
            } else if selector {
                serde_json::to_string(&new_text).unwrap()
            } else {
                // Block state choices are already serialized JSON literals.
                new_text
            };
        }
        if line[end..].trim_start_matches([' ', '\t']).starts_with('=')
            && item.kind == Some(CompletionItemKind::PROPERTY)
        {
            if let Some(equals) = new_text.rfind('=') {
                new_text.truncate(equals);
            }
        }
        if line[start..].starts_with('"') {
            // The filter matches the typed quote even when the edit
            // replaces the quoted fragment with a bare number or Boolean.
            item.filter_text = Some(if new_text.starts_with('"') {
                new_text.clone()
            } else {
                serde_json::to_string(&new_text).unwrap()
            });
        }
        item.text_edit = Some(lsp_types::CompletionTextEdit::Edit(lsp_types::TextEdit {
            range: Range::new(
                Position::new(position.line, byte_to_lsp_character(line, start)),
                Position::new(position.line, byte_to_lsp_character(line, end)),
            ),
            new_text,
        }));
    }
    Some(list)
}

/// A cursor-clipped view of a retained container. Separators and nested values
/// come from the full tree; text after the cursor never becomes active input.
#[derive(Clone, Copy)]
struct OpenFields<'a> {
    node: crate::SyntaxNodeRef<'a>,
    source: &'a str,
    end: usize,
}

impl<'a> OpenFields<'a> {
    fn new(node: crate::SyntaxNodeRef<'a>, source: &'a str, cursor: usize) -> Option<Self> {
        let closer = match node.kind() {
            crate::SyntaxKind::List => ']',
            crate::SyntaxKind::Map => '}',
            _ => return None,
        };
        let range = node.range();
        let closed = node.text().ends_with(closer);
        let body_end = range.end - usize::from(closed);
        let within = cursor <= body_end
            || (!closed
                && source
                    .get(range.end..cursor)
                    .is_some_and(|tail| tail.trim().is_empty()));
        (cursor > range.start && within).then_some(Self {
            node,
            source,
            end: cursor,
        })
    }
    fn start(self) -> usize {
        self.node.range().start + 1
    }
    fn body(self) -> &'a str {
        &self.source[self.start()..self.end]
    }
    fn previous(self) -> impl Iterator<Item = &'a str> {
        self.node
            .fields()
            .filter(move |field| {
                let end = field.entry().range().end;
                end < self.end && self.source.as_bytes().get(end) == Some(&b',')
            })
            .map(|field| field.entry().text())
    }
    fn active_segment(self) -> (usize, Option<crate::SyntaxField<'a>>) {
        let mut start = self.start();
        let mut active = None;
        for field in self.node.fields() {
            let range = field.entry().range();
            if range.end < self.end && self.source.as_bytes().get(range.end) == Some(&b',') {
                start = range.end + 1;
            } else if range.start <= self.end {
                active = Some(field);
                break;
            }
        }
        (start - self.start(), active)
    }
    fn equals(self, active: Option<crate::SyntaxField<'a>>, segment: usize) -> Option<usize> {
        let (_, equals, _) = active?.assignment()?;
        (equals < self.end).then_some(equals - self.start() - segment)
    }
}

#[allow(clippy::too_many_arguments)]
fn selector_fields(
    body_view: OpenFields<'_>,
    fields: Option<crate::catalog::Fields<'_>>,
    key_reference: Option<&str>,
    value_type: Option<ArgumentType<'_>>,
    catalog: &CommandCatalog,
    schema: &dyn SchemaValueProvider,
    docs: Documentation<'_>,
) -> Option<(CompletionList, usize)> {
    let body = body_view.body();
    let (segment_start, active) = body_view.active_segment();
    let segment = &body[segment_start..];
    if let Some(equals) = body_view.equals(active, segment_start) {
        let name = segment[..equals].trim().trim_matches('"');
        let value = segment[equals + 1..].trim_start();
        let mut start = segment_start + segment.len() - value.len();
        let field = fields
            .and_then(|fields| fields.find(name))
            .map(|(_, field)| field);
        // hasitem supports a map or an array of maps. The field metadata is
        // independent of the wrapper, so the same completion logic serves both.
        if value.starts_with('{') || value.starts_with('[') {
            let value_node = active?.value()?;
            let object_node;
            let object = if value.starts_with('[') {
                if !field.is_some_and(CommandArgument::allow_array) {
                    return Some((CompletionList::default(), start));
                }
                let array_view = OpenFields::new(value_node, body_view.source, body_view.end)?;
                let array = array_view.body();
                let (entry, array_field) = array_view.active_segment();
                start += 1 + entry + array[entry..].len() - array[entry..].trim_start().len();
                object_node = array_field.and_then(|field| field.value());
                array[entry..].trim_start()
            } else {
                object_node = Some(value_node);
                value
            };
            if !object.starts_with('{') {
                return Some((CompletionList::default(), start));
            }
            // An unfinished map can have others in it, so its fields are not
            // always behind the first `{`. The syntax tree knows where they are.
            let object_view = OpenFields::new(object_node?, body_view.source, body_view.end)?;
            let (list, inner_start) = selector_fields(
                object_view,
                field.map(CommandArgument::fields),
                field
                    .and_then(CommandArgument::key_reference)
                    .map(|(_, reference)| reference),
                field.and_then(CommandArgument::value_type),
                catalog,
                schema,
                docs,
            )?;
            return Some((list, object_view.start() - body_view.start() + inner_start));
        }
        if value.starts_with('!') {
            if field.is_some_and(|field| !field.supports_negation()) {
                return Some((CompletionList::default(), start));
            }
            start += 1;
        }
        let query = body[start..].trim_matches('"');
        let list = match field {
            Some(field) => selector_value_completions(field, query, catalog, schema, docs),
            None => complete(type_completions(value_type?, None, query, catalog, docs)),
        };
        return Some((list, start));
    }
    let start = segment_start + segment.len() - segment.trim_start().len();
    let query = body[start..].trim_matches('"');
    let mut items: Vec<_> = fields
        .iter()
        .flat_map(|fields| fields.iter())
        .filter(|field| {
            if !docs.wants(field.name()) || fuzzy_completion_score(field.name(), query).is_none() {
                return false;
            }
            let used = body_view
                .previous()
                .filter_map(|segment| segment.split_once('='))
                .any(|(name, _)| name.trim() == field.name());
            match field.multiple_instances_allowed() {
                Some("never") | None => !used,
                Some("whenNegated") => true,
                _ => true,
            }
        })
        .map(|field| CompletionItem {
            label: field.name().to_owned(),
            kind: Some(CompletionItemKind::PROPERTY),
            detail: (!field.description().is_empty()).then(|| field.description().to_owned()),
            documentation: (docs.include && !field.description().is_empty())
                .then(|| lsp_types::Documentation::String(field.description().to_owned())),
            insert_text: Some(format!(
                "{}={}",
                field.name(),
                if field.multiple_instances_allowed() == Some("whenNegated")
                    && body_view.previous().any(|segment| segment
                        .split('=')
                        .next()
                        .unwrap_or("")
                        .trim()
                        == field.name())
                {
                    "!"
                } else {
                    ""
                }
            )),
            ..Default::default()
        })
        .collect();
    let names = key_reference
        .and_then(|reference| schema.name_page(Some(reference), &[], query, MENU_PAGE))
        .unwrap_or_default();
    let is_used = |name: &str| {
        body_view
            .previous()
            .any(|segment| segment.split('=').next().unwrap_or("").trim() == name)
    };
    items.extend(
        names_of(names.options)
            .filter(|(name, _)| !is_used(name))
            .map(|(name, _)| CompletionItem {
                insert_text: Some(format!("{name}=")),
                label: name,
                kind: Some(CompletionItemKind::PROPERTY),
                ..Default::default()
            }),
    );
    let list = CompletionList {
        items,
        is_incomplete: names.has_more,
    };
    Some((list, start))
}
