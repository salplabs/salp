//! Command completion items.

use crate::catalog::{ArgumentType, CommandArgument, CommandCatalog, CompletionSpec};
use crate::position::{byte_to_lsp_character, lsp_character_to_byte_offset};
use crate::resolve::{hover_description_for_token, next_completion_bindings};
use crate::schema::{CompletionCandidate, SchemaValueProvider};
use crate::structured::structured_completions;
use crate::tokenize::{strip_command_comment, Token};
use lsp_types::{CompletionItem, CompletionItemKind, InsertTextFormat, Position, Range};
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
) -> Vec<CompletionItem> {
    completions_at_with_options(line, position, catalog, schema, false)
}

/// Return completions with documentation populated for an LSP resolve request.
pub fn completions_at_with_documentation(
    line: &str,
    position: Position,
    catalog: &CommandCatalog,
    schema: &dyn SchemaValueProvider,
) -> Vec<CompletionItem> {
    completions_at_with_options(line, position, catalog, schema, true)
}

fn completions_at_with_options(
    line: &str,
    position: Position,
    catalog: &CommandCatalog,
    schema: &dyn SchemaValueProvider,
    include_documentation: bool,
) -> Vec<CompletionItem> {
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
) -> Vec<CompletionItem> {
    let byte_offset = lsp_character_to_byte_offset(line, position.character);
    let line_until = line.get(..byte_offset).unwrap_or(line);
    let command_line = strip_command_comment(line_until);
    if command_line.len() < line_until.len() {
        return Vec::new();
    }
    let trimmed = command_line.trim_start();
    if trimmed.is_empty() {
        return command_name_completions("", position, catalog);
    }

    let leading = command_line.len() - trimmed.len();
    let tokens = prefix_tokens(lexical, byte_offset.saturating_sub(leading));
    let tokens = crate::tokenize::split_attached_block_states(&tokens, catalog, schema);
    if tokens.is_empty() || tokens.first().is_some_and(|token| token.word.is_empty()) {
        return command_name_completions("", position, catalog);
    }

    let trailing_space = trimmed.ends_with(' ') || trimmed.ends_with('\t');
    if let Some(items) = structured_completions(
        line,
        position,
        trimmed,
        &tokens,
        syntax,
        syntax_origin,
        catalog,
        schema,
        include_documentation,
    ) {
        return dedupe_completion_items(items);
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
        return command_name_completions(query, position, catalog);
    }

    let mut items = Vec::new();
    for binding in next_completion_bindings(&path, catalog, schema) {
        items.extend(completion_items_for_argument(
            binding.argument,
            binding.command.name(),
            position,
            catalog,
            schema,
            partial_query,
            include_documentation,
        ));
    }
    dedupe_completion_items(items)
}

pub(crate) fn selector_value_completions(
    argument: CommandArgument<'_>,
    query: &str,
    catalog: &CommandCatalog,
    schema: &dyn SchemaValueProvider,
    include_documentation: bool,
) -> Vec<CompletionItem> {
    if let Some(spec) = argument.completion() {
        return completion_spec_to_items(
            spec,
            Some(query),
            Some(argument.description()),
            include_documentation,
        );
    }
    if !argument.values().is_empty() {
        return argument
            .values()
            .filter(|value| fuzzy_completion_score(value, query).is_some())
            .map(|value| CompletionItem {
                label: value.to_owned(),
                kind: Some(CompletionItemKind::VALUE),
                detail: (!argument.description().is_empty())
                    .then(|| argument.description().to_owned()),
                ..Default::default()
            })
            .collect();
    }
    if has_reference(argument) {
        return provider_values_to_items(
            reference_candidates(argument, schema),
            Some(query),
            argument.description(),
            include_documentation,
        );
    }
    let description = Some(argument.description());
    let kind = argument.argument_type();
    type_completions(kind, description, query, catalog, include_documentation)
}

/// The completions the catalog has for every value of a type.
pub(crate) fn type_completions(
    argument_type: ArgumentType<'_>,
    fallback_documentation: Option<&str>,
    query: &str,
    catalog: &CommandCatalog,
    include_documentation: bool,
) -> Vec<CompletionItem> {
    catalog
        .completion_for_type(argument_type)
        .map(|spec| {
            completion_spec_to_items(
                spec,
                Some(query),
                fallback_documentation,
                include_documentation,
            )
        })
        .unwrap_or_default()
}

/// Names for `query`, the text before `position`. Its slash stays: the items
/// say what they replace, as some clients count the slash as part of the word.
fn command_name_completions(
    query: &str,
    position: Position,
    catalog: &CommandCatalog,
) -> Vec<CompletionItem> {
    let query = salp_language_analysis::command_name(query);
    let typed = byte_to_lsp_character(query, query.len());
    let start = Position::new(position.line, position.character.saturating_sub(typed));
    let mut items = catalog
        .all_command_names()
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
    include_documentation: bool,
) -> Vec<CompletionItem> {
    if let Some(spec) = argument.completion() {
        return completion_spec_to_items(
            spec,
            partial_query,
            Some(argument.description()),
            include_documentation,
        );
    }
    match argument.argument_type() {
        ArgumentType::Command => {
            let query = partial_query.unwrap_or("");
            command_name_completions(query, position, catalog)
        }
        ArgumentType::Selector => {
            let mut items = completion_specs_to_items(
                catalog.selector_completions(),
                partial_query,
                Some(argument.description()),
                include_documentation,
            );
            items.extend(values_to_items(
                argument,
                partial_query,
                include_documentation,
            ));
            items
        }
        ArgumentType::String => {
            if !argument.values().is_empty() {
                return values_to_items(argument, partial_query, include_documentation);
            }
            if has_reference(argument) {
                let values = reference_candidates(argument, schema);
                if !values.is_empty() {
                    return provider_values_to_items(
                        values,
                        partial_query,
                        argument.description(),
                        include_documentation,
                    );
                }
            }
            catalog
                .completion_for_type(argument.argument_type())
                .map(|spec| {
                    completion_spec_to_items(
                        spec,
                        partial_query,
                        Some(argument.description()),
                        include_documentation,
                    )
                })
                .unwrap_or_default()
        }
        ArgumentType::Subcommand => {
            subcommand_items(command_name, catalog, partial_query, include_documentation)
        }
        _ => catalog
            .completion_for_type(argument.argument_type())
            .map(|spec| {
                completion_spec_to_items(
                    spec,
                    partial_query,
                    Some(argument.description()),
                    include_documentation,
                )
            })
            .unwrap_or_default(),
    }
}

fn subcommand_items(
    base_command: &str,
    catalog: &CommandCatalog,
    partial_query: Option<&str>,
    include_documentation: bool,
) -> Vec<CompletionItem> {
    let mut seen = std::collections::BTreeSet::new();
    catalog
        .subcommands_for(base_command)
        .filter(|sub| {
            partial_query.is_none_or(|query| fuzzy_completion_score(sub.name(), query).is_some())
        })
        .filter_map(|sub| {
            if !seen.insert(sub.name()) {
                return None;
            }
            let documentation = include_documentation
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
    include_documentation: bool,
) -> Vec<CompletionItem> {
    argument
        .values()
        .filter(|value| {
            partial_query
                .filter(|query| !query.is_empty())
                .is_none_or(|query| fuzzy_completion_score(value, query).is_some())
        })
        .map(|value| CompletionItem {
            label: value.to_owned(),
            kind: Some(CompletionItemKind::CONSTANT),
            documentation: include_documentation
                .then(|| lsp_types::Documentation::String(argument.description().to_owned())),
            ..Default::default()
        })
        .collect()
}

pub(crate) fn completion_specs_to_items<'a>(
    specs: impl Iterator<Item = CompletionSpec<'a>>,
    partial_query: Option<&str>,
    fallback_documentation: Option<&str>,
    include_documentation: bool,
) -> Vec<CompletionItem> {
    specs
        .flat_map(|spec| {
            completion_spec_to_items(
                spec,
                partial_query,
                fallback_documentation,
                include_documentation,
            )
        })
        .collect()
}

fn completion_spec_to_items(
    spec: CompletionSpec<'_>,
    partial_query: Option<&str>,
    fallback_documentation: Option<&str>,
    include_documentation: bool,
) -> Vec<CompletionItem> {
    // `values` describes distinct insertable candidates. A shared `label` is
    // only meaningful for the single-value form; using each value as its
    // label keeps multi-value metadata lossless and dedupe-safe.
    let single = spec.values().is_empty();
    spec.candidate_values()
        .filter(|value| {
            partial_query.is_none_or(|query| fuzzy_completion_score(value, query).is_some())
        })
        .map(|value| {
            let documentation = include_documentation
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

/// Values of an argument's `schemaReference` plus its `salpReference`
/// queries. A value both name keeps one entry that carries the query's detail.
fn reference_candidates(
    argument: CommandArgument<'_>,
    schema: &dyn SchemaValueProvider,
) -> Vec<CompletionCandidate> {
    let mut candidates = argument
        .schema_reference()
        .map(|reference| schema.completion_values(reference))
        .unwrap_or_default();
    if argument.references().is_empty() {
        return candidates;
    }
    let mut index: std::collections::HashMap<String, usize> = candidates
        .iter()
        .enumerate()
        .map(|(position, candidate)| (candidate.label.clone(), position))
        .collect();
    for extra in schema.reference_completion_values(argument.references()) {
        match index.get(&extra.label) {
            Some(&position) => {
                let existing = &mut candidates[position];
                if existing.detail.is_none() {
                    existing.detail = extra.detail;
                }
            }
            None => {
                index.insert(extra.label.clone(), candidates.len());
                candidates.push(extra);
            }
        }
    }
    candidates
}

fn provider_values_to_items(
    values: Vec<CompletionCandidate>,
    partial_query: Option<&str>,
    fallback_documentation: &str,
    include_documentation: bool,
) -> Vec<CompletionItem> {
    values
        .into_iter()
        .filter(|candidate| {
            partial_query
                .is_none_or(|query| fuzzy_completion_score(&candidate.label, query).is_some())
        })
        .map(|candidate| {
            let documentation = include_documentation
                .then(|| {
                    candidate
                        .documentation
                        .clone()
                        .or_else(|| {
                            // Same value cards as JSON completion resolve: a
                            // `Label · path` detail becomes an identity card.
                            candidate.detail.as_deref().map(|detail| {
                                salp_bedrock_catalog::format_value_card(
                                    &candidate.label,
                                    Some(detail),
                                )
                            })
                        })
                        .or_else(|| {
                            (!fallback_documentation.is_empty())
                                .then(|| fallback_documentation.to_owned())
                        })
                })
                .flatten();
            CompletionItem {
                label: candidate.label,
                kind: candidate.kind,
                detail: candidate.detail,
                documentation: documentation.map(lsp_types::Documentation::String),
                insert_text: candidate.insert_text,
                insert_text_format: candidate.insert_text_format,
                sort_text: candidate.sort_text,
                ..Default::default()
            }
        })
        .collect()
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
    items.sort_by(|left, right| {
        left.sort_text
            .cmp(&right.sort_text)
            .then_with(|| left.label.cmp(&right.label))
    });
    items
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
        );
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
        let items = completion_spec_to_items(spec, None, None, false);
        assert_eq!(
            items
                .iter()
                .map(|item| item.label.as_str())
                .collect::<Vec<_>>(),
            ["one", "two"]
        );
    }
}
