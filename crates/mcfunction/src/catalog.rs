//! Bridge-core mcfunction command schema catalog.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::{Arc, OnceLock};

use salp_bedrock_catalog::BedrockCatalog;
use salp_bedrock_catalog::BedrockSchemaError;
use salp_json::{JsonDocument, JsonNode};
use salp_project_config::{evaluate_requires, RequiresContext};
use thiserror::Error;

#[derive(Debug, Clone, Error)]
pub enum CatalogError {
    #[error(transparent)]
    Bedrock(#[from] BedrockSchemaError),
    #[error("command catalog parse error: {0}")]
    Parse(String),
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub enum ArgumentType {
    Command,
    String,
    Number,
    Boolean,
    Selector,
    Molang,
    BlockState,
    JsonData,
    ScoreData,
    Coordinate,
    Subcommand,
    IntegerRange,
    Custom(Arc<str>),
}

impl ArgumentType {
    #[allow(clippy::should_implement_trait)]
    pub fn from_str(raw: &str) -> Option<Self> {
        Some(match raw {
            "command" => Self::Command,
            "string" => Self::String,
            "number" => Self::Number,
            "boolean" => Self::Boolean,
            "selector" => Self::Selector,
            "molang" => Self::Molang,
            "blockState" => Self::BlockState,
            "jsonData" => Self::JsonData,
            "scoreData" => Self::ScoreData,
            "coordinate" => Self::Coordinate,
            "subcommand" => Self::Subcommand,
            "integerRange" => Self::IntegerRange,
            other if other.starts_with('$') => Self::Custom(other.into()),
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, Default)]
pub struct AdditionalData {
    pub values: Vec<String>,
    pub schema_reference: Option<String>,
    /// Dense index into [`CommandCatalog::schema_references`] for lock-free lookups.
    pub schema_reference_id: Option<u16>,
    /// `salpReference` queries, with the fields of a JSON schema's
    /// `x-salp-reference`. They add project-backed values with their definition
    /// details to the values `schemaReference` supplies, and drive hover.
    pub references: Vec<salp_bedrock_catalog::IndexQuery>,
    /// Dense index into [`CommandCatalog::reference_queries`] for lock-free lookups.
    pub references_id: Option<u16>,
    pub multiple_instances_allowed: Option<String>,
    pub supports_negation: bool,
    pub supports_relative: bool,
    pub completion: Option<CompletionSpec>,
    /// Named fields of a selector's structured value (for example `hasitem`).
    pub fields: Vec<SelectorArgument>,
    /// Schema-backed keys of a structured value (for example score objectives).
    pub key_reference: Option<String>,
    /// Dense index into [`CommandCatalog::schema_references`] for `key_reference`.
    pub key_reference_id: Option<u16>,
    pub value_type: Option<ArgumentType>,
    pub allow_array: bool,
}

/// Declarative completion metadata from the mcfunction command catalog.
///
/// The command implementation deliberately does not manufacture suggestions
/// for primitive or structured arguments.  Those suggestions belong in the
/// vendored schema so a catalog update can change both validation and editor
/// behavior without a Rust code change.
#[derive(Debug, Clone, Default)]
pub struct CompletionSpec {
    pub values: Vec<String>,
    pub label: Option<String>,
    pub detail: Option<String>,
    pub kind: Option<String>,
    pub insert_text: Option<String>,
    pub insert_text_format: Option<String>,
    pub sort_text: Option<String>,
}

impl CompletionSpec {
    /// Values represented by this completion entry. `values` is the
    /// multi-value form; `label` is the single-value form used by snippets
    /// and selector bases.
    pub fn candidate_values(&self) -> Vec<String> {
        if self.values.is_empty() {
            self.label.clone().into_iter().collect()
        } else {
            self.values.clone()
        }
    }

    /// Whether `value` is one of [`Self::candidate_values`], without cloning them.
    pub fn contains_candidate(&self, value: &str) -> bool {
        if self.values.is_empty() {
            self.label.as_deref() == Some(value)
        } else {
            self.values.iter().any(|candidate| candidate == value)
        }
    }
}

#[derive(Debug, Clone)]
pub struct CommandArgument {
    pub argument_name: String,
    pub description: String,
    pub argument_type: ArgumentType,
    pub is_optional: bool,
    pub allow_multiple: bool,
    pub additional: AdditionalData,
}

#[derive(Debug, Clone)]
pub struct Command {
    pub command_name: String,
    pub description: String,
    pub arguments: Vec<CommandArgument>,
}

#[derive(Debug, Clone)]
pub struct SubcommandGroup {
    pub command_name: String,
    pub commands: Vec<Command>,
}

/// Selector fields and command parameters share one catalog descriptor.
pub type SelectorArgument = CommandArgument;

#[derive(Debug, Clone, Default)]
pub struct CommandCatalog {
    /// Read with [`Self::commands`]; add with [`Self::push_command`], which
    /// keeps `by_name` in step.
    commands: Vec<Command>,
    pub command_names: BTreeSet<String>,
    pub selector_arguments: Vec<SelectorArgument>,
    pub subcommands: BTreeMap<String, Vec<Command>>,
    pub type_completions: BTreeMap<String, CompletionSpec>,
    pub selector_completions: Vec<CompletionSpec>,
    /// One borrowed lookup per command word. The index is never iterated
    /// for presentation and each overload list preserves catalog order.
    by_name: HashMap<Box<str>, Vec<u32>>,
    /// Distinct `schemaReference` / `keyReference` strings across the catalog,
    /// indexed by [`AdditionalData::schema_reference_id`] and `key_reference_id`.
    schema_references: Vec<String>,
    /// Distinct non-empty `salpReference` query lists across the catalog,
    /// indexed by [`AdditionalData::references_id`].
    reference_queries: Vec<Vec<salp_bedrock_catalog::IndexQuery>>,
}

static BUNDLED: OnceLock<Result<Arc<CommandCatalog>, CatalogError>> = OnceLock::new();

/// Keep the immutable command document across default/project/seed activation.
/// Filtering remains per context; replacement catalogs never enter this cache.
fn bundled_document() -> Result<JsonNode<'static>, CatalogError> {
    // Uninitialized data remains retryable. A malformed installed document
    // is immutable, so concurrent callers share its parse result.
    static DOCUMENT: OnceLock<Result<JsonDocument, CatalogError>> = OnceLock::new();
    if let Some(document) = DOCUMENT.get() {
        return document_root(document.as_ref().map_err(Clone::clone)?);
    }
    let source = BedrockCatalog::mcfunction_command_data()?;
    let document = DOCUMENT
        .get_or_init(|| parse_catalog(source))
        .as_ref()
        .map_err(Clone::clone)?;
    document_root(document)
}

fn parse_catalog(source: impl Into<Arc<str>>) -> Result<JsonDocument, CatalogError> {
    JsonDocument::parse_strict(source.into(), None)
        .map_err(|error| CatalogError::Parse(error.to_string()))
}

fn document_root(document: &JsonDocument) -> Result<JsonNode<'_>, CatalogError> {
    document
        .root()
        .ok_or_else(|| CatalogError::Parse("empty command catalog".into()))
}

impl CommandCatalog {
    /// Load a replacement command catalog, including declarative selector
    /// fields, completion metadata, and version/experiment requirements.
    pub fn from_jsonc(source: &str, context: &RequiresContext) -> Result<Self, CatalogError> {
        let document = parse_catalog(source)?;
        Self::from_value(document_root(&document)?, context)
    }

    pub fn bundled() -> Result<Arc<Self>, CatalogError> {
        if let Some(catalog) = BUNDLED.get() {
            return catalog.clone();
        }
        salp_bedrock_data::BedrockDataHandle::current()
            .map_err(salp_bedrock_catalog::BedrockSchemaError::from)?;
        BUNDLED
            .get_or_init(|| Self::load_bundled(&RequiresContext::modern_default()).map(Arc::new))
            .clone()
    }

    pub fn for_target_version(target_version: Option<&str>) -> Result<Arc<Self>, CatalogError> {
        let Some(target_version) = target_version else {
            return Self::bundled();
        };
        let mut context = RequiresContext::modern_default();
        context.target_version = Some(target_version.to_owned());
        Self::for_context(&context)
    }

    /// Build the catalog visible for `context`.
    ///
    /// The modern default is the bundled catalog, so callers share that `Arc`
    /// instead of filtering the parsed document again. Any other context still
    /// rebuilds from the cached document; this does not add a second cache.
    pub fn for_context(context: &RequiresContext) -> Result<Arc<Self>, CatalogError> {
        if context == &RequiresContext::modern_default() {
            return Self::bundled();
        }
        Ok(Arc::new(Self::from_value(bundled_document()?, context)?))
    }

    fn load_bundled(context: &RequiresContext) -> Result<Self, CatalogError> {
        Self::from_value(bundled_document()?, context)
    }

    fn from_value(value: JsonNode<'_>, context: &RequiresContext) -> Result<Self, CatalogError> {
        let custom_types = parse_custom_types(value, context);
        let mut catalog = Self {
            type_completions: parse_type_completions(value.get("$completion")),
            selector_completions: parse_completion_specs(
                value
                    .get("$completion")
                    .and_then(|completion| completion.get("selectorBases")),
            ),
            ..Default::default()
        };
        let Some(entries) = value.get("vanilla").and_then(JsonNode::as_array) else {
            return Ok(catalog);
        };

        for entry in entries {
            if !evaluate_requires(entry.get("requires"), context).ok {
                continue;
            }
            catalog.selector_arguments.extend(parse_selector_arguments(
                entry.get("selectorArguments"),
                context,
            ));
            for command in parse_commands(entry.get("commands"), &custom_types, context) {
                catalog.command_names.insert(command.command_name.clone());
                catalog.commands.push(command);
            }
            if let Some(groups) = entry.get("subcommands").and_then(JsonNode::as_array) {
                for group in groups {
                    if !evaluate_requires(group.get("requires"), context).ok {
                        continue;
                    }
                    let Some(name) = group
                        .get("commandName")
                        .and_then(JsonNode::as_str)
                        .map(str::to_owned)
                    else {
                        continue;
                    };
                    let commands = parse_commands(group.get("commands"), &custom_types, context);
                    catalog
                        .subcommands
                        .entry(name)
                        .or_default()
                        .extend(commands);
                }
            }
        }
        filter_subcommand_overloads(&mut catalog.commands, &catalog.subcommands);
        catalog.index_commands();
        catalog.index_references();
        Ok(catalog)
    }

    /// Distinct `schemaReference` and `keyReference` strings in this catalog.
    pub fn schema_references(&self) -> &[String] {
        &self.schema_references
    }

    /// Distinct non-empty `salpReference` query groups in this catalog.
    pub fn reference_queries(&self) -> &[Vec<salp_bedrock_catalog::IndexQuery>] {
        &self.reference_queries
    }

    /// Every command definition, in catalog order.
    pub fn commands(&self) -> &[Command] {
        &self.commands
    }

    /// Add a definition after the catalog's own, and its name.
    pub fn push_command(&mut self, mut command: Command) {
        self.index_command_references(&mut command);
        self.command_names.insert(command.command_name.clone());
        self.by_name
            .entry(command.command_name.as_str().into())
            .or_default()
            .push(self.commands.len() as u32);
        self.commands.push(command);
    }

    fn intern_schema_reference(&mut self, reference: &str) -> Option<u16> {
        if let Some(pos) = self.schema_references.iter().position(|r| r == reference) {
            return u16::try_from(pos).ok();
        }
        let id = u16::try_from(self.schema_references.len()).ok()?;
        self.schema_references.push(reference.to_owned());
        Some(id)
    }

    fn intern_reference_queries(
        &mut self,
        queries: &[salp_bedrock_catalog::IndexQuery],
    ) -> Option<u16> {
        if queries.is_empty() {
            return None;
        }
        if let Some(pos) = self
            .reference_queries
            .iter()
            .position(|existing| existing.as_slice() == queries)
        {
            return u16::try_from(pos).ok();
        }
        let id = u16::try_from(self.reference_queries.len()).ok()?;
        self.reference_queries.push(queries.to_vec());
        Some(id)
    }

    fn index_additional_references(&mut self, additional: &mut AdditionalData) {
        additional.schema_reference_id = additional
            .schema_reference
            .as_deref()
            .and_then(|reference| self.intern_schema_reference(reference));
        additional.key_reference_id = additional
            .key_reference
            .as_deref()
            .and_then(|reference| self.intern_schema_reference(reference));
        additional.references_id = self.intern_reference_queries(&additional.references);
        for field in &mut additional.fields {
            self.index_additional_references(&mut field.additional);
        }
    }

    fn index_command_references(&mut self, command: &mut Command) {
        for argument in &mut command.arguments {
            self.index_additional_references(&mut argument.additional);
        }
    }

    fn index_references(&mut self) {
        self.schema_references.clear();
        self.reference_queries.clear();
        let mut commands = std::mem::take(&mut self.commands);
        for command in &mut commands {
            self.index_command_references(command);
        }
        self.commands = commands;
        let mut selectors = std::mem::take(&mut self.selector_arguments);
        for selector in &mut selectors {
            self.index_additional_references(&mut selector.additional);
        }
        self.selector_arguments = selectors;
        let mut subcommands = std::mem::take(&mut self.subcommands);
        for group in subcommands.values_mut() {
            for command in group {
                self.index_command_references(command);
            }
        }
        self.subcommands = subcommands;
    }

    fn index_commands(&mut self) {
        self.by_name.clear();
        self.by_name.reserve(self.command_names.len());
        for (index, definition) in self.commands.iter().enumerate() {
            self.by_name
                .entry(definition.command_name.as_str().into())
                .or_default()
                .push(index as u32);
        }
    }

    /// Every definition named `name`, in catalog order.
    pub(crate) fn named<'a>(&'a self, name: &str) -> impl Iterator<Item = &'a Command> + 'a {
        self.by_name
            .get(name)
            .map(Vec::as_slice)
            .unwrap_or_default()
            .iter()
            .map(|&at| &self.commands[at as usize])
    }

    /// Nested commands can introduce JSON even when the outer definition
    /// has no JSON slot of its own. Check every overload, including extensions.
    pub(crate) fn may_embed_json(&self, name: &str) -> bool {
        self.named(salp_language_analysis::command_name(name))
            .any(|command| {
                command.arguments.iter().any(|arg| {
                    matches!(
                        arg.argument_type,
                        ArgumentType::JsonData | ArgumentType::Command | ArgumentType::Subcommand
                    )
                })
            })
    }

    pub fn command_definitions(&self, name: &str) -> Vec<&Command> {
        self.named(name).collect()
    }

    /// Overload filtering only needs the first argument. Keep lookup borrowed
    /// so grammar alternatives do not allocate a temporary definition vector.
    pub(crate) fn definitions_for_first<'a, 'n>(
        &'a self,
        command_name: &'n str,
        first: Option<&str>,
    ) -> impl Iterator<Item = &'a Command> + 'n
    where
        'a: 'n,
    {
        let modern = first.filter(|word| !word.is_empty()).is_some_and(|word| {
            self.subcommands_for(command_name)
                .iter()
                .any(|sub| sub.command_name == word)
        });
        self.named(command_name)
            .filter(move |definition| !modern || starts_with_subcommand(definition))
    }

    pub fn subcommands_for(&self, base: &str) -> &[Command] {
        self.subcommands.get(base).map(Vec::as_slice).unwrap_or(&[])
    }

    pub fn all_command_names(&self) -> impl Iterator<Item = &str> {
        self.command_names.iter().map(String::as_str)
    }

    pub fn completion_for_type(&self, argument_type: &ArgumentType) -> Option<&CompletionSpec> {
        if let ArgumentType::Custom(name) = argument_type {
            let normalized = name.trim_start_matches('$');
            return self
                .type_completions
                .get(normalized)
                .or_else(|| self.type_completions.get(name.as_ref()));
        }
        let key = match argument_type {
            ArgumentType::Command => "command",
            ArgumentType::String => "string",
            ArgumentType::Number => "number",
            ArgumentType::Boolean => "boolean",
            ArgumentType::Selector => "selector",
            ArgumentType::Molang => "molang",
            ArgumentType::BlockState => "blockState",
            ArgumentType::JsonData => "jsonData",
            ArgumentType::ScoreData => "scoreData",
            ArgumentType::Coordinate => "coordinate",
            ArgumentType::Subcommand => "subcommand",
            ArgumentType::IntegerRange => "integerRange",
            ArgumentType::Custom(_) => unreachable!("custom completion handled above"),
        };
        self.type_completions.get(key)
    }
}

fn starts_with_subcommand(command: &Command) -> bool {
    command
        .arguments
        .first()
        .is_some_and(|arg| matches!(arg.argument_type, ArgumentType::Subcommand))
}

/// Drop legacy overloads for commands that also expose a subcommand-chain form.
///
/// When the catalog includes subcommands for a base command and at least one
/// overload starts with a `subcommand` argument, remove sibling overloads that
/// begin with a different leading argument type (e.g. legacy selector-first
/// `execute` vs modern subcommand-first `execute`).
fn filter_subcommand_overloads(
    commands: &mut Vec<Command>,
    subcommands: &BTreeMap<String, Vec<Command>>,
) {
    for base in subcommands.keys() {
        let has_subcommand_chain = commands
            .iter()
            .any(|command| command.command_name == *base && starts_with_subcommand(command));
        if !has_subcommand_chain {
            continue;
        }
        commands.retain(|command| {
            if command.command_name != *base {
                return true;
            }
            starts_with_subcommand(command)
        });
    }
}

fn parse_custom_types(
    value: JsonNode<'_>,
    context: &RequiresContext,
) -> BTreeMap<String, Vec<CommandArgument>> {
    let mut out = BTreeMap::new();
    let Some(map) = value.get("$customTypes").and_then(JsonNode::as_object) else {
        return out;
    };
    for (name, args) in map {
        out.insert(
            name.to_owned(),
            args.as_array()
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|item| parse_argument(item, context))
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default(),
        );
    }
    out
}

fn parse_type_completions(value: Option<JsonNode<'_>>) -> BTreeMap<String, CompletionSpec> {
    value
        .and_then(|value| value.get("types"))
        .and_then(JsonNode::as_object)
        .map(|types| {
            types
                .iter()
                .filter_map(|(name, value)| {
                    parse_completion_spec(value).map(|spec| (name.to_owned(), spec))
                })
                .collect()
        })
        .unwrap_or_default()
}

fn parse_completion_specs(value: Option<JsonNode<'_>>) -> Vec<CompletionSpec> {
    value
        .and_then(JsonNode::as_array)
        .map(|items| items.iter().filter_map(parse_completion_spec).collect())
        .unwrap_or_default()
}

fn parse_completion_spec(value: JsonNode<'_>) -> Option<CompletionSpec> {
    let values: Vec<String> = value
        .get("values")
        .and_then(JsonNode::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(JsonNode::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let label = value
        .get("label")
        .and_then(JsonNode::as_str)
        .map(str::to_owned);
    let detail = value
        .get("detail")
        .and_then(JsonNode::as_str)
        .map(str::to_owned);
    let kind = value
        .get("kind")
        .and_then(JsonNode::as_str)
        .map(str::to_owned);
    let insert_text = value
        .get("insertText")
        .and_then(JsonNode::as_str)
        .map(str::to_owned);
    let insert_text_format = value
        .get("insertTextFormat")
        .and_then(JsonNode::as_str)
        .map(str::to_owned);
    let sort_text = value
        .get("sortText")
        .and_then(JsonNode::as_str)
        .map(str::to_owned);
    if values.is_empty()
        && label.is_none()
        && detail.is_none()
        && kind.is_none()
        && insert_text.is_none()
        && insert_text_format.is_none()
        && sort_text.is_none()
    {
        return None;
    }
    Some(CompletionSpec {
        values,
        label,
        detail,
        kind,
        insert_text,
        insert_text_format,
        sort_text,
    })
}

fn parse_commands(
    value: Option<JsonNode<'_>>,
    custom_types: &BTreeMap<String, Vec<CommandArgument>>,
    context: &RequiresContext,
) -> Vec<Command> {
    let Some(items) = value.and_then(JsonNode::as_array) else {
        return Vec::new();
    };
    items
        .iter()
        .filter(|item| evaluate_requires(item.get("requires"), context).ok)
        .filter_map(|item| {
            let command_name = item.get("commandName")?.as_str()?.to_owned();
            let description = item
                .get("description")
                .and_then(JsonNode::as_str)
                .unwrap_or_default()
                .to_owned();
            let arguments = expand_arguments(item.get("arguments"), custom_types, context);
            Some(Command {
                command_name,
                description,
                arguments,
            })
        })
        .collect()
}

fn expand_arguments(
    value: Option<JsonNode<'_>>,
    custom_types: &BTreeMap<String, Vec<CommandArgument>>,
    context: &RequiresContext,
) -> Vec<CommandArgument> {
    let Some(items) = value.and_then(JsonNode::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in items {
        let Some(argument) = parse_argument(item, context) else {
            continue;
        };
        if let ArgumentType::Custom(name) = &argument.argument_type {
            if let Some(replacement) = custom_types.get(name.trim_start_matches('$')) {
                for template in replacement {
                    let mut cloned = template.clone();
                    if argument.argument_name.is_empty() {
                        cloned.argument_name = argument.argument_name.clone();
                    }
                    if argument.description.is_empty() {
                        cloned.description = argument.description.clone();
                    }
                    cloned.is_optional = argument.is_optional;
                    cloned.allow_multiple = argument.allow_multiple;
                    if argument.additional.values.is_empty() {
                        cloned.additional = argument.additional.clone();
                    }
                    out.push(cloned);
                }
                continue;
            }
        }
        out.push(argument);
    }
    out
}

fn parse_selector_arguments(
    value: Option<JsonNode<'_>>,
    context: &RequiresContext,
) -> Vec<SelectorArgument> {
    let Some(items) = value.and_then(JsonNode::as_array) else {
        return Vec::new();
    };
    items
        .iter()
        .filter(|item| evaluate_requires(item.get("requires"), context).ok)
        .filter_map(|item| {
            let argument_name = item.get("argumentName")?.as_str()?.to_owned();
            let description = item
                .get("description")
                .and_then(JsonNode::as_str)
                .unwrap_or_default()
                .to_owned();
            let raw_type = item.get("type")?.as_str()?;
            let argument_type = ArgumentType::from_str(raw_type)?;
            Some(SelectorArgument {
                is_optional: false,
                allow_multiple: false,
                argument_name,
                description,
                argument_type,
                additional: parse_additional(item.get("additionalData"), context),
            })
        })
        .collect()
}

fn parse_argument(value: JsonNode<'_>, context: &RequiresContext) -> Option<CommandArgument> {
    let raw_type = value.get("type")?.as_str()?;
    let argument_type = ArgumentType::from_str(raw_type)?;
    Some(CommandArgument {
        argument_name: value
            .get("argumentName")
            .and_then(JsonNode::as_str)
            .unwrap_or_default()
            .to_owned(),
        description: value
            .get("description")
            .and_then(JsonNode::as_str)
            .unwrap_or_default()
            .to_owned(),
        argument_type,
        is_optional: value
            .get("isOptional")
            .and_then(JsonNode::as_bool)
            .unwrap_or(false),
        allow_multiple: value
            .get("allowMultiple")
            .and_then(JsonNode::as_bool)
            .unwrap_or(false),
        additional: parse_additional(value.get("additionalData"), context),
    })
}

/// A single query or an array of them. Malformed declarations are skipped
/// like other malformed optional metadata in this catalog.
fn parse_references(value: Option<JsonNode<'_>>) -> Vec<salp_bedrock_catalog::IndexQuery> {
    let Some(value) = value else {
        return Vec::new();
    };
    let items: Vec<JsonNode<'_>> = match value.as_array() {
        Some(items) => items.iter().collect(),
        None => vec![value],
    };
    items
        .into_iter()
        .filter_map(|item| salp_json::from_node::<salp_bedrock_catalog::IndexQuery>(item).ok())
        .filter(|query| {
            query.provider.is_none()
                && query.path.is_none()
                && !query.kind.is_empty()
                && !query.key.is_empty()
        })
        .collect()
}

fn parse_additional(value: Option<JsonNode<'_>>, context: &RequiresContext) -> AdditionalData {
    let Some(value) = value else {
        return AdditionalData::default();
    };
    AdditionalData {
        references: parse_references(value.get("salpReference")),
        references_id: None,
        values: value
            .get("values")
            .and_then(JsonNode::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(JsonNode::as_str)
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default(),
        schema_reference: value
            .get("schemaReference")
            .and_then(JsonNode::as_str)
            .map(str::to_owned),
        schema_reference_id: None,
        multiple_instances_allowed: value
            .get("multipleInstancesAllowed")
            .and_then(JsonNode::as_str)
            .map(str::to_owned),
        supports_negation: value
            .get("supportsNegation")
            .and_then(JsonNode::as_bool)
            .unwrap_or(false),
        supports_relative: value
            .get("supportsRelative")
            .and_then(JsonNode::as_bool)
            .unwrap_or(false),
        completion: value.get("completion").and_then(parse_completion_spec),
        fields: parse_selector_arguments(value.get("fields"), context),
        key_reference: value
            .get("keyReference")
            .and_then(JsonNode::as_str)
            .map(str::to_owned),
        key_reference_id: None,
        value_type: value
            .get("valueType")
            .and_then(JsonNode::as_str)
            .and_then(ArgumentType::from_str),
        allow_array: value
            .get("allowArray")
            .and_then(JsonNode::as_bool)
            .unwrap_or(false),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use salp_project_config::RequiresContext;

    #[test]
    fn bundled_catalog_loads() {
        let catalog = CommandCatalog::bundled().expect("catalog");
        assert!(catalog.commands.len() > 100);
        assert!(catalog.command_names.contains("say"));
        assert!(catalog.command_names.contains("execute"));
    }

    #[test]
    fn named_lookup_matches_a_catalog_scan_in_order() {
        let catalog = CommandCatalog::bundled().expect("catalog");
        let scan = |catalog: &CommandCatalog, name: &str| {
            catalog
                .commands()
                .iter()
                .filter(|command| command.command_name == name)
                .map(|command| command as *const Command)
                .collect::<Vec<_>>()
        };
        let lookup = |catalog: &CommandCatalog, name: &str| {
            catalog
                .command_definitions(name)
                .into_iter()
                .map(|command| command as *const Command)
                .collect::<Vec<_>>()
        };
        for name in catalog
            .command_names
            .iter()
            .map(String::as_str)
            .chain(["", "zz", "a"])
        {
            assert_eq!(lookup(&catalog, name), scan(&catalog, name), "{name}");
        }

        // Pushed definitions follow the catalog's own, and new names are
        // found too.
        let mut extended = catalog.as_ref().clone();
        let mut extra = extended.command_definitions("say")[0].clone();
        extra.description = "pushed".into();
        extended.push_command(extra.clone());
        extra.command_name = "aaa_new".into();
        extended.push_command(extra.clone());
        extra.command_name = "zzz_new".into();
        extended.push_command(extra);
        for name in ["say", "aaa_new", "zzz_new", "execute"] {
            assert_eq!(lookup(&extended, name), scan(&extended, name), "{name}");
        }
        assert_eq!(
            extended
                .command_definitions("say")
                .last()
                .unwrap()
                .description,
            "pushed"
        );
        assert!(extended.command_names.contains("aaa_new"));
    }

    #[test]
    fn modern_default_context_reuses_the_bundled_catalog() {
        let bundled = CommandCatalog::bundled().expect("catalog");
        let modern =
            CommandCatalog::for_context(&RequiresContext::modern_default()).expect("catalog");
        assert!(Arc::ptr_eq(&bundled, &modern));
        let legacy = CommandCatalog::for_context(&RequiresContext::with_target_version("1.19.0"))
            .expect("catalog");
        assert!(!Arc::ptr_eq(&bundled, &legacy));
        let legacy_again =
            CommandCatalog::for_context(&RequiresContext::with_target_version("1.19.0"))
                .expect("catalog");
        assert!(!Arc::ptr_eq(&legacy, &legacy_again));
    }

    #[test]
    fn selector_candidate_lookup_matches_owned_values() {
        let catalog = CommandCatalog::bundled().expect("catalog");
        for completion in &catalog.selector_completions {
            let owned = completion.candidate_values();
            for value in &owned {
                assert!(completion.contains_candidate(value), "{value}");
            }
            assert!(!completion.contains_candidate("not-a-selector-base"));
        }
        assert!(catalog
            .selector_completions
            .iter()
            .any(|completion| completion.contains_candidate("@s")));
    }

    #[test]
    fn bundled_document_is_shared_without_sharing_context_filters() {
        let document = bundled_document().expect("command document");
        let legacy = CommandCatalog::for_target_version(Some("1.21.130")).unwrap();
        let stable = CommandCatalog::for_target_version(Some("1.26.50")).unwrap();
        let bds = CommandCatalog::for_context(&RequiresContext {
            target_version: Some("1.26.50".into()),
            bds_project: Some(true),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(document, bundled_document().unwrap(), "one shared document");
        assert!(!stable.command_definitions("packstack").is_empty());
        assert!(!bds.command_definitions("serveridentity").is_empty());
        // Creating another context cannot change an earlier filtered view.
        assert!(legacy.command_definitions("packstack").is_empty());
        assert!(stable.command_definitions("serveridentity").is_empty());
    }

    #[test]
    fn replacement_documents_do_not_enter_the_bundled_cache() {
        let replacement = r#"{"vanilla":[{"commands":[{"commandName":"custom_startup_command","description":"test","arguments":[]}]}]}"#;
        let context = RequiresContext::modern_default();
        let custom = CommandCatalog::from_jsonc(replacement, &context).unwrap();
        assert!(custom.command_names.contains("custom_startup_command"));
        assert!(!CommandCatalog::for_context(&context)
            .unwrap()
            .command_names
            .contains("custom_startup_command"));
        assert!(CommandCatalog::from_jsonc("invalid", &context).is_err());
        assert!(CommandCatalog::from_jsonc(replacement, &context)
            .unwrap()
            .command_names
            .contains("custom_startup_command"));
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn missing_data_does_not_poison_command_document() {
        const CHILD: &str = "SALP_TEST_COMMAND_DOCUMENT_RETRY";
        if std::env::var_os(CHILD).is_some() {
            let context = RequiresContext::modern_default();
            assert!(CommandCatalog::for_context(&context).is_err());
            assert!(CommandCatalog::bundled().is_err());
            let data = salp_bedrock_data::checkout::bundle().unwrap();
            salp_bedrock_data::initialize_bedrock_data(data).unwrap();
            assert!(CommandCatalog::for_context(&context)
                .unwrap()
                .command_names
                .contains("say"));
            assert!(CommandCatalog::bundled()
                .unwrap()
                .command_names
                .contains("say"));
            return;
        }
        // A subprocess starts with empty process-wide data/catalog caches.
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "catalog::tests::missing_data_does_not_poison_command_document",
            ])
            .env(CHILD, "1")
            .env(
                "SALP_BEDROCK_DATA",
                std::env::temp_dir()
                    .join(format!("salp-missing-command-data-{}", std::process::id())),
            )
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[test]
    fn tellraw_json_argument_exposes_its_schema_reference() {
        let catalog = CommandCatalog::bundled().expect("catalog");
        let argument = catalog
            .command_definitions("tellraw")
            .into_iter()
            .find_map(|command| command.arguments.get(1))
            .expect("tellraw raw JSON argument");
        assert!(matches!(argument.argument_type, ArgumentType::JsonData));
        assert_eq!(
            argument.additional.schema_reference.as_deref(),
            Some("/data/packages/minecraftBedrock/schema/general/tellraw.json")
        );
    }

    #[test]
    fn expands_custom_coordinates() {
        let catalog = CommandCatalog::bundled().expect("catalog");
        let tp = catalog
            .command_definitions("tp")
            .into_iter()
            .find(|command| command.arguments.len() >= 3)
            .expect("tp command");
        let coords = tp
            .arguments
            .iter()
            .filter(|arg| matches!(arg.argument_type, ArgumentType::Coordinate))
            .count();
        assert!(coords >= 3, "expected expanded coordinates, got {coords}");
    }

    #[test]
    fn subcommand_overloads_drop_legacy_leading_shapes() {
        let modern =
            CommandCatalog::for_context(&RequiresContext::modern_default()).expect("catalog");
        let legacy = CommandCatalog::for_context(&RequiresContext {
            target_version: Some("1.19.0".into()),
            ..Default::default()
        })
        .expect("catalog");

        let modern_execute = modern
            .command_definitions("execute")
            .iter()
            .filter(|command| starts_with_subcommand(command))
            .count();
        let legacy_execute = legacy
            .command_definitions("execute")
            .iter()
            .filter(|command| !starts_with_subcommand(command))
            .count();

        assert!(
            modern_execute >= 1,
            "expected subcommand-chain execute definitions"
        );
        assert!(legacy_execute >= 1, "expected legacy execute definitions");
        assert_eq!(modern_execute, modern.command_definitions("execute").len());
    }

    #[test]
    fn a_missing_target_version_knows_the_commands_of_the_latest_stable() {
        let pauses = |catalog: &CommandCatalog| {
            catalog.command_definitions("time").iter().any(|command| {
                command.arguments[0]
                    .additional
                    .values
                    .contains(&"pause".into())
            })
        };
        assert!(pauses(&CommandCatalog::for_target_version(None).unwrap()));
        assert!(pauses(
            &CommandCatalog::for_context(&RequiresContext::default()).unwrap()
        ));
    }

    #[test]
    fn refreshed_commands_obey_target_versions() {
        let stable = CommandCatalog::for_target_version(Some("1.26.50")).unwrap();
        let poi = CommandCatalog::for_context(&RequiresContext {
            target_version: Some("1.26.50".into()),
            experimental_gameplay: BTreeMap::from([("pointsOfInterest".into(), true)]),
            ..Default::default()
        })
        .unwrap();
        assert!(poi
            .command_definitions("locate")
            .iter()
            .any(|command| command.arguments[0]
                .additional
                .values
                .contains(&"poi".into())));
        assert!(!stable
            .command_definitions("time")
            .iter()
            .any(|command| command.arguments[0]
                .additional
                .values
                .contains(&"pause".into())));
        let preview = CommandCatalog::for_target_version(Some("1.26.60")).unwrap();
        let next = CommandCatalog::for_target_version(Some("1.26.70")).unwrap();
        for (command, argument) in [("locate", "poi"), ("gamerule", "invisiblearmor")] {
            assert!(!preview
                .command_definitions(command)
                .iter()
                .any(|definition| {
                    definition.arguments[0]
                        .additional
                        .values
                        .iter()
                        .any(|value| value == argument)
                }));
            assert!(next.command_definitions(command).iter().any(|definition| {
                definition.arguments[0]
                    .additional
                    .values
                    .iter()
                    .any(|value| value == argument)
            }));
        }
        assert!(preview
            .command_definitions("time")
            .iter()
            .any(|command| command.arguments[0]
                .additional
                .values
                .contains(&"pause".into())));
        assert!(preview
            .command_definitions("time")
            .iter()
            .any(|command| command.arguments[0]
                .additional
                .values
                .contains(&"of".into())));
    }
}
