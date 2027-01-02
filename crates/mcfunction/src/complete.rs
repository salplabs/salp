//! Command completion items.

use crate::catalog::{ArgumentType, CommandArgument, CommandCatalog, CompletionSpec};
use crate::position::{byte_to_lsp_character, lsp_character_to_byte_offset};
use crate::resolve::{hover_description_for_token, next_completion_bindings};
use crate::schema::SchemaValueProvider;
use crate::structured::structured_completions;
use crate::tokenize::{strip_command_comment, Token};
use lsp_types::{
    CompletionItem, CompletionItemKind, CompletionList, InsertTextFormat, Position, Range,
};
use salp_bedrock_catalog::{BedrockSchemaValue, MENU_PAGE};
use salp_json::fuzzy_completion_score;

/// Build command signature help from the same catalog definitions used by
/// validation and completion.
pub fn signature_help_at(
    line: &str,
    position: Position,
    catalog: &CommandCatalog,
    schema: &dyn SchemaValueProvider,
) -> Option<lsp_types::SignatureHelp> {
    let lexical = crate::CommandSyntax::parse(line.trim_start()).tokens();
    signature_help_with_tokens(line, position, &lexical, catalog, schema)
}

pub(crate) fn signature_help_with_tokens(
    line: &str,
    position: Position,
    lexical: &[Token<'_>],
    catalog: &CommandCatalog,
    schema: &dyn SchemaValueProvider,
) -> Option<lsp_types::SignatureHelp> {
    let byte_offset = lsp_character_to_byte_offset(line, position.character);
    let source = strip_command_comment(line.get(..byte_offset).unwrap_or(line));
    let leading = source.len() - source.trim_start().len();
    let tokens = prefix_tokens(lexical, byte_offset.saturating_sub(leading));
    let tokens = crate::tokenize::split_attached_block_states(&tokens, catalog, schema);
    let (command_start, selected) =
        crate::resolve::active_command(tokens.iter().map(|token| token.word), catalog, schema);
    let tokens = &tokens[command_start..];
    let command = salp_language_analysis::command_name(tokens.first()?.word);
    let definitions = catalog.definitions_for_first(command, tokens.get(1).map(|token| token.word));
    let argument_count = tokens.len() - 1;
    let active_parameter = if source.ends_with([' ', '\t']) {
        argument_count
    } else {
        argument_count.saturating_sub(1)
    };
    let mut active_signature = 0;
    let signatures: Vec<lsp_types::SignatureInformation> = definitions
        .enumerate()
        .map(|(index, definition)| {
            if selected.is_some_and(|winner| winner == definition) {
                active_signature = index;
            }
            let parameters = definition
                .arguments()
                .iter()
                .map(|argument| {
                    let name = if argument.name().is_empty() {
                        argument.argument_type().name().to_owned()
                    } else {
                        argument.name().to_owned()
                    };
                    let label = if argument.is_optional() {
                        format!("[{name}]")
                    } else {
                        name
                    };
                    lsp_types::ParameterInformation {
                        label: lsp_types::ParameterLabel::Simple(label),
                        documentation: (!argument.description().is_empty()).then(|| {
                            lsp_types::Documentation::String(argument.description().to_owned())
                        }),
                    }
                })
                .collect::<Vec<_>>();
            let label = std::iter::once(definition.name().to_owned())
                .chain(parameters.iter().map(|parameter| match &parameter.label {
                    lsp_types::ParameterLabel::Simple(label) => label.clone(),
                    lsp_types::ParameterLabel::LabelOffsets(_) => String::new(),
                }))
                .collect::<Vec<_>>()
                .join(" ");
            lsp_types::SignatureInformation {
                label,
                documentation: (!definition.description().is_empty())
                    .then(|| lsp_types::Documentation::String(definition.description().to_owned())),
                parameters: Some(parameters),
                active_parameter: None,
            }
        })
        .collect();
    if signatures.is_empty() {
        return None;
    }
    let active_parameter = signatures
        .get(active_signature)
        .and_then(|signature| signature.parameters.as_ref())
        .map_or(0, |parameters| {
            active_parameter.min(parameters.len().saturating_sub(1))
        }) as u32;
    Some(lsp_types::SignatureHelp {
        signatures,
        active_signature: Some(active_signature as u32),
        active_parameter: Some(active_parameter),
    })
}

pub fn completions_at(
    line: &str,
    position: Position,
    catalog: &CommandCatalog,
    schema: &dyn SchemaValueProvider,
) -> CompletionList {
    completions_at_with_options(line, position, catalog, schema, false)
}

/// Return completions with documentation populated for an LSP resolve request.
pub fn completions_at_with_documentation(
    line: &str,
    position: Position,
    catalog: &CommandCatalog,
    schema: &dyn SchemaValueProvider,
) -> CompletionList {
    completions_at_with_options(line, position, catalog, schema, true)
}

fn completions_at_with_options(
    line: &str,
    position: Position,
    catalog: &CommandCatalog,
    schema: &dyn SchemaValueProvider,
    include_documentation: bool,
) -> CompletionList {
    let syntax = crate::CommandSyntax::parse(line.trim_start());
    let lexical = syntax.tokens();
    completions_with_tokens(
        line,
        position,
        &lexical,
        syntax.view(),
        0,
        catalog,
        schema,
        include_documentation,
    )
}

#[derive(Clone, Copy)]
pub(crate) struct Documentation<'a> {
    pub(crate) include: bool,
    label: Option<&'a str>,
}

impl Documentation<'_> {
    pub(crate) fn wants(self, name: &str) -> bool {
        self.label.is_none_or(|label| label == name)
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn completions_with_tokens(
    line: &str,
    position: Position,
    lexical: &[Token<'_>],
    syntax: crate::SyntaxView<'_>,
    syntax_origin: usize,
    catalog: &CommandCatalog,
    schema: &dyn SchemaValueProvider,
    include_documentation: bool,
) -> CompletionList {
    let docs = Documentation {
        include: include_documentation,
        label: schema.completion_label(),
    };
    let byte_offset = lsp_character_to_byte_offset(line, position.character);
    let line_until = line.get(..byte_offset).unwrap_or(line);
    let command_line = strip_command_comment(line_until);
    if command_line.len() < line_until.len() {
        return CompletionList::default();
    }
    let trimmed = command_line.trim_start();
    if trimmed.is_empty() {
        return complete(command_name_completions("", position, catalog, docs));
    }

    let leading = command_line.len() - trimmed.len();
    let tokens = prefix_tokens(lexical, byte_offset.saturating_sub(leading));
    let tokens = crate::tokenize::split_attached_block_states(&tokens, catalog, schema);
    if tokens.is_empty() || tokens.first().is_some_and(|token| token.word.is_empty()) {
        return complete(command_name_completions("", position, catalog, docs));
    }

    let trailing_space = trimmed.ends_with(' ') || trimmed.ends_with('\t');
    if let Some(mut list) = structured_completions(
        line,
        position,
        trimmed,
        &tokens,
        syntax,
        syntax_origin,
        catalog,
        schema,
        docs,
    ) {
        list.items = dedupe_completion_items(list.items);
        return list;
    }
    let partial_query = if trailing_space {
        None
    } else {
        tokens.last().map(|token| token.word)
    };
    let mut path: Vec<&str> = tokens.iter().map(|token| token.word).collect();
    if trailing_space {
        path.push("");
    }

    if path.len() == 1 {
        let query = path[0];
        return complete(command_name_completions(query, position, catalog, docs));
    }

    let mut list = CompletionList::default();
    for binding in next_completion_bindings(&path, catalog, schema) {
        let offered = completion_items_for_argument(
            binding.argument,
            binding.command.name(),
            position,
            catalog,
            schema,
            partial_query,
            docs,
        );
        list.items.extend(offered.items);
        list.is_incomplete |= offered.is_incomplete;
    }
    list.items = dedupe_completion_items(list.items);
    cut_to_page(&mut list, partial_query.unwrap_or_default());
    list
}

pub(crate) fn selector_value_completions(
    argument: CommandArgument<'_>,
    query: &str,
    catalog: &CommandCatalog,
    schema: &dyn SchemaValueProvider,
    docs: Documentation<'_>,
) -> CompletionList {
    if let Some(spec) = argument.completion() {
        return complete(completion_spec_to_items(
            spec,
            Some(query),
            Some(argument.description()),
            docs,
        ));
    }
    if !argument.values().is_empty() {
        let values = argument
            .values()
            .filter(|value| docs.wants(value) && fuzzy_completion_score(value, query).is_some())
            .map(|value| CompletionItem {
                label: value.to_owned(),
                kind: Some(CompletionItemKind::VALUE),
                detail: (!argument.description().is_empty())
                    .then(|| argument.description().to_owned()),
                ..Default::default()
            })
            .collect();
        return complete(values);
    }
    if has_reference(argument) {
        return referenced_names(argument, query, schema, docs).unwrap_or_default();
    }
    let description = Some(argument.description());
    let kind = argument.argument_type();
    let items = type_completions(kind, description, query, catalog, docs);
    complete(items)
}

/// The completions the catalog has for every value of a type.
pub(crate) fn type_completions(
    argument_type: ArgumentType<'_>,
    fallback_documentation: Option<&str>,
    query: &str,
    catalog: &CommandCatalog,
    docs: Documentation<'_>,
) -> Vec<CompletionItem> {
    catalog
        .completion_for_type(argument_type)
        .map(|spec| completion_spec_to_items(spec, Some(query), fallback_documentation, docs))
        .unwrap_or_default()
}

/// Names for `query`, the text before `position`. Its slash stays: the items
/// say what they replace, as some clients count the slash as part of the word.
fn command_name_completions(
    query: &str,
    position: Position,
    catalog: &CommandCatalog,
    docs: Documentation<'_>,
) -> Vec<CompletionItem> {
    let query = salp_language_analysis::command_name(query);
    let typed = byte_to_lsp_character(query, query.len());
    let start = Position::new(position.line, position.character.saturating_sub(typed));
    let mut items = catalog
        .all_command_names()
        .filter(|name| docs.wants(name))
        .filter_map(|name| {
            let score = fuzzy_completion_score(name, query)?;
            let detail = catalog
                .named(name)
                .find(|command| !command.description().is_empty())
                .map(|command| command.description().to_owned());
            Some(CompletionItem {
                text_edit: Some(lsp_types::CompletionTextEdit::Edit(
                    lsp_types::TextEdit::new(Range::new(start, position), name.to_owned()),
                )),
                label: name.to_owned(),
                kind: Some(CompletionItemKind::METHOD),
                detail,
                sort_text: Some(format!("{:010}", 1_000_000i64 - i64::from(score))),
                ..Default::default()
            })
        })
        .collect::<Vec<_>>();
    items.sort_by(|left, right| {
        left.sort_text
            .cmp(&right.sort_text)
            .then_with(|| left.label.cmp(&right.label))
    });
    items
}

fn completion_items_for_argument(
    argument: CommandArgument<'_>,
    command_name: &str,
    position: Position,
    catalog: &CommandCatalog,
    schema: &dyn SchemaValueProvider,
    partial_query: Option<&str>,
    docs: Documentation<'_>,
) -> CompletionList {
    if argument.completion().is_none()
        && argument.argument_type() == ArgumentType::String
        && argument.values().is_empty()
        && has_reference(argument)
    {
        let typed = partial_query.unwrap_or_default();
        if let Some(names) = referenced_names(argument, typed, schema, docs) {
            return names;
        }
    }
    complete(catalog_items_for_argument(
        argument,
        command_name,
        position,
        catalog,
        partial_query,
        docs,
    ))
}

/// What the command catalog itself has for an argument.
fn catalog_items_for_argument(
    argument: CommandArgument<'_>,
    command_name: &str,
    position: Position,
    catalog: &CommandCatalog,
    partial_query: Option<&str>,
    docs: Documentation<'_>,
) -> Vec<CompletionItem> {
    if let Some(spec) = argument.completion() {
        return completion_spec_to_items(spec, partial_query, Some(argument.description()), docs);
    }
    match argument.argument_type() {
        ArgumentType::Command => {
            let query = partial_query.unwrap_or("");
            command_name_completions(query, position, catalog, docs)
        }
        ArgumentType::Selector => {
            let mut items = completion_specs_to_items(
                catalog.selector_completions(),
                partial_query,
                Some(argument.description()),
                docs,
            );
            items.extend(values_to_items(argument, partial_query, docs));
            items
        }
        ArgumentType::String if !argument.values().is_empty() => {
            values_to_items(argument, partial_query, docs)
        }
        ArgumentType::Subcommand => subcommand_items(command_name, catalog, partial_query, docs),
        _ => catalog
            .completion_for_type(argument.argument_type())
            .map(|spec| {
                completion_spec_to_items(spec, partial_query, Some(argument.description()), docs)
            })
            .unwrap_or_default(),
    }
}

fn subcommand_items(
    base_command: &str,
    catalog: &CommandCatalog,
    partial_query: Option<&str>,
    docs: Documentation<'_>,
) -> Vec<CompletionItem> {
    let mut seen = std::collections::BTreeSet::new();
    catalog
        .subcommands_for(base_command)
        .filter(|sub| docs.wants(sub.name()))
        .filter(|sub| {
            partial_query.is_none_or(|query| fuzzy_completion_score(sub.name(), query).is_some())
        })
        .filter_map(|sub| {
            if !seen.insert(sub.name()) {
                return None;
            }
            let documentation = docs
                .include
                .then(|| {
                    (!sub.description().is_empty())
                        .then(|| lsp_types::Documentation::String(sub.description().to_owned()))
                })
                .flatten();
            Some(CompletionItem {
                label: sub.name().to_owned(),
                kind: Some(CompletionItemKind::CONSTANT),
                detail: (!sub.description().is_empty()).then(|| sub.description().to_owned()),
                documentation,
                ..Default::default()
            })
        })
        .collect()
}

fn values_to_items(
    argument: CommandArgument<'_>,
    partial_query: Option<&str>,
    docs: Documentation<'_>,
) -> Vec<CompletionItem> {
    argument
        .values()
        .filter(|value| docs.wants(value))
        .filter(|value| {
            partial_query
                .filter(|query| !query.is_empty())
                .is_none_or(|query| fuzzy_completion_score(value, query).is_some())
        })
        .map(|value| CompletionItem {
            label: value.to_owned(),
            kind: Some(CompletionItemKind::CONSTANT),
            documentation: docs
                .include
                .then(|| lsp_types::Documentation::String(argument.description().to_owned())),
            ..Default::default()
        })
        .collect()
}

pub(crate) fn completion_specs_to_items<'a>(
    specs: impl Iterator<Item = CompletionSpec<'a>>,
    partial_query: Option<&str>,
    fallback_documentation: Option<&str>,
    docs: Documentation<'_>,
) -> Vec<CompletionItem> {
    specs
        .flat_map(|spec| {
            completion_spec_to_items(spec, partial_query, fallback_documentation, docs)
        })
        .collect()
}

fn completion_spec_to_items(
    spec: CompletionSpec<'_>,
    partial_query: Option<&str>,
    fallback_documentation: Option<&str>,
    docs: Documentation<'_>,
) -> Vec<CompletionItem> {
    // `values` describes distinct insertable candidates. A shared `label` is
    // only meaningful for the single-value form; using each value as its
    // label keeps multi-value metadata lossless and dedupe-safe.
    let single = spec.values().is_empty();
    spec.candidate_values()
        .filter(|value| docs.wants(value))
        .filter(|value| {
            partial_query.is_none_or(|query| fuzzy_completion_score(value, query).is_some())
        })
        .map(|value| {
            let documentation = docs
                .include
                .then(|| {
                    spec.detail()
                        .or(fallback_documentation)
                        .filter(|text| !text.is_empty())
                        .map(|text| lsp_types::Documentation::String(text.to_owned()))
                })
                .flatten();
            CompletionItem {
                label: value.to_owned(),
                kind: spec.kind().and_then(completion_kind),
                detail: spec.detail().map(str::to_owned),
                documentation,
                insert_text: spec
                    .insert_text()
                    .or(single.then_some(value))
                    .map(str::to_owned),
                insert_text_format: spec.insert_text_format().and_then(insert_text_format),
                sort_text: spec.sort_text().map(str::to_owned),
                ..Default::default()
            }
        })
        .collect()
}

fn has_reference(argument: CommandArgument<'_>) -> bool {
    argument.schema_reference().is_some() || !argument.references().is_empty()
}

/// The names an argument refers to, best first. `None` when there are none,
/// whatever is typed.
fn referenced_names(
    argument: CommandArgument<'_>,
    typed: &str,
    schema: &dyn SchemaValueProvider,
    docs: Documentation<'_>,
) -> Option<CompletionList> {
    let page = schema.name_page(
        argument.schema_reference(),
        argument.references(),
        typed,
        MENU_PAGE,
    )?;
    let documentation = |label: &str, detail: Option<&str>| {
        // The card JSON menus show: `Label · path` becomes an identity card.
        let text = match detail {
            Some(detail) => salp_bedrock_catalog::format_value_card(label, Some(detail)),
            None => argument.description().to_owned(),
        };
        (!text.is_empty()).then_some(lsp_types::Documentation::String(text))
    };
    let items = names_of(page.options).map(|(label, detail)| CompletionItem {
        documentation: docs
            .include
            .then(|| documentation(&label, detail.as_deref()))
            .flatten(),
        label,
        detail,
        kind: Some(CompletionItemKind::CONSTANT),
        ..Default::default()
    });
    Some(CompletionList {
        items: items.collect(),
        is_incomplete: page.has_more,
    })
}

/// The names among `options`, each with where it is from.
pub(crate) fn names_of(
    options: Vec<BedrockSchemaValue>,
) -> impl Iterator<Item = (String, Option<String>)> {
    options.into_iter().filter_map(|option| match option.value {
        serde_json::Value::String(name) => Some((name, option.description)),
        _ => None,
    })
}

fn completion_kind(raw: &str) -> Option<CompletionItemKind> {
    Some(match raw {
        "text" => CompletionItemKind::TEXT,
        "method" => CompletionItemKind::METHOD,
        "function" => CompletionItemKind::FUNCTION,
        "constructor" => CompletionItemKind::CONSTRUCTOR,
        "field" => CompletionItemKind::FIELD,
        "variable" => CompletionItemKind::VARIABLE,
        "class" => CompletionItemKind::CLASS,
        "interface" => CompletionItemKind::INTERFACE,
        "module" => CompletionItemKind::MODULE,
        "property" => CompletionItemKind::PROPERTY,
        "unit" => CompletionItemKind::UNIT,
        "value" => CompletionItemKind::VALUE,
        "enum" => CompletionItemKind::ENUM,
        "keyword" => CompletionItemKind::KEYWORD,
        "snippet" => CompletionItemKind::SNIPPET,
        "color" => CompletionItemKind::COLOR,
        "file" => CompletionItemKind::FILE,
        "reference" => CompletionItemKind::REFERENCE,
        "folder" => CompletionItemKind::FOLDER,
        "enumMember" => CompletionItemKind::ENUM_MEMBER,
        "constant" => CompletionItemKind::CONSTANT,
        "struct" => CompletionItemKind::STRUCT,
        "event" => CompletionItemKind::EVENT,
        "operator" => CompletionItemKind::OPERATOR,
        "typeParameter" => CompletionItemKind::TYPE_PARAMETER,
        _ => return None,
    })
}

fn insert_text_format(raw: &str) -> Option<InsertTextFormat> {
    Some(match raw {
        "plain" => InsertTextFormat::PLAIN_TEXT,
        "snippet" => InsertTextFormat::SNIPPET,
        _ => return None,
    })
}

fn completion_has_docs(item: &CompletionItem) -> bool {
    item.documentation.is_some()
        || item
            .detail
            .as_ref()
            .is_some_and(|detail| !detail.is_empty())
}

/// `items` in the order menus show them, each label once and with
/// documentation if one of its copies has some.
fn dedupe_completion_items(items: Vec<CompletionItem>) -> Vec<CompletionItem> {
    let mut by_label = std::collections::BTreeMap::<String, CompletionItem>::new();
    for item in items {
        by_label
            .entry(item.label.clone())
            .and_modify(|existing| {
                if completion_has_docs(&item) && !completion_has_docs(existing) {
                    *existing = item.clone();
                }
            })
            .or_insert(item);
    }
    let mut items = by_label.into_values().collect::<Vec<_>>();
    items.sort_by(shown_order);
    items
}

fn shown_order(left: &CompletionItem, right: &CompletionItem) -> std::cmp::Ordering {
    left.sort_text
        .cmp(&right.sort_text)
        .then_with(|| left.label.cmp(&right.label))
}

/// Cuts a list of several arguments to a page: what fits `typed` worst goes.
fn cut_to_page(list: &mut CompletionList, typed: &str) {
    if list.items.len() <= MENU_PAGE {
        return;
    }
    let score = |item: &CompletionItem| fuzzy_completion_score(&item.label, typed);
    list.items
        .sort_by_cached_key(|item| std::cmp::Reverse(score(item)));
    list.items.truncate(MENU_PAGE);
    list.items.sort_by(shown_order);
    list.is_incomplete = true;
}

/// A list that has everything there is.
pub(crate) fn complete(items: Vec<CompletionItem>) -> CompletionList {
    CompletionList {
        items,
        is_incomplete: false,
    }
}

pub fn hover_at(
    line: &str,
    position: Position,
    catalog: &CommandCatalog,
) -> Option<lsp_types::Hover> {
    hover_at_with_provider(line, position, catalog, &crate::schema::EmptySchemaProvider)
}

pub fn hover_at_with_provider(
    line: &str,
    position: Position,
    catalog: &CommandCatalog,
    schema: &dyn SchemaValueProvider,
) -> Option<lsp_types::Hover> {
    let lexical = crate::CommandSyntax::parse(line.trim_start()).tokens();
    hover_with_tokens(line, position, &lexical, catalog, schema)
}

pub(crate) fn hover_with_tokens(
    line: &str,
    position: Position,
    lexical: &[Token<'_>],
    catalog: &CommandCatalog,
    schema: &dyn SchemaValueProvider,
) -> Option<lsp_types::Hover> {
    let offset = lsp_character_to_byte_offset(line, position.character);
    let command_line = strip_command_comment(line);
    let leading = command_line
        .len()
        .saturating_sub(command_line.trim_start().len());
    let tokens = crate::tokenize::split_attached_block_states(lexical, catalog, schema);
    if tokens.is_empty() {
        return None;
    }
    let token = tokens.iter().find(|token| {
        let start = token.start + leading;
        let end = token.end + leading;
        offset >= start && offset <= end
    })?;
    let path: Vec<&str> = tokens.iter().map(|token| token.word).collect();
    let token_index = tokens
        .iter()
        .position(|t| t.start == token.start && t.end == token.end)?;
    let description = hover_description_for_token(&path, token_index, catalog, Some(schema))?;
    if description.is_empty() {
        return None;
    }
    Some(lsp_types::Hover {
        // Markup markdown matches JSON hover so identity/membership cards
        // and property-style docs share one client decoration path.
        contents: lsp_types::HoverContents::Markup(lsp_types::MarkupContent {
            kind: lsp_types::MarkupKind::Markdown,
            value: description,
        }),
        range: Some(Range {
            start: Position {
                line: position.line,
                character: byte_to_lsp_character(line, token.start + leading),
            },
            end: Position {
                line: position.line,
                character: byte_to_lsp_character(line, token.end + leading),
            },
        }),
    })
}

fn prefix_tokens<'a>(tokens: &'a [Token<'a>], end: usize) -> Vec<Token<'a>> {
    tokens
        .iter()
        .take_while(|token| token.start < end)
        .map(|token| {
            let token_end = token.end.min(end);
            Token {
                start: token.start,
                end: token_end,
                word: &token.word[..token_end - token.start],
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schema::EmptySchemaProvider;

    fn catalog(source: &str) -> CommandCatalog {
        let context = salp_project_config::RequiresContext::modern_default();
        CommandCatalog::from_jsonc(source, &context).unwrap()
    }

    #[test]
    fn selector_argument_completion_uses_explicit_metadata() {
        let catalog = catalog(
            r#"{"$completion":{"selectorBases":[{"label":"@a"}]},
                "vanilla":[{"selectorArguments":[{"argumentName":"type","type":"string",
                    "additionalData":{"completion":{"values":["minecraft:zombie","minecraft:skeleton"]}}}]}]}"#,
        );
        let items = completions_at(
            "@a[type=minecraft:z",
            Position::new(0, 19),
            &catalog,
            &EmptySchemaProvider,
        )
        .items;
        assert_eq!(
            items
                .iter()
                .map(|item| item.label.as_str())
                .collect::<Vec<_>>(),
            ["minecraft:zombie"]
        );
    }

    #[test]
    fn multi_value_completion_specs_keep_each_candidate() {
        let catalog = catalog(
            r#"{"$completion":{"types":{"string":{"label":"friendly label","values":["one","two"]}}}}"#,
        );
        let spec = catalog.completion_for_type(ArgumentType::String).unwrap();
        let items = completion_spec_to_items(
            spec,
            None,
            None,
            super::Documentation {
                include: false,
                label: None,
            },
        );
        assert_eq!(
            items
                .iter()
                .map(|item| item.label.as_str())
                .collect::<Vec<_>>(),
            ["one", "two"]
        );
    }
}
