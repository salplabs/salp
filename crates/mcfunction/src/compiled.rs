//! Compiles the authored command catalog into the table hosts read.
//!
//! `cargo bedrock-data` runs this for the bundle. Replacement catalogs, which
//! only tests load so far, take the same path.

use std::collections::{BTreeMap, BTreeSet};

use crate::catalog::{flags, CatalogError, CommandCatalog, COMMANDS, TYPES};
use crate::table::{extra, Builder, Column, NONE};
use salp_bedrock_catalog::IndexQuery;
use salp_json::{JsonDocument, JsonNode};
use salp_project_config::RequiresContext;

const SOURCE: &str = "bedrock/language/mcfunction/main.json";
/// The sources the table replaces.
pub const REPLACED_SOURCES: &[&str] = &[SOURCE];

/// The bundle artifacts of this crate, from the process's Bedrock data.
#[inline]
pub fn compile() -> Result<Vec<(String, Vec<u8>)>, String> {
    let data = salp_bedrock_data::BedrockDataHandle::current().map_err(|err| err.to_string())?;
    let source = data.text(SOURCE).map_err(|err| err.to_string())?;
    let table = compile_table(&source).map_err(|err| err.to_string())?;
    Ok(vec![(salp_bedrock_data::compiled_path(COMMANDS), table)])
}

/// The table shares the section of the other command data.
pub fn section(_: &str, _: usize) -> Option<String> {
    Some("language".to_owned())
}

/// Read every artifact of this crate in `data`.
pub fn check(data: &salp_bedrock_data::BedrockData) -> Result<(), String> {
    CommandCatalog::from_data(data, &RequiresContext::modern_default())
        .map(|_| ())
        .map_err(|error| error.to_string())
}

type Argument = [u16; 4];
type Extra = [u16; extra::CONDITION + 1];

const NO_EXTRA: Extra = [0, NONE, NONE, NONE, NONE, NONE, 0, 0, NONE, NONE, 0];
/// The flags `additionalData` sets.
const ADDITIONAL: u16 = flags::NEGATION | flags::RELATIVE | flags::ARRAY;

#[inline]
pub(crate) fn compile_table(source: &str) -> Result<Vec<u8>, CatalogError> {
    let document = JsonDocument::parse_strict(source, None)
        .map_err(|error| CatalogError::Parse(error.to_string()))?;
    let root = document
        .root()
        .ok_or_else(|| CatalogError::Parse("empty command catalog".into()))?;
    let mut compiler = Compiler {
        table: Builder::new(),
        custom_types: BTreeMap::new(),
    };
    compiler.table.row(Column::Extras, &NO_EXTRA);
    compiler.root(root);
    compiler
        .table
        .finish()
        .ok_or_else(|| CatalogError::Parse("command catalog too large".into()))
}

#[inline]
fn items(value: Option<JsonNode<'_>>) -> impl Iterator<Item = JsonNode<'_>> {
    value
        .and_then(JsonNode::as_array)
        .into_iter()
        .flat_map(|items| items.iter())
}

#[inline]
fn string<'a>(value: JsonNode<'a>, name: &str) -> Option<&'a str> {
    value.get(name).and_then(JsonNode::as_str)
}

#[inline]
fn flag(value: JsonNode<'_>, name: &str, flag: u16) -> u16 {
    let set = value.get(name).and_then(JsonNode::as_bool) == Some(true);
    if set {
        flag
    } else {
        0
    }
}

/// A command, or a subcommand of `base`, with its description, first argument,
/// arguments and condition.
struct Definition<'a> {
    name: &'a str,
    base: Option<&'a str>,
    row: [u16; 4],
}

/// Arguments as their rows, before they are placed.
struct Compiler<'a> {
    table: Builder,
    custom_types: BTreeMap<&'a str, Vec<Argument>>,
}

impl<'a> Compiler<'a> {
    #[inline]
    fn root(&mut self, root: JsonNode<'a>) {
        if let Some(types) = root.get("$customTypes").and_then(JsonNode::as_object) {
            for (name, arguments) in types {
                let arguments = items(Some(arguments))
                    .filter_map(|argument| self.argument(argument))
                    .collect();
                self.custom_types.insert(name, arguments);
            }
        }
        let completion = root.get("$completion");
        let types = completion.and_then(|completion| completion.get("types"));
        let types: BTreeMap<&str, u16> = types
            .and_then(JsonNode::as_object)
            .into_iter()
            .flatten()
            .filter_map(|(name, spec)| Some((name, self.completion(spec)?)))
            .collect();
        for (name, spec) in types {
            let name = self.table.string(name);
            self.table.push(Column::Types, &[name, spec]);
        }
        for spec in items(completion.and_then(|completion| completion.get("selectorBases"))) {
            if let Some(spec) = self.completion(spec) {
                self.table.push(Column::Bases, &[spec]);
            }
        }

        let mut selectors = Vec::new();
        let mut commands = Vec::new();
        let mut subcommands = Vec::new();
        let mut groups = Vec::new();
        for entry in items(root.get("vanilla")) {
            let requires = [entry.get("requires"), None, None];
            for argument in items(entry.get("selectorArguments")) {
                selectors.extend(self.field(argument, requires[0]));
            }
            for command in items(entry.get("commands")) {
                commands.extend(self.command(command, None, requires));
            }
            for group in items(entry.get("subcommands")) {
                let Some(base) = string(group, "commandName") else {
                    continue;
                };
                let requires = [requires[0], group.get("requires"), None];
                groups.push((base, self.condition(&requires)));
                for command in items(group.get("commands")) {
                    subcommands.extend(self.command(command, Some(base), requires));
                }
            }
        }
        let selectors = self.table.arguments(&selectors);
        self.table.push(Column::Selectors, &selectors);
        self.place(commands, subcommands, &groups);
    }

    /// Add the commands and an index of their names.
    #[inline]
    fn place(
        &mut self,
        mut commands: Vec<Definition<'a>>,
        mut subcommands: Vec<Definition<'a>>,
        groups: &[(&'a str, u16)],
    ) {
        // Stable, so overloads keep their order.
        commands.sort_by_key(|command| command.name);
        subcommands.sort_by_key(|command| (command.name, command.base));
        let bases = groups.iter().map(|&(base, _)| base);
        let names = commands.iter().chain(&subcommands);
        let names: BTreeSet<&str> = names.map(|command| command.name).chain(bases).collect();
        let names: Vec<&str> = names.into_iter().collect();
        let id = |name| names.partition_point(|&other| other < name) as u16;
        let mut index: Vec<_> = names.iter().map(|&name| (name, [0u16; 4])).collect();
        for (at, command) in commands.iter().chain(&subcommands).enumerate() {
            let run = if command.base.is_some() { 2 } else { 0 };
            let runs = &mut index[usize::from(id(command.name))].1;
            if runs[run + 1] == 0 {
                runs[run] = at as u16;
            }
            runs[run + 1] += 1;
            let [description, start, count, condition] = command.row;
            let base = command.base.map_or(NONE, id);
            let row = [id(command.name), description, start, count, condition, base];
            self.table.push(Column::Commands, &row);
        }
        self.table.names(&index);
        for &(base, condition) in groups {
            self.table.row(Column::Groups, &[id(base), condition]);
        }
    }

    #[inline]
    fn maybe_string(&mut self, value: Option<&str>) -> u16 {
        value.map_or(NONE, |value| self.table.string(value))
    }

    #[inline]
    fn values(&mut self, value: JsonNode<'_>) -> u16 {
        let values: Vec<u16> = items(value.get("values"))
            .filter_map(JsonNode::as_str)
            .map(|value| self.table.string(value))
            .collect();
        self.table.list(&values)
    }

    #[inline]
    fn condition(&mut self, requires: &[Option<JsonNode<'_>>]) -> u16 {
        let all: Vec<u16> = requires
            .iter()
            .flatten()
            .map(|requires| self.table.string(&requires.to_value().to_string()))
            .collect();
        let all = self.table.list(&all);
        self.table.row(Column::Conditions, &[all])
    }

    #[inline]
    fn completion(&mut self, value: JsonNode<'_>) -> Option<u16> {
        let mut row = [self.values(value), 0, 0, 0, 0, 0, 0];
        let names = [
            "label",
            "detail",
            "kind",
            "insertText",
            "insertTextFormat",
            "sortText",
        ];
        for (id, name) in row[1..].iter_mut().zip(names) {
            *id = self.maybe_string(string(value, name));
        }
        (row != [0, NONE, NONE, NONE, NONE, NONE, NONE])
            .then(|| self.table.row(Column::Completions, &row))
    }

    #[inline]
    fn command(
        &mut self,
        command: JsonNode<'a>,
        base: Option<&'a str>,
        requires: [Option<JsonNode<'a>>; 3],
    ) -> Option<Definition<'a>> {
        let name = string(command, "commandName")?;
        let mut arguments = Vec::new();
        for argument in items(command.get("arguments")) {
            if let Some(row) = self.argument(argument) {
                self.expand(row, string(argument, "type"), &mut arguments);
            }
        }
        let [start, count] = self.table.arguments(&arguments);
        let description = string(command, "description").unwrap_or_default();
        let condition = self.condition(&[requires[0], requires[1], command.get("requires")]);
        Some(Definition {
            name,
            base,
            row: [self.table.string(description), start, count, condition],
        })
    }

    /// Add `argument`, or what its custom type stands for.
    #[inline]
    fn expand(&mut self, argument: Argument, kind: Option<&str>, out: &mut Vec<Argument>) {
        let custom = kind.and_then(|kind| {
            kind.starts_with('$')
                .then(|| self.custom_types.get(kind.trim_start_matches('$')))?
                .cloned()
        });
        let Some(templates) = custom else {
            out.push(argument);
            return;
        };
        let [name, description, kind, own] = argument;
        let own_extra = self.table.extra(own);
        for template in templates {
            let mut kind = template[2] & (0xff | ADDITIONAL) | kind & !(0xff | ADDITIONAL);
            let mut row = self.table.extra(template[3]);
            if own_extra[extra::VALUES] == 0 {
                kind = kind & !ADDITIONAL | argument[2] & ADDITIONAL;
                let custom = row[extra::CUSTOM];
                row = own_extra;
                row[extra::CUSTOM] = custom;
            }
            // An argument's own empty texts win over the type's.
            out.push([
                if name == 0 { 0 } else { template[0] },
                if description == 0 { 0 } else { template[1] },
                kind,
                self.table.row(Column::Extras, &row),
            ]);
        }
    }

    #[inline]
    fn argument(&mut self, argument: JsonNode<'_>) -> Option<Argument> {
        self.typed(argument, 0).map(|mut row| {
            row[2] |= flag(argument, "isOptional", flags::OPTIONAL)
                | flag(argument, "allowMultiple", flags::MULTIPLE);
            row
        })
    }

    /// A selector argument, or a field of one.
    #[inline]
    fn field(&mut self, field: JsonNode<'_>, requires: Option<JsonNode<'_>>) -> Option<Argument> {
        string(field, "argumentName")?;
        let condition = self.condition(&[requires, field.get("requires")]);
        self.typed(field, condition)
    }

    #[inline]
    fn typed(&mut self, argument: JsonNode<'_>, condition: u16) -> Option<Argument> {
        let raw = string(argument, "type")?;
        let kind = match TYPES.iter().position(|(name, _)| *name == raw) {
            Some(kind) => kind as u16,
            None if raw.starts_with('$') => 0xff,
            None => return None,
        };
        let (additional, mut row) = match argument.get("additionalData") {
            Some(additional) => self.additional(additional),
            None => (0, NO_EXTRA),
        };
        row[extra::CONDITION] = condition;
        if kind == 0xff {
            row[extra::CUSTOM] = self.table.string(raw);
        }
        let mut text = |name| {
            let text = string(argument, name).unwrap_or_default();
            self.table.string(text)
        };
        Some([
            text("argumentName"),
            text("description"),
            kind | additional,
            self.table.row(Column::Extras, &row),
        ])
    }

    #[inline]
    fn additional(&mut self, value: JsonNode<'_>) -> (u16, Extra) {
        let fields: Vec<Argument> = items(value.get("fields"))
            .filter_map(|field| self.field(field, None))
            .collect();
        let fields = match fields.as_slice() {
            [] => [0, 0],
            fields => self.table.arguments(fields),
        };
        let mut reference = |name| match string(value, name) {
            Some(reference) => {
                let reference = self.table.string(reference);
                self.table.row(Column::References, &[reference])
            }
            None => NONE,
        };
        let schema_reference = reference("schemaReference");
        let key_reference = reference("keyReference");
        let queries = queries(value.get("salpReference"));
        let queries = match queries.is_empty() {
            true => NONE,
            false => {
                let json = serde_json::to_string(&queries).expect("queries serialize");
                let json = self.table.string(&json);
                self.table.row(Column::Queries, &[json])
            }
        };
        let row = [
            self.values(value),
            schema_reference,
            key_reference,
            queries,
            self.maybe_string(string(value, "multipleInstancesAllowed")),
            value
                .get("completion")
                .and_then(|spec| self.completion(spec))
                .unwrap_or(NONE),
            fields[0],
            fields[1],
            self.maybe_string(string(value, "valueType")),
            NONE,
            0,
        ];
        let additional = flag(value, "supportsNegation", flags::NEGATION)
            | flag(value, "supportsRelative", flags::RELATIVE)
            | flag(value, "allowArray", flags::ARRAY);
        (additional, row)
    }
}

/// A single query or an array of them. Malformed declarations are skipped
/// like other malformed optional metadata in this catalog.
#[inline]
fn queries(value: Option<JsonNode<'_>>) -> Vec<IndexQuery> {
    let Some(value) = value else {
        return Vec::new();
    };
    let queries: Vec<JsonNode<'_>> = match value.as_array() {
        Some(queries) => queries.iter().collect(),
        None => vec![value],
    };
    queries
        .into_iter()
        .filter_map(|query| salp_json::from_node::<IndexQuery>(query).ok())
        .filter(|query| {
            query.provider.is_none()
                && query.path.is_none()
                && !query.kind.is_empty()
                && !query.key.is_empty()
        })
        .collect()
}
