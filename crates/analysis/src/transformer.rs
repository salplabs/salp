//! Language service for Salp directives embedded in the executable JSONC header.
//! The host discovers the region; the shared salp_json grammar owns syntax.

use crate::documents::byte_range_with_index;
use lsp_types::{
    CompletionItem, CompletionItemKind, MarkupContent, MarkupKind, Position, TextEdit,
};
use salp_json::transformer::{TransformerCompletion, TransformerTokenKind};
use salp_json::{
    fuzzy_completion_score, ParseError as TransformerParseError, TransformerArgument,
    TransformerComment,
};
use salp_project_config::extension::{manifest_id, ExtensionManifest};
use salp_text::LineIndex;
use salp_workspace::TransformerArgumentKind;
use std::collections::BTreeMap;

#[derive(Debug, Clone)]
pub struct TransformerInfo {
    pub name: String,
    pub detail: String,
    pub snippet: String,
    pub options: BTreeMap<String, TransformerOption>,
    pub arguments: salp_workspace::TransformerArgumentsSpec,
    pub schemas: salp_project_config::extension::TransformerSchemas,
    /// `schemas`, compiled once for diagnostics.
    checks: SchemaChecks,
    /// A Salp transformer, whose path arguments the build requires.
    builtin: bool,
}

#[derive(Debug, Clone, Default)]
struct SchemaChecks {
    arguments: Option<salp_bedrock_catalog::InlineSchema>,
    options: Option<salp_bedrock_catalog::InlineSchema>,
}

impl SchemaChecks {
    fn new(schemas: &salp_project_config::extension::TransformerSchemas) -> Self {
        let compile = |schema: &Option<serde_json::Value>| {
            schema.clone().map(salp_bedrock_catalog::InlineSchema::new)
        };
        Self {
            arguments: compile(&schemas.arguments),
            options: compile(&schemas.options),
        }
    }
}

#[derive(Debug, Clone)]
pub struct TransformerOption {
    pub description: Option<String>,
    pub values: Vec<String>,
}

pub(crate) fn load_transformers() -> Vec<TransformerInfo> {
    load_transformers_from_sources(std::iter::empty::<(&str, &str)>())
}

pub(crate) fn load_transformers_from_sources<P: AsRef<str>, S: AsRef<str>>(
    sources: impl IntoIterator<Item = (P, S)>,
) -> Vec<TransformerInfo> {
    let mut transformers = salp_workspace::transformer_catalog()
        .into_iter()
        .map(|entry| TransformerInfo {
            name: entry.name,
            detail: entry.detail,
            snippet: entry.snippet,
            options: entry
                .options
                .into_iter()
                .map(|option| {
                    (
                        option.name,
                        TransformerOption {
                            description: Some(option.description),
                            values: option.values,
                        },
                    )
                })
                .collect(),
            arguments: entry.arguments,
            schemas: Default::default(),
            checks: Default::default(),
            builtin: true,
        })
        .collect::<Vec<_>>();

    for (path, source) in sources {
        let path = path.as_ref();
        let Some(id) = manifest_id(path) else {
            continue;
        };
        let Ok(manifest) = ExtensionManifest::parse(source.as_ref(), id) else {
            continue;
        };
        for transformer in manifest.contributes.transformers {
            // Transformers without editor metadata are still known, so
            // diagnostics do not report them as unknown.
            let schemas = transformer.schemas();
            let editor = transformer.editor.unwrap_or_default();
            let detail = editor
                .description
                .unwrap_or_else(|| format!("Transformer supplied by extension `{id}`."));
            let snippet = editor
                .snippet
                .unwrap_or_else(|| format!("@{}(${{1}})", transformer.name));
            let options = editor
                .options
                .into_iter()
                .map(|(name, option)| {
                    (
                        name,
                        TransformerOption {
                            description: option.description,
                            values: option.values,
                        },
                    )
                })
                .collect();
            let arguments = editor
                .arguments
                .map(|arguments| salp_workspace::TransformerArgumentsSpec {
                    kind: salp_workspace::TransformerArgumentKind::parse(
                        arguments.kind.as_deref().unwrap_or("text"),
                    ),
                    label: arguments.label.unwrap_or_default(),
                    description: arguments.description.unwrap_or_default(),
                    required: arguments.required,
                })
                .unwrap_or_default();
            if let Some(existing) = transformers
                .iter_mut()
                .find(|item| item.name == transformer.name)
            {
                existing.detail = detail;
                existing.snippet = snippet;
                existing.options = options;
                existing.arguments = arguments;
                existing.checks = SchemaChecks::new(&schemas);
                existing.builtin = false;
                existing.schemas = schemas;
            } else {
                transformers.push(TransformerInfo {
                    name: transformer.name,
                    detail,
                    snippet,
                    options,
                    arguments,
                    checks: SchemaChecks::new(&schemas),
                    builtin: false,
                    schemas,
                });
            }
        }
    }
    transformers.sort_by(|a, b| a.name.cmp(&b.name));
    transformers
}

pub(crate) fn transformer_hover(
    source: &str,
    position: Position,
    transformers: &[TransformerInfo],
    line_index: &LineIndex,
) -> Option<lsp_types::Hover> {
    transformer_hover_in(
        source,
        position,
        transformers,
        line_index,
        TransformerComment::discover(source)?,
    )
}

pub(crate) fn transformer_hover_in(
    source: &str,
    position: Position,
    transformers: &[TransformerInfo],
    line_index: &LineIndex,
    comment: TransformerComment,
) -> Option<lsp_types::Hover> {
    let offset = line_index.offset(source.len(), position);
    let token = comment.tokens(source).into_iter().find(|token| {
        token.kind == TransformerTokenKind::Name
            && token.range.start <= offset
            && offset <= token.range.end
    })?;
    let name = &source[token.range.start + 1..token.range.end];
    let transformer = transformers.iter().find(|item| item.name == name)?;
    Some(lsp_types::Hover {
        contents: lsp_types::HoverContents::Markup(MarkupContent {
            kind: MarkupKind::Markdown,
            value: format!("`@{}` — {}", transformer.name, transformer.detail),
        }),
        range: Some(byte_range_with_index(source, token.range, line_index)),
    })
}

pub(crate) fn completions(
    source: &salp_revision::Revision,
    offset: usize,
    analysis: &crate::Analysis,
    line_index: &LineIndex,
    include_documentation: bool,
    schema_context: Option<(
        &salp_bedrock_catalog::BedrockCatalog,
        Option<&salp_bedrock_catalog::BedrockValidationContext>,
    )>,
) -> Option<Vec<CompletionItem>> {
    let comment = TransformerComment::discover_revision(source)?;
    if !(comment.body.start..=comment.body.end).contains(&offset) {
        return None;
    }
    completions_in(
        source,
        offset,
        analysis,
        line_index,
        include_documentation,
        comment,
        schema_context,
    )
}

pub(crate) fn completions_in(
    source: &str,
    offset: usize,
    analysis: &crate::Analysis,
    line_index: &LineIndex,
    include_documentation: bool,
    comment: TransformerComment,
    schema_context: Option<(
        &salp_bedrock_catalog::BedrockCatalog,
        Option<&salp_bedrock_catalog::BedrockValidationContext>,
    )>,
) -> Option<Vec<CompletionItem>> {
    if offset < comment.body.start || offset > comment.body.end {
        return None;
    }
    let context = comment.completion(source, offset);
    if let Some(TransformerCompletion::Name { range: replace }) = &context {
        let has_arguments = source[replace.end..comment.body.end]
            .trim_start_matches([' ', '\t', '\r'])
            .starts_with(['(', '<']);
        let completions = analysis
            .transformers
            .iter()
            .filter(|transformer| {
                fuzzy_completion_score(
                    &format!("@{}", transformer.name),
                    source.get(replace.start..offset).unwrap_or_default(),
                )
                .is_some()
            })
            .map(|transformer| CompletionItem {
                label: format!("@{}", transformer.name),
                kind: Some(CompletionItemKind::FUNCTION),
                detail: Some(transformer.detail.clone()),
                documentation: include_documentation.then(|| {
                    lsp_types::Documentation::MarkupContent(MarkupContent {
                        kind: MarkupKind::Markdown,
                        value: transformer.detail.clone(),
                    })
                }),
                text_edit: Some(lsp_types::CompletionTextEdit::Edit(TextEdit::new(
                    byte_range_with_index(source, replace.clone(), line_index),
                    if has_arguments {
                        format!("@{}", transformer.name)
                    } else {
                        transformer.snippet.clone()
                    },
                ))),
                insert_text_format: Some(if has_arguments {
                    lsp_types::InsertTextFormat::PLAIN_TEXT
                } else {
                    lsp_types::InsertTextFormat::SNIPPET
                }),
                ..Default::default()
            })
            .collect::<Vec<_>>();
        return Some(completions);
    }
    if let Some(items) = schema_completions(
        source,
        offset,
        context.as_ref(),
        &comment,
        analysis,
        line_index,
        schema_context,
    ) {
        return Some(items);
    }
    if let Some(items) = option_completions(
        source,
        context,
        &comment,
        &analysis.transformers,
        line_index,
    ) {
        return Some(items);
    }
    // The embedded region owns completion even in prose and arguments.
    Some(Vec::new())
}

fn completion_prefix(source: &str, range: &std::ops::Range<usize>) -> String {
    source
        .get(range.clone())
        .unwrap_or_default()
        .trim()
        .trim_matches(['\"', '\''])
        .to_owned()
}

/// A path argument without a schema: prefer JSON inputs and the registered
/// source languages of enabled language loaders. Any project file still
/// satisfies the argument when validating it.
fn path_completion_schema(analysis: &crate::Analysis) -> serde_json::Value {
    let active = analysis
        .project
        .as_ref()
        .and_then(|project| project.loader_names.as_ref());
    let mut extensions = std::collections::BTreeSet::from([".json", ".jsonc"]);
    for language in analysis.languages().iter() {
        let id = &language.contribution.id;
        let extension = &language.extension;
        let is_active = |name: &str| active.is_none_or(|active| active.contains(name));
        let installed = analysis
            .project
            .as_ref()
            .and_then(|project| {
                project.shared_revision(&format!(
                    "{}/{extension}/manifest.json",
                    salp_project_config::extension::EXTENSION_ROOT
                ))
            })
            .and_then(|source| ExtensionManifest::parse(&source, extension).ok());
        let applies =
            installed.map_or_else(
                || salp_bundled_extensions::language_loaders(extension, id).any(is_active),
                |manifest| {
                    manifest.contributes.loaders.iter().any(|loader| {
                        loader.language.as_ref() == Some(id) && is_active(&loader.name)
                    })
                },
            );
        if applies {
            extensions.extend(language.contribution.extensions.iter().map(String::as_str));
        }
    }
    serde_json::json!({
        "type": "string",
        "x-salp-reference": { "path": { "base": "document", "extensions": extensions } }
    })
}

static PATH_ANY_FILE: std::sync::LazyLock<serde_json::Value> = std::sync::LazyLock::new(
    || serde_json::json!({ "type": "string", "x-salp-reference": { "path": { "base": "document" } } }),
);

/// The schema of argument `index`, with `path` for a path argument that
/// has none.
fn argument_schema<'a>(
    info: &'a TransformerInfo,
    index: usize,
    path: &'a serde_json::Value,
) -> Option<&'a serde_json::Value> {
    if info.schemas.arguments.is_some() {
        return info.schemas.argument(index);
    }
    (info.arguments.kind == TransformerArgumentKind::Path).then_some(path)
}

fn schema_completions(
    source: &str,
    offset: usize,
    slot: Option<&TransformerCompletion>,
    comment: &TransformerComment,
    analysis: &crate::Analysis,
    line_index: &LineIndex,
    context: Option<(
        &salp_bedrock_catalog::BedrockCatalog,
        Option<&salp_bedrock_catalog::BedrockValidationContext>,
    )>,
) -> Option<Vec<CompletionItem>> {
    let transformers = &analysis.transformers;
    let path_schema;
    let (name, range, value_schema) = match slot? {
        TransformerCompletion::Argument { name, index, range } => {
            let info = transformers.iter().find(|info| info.name == *name)?;
            if info.schemas.arguments.is_some() {
                (name, range, Some(info.schemas.argument(*index)?))
            } else if info.arguments.kind == TransformerArgumentKind::Path {
                path_schema = path_completion_schema(analysis);
                (name, range, Some(&path_schema))
            } else {
                return None;
            }
        }
        TransformerCompletion::Option { name, range } => (name, range, None),
        TransformerCompletion::Value {
            name,
            option,
            range,
        } => {
            let info = transformers.iter().find(|info| info.name == *name)?;
            (name, range, Some(info.schemas.option(option)?))
        }
        TransformerCompletion::Name { .. } => return None,
    };
    let info = transformers.iter().find(|info| info.name == *name)?;
    let prefix = source
        .get(range.start..offset.min(range.end))?
        .trim()
        .trim_matches(['"', '\'']);
    let mut replacement = range.clone();
    if !matches!(slot, Some(TransformerCompletion::Argument { .. })) {
        if value_schema.is_none() {
            extend_option_range(source, comment, &mut replacement, true);
        } else {
            comment.extend_value_range(source, &mut replacement, false);
        }
    }
    let suffix = option_suffix(source, replacement.end);
    let range = byte_range_with_index(source, replacement, line_index);
    let Some(schema) = value_schema else {
        let object = info.schemas.options.as_ref()?;
        let mut items = Vec::new();
        if let Some(properties) = object
            .get("properties")
            .and_then(serde_json::Value::as_object)
        {
            for (name, schema) in properties {
                if fuzzy_completion_score(name, prefix).is_none() {
                    continue;
                }
                items.push(CompletionItem {
                    label: name.clone(),
                    kind: Some(CompletionItemKind::PROPERTY),
                    detail: schema
                        .get("description")
                        .and_then(serde_json::Value::as_str)
                        .map(str::to_owned),
                    text_edit: Some(lsp_types::CompletionTextEdit::Edit(TextEdit::new(
                        range,
                        format!("{name}{suffix}"),
                    ))),
                    ..Default::default()
                });
            }
        }
        return Some(items);
    };
    let is_path = schema.pointer("/x-salp-reference/path").is_some();
    let mut values = std::collections::BTreeMap::new();
    let mut add = |value: &serde_json::Value| {
        if value.is_object() || value.is_array() {
            return;
        }
        let insert = value.to_string();
        let label = value.as_str().map_or_else(|| insert.clone(), str::to_owned);
        values.insert(label, insert);
    };
    if schema.get("type").and_then(serde_json::Value::as_str) == Some("boolean") {
        for value in [
            serde_json::Value::Bool(true),
            serde_json::Value::Bool(false),
        ] {
            if schema.get("const").is_none_or(|fixed| fixed == &value)
                && schema
                    .get("enum")
                    .and_then(serde_json::Value::as_array)
                    .is_none_or(|options| options.contains(&value))
            {
                add(&value);
            }
        }
    } else {
        for value in schema
            .get("enum")
            .and_then(serde_json::Value::as_array)
            .into_iter()
            .flatten()
        {
            add(value);
        }
        if let Some(value) = schema.get("const") {
            add(value);
        }
        if let Some((catalog, context)) = context {
            for value in catalog.inline_schema_values(schema, context) {
                values
                    .entry(value.clone())
                    .or_insert_with(|| serde_json::Value::String(value).to_string());
            }
        }
    }
    // Whoever cuts a long list keeps the best, and says that there are more.
    let query = salp_json::FuzzyQuery::new(prefix);
    let mut values = values
        .into_iter()
        .filter_map(|(label, insert)| Some((query.score(&label)?, label, insert)))
        .collect::<Vec<_>>();
    values.sort_by_key(|(score, ..)| std::cmp::Reverse(*score));
    Some(
        values
            .into_iter()
            .map(|(_, label, insert)| CompletionItem {
                label,
                kind: Some(if is_path {
                    CompletionItemKind::FILE
                } else {
                    CompletionItemKind::VALUE
                }),
                detail: schema
                    .get("description")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_owned),
                text_edit: Some(lsp_types::CompletionTextEdit::Edit(TextEdit::new(
                    range, insert,
                ))),
                ..Default::default()
            })
            .collect(),
    )
}

/// String arguments with a reference schema. A path argument without a
/// schema reads as `path`, for built-ins only when `builtin_paths_only`.
fn directive_references<'a>(
    source: &str,
    comment: TransformerComment,
    transformers: &'a [TransformerInfo],
    path: &'a serde_json::Value,
    builtin_paths_only: bool,
) -> Vec<(String, salp_json::Span, &'a serde_json::Value)> {
    let mut occurrences = Vec::new();
    for statement in comment.parse_recovering(source).statements {
        let Some(info) = transformers
            .iter()
            .find(|info| info.name == statement.identifier)
        else {
            continue;
        };
        for (index, (argument, span)) in statement
            .arguments
            .into_iter()
            .zip(statement.argument_ranges)
            .enumerate()
        {
            let schema = argument_schema(info, index, path).filter(|_| {
                info.schemas.arguments.is_some() || info.builtin || !builtin_paths_only
            });
            let (TransformerArgument::String(value), Some(schema)) = (argument, schema) else {
                continue;
            };
            if schema.get("x-salp-reference").is_some() {
                occurrences.push((value, span, schema));
            }
        }
    }
    occurrences
}

pub(crate) fn directive_links(
    source: &str,
    comment: TransformerComment,
    transformers: &[TransformerInfo],
    line_index: &LineIndex,
    catalog: &salp_bedrock_catalog::BedrockCatalog,
    context: Option<&salp_bedrock_catalog::BedrockValidationContext>,
    uri_for: impl Fn(&str) -> Option<String>,
) -> Vec<lsp_types::DocumentLink> {
    // Any file the argument names gets a link, whatever its extension.
    directive_references(source, comment, transformers, &PATH_ANY_FILE, false)
        .into_iter()
        .filter_map(|(value, span, schema)| {
            let path = catalog
                .inline_schema_reference_paths(schema, &value, context)
                .into_iter()
                .next()?;
            let target = uri_for(&path)?.parse().ok()?;
            Some(lsp_types::DocumentLink {
                range: byte_range_with_index(
                    source,
                    span.start as usize..span.end as usize,
                    line_index,
                ),
                target: Some(target),
                tooltip: None,
                data: None,
            })
        })
        .collect()
}

pub(crate) fn check_directive_paths(
    source: &str,
    transformers: &[TransformerInfo],
    catalog: &salp_bedrock_catalog::BedrockCatalog,
    context: &salp_bedrock_catalog::BedrockValidationContext,
) -> Vec<crate::Finding> {
    let Some(comment) = TransformerComment::discover(source) else {
        return Vec::new();
    };
    // The build needs every file slot's file and a built-in's path, so
    // each one is checked; other path arguments may name later files.
    directive_references(source, comment, transformers, &PATH_ANY_FILE, true)
        .into_iter()
        .filter_map(|(value, span, schema)| {
            if !salp_project_config::extension::is_transformer_file_input(schema) {
                return None;
            }
            catalog
                .inline_schema_reference_paths(schema, &value, Some(context))
                .is_empty()
                .then(|| crate::Finding {
                    range: span.start as usize..span.end as usize,
                    severity: crate::Severity::Error,
                    code: Some("salp.transformer.missing_file".into()),
                    source: Some("salp".into()),
                    message: format!("Transformer input file `{value}` was not found."),
                    ..Default::default()
                })
        })
        .collect()
}

/// Extend `range` from the caret to the end of an option name or a built-in
/// option value. Such a word holds no delimiter, but with a quote or `>`
/// missing the token does: it can reach past the arguments. Keep all of that.
fn extend_option_range(
    source: &str,
    comment: &TransformerComment,
    range: &mut std::ops::Range<usize>,
    key: bool,
) {
    let caret = range.end;
    comment.extend_value_range(source, range, key);
    let mut token = source[range.clone()].chars();
    let closed =
        matches!(token.next(), Some(quote @ ('"' | '\'')) if token.next_back() == Some(quote));
    let rest = &source[caret..range.end];
    if let Some(end) = rest
        .find(['=', ',', '>', '(', ')', '@', '\n', '\r'])
        .or_else(|| rest.find([' ', '\t']).filter(|_| !closed))
    {
        range.end = caret + end;
    }
}

fn option_suffix(source: &str, end: usize) -> &'static str {
    if source[end..].trim_start().starts_with('=') {
        ""
    } else {
        "="
    }
}

fn option_completions(
    source: &str,
    context: Option<TransformerCompletion>,
    comment: &TransformerComment,
    transformers: &[TransformerInfo],
    line_index: &LineIndex,
) -> Option<Vec<CompletionItem>> {
    let (name, replace, option) = match context? {
        TransformerCompletion::Option { name, range } => (name, range, None),
        TransformerCompletion::Value {
            name,
            option,
            range,
        } => (name, range, Some(option)),
        _ => return None,
    };
    let transformer = transformers.iter().find(|item| item.name == name)?;
    if transformer.options.is_empty() {
        return None;
    }
    let current_option = option
        .as_ref()
        .and_then(|option| transformer.options.get(option));
    if option.is_some() && current_option.is_none() {
        return Some(Vec::new());
    }

    let prefix = completion_prefix(source, &replace);
    let mut replace = replace;
    extend_option_range(source, comment, &mut replace, current_option.is_none());
    if let Some(option) = current_option {
        return Some(
            option
                .values
                .iter()
                .filter(|value| fuzzy_completion_score(value, &prefix).is_some())
                .map(|value| CompletionItem {
                    label: value.clone(),
                    kind: Some(CompletionItemKind::VALUE),
                    detail: option.description.clone(),
                    text_edit: Some(lsp_types::CompletionTextEdit::Edit(TextEdit::new(
                        byte_range_with_index(source, replace.clone(), line_index),
                        value.clone(),
                    ))),
                    ..Default::default()
                })
                .collect(),
        );
    }
    let suffix = option_suffix(source, replace.end);
    Some(
        transformer
            .options
            .iter()
            .filter(|(name, _)| fuzzy_completion_score(name, &prefix).is_some())
            .map(|(name, option)| CompletionItem {
                label: name.clone(),
                kind: Some(CompletionItemKind::PROPERTY),
                detail: option.description.clone(),
                text_edit: Some(lsp_types::CompletionTextEdit::Edit(TextEdit::new(
                    byte_range_with_index(source, replace.clone(), line_index),
                    format!("{name}{suffix}"),
                ))),
                ..Default::default()
            })
            .collect(),
    )
}

fn syntax_diagnostic(error: TransformerParseError) -> crate::Finding {
    let message = error.to_string();
    let (subcode, range) = match error {
        TransformerParseError::MissingIdentifier { range } => ("missing_identifier", range),
        TransformerParseError::EmptyArgument { range } => ("empty_argument", range),
        TransformerParseError::UnclosedArguments { range } => ("unclosed_arguments", range),
        TransformerParseError::UnclosedOptions { range } => ("unclosed_options", range),
        TransformerParseError::InvalidOption { range } => ("invalid_option", range),
    };

    crate::Finding {
        range: range.range(),
        severity: crate::Severity::Error,
        code: Some("salp.transformer.syntax".into()),
        source: Some("salp".into()),
        message,
        context: crate::FindingContext {
            syntax_code: Some(format!("salp.transformer.syntax.{subcode}").into()),
            ..Default::default()
        },
        ..Default::default()
    }
}

/// Plugin transformers are only discovered natively; in the browser an
/// unrecognized name may still be a plugin's, so it is not reported there.
const REPORT_UNKNOWN_TRANSFORMERS: bool = cfg!(not(target_arch = "wasm32"));

fn transformer_argument_text(value: &TransformerArgument) -> String {
    match value {
        TransformerArgument::Null => "null".into(),
        TransformerArgument::Bool(value) => value.to_string(),
        TransformerArgument::Number(value) => value.to_string(),
        TransformerArgument::String(value) => value.clone(),
    }
}

/// Syntax plus meaning of the top-level transformer comment: unknown
/// transformers and options, option values outside their choices and missing
/// arguments.
fn append_schema_findings(
    findings: &mut Vec<crate::Finding>,
    source: &std::sync::Arc<str>,
    statement: &salp_json::TransformerStatement,
    info: &TransformerInfo,
) {
    let Some(span) = statement.range else { return };
    for (check, options) in [
        (&info.checks.arguments, false),
        (&info.checks.options, true),
    ] {
        let Some(check) = check else { continue };
        let projection = (|| -> Result<_, salp_json::ProjectionError> {
            let mut builder = salp_json::DocumentBuilder::new(source.clone())?;
            if options {
                builder.object(span)?;
                for (name, value) in &statement.options {
                    let (key_span, value_span) = statement.option_ranges[name];
                    builder.key(name, key_span)?;
                    project_directive_value(&mut builder, value, value_span)?;
                }
            } else {
                builder.array(span)?;
                for (value, span) in statement.arguments.iter().zip(&statement.argument_ranges) {
                    project_directive_value(&mut builder, value, *span)?;
                }
            }
            builder.close()?;
            builder.finish()
        })();
        let Ok(document) = projection else { continue };
        let Some(root) = document.root() else {
            continue;
        };
        for error in check.validate(root) {
            let range = error.span.unwrap_or(span);
            findings.push(crate::Finding {
                range: range.start as usize..range.end as usize,
                severity: match error.severity {
                    salp_json::Severity::Error => crate::Severity::Error,
                    salp_json::Severity::Warning => crate::Severity::Warning,
                },
                code: Some("salp.transformer.schema".into()),
                source: Some("salp".into()),
                message: error.message,
                context: crate::FindingContext {
                    transformer: Some(statement.identifier.clone()),
                    ..Default::default()
                },
                ..Default::default()
            });
        }
    }
}

fn project_directive_value(
    builder: &mut salp_json::DocumentBuilder,
    value: &TransformerArgument,
    span: salp_json::transformer::TextRange,
) -> Result<(), salp_json::ProjectionError> {
    match value {
        TransformerArgument::Null => builder.null(span),
        TransformerArgument::Bool(value) => builder.boolean(*value, span),
        TransformerArgument::Number(value) => builder.number(*value, span),
        TransformerArgument::String(value) => builder.string(value, span),
    }
}

pub(crate) fn transformer_findings(
    source: &str,
    transformers: &[TransformerInfo],
) -> Vec<crate::Finding> {
    let Some(comment) = TransformerComment::discover(source) else {
        return Vec::new();
    };
    transformer_findings_in(source, transformers, comment)
}

pub(crate) fn transformer_findings_in(
    source: &str,
    transformers: &[TransformerInfo],
    comment: TransformerComment,
) -> Vec<crate::Finding> {
    let syntax = comment.parse_recovering(source);
    let statements = syntax.statements;
    let mut diagnostics = syntax
        .errors
        .into_iter()
        .map(syntax_diagnostic)
        .collect::<Vec<_>>();
    let mut schema_source = None;
    for statement in &statements {
        let range = statement.range.map_or(0..0, |range| {
            range.start as usize..(range.end as usize).min(source.len())
        });
        let mut push = |severity, subcode: &str, message: String| {
            diagnostics.push(crate::Finding {
                range: range.clone(),
                severity,
                code: Some(format!("salp.transformer.{subcode}").into()),
                source: Some("salp".into()),
                message,
                context: crate::FindingContext {
                    syntax_code: Some(format!("salp.transformer.{subcode}").into()),
                    transformer: Some(statement.identifier.clone()),
                    ..Default::default()
                },
                ..Default::default()
            });
        };
        let name = statement.identifier.as_str();
        let Some(info) = transformers.iter().find(|info| info.name == name) else {
            if REPORT_UNKNOWN_TRANSFORMERS {
                push(
                    crate::Severity::Warning,
                    "unknown",
                    format!("Unknown transformer `@{name}`."),
                );
            }
            continue;
        };
        for (option, value) in statement
            .options
            .iter()
            .filter(|_| info.schemas.options.is_none())
        {
            match info.options.get(option) {
                None if !info.options.is_empty() => push(
                    crate::Severity::Warning,
                    "unknown_option",
                    format!(
                        "`@{name}` has no option `{option}`. Options: {}.",
                        info.options.keys().cloned().collect::<Vec<_>>().join(", ")
                    ),
                ),
                Some(spec)
                    if !spec.values.is_empty()
                        && !spec.values.contains(&transformer_argument_text(value)) =>
                {
                    push(
                        crate::Severity::Error,
                        "invalid_option_value",
                        format!(
                            "`{option}` must be one of {}.",
                            spec.values
                                .iter()
                                .map(|value| format!("`{value}`"))
                                .collect::<Vec<_>>()
                                .join(", ")
                        ),
                    )
                }
                _ => {}
            }
        }
        let arguments = &info.arguments;
        if info.schemas.arguments.is_none() && arguments.required && statement.arguments.is_empty()
        {
            let what = if arguments.kind == TransformerArgumentKind::Path {
                "a file"
            } else {
                "an argument"
            };
            push(
                crate::Severity::Error,
                "missing_argument",
                format!("`@{name}` needs {what}, e.g. `@{name}(./base.json)`."),
            );
        } else if info.schemas.arguments.is_none()
            && arguments.kind == TransformerArgumentKind::None
            && !statement.arguments.is_empty()
        {
            push(
                crate::Severity::Warning,
                "unexpected_argument",
                format!("`@{name}` takes no arguments."),
            );
        }
        if info.checks.arguments.is_some() || info.checks.options.is_some() {
            append_schema_findings(
                &mut diagnostics,
                // Spans are document offsets, so the text up to the comment
                // end is enough.
                schema_source.get_or_insert_with(|| {
                    source.get(..comment.range.end).unwrap_or(source).into()
                }),
                statement,
                info,
            );
        }
    }
    diagnostics
}

#[test]
fn transformer_name_filters_by_prefix_and_replaces_the_suffix() {
    let source = "/* @omzzz */{}";
    let analysis = crate::Analysis::try_new().unwrap();
    let items = completions(
        &salp_revision::Revision::from(source),
        source.find("zzz").unwrap(),
        &analysis,
        &LineIndex::new(source),
        false,
        None,
    )
    .unwrap();
    let omit = items.iter().find(|item| item.label == "@omit").unwrap();
    let Some(lsp_types::CompletionTextEdit::Edit(edit)) = &omit.text_edit else {
        panic!("missing @omit edit");
    };
    assert_eq!(edit.range.start, Position::new(0, 3));
    assert_eq!(edit.range.end, Position::new(0, 9));
    assert_eq!(edit.new_text, "@omit");
}
