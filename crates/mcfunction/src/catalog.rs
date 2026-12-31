//! The command catalog a project sees: the bundle's flat table and one bit per
//! command its target version, experiments and packs allow.

use std::ops::Range;

use crate::table::{extra, field, Column, Table, Values, NONE};
use salp_bedrock_catalog::{BedrockSchemaError, IndexQuery};
use salp_json::JsonDocument;
use salp_project_config::{evaluate_requires, RequiresContext};
use thiserror::Error;

#[derive(Debug, Clone, Error)]
pub enum CatalogError {
    #[error(transparent)]
    Bedrock(#[from] BedrockSchemaError),
    #[error("command catalog parse error: {0}")]
    Parse(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum ArgumentType<'a> {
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
    /// A `$name` the catalog does not define.
    Custom(&'a str),
}

/// The catalog's types by name; tables store the index.
pub(crate) const TYPES: [(&str, ArgumentType<'static>); 12] = [
    ("command", ArgumentType::Command),
    ("string", ArgumentType::String),
    ("number", ArgumentType::Number),
    ("boolean", ArgumentType::Boolean),
    ("selector", ArgumentType::Selector),
    ("molang", ArgumentType::Molang),
    ("blockState", ArgumentType::BlockState),
    ("jsonData", ArgumentType::JsonData),
    ("scoreData", ArgumentType::ScoreData),
    ("coordinate", ArgumentType::Coordinate),
    ("subcommand", ArgumentType::Subcommand),
    ("integerRange", ArgumentType::IntegerRange),
];

impl<'a> ArgumentType<'a> {
    pub(crate) fn parse(raw: &'a str) -> Option<Self> {
        match TYPES.iter().find(|(name, _)| *name == raw) {
            Some(&(_, found)) => Some(found),
            None => raw.starts_with('$').then_some(Self::Custom(raw)),
        }
    }

    /// The type's name in the catalog.
    pub fn name(self) -> &'a str {
        match self {
            Self::Custom(name) => name,
            _ => TYPES
                .iter()
                .find(|(_, found)| *found == self)
                .map_or("", |(name, _)| name),
        }
    }
}

/// Bits of an argument's type field above the type's index.
pub(crate) mod flags {
    pub(crate) const OPTIONAL: u16 = 1 << 8;
    pub(crate) const MULTIPLE: u16 = 1 << 9;
    pub(crate) const NEGATION: u16 = 1 << 10;
    pub(crate) const RELATIVE: u16 = 1 << 11;
    pub const ARRAY: u16 = 1 << 12;
}

/// Every command a context allows: a table and which of its rows exist.
#[derive(Debug, Clone)]
pub struct CommandCatalog {
    table: Table,
    /// Which conditions hold.
    conditions: Box<[u64]>,
    /// Which commands and subcommands exist.
    commands: Box<[u64]>,
    /// Where the subcommands start.
    subcommands: usize,
    queries: Box<[Vec<IndexQuery>]>,
}

/// The bundle artifact the catalog is read from.
pub(crate) const COMMANDS: &str = "commands.bin";

fn bits(count: usize, set: impl Fn(usize) -> bool) -> Box<[u64]> {
    let mut words = vec![0; count.div_ceil(64)].into_boxed_slice();
    for at in (0..count).filter(|&at| set(at)) {
        words[at / 64] |= 1 << (at % 64);
    }
    words
}

fn bit(words: &[u64], at: usize) -> bool {
    words[at / 64] >> (at % 64) & 1 != 0
}

impl CommandCatalog {
    fn new(table: Table, context: &RequiresContext) -> Result<Self, CatalogError> {
        let mut failure = None;
        let conditions = bits(table.rows(Column::Conditions), |at| {
            table
                .list(table.get(Column::Conditions, at, 0))
                .all(
                    |requires| match JsonDocument::parse_strict(requires, None) {
                        Ok(requires) => evaluate_requires(requires.root(), context).ok,
                        Err(_) => false,
                    },
                )
        });
        let queries = (0..table.rows(Column::Queries))
            .map(|at| {
                let queries = table.string(table.get(Column::Queries, at, 0));
                serde_json::from_str(queries).unwrap_or_else(|error| {
                    failure = Some(CatalogError::Parse(error.to_string()));
                    Vec::new()
                })
            })
            .collect();
        if let Some(failure) = failure {
            return Err(failure);
        }
        let rows = table.rows(Column::Commands);
        let mut catalog = Self {
            commands: bits(rows, |row| {
                let condition = table.get(Column::Commands, row, 4);
                bit(&conditions, usize::from(condition))
            }),
            subcommands: (0..rows)
                .find(|&row| table.get(Column::Commands, row, 5) != NONE)
                .unwrap_or(rows),
            table,
            conditions,
            queries,
        };
        catalog.drop_legacy_overloads();
        Ok(catalog)
    }

    /// Drop legacy overloads for commands that also expose a subcommand-chain form.
    ///
    /// When the catalog includes subcommands for a base command and at least one
    /// overload starts with a `subcommand` argument, hide sibling overloads that
    /// begin with a different leading argument type (e.g. legacy selector-first
    /// `execute` vs modern subcommand-first `execute`).
    fn drop_legacy_overloads(&mut self) {
        for group in 0..self.table.rows(Column::Groups) {
            let condition = self.table.get(Column::Groups, group, 1);
            if !bit(&self.conditions, usize::from(condition)) {
                continue;
            }
            let base = self.table.get(Column::Groups, group, 0);
            let overloads = self.run(base, 1);
            if !overloads.clone().any(Command::starts_with_subcommand) {
                continue;
            }
            let legacy: Vec<usize> = overloads
                .enumerate_rows()
                .filter(|(_, command)| !command.starts_with_subcommand())
                .map(|(row, _)| row)
                .collect();
            for row in legacy {
                self.commands[row / 64] &= !(1 << (row % 64));
            }
        }
    }

    #[inline]
    fn visible(&self, rows: Range<usize>) -> Commands<'_> {
        Commands {
            catalog: self,
            first: rows.start,
            rows: &self.table.columns().commands[rows],
        }
    }

    /// The commands (`first` 1) or subcommands (`first` 3) of a name.
    #[inline]
    fn run(&self, name: u16, first: usize) -> Commands<'_> {
        let Some(name) = self.table.columns().names.get(usize::from(name)) else {
            return self.visible(0..0);
        };
        let start = usize::from(field(name, first));
        self.visible(start..start + usize::from(field(name, first + 1)))
    }

    /// The subcommands called `name` of a base, both rows of `Names`.
    #[inline]
    fn subcommands_of_name(&self, base: u16, name: u16) -> impl Iterator<Item = Command<'_>> {
        self.run(name, 3)
            .filter(move |command| field(command.row, 5) == base)
    }

    #[inline]
    fn arguments(&self, first: u16, count: u16) -> Arguments<'_> {
        let first = usize::from(first);
        Arguments {
            catalog: self,
            rows: &self.table.columns().arguments[first..first + usize::from(count)],
        }
    }

    fn completion(&self, row: u16) -> CompletionSpec<'_> {
        CompletionSpec {
            table: &self.table,
            row: usize::from(row),
        }
    }
}

/// The definitions of a range of rows that exist.
#[derive(Clone)]
struct Commands<'a> {
    catalog: &'a CommandCatalog,
    /// The number of the first of `rows`.
    first: usize,
    rows: &'a [[u8; 12]],
}

impl<'a> Commands<'a> {
    /// The commands with the numbers of their rows.
    fn enumerate_rows(mut self) -> impl Iterator<Item = (usize, Command<'a>)> {
        std::iter::from_fn(move || {
            let command = self.next()?;
            Some((self.first - 1, command))
        })
    }
}

impl<'a> Iterator for Commands<'a> {
    type Item = Command<'a>;

    #[inline]
    fn next(&mut self) -> Option<Command<'a>> {
        let catalog = self.catalog;
        while let Some((row, rest)) = self.rows.split_first() {
            let at = self.first;
            self.rows = rest;
            self.first += 1;
            if bit(&catalog.commands, at) {
                return Some(Command { catalog, row });
            }
        }
        None
    }
}

/// One definition of a command or subcommand.
#[derive(Clone, Copy)]
pub struct Command<'a> {
    catalog: &'a CommandCatalog,
    row: &'a [u8; 12],
}

impl PartialEq for Command<'_> {
    fn eq(&self, other: &Self) -> bool {
        std::ptr::eq(self.row, other.row)
    }
}

impl std::fmt::Debug for Command<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}{:?}", self.name(), self.arguments())
    }
}

impl<'a> Command<'a> {
    pub fn name(self) -> &'a str {
        let table = &self.catalog.table;
        table.string(field(
            &table.columns().names[usize::from(field(self.row, 0))],
            0,
        ))
    }

    pub fn description(self) -> &'a str {
        self.catalog.table.string(field(self.row, 1))
    }

    #[inline]
    pub fn arguments(self) -> Arguments<'a> {
        self.catalog
            .arguments(field(self.row, 2), field(self.row, 3))
    }

    #[inline]
    pub(crate) fn starts_with_subcommand(self) -> bool {
        self.arguments()
            .get(0)
            .is_some_and(|argument| argument.argument_type() == ArgumentType::Subcommand)
    }
}

/// The arguments of one definition, in order.
#[derive(Clone, Copy)]
pub struct Arguments<'a> {
    catalog: &'a CommandCatalog,
    rows: &'a [[u8; 8]],
}

impl<'a> Arguments<'a> {
    pub fn len(self) -> usize {
        self.rows.len()
    }

    pub fn is_empty(self) -> bool {
        self.rows.is_empty()
    }

    #[inline]
    pub fn get(self, index: usize) -> Option<CommandArgument<'a>> {
        let catalog = self.catalog;
        self.rows
            .get(index)
            .map(|row| CommandArgument { catalog, row })
    }

    #[inline]
    pub fn iter(self) -> impl Iterator<Item = CommandArgument<'a>> + Clone {
        let catalog = self.catalog;
        self.rows
            .iter()
            .map(move |row| CommandArgument { catalog, row })
    }
}

impl std::fmt::Debug for Arguments<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_list().entries(self.iter()).finish()
    }
}

/// The arguments of selectors, or the named fields of one's structured value
/// (for example `hasitem`). Unlike a command's, each has its own condition.
#[derive(Clone, Copy)]
pub struct Fields<'a>(Arguments<'a>);

impl<'a> Fields<'a> {
    pub fn iter(self) -> impl Iterator<Item = CommandArgument<'a>> + Clone {
        self.0.iter().filter(|argument| argument.exists())
    }

    pub fn is_empty(self) -> bool {
        self.iter().next().is_none()
    }

    /// The first field called `name`, with a number no other field has.
    pub(crate) fn find(self, name: &str) -> Option<(usize, CommandArgument<'a>)> {
        let columns = self.0.catalog.table.columns();
        let mut fields = self.0.iter().enumerate();
        fields.find(|(_, field)| columns.is(field.field(0), name) && field.exists())
    }
}

/// An argument of a command, or of a selector: they share one descriptor.
#[derive(Clone, Copy)]
pub struct CommandArgument<'a> {
    catalog: &'a CommandCatalog,
    row: &'a [u8; 8],
}

impl PartialEq for CommandArgument<'_> {
    fn eq(&self, other: &Self) -> bool {
        std::ptr::eq(self.row, other.row)
    }
}

impl std::fmt::Debug for CommandArgument<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{:?}: {:?}", self.name(), self.argument_type())
    }
}

impl<'a> CommandArgument<'a> {
    #[inline]
    fn field(self, field: usize) -> u16 {
        self::field(self.row, field)
    }

    fn flag(self, flag: u16) -> bool {
        self.field(2) & flag != 0
    }

    /// Whether a type and texts are all the catalog says about this.
    #[inline]
    pub(crate) fn is_plain(self) -> bool {
        self.field(3) == 0
    }

    #[inline]
    fn extra(self, field: usize) -> u16 {
        self::field(
            &self.catalog.table.columns().extras[usize::from(self.field(3))],
            field,
        )
    }

    fn exists(self) -> bool {
        bit(
            &self.catalog.conditions,
            usize::from(self.extra(extra::CONDITION)),
        )
    }

    pub fn name(self) -> &'a str {
        self.catalog.table.string(self.field(0))
    }

    pub fn description(self) -> &'a str {
        self.catalog.table.string(self.field(1))
    }

    #[inline]
    pub fn argument_type(self) -> ArgumentType<'a> {
        match TYPES.get(usize::from(self.field(2) & 0xff)) {
            Some(&(_, found)) => found,
            None => self.custom_type(),
        }
    }

    #[cold]
    fn custom_type(self) -> ArgumentType<'a> {
        let name = self.extra(extra::CUSTOM);
        ArgumentType::Custom(self.catalog.table.maybe_string(name).unwrap_or_default())
    }

    pub fn is_optional(self) -> bool {
        self.flag(flags::OPTIONAL)
    }

    pub(crate) fn allow_multiple(self) -> bool {
        self.flag(flags::MULTIPLE)
    }

    pub(crate) fn supports_negation(self) -> bool {
        self.flag(flags::NEGATION)
    }

    pub(crate) fn supports_relative(self) -> bool {
        self.flag(flags::RELATIVE)
    }

    pub(crate) fn allow_array(self) -> bool {
        self.flag(flags::ARRAY)
    }

    #[inline]
    pub fn values(self) -> Values<'a> {
        let list = match self.is_plain() {
            true => 0,
            false => self.extra(extra::VALUES),
        };
        self.catalog.table.list(list)
    }

    fn reference(self, field: usize) -> Option<(u16, &'a str)> {
        let id = self.extra(field);
        let table = &self.catalog.table;
        (id != NONE).then(|| {
            let string = table.get(Column::References, usize::from(id), 0);
            (id, table.string(string))
        })
    }

    pub fn schema_reference(self) -> Option<&'a str> {
        self.reference(extra::SCHEMA_REFERENCE)
            .map(|(_, reference)| reference)
    }

    /// Dense index into [`CommandCatalog::schema_references`] and the
    /// reference there, for lock-free lookups.
    pub(crate) fn schema_reference_id(self) -> Option<(u16, &'a str)> {
        self.reference(extra::SCHEMA_REFERENCE)
    }

    /// Schema-backed keys of a structured value (for example score
    /// objectives), with their index as for [`Self::schema_reference_id`].
    pub(crate) fn key_reference(self) -> Option<(u16, &'a str)> {
        self.reference(extra::KEY_REFERENCE)
    }

    /// `salpReference` queries, with the fields of a JSON schema's
    /// `x-salp-reference`. They add project-backed values with their definition
    /// details to the values `schemaReference` supplies, and drive hover.
    pub fn references(self) -> &'a [IndexQuery] {
        match self.extra(extra::QUERIES) {
            NONE => &[],
            id => &self.catalog.queries[usize::from(id)],
        }
    }

    /// Dense index into [`CommandCatalog::reference_queries`] for lock-free lookups.
    pub(crate) fn references_id(self) -> Option<u16> {
        let id = self.extra(extra::QUERIES);
        (id != NONE).then_some(id)
    }

    pub(crate) fn multiple_instances_allowed(self) -> Option<&'a str> {
        let id = self.extra(extra::MULTIPLE_INSTANCES);
        self.catalog.table.maybe_string(id)
    }

    pub fn completion(self) -> Option<CompletionSpec<'a>> {
        let id = self.extra(extra::COMPLETION);
        (id != NONE).then(|| self.catalog.completion(id))
    }

    /// Named fields of a selector's structured value (for example `hasitem`).
    pub fn fields(self) -> Fields<'a> {
        let first = self.extra(extra::FIRST_FIELD);
        Fields(self.catalog.arguments(first, self.extra(extra::FIELDS)))
    }

    pub(crate) fn value_type(self) -> Option<ArgumentType<'a>> {
        let id = self.extra(extra::VALUE_TYPE);
        self.catalog
            .table
            .maybe_string(id)
            .and_then(ArgumentType::parse)
    }

    /// Whether both, of one catalog, offer the same completions under the same
    /// name. A table stores equal contents once.
    #[inline]
    pub(crate) fn completes_like(self, other: Self) -> bool {
        self.field(0) == other.field(0)
            && (self.field(2) ^ other.field(2)) & 0xff == 0
            && self.extra(extra::VALUES) == other.extra(extra::VALUES)
            && self.extra(extra::CUSTOM) == other.extra(extra::CUSTOM)
    }
}

/// Declarative completion metadata from the mcfunction command catalog.
///
/// The command implementation deliberately does not manufacture suggestions
/// for primitive or structured arguments.  Those suggestions belong in the
/// vendored schema so a catalog update can change both validation and editor
/// behavior without a Rust code change.
#[derive(Clone, Copy)]
pub struct CompletionSpec<'a> {
    table: &'a Table,
    row: usize,
}

impl std::fmt::Debug for CompletionSpec<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_list().entries(self.candidate_values()).finish()
    }
}

impl<'a> CompletionSpec<'a> {
    fn string(self, field: usize) -> Option<&'a str> {
        let id = self.table.get(Column::Completions, self.row, field);
        self.table.maybe_string(id)
    }

    pub fn values(self) -> Values<'a> {
        self.table
            .list(self.table.get(Column::Completions, self.row, 0))
    }

    pub fn label(self) -> Option<&'a str> {
        self.string(1)
    }

    pub fn detail(self) -> Option<&'a str> {
        self.string(2)
    }

    pub fn kind(self) -> Option<&'a str> {
        self.string(3)
    }

    pub fn insert_text(self) -> Option<&'a str> {
        self.string(4)
    }

    pub fn insert_text_format(self) -> Option<&'a str> {
        self.string(5)
    }

    pub fn sort_text(self) -> Option<&'a str> {
        self.string(6)
    }

    /// Values represented by this completion entry. `values` is the
    /// multi-value form; `label` is the single-value form used by snippets
    /// and selector bases.
    pub(crate) fn candidate_values(self) -> impl Iterator<Item = &'a str> {
        let values = self.values();
        let label = self.label().filter(|_| values.is_empty());
        values.chain(label)
    }

    /// Whether `value` is one of [`Self::candidate_values`].
    pub fn contains_candidate(self, value: &str) -> bool {
        self.candidate_values().any(|candidate| candidate == value)
    }
}

impl CommandCatalog {
    pub(crate) fn from_data(
        data: &salp_bedrock_data::BedrockData,
        context: &RequiresContext,
    ) -> Result<Self, CatalogError> {
        let bytes = data.compiled(COMMANDS).map_err(BedrockSchemaError::from)?;
        let table = Table::load(bytes).ok_or_else(|| {
            CatalogError::Parse(format!(
                "compiled/{COMMANDS} is from other code; rebuild with `cargo bedrock-data`"
            ))
        })?;
        Self::new(table, context)
    }

    /// Load a replacement command catalog, including declarative selector
    /// fields, completion metadata, and version/experiment requirements.
    pub fn from_jsonc(source: &str, context: &RequiresContext) -> Result<Self, CatalogError> {
        let table = Table::load(crate::compiled::compile_table(source)?.into())
            .ok_or_else(|| CatalogError::Parse("invalid table".into()))?;
        Self::new(table, context)
    }

    /// The catalog without a project's context.
    pub fn bundled() -> Result<Self, CatalogError> {
        Self::for_context(&RequiresContext::modern_default())
    }

    #[cfg(test)]
    pub(crate) fn for_target_version(target_version: Option<&str>) -> Result<Self, CatalogError> {
        let mut context = RequiresContext::modern_default();
        if let Some(target_version) = target_version {
            context.target_version = Some(target_version.to_owned());
        }
        Self::for_context(&context)
    }

    /// The bundle's catalog as `context` sees it. The table's bytes are shared
    /// with every other context.
    pub fn for_context(context: &RequiresContext) -> Result<Self, CatalogError> {
        let data =
            salp_bedrock_data::BedrockDataHandle::current().map_err(BedrockSchemaError::from)?;
        Self::from_data(&data, context)
    }

    /// Distinct `schemaReference` and `keyReference` strings in this catalog.
    pub fn schema_references(&self) -> impl ExactSizeIterator<Item = &str> {
        (0..self.table.rows(Column::References))
            .map(|at| self.table.string(self.table.get(Column::References, at, 0)))
    }

    /// Distinct non-empty `salpReference` query groups in this catalog.
    pub fn reference_queries(&self) -> &[Vec<IndexQuery>] {
        &self.queries
    }

    /// Every command definition by name, overloads in catalog order.
    pub fn commands(&self) -> impl Iterator<Item = Command<'_>> {
        self.visible(0..self.subcommands)
    }

    /// Every definition named `name`, in catalog order.
    #[inline]
    pub(crate) fn named(&self, name: &str) -> impl Iterator<Item = Command<'_>> + use<'_> {
        self.run(self.table.name(name), 1)
    }

    /// Nested commands can introduce JSON even when the outer definition
    /// has no JSON slot of its own. Check every overload.
    pub(crate) fn may_embed_json(&self, name: &str) -> bool {
        self.named(salp_language_analysis::command_name(name))
            .any(|command| {
                command.arguments().iter().any(|argument| {
                    matches!(
                        argument.argument_type(),
                        ArgumentType::JsonData | ArgumentType::Command | ArgumentType::Subcommand
                    )
                })
            })
    }

    pub fn command_definitions(&self, name: &str) -> Vec<Command<'_>> {
        self.named(name).collect()
    }

    /// Overload filtering only needs the first argument.
    pub(crate) fn definitions_for_first(
        &self,
        command_name: &str,
        first: Option<&str>,
    ) -> impl Iterator<Item = Command<'_>> + use<'_> {
        let command = self.table.name(command_name);
        let modern = first.is_some_and(|word| {
            let mut subcommands = self.subcommands_of_name(command, self.table.name(word));
            subcommands.next().is_some()
        });
        self.run(command, 1)
            .filter(move |definition| !modern || definition.starts_with_subcommand())
    }

    /// The subcommands of `base` by name, overloads in catalog order.
    pub fn subcommands_for(&self, base: &str) -> impl Iterator<Item = Command<'_>> + use<'_> {
        let base = self.table.name(base);
        self.visible(self.subcommands..self.table.columns().commands.len())
            .filter(move |command| field(command.row, 5) == base)
    }

    /// The subcommands of `command` called `name`, in catalog order.
    #[inline]
    pub(crate) fn subcommands_named(
        &self,
        command: Command<'_>,
        name: &str,
    ) -> impl Iterator<Item = Command<'_>> + use<'_> {
        self.subcommands_of_name(field(command.row, 0), self.table.name(name))
    }

    pub(crate) fn has_command(&self, name: &str) -> bool {
        self.named(name).next().is_some()
    }

    /// Every distinct command name, in order.
    pub fn all_command_names(&self) -> impl Iterator<Item = &str> {
        let names = self.table.columns().names.iter().enumerate();
        names
            .filter(|&(name, _)| self.run(name as u16, 1).next().is_some())
            .map(|(_, row)| self.table.string(field(row, 0)))
    }

    /// The arguments a selector accepts in its brackets.
    pub(crate) fn selector_arguments(&self) -> Fields<'_> {
        let table = &self.table;
        let run = |field| match table.rows(Column::Selectors) {
            0 => 0,
            _ => table.get(Column::Selectors, 0, field),
        };
        Fields(self.arguments(run(0), run(1)))
    }

    /// The selectors themselves, such as `@a`.
    pub fn selector_completions(&self) -> impl Iterator<Item = CompletionSpec<'_>> {
        let table = &self.table;
        (0..table.rows(Column::Bases)).map(|at| self.completion(table.get(Column::Bases, at, 0)))
    }

    pub fn completion_for_type(
        &self,
        argument_type: ArgumentType<'_>,
    ) -> Option<CompletionSpec<'_>> {
        let table = &self.table;
        let columns = table.columns();
        let find = |name: &str| {
            let row = (0..table.rows(Column::Types))
                .find(|&row| columns.is(table.get(Column::Types, row, 0), name))?;
            Some(self.completion(table.get(Column::Types, row, 1)))
        };
        let name = argument_type.name();
        find(name.trim_start_matches('$')).or_else(|| find(name))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    #[test]
    fn bundled_catalog_loads() {
        let catalog = CommandCatalog::bundled().expect("catalog");
        assert!(catalog.commands().count() > 100);
        assert!(catalog.has_command("say"));
        assert!(catalog.has_command("execute"));
    }

    #[test]
    fn replacement_catalogs_stay_apart_from_the_bundled_one() {
        let replacement = r#"{"vanilla":[{"commands":[{"commandName":"custom_startup_command","description":"test","arguments":[]}]}]}"#;
        let context = RequiresContext::modern_default();
        let custom = CommandCatalog::from_jsonc(replacement, &context).unwrap();
        assert!(custom.has_command("custom_startup_command"));
        assert!(!CommandCatalog::for_context(&context)
            .unwrap()
            .has_command("custom_startup_command"));
        assert!(CommandCatalog::from_jsonc("invalid", &context).is_err());
        assert!(CommandCatalog::from_jsonc(replacement, &context)
            .unwrap()
            .has_command("custom_startup_command"));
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
                .has_command("say"));
            assert!(CommandCatalog::bundled().unwrap().has_command("say"));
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
            .find_map(|command| command.arguments().get(1))
            .expect("tellraw raw JSON argument");
        assert!(matches!(argument.argument_type(), ArgumentType::JsonData));
        assert_eq!(
            argument.schema_reference(),
            Some("/data/packages/minecraftBedrock/schema/general/tellraw.json")
        );
    }

    #[test]
    fn expands_custom_coordinates() {
        let catalog = CommandCatalog::bundled().expect("catalog");
        let tp = catalog
            .command_definitions("tp")
            .into_iter()
            .find(|command| command.arguments().len() >= 3)
            .expect("tp command");
        let coords = tp
            .arguments()
            .iter()
            .filter(|arg| matches!(arg.argument_type(), ArgumentType::Coordinate))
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
            .filter(|command| command.starts_with_subcommand())
            .count();
        let legacy_execute = legacy
            .command_definitions("execute")
            .iter()
            .filter(|command| !command.starts_with_subcommand())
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
                command
                    .arguments()
                    .get(0)
                    .unwrap()
                    .values()
                    .contains("pause")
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
            .any(|command| command.arguments().get(0).unwrap().values().contains("poi")));
        assert!(!stable
            .command_definitions("time")
            .iter()
            .any(|command| command
                .arguments()
                .get(0)
                .unwrap()
                .values()
                .contains("pause")));
        let preview = CommandCatalog::for_target_version(Some("1.26.60")).unwrap();
        let next = CommandCatalog::for_target_version(Some("1.26.70")).unwrap();
        for (command, argument) in [("locate", "poi"), ("gamerule", "invisiblearmor")] {
            assert!(!preview
                .command_definitions(command)
                .iter()
                .any(|definition| {
                    definition
                        .arguments()
                        .get(0)
                        .unwrap()
                        .values()
                        .contains(argument)
                }));
            assert!(next.command_definitions(command).iter().any(|definition| {
                definition
                    .arguments()
                    .get(0)
                    .unwrap()
                    .values()
                    .contains(argument)
            }));
        }
        assert!(preview
            .command_definitions("time")
            .iter()
            .any(|command| command
                .arguments()
                .get(0)
                .unwrap()
                .values()
                .contains("pause")));
        assert!(preview
            .command_definitions("time")
            .iter()
            .any(|command| command.arguments().get(0).unwrap().values().contains("of")));
    }

    #[test]
    fn contexts_filter_one_table() {
        let stable = CommandCatalog::for_target_version(Some("1.26.50")).unwrap();
        let legacy = CommandCatalog::for_target_version(Some("1.21.130")).unwrap();
        let bds = CommandCatalog::for_context(&RequiresContext {
            target_version: Some("1.26.50".into()),
            bds_project: Some(true),
            ..Default::default()
        })
        .unwrap();
        assert!(stable.table.shares_bytes_with(&bds.table));
        assert!(stable.has_command("packstack") && !legacy.has_command("packstack"));
        assert!(bds.has_command("serveridentity") && !stable.has_command("serveridentity"));
    }

    #[test]
    fn lookups_match_a_scan_in_order() {
        let context = RequiresContext::modern_default();
        let overloads = r#"{"vanilla":[{"commands":[{"commandName":"b","description":"1"},{"commandName":"a"},{"commandName":"b","description":"2"}]}]}"#;
        let overloads = CommandCatalog::from_jsonc(overloads, &context).unwrap();
        let described: Vec<_> = overloads.named("b").map(Command::description).collect();
        assert_eq!(described, ["1", "2"]);
        for catalog in [CommandCatalog::bundled().unwrap(), overloads] {
            let names: Vec<&str> = catalog.all_command_names().chain(["", "zz", "a"]).collect();
            for name in names {
                let scan: Vec<_> = catalog
                    .commands()
                    .filter(|command| command.name() == name)
                    .collect();
                assert_eq!(catalog.command_definitions(name), scan, "{name}");
                assert_eq!(catalog.has_command(name), !scan.is_empty(), "{name}");
            }
        }
    }

    #[test]
    fn reference_ids_index_the_catalogs_lists() {
        let argument = |name: &str, kind: &str| {
            format!(
                r#"{{"commandName":"{name}","arguments":[{{"type":"string","additionalData":{{
                    "schemaReference":"{name}.json","salpReference":{{"kind":"{kind}","key":"identifier"}}}}}}]}}"#
            )
        };
        let source = format!(
            r#"{{"vanilla":[{{"commands":[{},{},{}]}}]}}"#,
            argument("two", "block"),
            argument("one", "item"),
            argument("one", "item"),
        );
        let catalog =
            CommandCatalog::from_jsonc(&source, &RequiresContext::modern_default()).unwrap();
        let references: Vec<_> = catalog.schema_references().collect();
        assert_eq!(references, ["two.json", "one.json"]);
        assert_eq!(catalog.reference_queries().len(), 2);
        for command in catalog.commands() {
            let argument = command.arguments().get(0).unwrap();
            let (id, reference) = argument.schema_reference_id().unwrap();
            assert_eq!(references[usize::from(id)], reference);
            assert_eq!(reference, format!("{}.json", command.name()));
            let id = usize::from(argument.references_id().unwrap());
            assert_eq!(catalog.reference_queries()[id], argument.references());
        }
    }

    #[test]
    fn selector_bases_know_their_candidates() {
        let catalog = CommandCatalog::bundled().expect("catalog");
        for completion in catalog.selector_completions() {
            for value in completion.candidate_values() {
                assert!(completion.contains_candidate(value), "{value}");
            }
            assert!(!completion.contains_candidate("not-a-selector-base"));
        }
        assert!(catalog
            .selector_completions()
            .any(|completion| completion.contains_candidate("@s")));
    }
}
