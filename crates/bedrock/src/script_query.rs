//! Declarative Oxc AST matching for lightning `script.query` instructions.
//!
//! Patterns compile once into a flat arena. Child links are indexes, and the
//! node kind plus the flags the walker branches on live in the high bits of
//! that index so a miss does not load the node. Names sit in a side array:
//! call matching only reads the callee link and the argument span.

use crate::lightning_cache::Predicate;
use oxc::{
    allocator::Allocator,
    ast::ast::{
        Argument, CallExpression, ChainElement, ExportAllDeclaration, ExportFromDeclaration,
        Expression, ImportDeclaration, ImportDeclarationSpecifier, ImportExpression,
        ImportOrExportKind, ObjectPropertyKind, StringLiteral,
    },
    ast_visit::{walk, Visit},
    parser::Parser,
    span::SourceType,
};
use salp_bedrock_catalog::EmbeddedMcfunctionLeadingSlash;
use serde::Deserialize;
use std::collections::BTreeMap;
use std::io::Write as _;
use std::ops::Range;

pub(crate) mod computed;

/// Structural match against a Salp-owned subset of Oxc node shapes.
#[derive(Debug, Clone, Default, Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ScriptMatch {
    #[serde(default, rename = "type", skip_serializing_if = "Option::is_none")]
    pub node_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub callee: Option<Box<ScriptMatch>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub arguments: Option<BTreeMap<String, ScriptMatch>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub property: Option<NameConstraint>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub object: Option<Box<ScriptMatch>>,
    #[serde(default, rename = "typeof", skip_serializing_if = "Option::is_none")]
    pub typeof_value: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<NameConstraint>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<Box<ScriptMatch>>,
}

#[derive(Debug, Clone, Deserialize, serde::Serialize)]
#[serde(untagged)]
pub enum NameConstraint {
    Exact(String),
    Predicate(Predicate),
}

impl ScriptMatch {
    pub(crate) fn validate(&self) -> Result<(), String> {
        if let Some(node_type) = &self.node_type {
            match node_type.as_str() {
                "CallExpression"
                | "MemberExpression"
                | "Identifier"
                | "Literal"
                | "ImportDeclaration"
                | "ExportFromDeclaration"
                | "ExportAllDeclaration"
                | "ImportExpression" => {}
                other => return Err(format!("unsupported script.query match type {other}")),
            }
        }
        if let Some(typeof_value) = &self.typeof_value {
            if typeof_value != "string" {
                return Err(format!(
                    "unsupported script.query typeof {typeof_value}; only \"string\" is supported"
                ));
            }
        }
        if let Some(callee) = &self.callee {
            callee.validate()?;
        }
        if let Some(object) = &self.object {
            object.validate()?;
        }
        if let Some(source) = &self.source {
            source.validate()?;
        }
        if let Some(arguments) = &self.arguments {
            for (index, pattern) in arguments {
                if index.parse::<usize>().is_err() {
                    return Err(format!(
                        "script.query arguments keys must be indexes, got {index}"
                    ));
                }
                pattern.validate()?;
            }
        }
        Ok(())
    }
}

/// Reject selectors the walker cannot read. `arguments.<index>.value` applies
/// to calls; `source.value` applies to import and export nodes.
pub(crate) fn validate_query(pattern: &ScriptMatch, select: &str) -> Result<(), String> {
    pattern.validate()?;
    compile_select(node_kind(pattern)?, select).map(|_| ())
}

#[derive(Debug, Clone)]
pub struct ScriptQueryHit<T = String> {
    pub value: T,
    pub range: Range<usize>,
}

/// The query instruction index that marks a command call among a file's
/// queries, rather than an instruction of its own.
pub(crate) const COMMAND_QUERY: u32 = u32::MAX;

/// The media type of commands embedded in scripts.
const MCFUNCTION_MEDIA_TYPE: &str = "text/x-mcfunction";

/// One `embeddedLanguages` entry of the `script` file definition: the string
/// literals `match` + `select` find are written in `contentMediaType`.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RawScriptEmbedding {
    content_media_type: String,
    #[serde(default, rename = "x-salp-embedded-language")]
    options: RawScriptEmbeddingOptions,
    #[serde(rename = "match")]
    patterns: Vec<ScriptMatch>,
    select: String,
}

/// The `x-salp-embedded-language` options a script embedding accepts.
#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RawScriptEmbeddingOptions {
    #[serde(default)]
    leading_slash: EmbeddedMcfunctionLeadingSlash,
}

/// Where scripts embed commands, as the `script` file definition declares it.
/// The index and the editor find command strings through this alone.
#[derive(Debug)]
pub(crate) struct ScriptCommandEmbedding {
    patterns: Vec<ScriptMatch>,
    select: String,
    leading_slash: EmbeddedMcfunctionLeadingSlash,
    queries: CompiledScriptQueries,
    formatting: CompiledScriptQueries,
}

impl ScriptCommandEmbedding {
    /// Reads the `embeddedLanguages` of a `script` file definition. A
    /// definition without commands embeds none.
    pub(crate) fn parse(definition: &str) -> Result<Option<Self>, String> {
        let document = salp_json::JsonDocument::parse_strict(definition, None)
            .map_err(|error| format!("fileDefinition/script.json: {error}"))?;
        let Some(entries) = document
            .root()
            .and_then(|root| root.get("embeddedLanguages"))
        else {
            return Ok(None);
        };
        let entries: Vec<RawScriptEmbedding> = salp_json::from_node(entries)
            .map_err(|error| format!("fileDefinition/script.json embeddedLanguages: {error}"))?;
        // One Oxc walk for all formatting hosts. Command-only consumers
        // still run just the command patterns.
        let formatting = CompiledScriptQueries::compile(entries.iter().flat_map(|entry| {
            let language = if entry.content_media_type == MCFUNCTION_MEDIA_TYPE {
                COMMAND_QUERY
            } else {
                0
            };
            entry
                .patterns
                .iter()
                .map(move |pattern| (language, pattern, entry.select.as_str()))
        }))?;
        let mut commands = None;
        for entry in entries {
            if entry.content_media_type == "text/x-molang" {
                continue;
            }
            if entry.content_media_type != MCFUNCTION_MEDIA_TYPE {
                return Err(format!(
                    "fileDefinition/script.json embeddedLanguages: unsupported contentMediaType {}",
                    entry.content_media_type
                ));
            }
            if commands.is_some() {
                return Err(format!(
                    "fileDefinition/script.json embeddedLanguages: {MCFUNCTION_MEDIA_TYPE} is declared twice"
                ));
            }
            if entry.patterns.is_empty() {
                return Err(
                    "fileDefinition/script.json embeddedLanguages: `match` names no pattern".into(),
                );
            }
            let queries = CompiledScriptQueries::compile(
                entry
                    .patterns
                    .iter()
                    .map(|pattern| (COMMAND_QUERY, pattern, entry.select.as_str())),
            )
            .map_err(|error| format!("fileDefinition/script.json embeddedLanguages: {error}"))?;
            commands = Some((entry, queries));
        }
        Ok(commands.map(|(entry, queries)| Self {
            patterns: entry.patterns,
            select: entry.select,
            leading_slash: entry.options.leading_slash,
            queries,
            formatting,
        }))
    }

    /// The command calls as queries, to join a file's other script queries.
    pub(crate) fn queries(&self) -> impl Iterator<Item = (u32, &ScriptMatch, &str)> {
        self.patterns
            .iter()
            .map(|pattern| (COMMAND_QUERY, pattern, self.select.as_str()))
    }

    /// Command literals from command-query hits, in source order, once each.
    pub(crate) fn literals(
        &self,
        source: &str,
        hits: impl IntoIterator<Item = ScriptQueryHit>,
    ) -> Vec<ScriptCommandLiteral> {
        let mut literals: Vec<ScriptCommandLiteral> = hits
            .into_iter()
            .filter_map(|hit| {
                // Contents inside quotes; anything else was not read as a literal.
                let quote = *source.as_bytes().get(hit.range.start.checked_sub(1)?)?;
                matches!(quote, b'\'' | b'"').then_some(ScriptCommandLiteral {
                    value: hit.value,
                    range: hit.range,
                    quote,
                    leading_slash: self.leading_slash,
                })
            })
            .collect();
        literals.sort_by_key(|literal| literal.range.start);
        literals.dedup_by_key(|literal| literal.range.start);
        literals
    }
}

/// The installed data's script command embedding, read once per process.
/// Without data there is none yet, and a later call tries again; packaging
/// validates the declaration, so a malformed one is reported and embeds none.
pub(crate) fn bundled_script_command_embedding() -> Option<&'static ScriptCommandEmbedding> {
    static EMBEDDING: std::sync::OnceLock<Option<ScriptCommandEmbedding>> =
        std::sync::OnceLock::new();
    if let Some(embedding) = EMBEDDING.get() {
        return embedding.as_ref();
    }
    let text = salp_bedrock_data::BedrockDataHandle::current()
        .ok()?
        .text("fileDefinition/script.json")
        .ok()?;
    EMBEDDING
        .get_or_init(|| {
            ScriptCommandEmbedding::parse(&text).unwrap_or_else(|error| {
                // Unlike `eprintln!`, this doesn't panic when nobody reads it.
                let _ = writeln!(std::io::stderr(), "salp: {error}");
                debug_assert!(false, "{error}");
                None
            })
        })
        .as_ref()
}

/// A command string a script embeds, such as the one passed to `runCommand`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScriptCommandLiteral {
    /// The decoded command text.
    pub value: String,
    /// The literal's contents in the source, inside its quotes.
    pub range: Range<usize>,
    /// The literal's quote, `'` or `"`.
    pub quote: u8,
    /// How the declaration treats a leading `/`.
    pub leading_slash: EmbeddedMcfunctionLeadingSlash,
}

impl ScriptCommandLiteral {
    /// Whether the source spells the command exactly, without escapes, so
    /// command offsets are source offsets from `range.start`.
    pub fn is_plain(&self, source: &str) -> bool {
        source.get(self.range.clone()) == Some(self.value.as_str())
    }
}

/// Static strings selected by the script definition, in source order.
pub enum ScriptLanguage {
    Molang,
    Command,
}

/// Visit selected literals in source order while their decoded text is
/// still borrowed from the Oxc arena. Nested calls can arrive out of order.
pub fn script_format_literals(
    path: &str,
    source: &str,
    mut emit: impl FnMut(ScriptLanguage, &str, Range<usize>),
) {
    let Some(embedding) = bundled_script_command_embedding() else {
        return;
    };
    let queries = &embedding.formatting;
    if !source.contains("\\u") && queries.queries.iter().all(|query| {
        let callee = queries.calls.callee[query.root.index()];
        !callee.is_none() && matches!(&queries.properties[callee.index()], NameTest::Exact(name) if !source.contains(name.as_ref()))
    }) { return; }
    let allocator = Allocator::default();
    let mut literals = Vec::new();
    queries.visit(&allocator, path, source, true, |index, hit| {
        let language = if queries.instruction_index(index) == COMMAND_QUERY as usize {
            ScriptLanguage::Command
        } else {
            ScriptLanguage::Molang
        };
        literals.push((language, hit));
    });
    literals.sort_unstable_by_key(|(_, hit)| hit.range.start);
    for (language, hit) in literals {
        emit(language, hit.value, hit.range);
    }
}

/// Every command literal of the script `source`, in source order.
pub fn script_command_literals(file_path: &str, source: &str) -> Vec<ScriptCommandLiteral> {
    let Some(embedding) = bundled_script_command_embedding() else {
        return Vec::new();
    };
    embedding.literals(
        source,
        embedding
            .queries
            .execute(file_path, source)
            .into_iter()
            .flatten(),
    )
}

/// Compiled `script.query` instructions for one lightning file.
///
/// One parse and one walk serve every query. Patterns for each root kind live
/// in their own index list, so a call does not scan import patterns.
#[derive(Debug, Clone)]
pub(crate) struct CompiledScriptQueries {
    calls: CallColumns,
    objects: Vec<PatternRef>,
    sources: Vec<PatternRef>,
    names: Vec<NameTest>,
    properties: Vec<NameTest>,
    arg_slots: Vec<ArgSlot>,
    queries: Vec<Query>,
    call_queries: Vec<u16>,
    import_queries: Vec<u16>,
    export_from_queries: Vec<u16>,
    export_all_queries: Vec<u16>,
    import_expr_queries: Vec<u16>,
    /// Whether a string argument may be put together: see [`computed`].
    computed_strings: bool,
}

#[derive(Debug, Clone)]
struct CallColumns {
    callee: Vec<PatternRef>,
    args_start: Vec<u32>,
    args_len: Vec<u16>,
}

#[derive(Debug, Clone, Copy)]
struct ArgSlot {
    index: u16,
    pattern: PatternRef,
}

#[derive(Debug, Clone)]
struct Query {
    instruction_index: u32,
    root: PatternRef,
    select: Select,
}

#[derive(Debug, Clone)]
enum Select {
    Argument(u16),
    /// A string property of an object literal argument:
    /// `arguments.2.spawnEvent.value` reads `{ spawnEvent: '…' }`.
    ArgumentProperty(u16, Box<str>),
    Source,
}

/// Low 22 bits: arena index (`0` is absent). Next 4 bits: [`NodeKind`].
/// Top 6 bits: the constraints a match has to load before touching cold columns.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct PatternRef(u32);

const INDEX_BITS: u32 = 22;
const INDEX_MASK: u32 = (1 << INDEX_BITS) - 1;
const KIND_SHIFT: u32 = 22;
const KIND_MASK: u32 = 0b1111;
const FLAG_PROPERTY: u32 = 1 << 26;
const FLAG_NAME: u32 = 1 << 27;
const FLAG_TYPEOF_STRING: u32 = 1 << 28;
const FLAG_OBJECT: u32 = 1 << 29;
const FLAG_SOURCE: u32 = 1 << 30;
const FLAG_ARGUMENTS: u32 = 1 << 31;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
enum NodeKind {
    Any = 0,
    Call = 1,
    Member = 2,
    Identifier = 3,
    Literal = 4,
    Import = 5,
    ExportFrom = 6,
    ExportAll = 7,
    ImportExpression = 8,
}

impl PatternRef {
    const NONE: Self = Self(0);

    fn new(index: usize, kind: NodeKind, flags: u32) -> Result<Self, String> {
        if index > INDEX_MASK as usize {
            return Err("script.query pattern is too large".into());
        }
        Ok(Self((index as u32) | ((kind as u32) << KIND_SHIFT) | flags))
    }

    fn is_none(self) -> bool {
        self.0 == 0
    }

    fn index(self) -> usize {
        (self.0 & INDEX_MASK) as usize
    }

    fn kind(self) -> NodeKind {
        match (self.0 >> KIND_SHIFT) & KIND_MASK {
            1 => NodeKind::Call,
            2 => NodeKind::Member,
            3 => NodeKind::Identifier,
            4 => NodeKind::Literal,
            5 => NodeKind::Import,
            6 => NodeKind::ExportFrom,
            7 => NodeKind::ExportAll,
            8 => NodeKind::ImportExpression,
            _ => NodeKind::Any,
        }
    }

    fn flags(self) -> u32 {
        self.0
            & (FLAG_PROPERTY
                | FLAG_NAME
                | FLAG_TYPEOF_STRING
                | FLAG_OBJECT
                | FLAG_SOURCE
                | FLAG_ARGUMENTS)
    }
}

#[derive(Debug, Clone)]
enum NameTest {
    Any,
    Exact(Box<str>),
    StartsWith(Box<str>),
    EndsWith(Box<str>),
    Contains(Box<str>),
    Predicate {
        equals: Option<Box<str>>,
        starts_with: Option<Box<str>>,
        ends_with: Option<Box<str>>,
        contains: Option<Box<str>>,
        not_starts_with: Box<[Box<str>]>,
    },
}

impl NameTest {
    fn matches(&self, value: &str) -> bool {
        match self {
            Self::Any => true,
            Self::Exact(expected) => value == expected.as_ref(),
            Self::StartsWith(prefix) => value.starts_with(prefix.as_ref()),
            Self::EndsWith(suffix) => value.ends_with(suffix.as_ref()),
            Self::Contains(needle) => value.contains(needle.as_ref()),
            Self::Predicate {
                equals,
                starts_with,
                ends_with,
                contains,
                not_starts_with,
            } => {
                equals
                    .as_ref()
                    .is_none_or(|expected| value == expected.as_ref())
                    && starts_with
                        .as_ref()
                        .is_none_or(|prefix| value.starts_with(prefix.as_ref()))
                    && ends_with
                        .as_ref()
                        .is_none_or(|suffix| value.ends_with(suffix.as_ref()))
                    && contains
                        .as_ref()
                        .is_none_or(|needle| value.contains(needle.as_ref()))
                    && not_starts_with
                        .iter()
                        .all(|prefix| !value.starts_with(prefix.as_ref()))
            }
        }
    }

    fn is_any(&self) -> bool {
        matches!(self, Self::Any)
    }
}

impl CompiledScriptQueries {
    pub(crate) fn compile<'a>(
        queries: impl IntoIterator<Item = (u32, &'a ScriptMatch, &'a str)>,
    ) -> Result<Self, String> {
        let mut program = Self {
            calls: CallColumns {
                callee: vec![PatternRef::NONE],
                args_start: vec![0],
                args_len: vec![0],
            },
            objects: vec![PatternRef::NONE],
            sources: vec![PatternRef::NONE],
            names: vec![NameTest::Any],
            properties: vec![NameTest::Any],
            arg_slots: Vec::new(),
            queries: Vec::new(),
            call_queries: Vec::new(),
            import_queries: Vec::new(),
            export_from_queries: Vec::new(),
            export_all_queries: Vec::new(),
            import_expr_queries: Vec::new(),
            computed_strings: false,
        };
        for (instruction_index, pattern, select) in queries {
            validate_query(pattern, select)?;
            let root = program.compile_pattern(pattern)?;
            let query_index = u16::try_from(program.queries.len())
                .map_err(|_| "too many script.query instructions".to_owned())?;
            program.bucket(query_index, root);
            program.queries.push(Query {
                instruction_index,
                root,
                select: compile_select(root.kind(), select)?,
            });
        }
        Ok(program)
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.queries.is_empty()
    }

    pub(crate) fn instruction_index(&self, query: usize) -> usize {
        self.queries[query].instruction_index as usize
    }

    /// Parse `source` once and run every query against that AST.
    pub(crate) fn execute(&self, file_path: &str, source: &str) -> Vec<Vec<ScriptQueryHit>> {
        let mut hits = vec![Vec::new(); self.queries.len()];
        let allocator = Allocator::default();
        self.visit(&allocator, file_path, source, false, |index, hit| {
            hits[index].push(ScriptQueryHit {
                value: hit.value.to_owned(),
                range: hit.range,
            });
        });
        hits
    }

    fn visit<'a>(
        &self,
        allocator: &'a Allocator,
        file_path: &str,
        source: &'a str,
        formatting: bool,
        hit: impl FnMut(usize, ScriptQueryHit<&'a str>),
    ) {
        if self.queries.is_empty() || source.is_empty() {
            return;
        }
        let parsed = Parser::new(allocator, source, source_type(file_path)).parse();
        let objects =
            formatting.then(|| salp_language_analysis::LocalObjects::collect(&parsed.program));
        QueryCollector {
            program: self,
            hit,
            objects,
        }
        .visit_program(&parsed.program);
    }

    fn bucket(&mut self, query_index: u16, root: PatternRef) {
        let flags = root.flags();
        match root.kind() {
            NodeKind::Call => self.call_queries.push(query_index),
            NodeKind::Import => self.import_queries.push(query_index),
            NodeKind::ExportFrom => self.export_from_queries.push(query_index),
            NodeKind::ExportAll => self.export_all_queries.push(query_index),
            NodeKind::ImportExpression => self.import_expr_queries.push(query_index),
            NodeKind::Any => {
                let call = self.calls.callee[root.index()];
                if !call.is_none() || flags & FLAG_ARGUMENTS != 0 {
                    self.call_queries.push(query_index);
                }
                if flags & FLAG_SOURCE != 0 {
                    self.import_queries.push(query_index);
                }
            }
            NodeKind::Member | NodeKind::Identifier | NodeKind::Literal => {}
        }
    }

    fn compile_pattern(&mut self, pattern: &ScriptMatch) -> Result<PatternRef, String> {
        let kind = node_kind(pattern)?;
        let mut flags = 0;
        if pattern.typeof_value.is_some() {
            flags |= FLAG_TYPEOF_STRING;
        }
        let name = compile_name(pattern.name.as_ref());
        if !name.is_any() {
            flags |= FLAG_NAME;
        }
        let property = compile_name(pattern.property.as_ref());
        if !property.is_any() {
            flags |= FLAG_PROPERTY;
        }
        let callee = match &pattern.callee {
            Some(child) => self.compile_pattern(child)?,
            None => PatternRef::NONE,
        };
        let object = match &pattern.object {
            Some(child) => self.compile_pattern(child)?,
            None => PatternRef::NONE,
        };
        if !object.is_none() {
            flags |= FLAG_OBJECT;
        }
        let source = match &pattern.source {
            Some(child) => self.compile_pattern(child)?,
            None => PatternRef::NONE,
        };
        if !source.is_none() {
            flags |= FLAG_SOURCE;
        }
        let mut slots = Vec::with_capacity(pattern.arguments.as_ref().map_or(0, |args| args.len()));
        if let Some(arguments) = &pattern.arguments {
            flags |= FLAG_ARGUMENTS;

            for (key, child) in arguments {
                let index = key.parse::<u16>().map_err(|_| {
                    format!("script.query arguments keys must be indexes, got {key}")
                })?;
                slots.push(ArgSlot {
                    index,
                    pattern: self.compile_pattern(child)?,
                });
            }
            slots.sort_by_key(|slot| slot.index);
        }
        // Recursive calls append their own slots before this call's contiguous range.
        let args_start = self.arg_slots.len() as u32;
        let args_len = u16::try_from(slots.len())
            .map_err(|_| "too many script.query argument constraints".to_owned())?;
        self.arg_slots.extend(slots);
        self.calls.callee.push(callee);
        self.calls.args_start.push(args_start);
        self.calls.args_len.push(args_len);
        self.objects.push(object);
        self.sources.push(source);
        self.names.push(name);
        self.properties.push(property);
        PatternRef::new(self.calls.callee.len() - 1, kind, flags)
    }

    fn match_call(&self, pattern: PatternRef, node: &CallExpression<'_>) -> bool {
        let kind = pattern.kind();
        if kind != NodeKind::Call && kind != NodeKind::Any {
            return false;
        }
        let index = pattern.index();
        let flags = pattern.flags();
        let callee = self.calls.callee[index];
        if kind == NodeKind::Any && callee.is_none() && flags & FLAG_ARGUMENTS == 0 {
            return false;
        }
        if !callee.is_none() && !self.match_expr(callee, &node.callee) {
            return false;
        }
        let start = self.calls.args_start[index] as usize;
        let end = start + self.calls.args_len[index] as usize;
        for slot in &self.arg_slots[start..end] {
            let Some(argument) = node.arguments.get(slot.index as usize) else {
                return false;
            };
            if !self.match_argument(slot.pattern, argument) {
                return false;
            }
        }
        true
    }

    fn match_expr(&self, pattern: PatternRef, expression: &Expression<'_>) -> bool {
        if pattern.is_none() {
            return true;
        }
        let expression = expression.get_inner_expression();
        if let Expression::ChainExpression(chain) = expression {
            return self.match_chain(pattern, &chain.expression);
        }
        self.match_expr_peeled(pattern, expression)
    }

    fn match_chain(&self, pattern: PatternRef, element: &ChainElement<'_>) -> bool {
        match element {
            ChainElement::CallExpression(call) => self.match_call(pattern, call),
            ChainElement::StaticMemberExpression(member) => {
                self.match_member(pattern, member.property.name.as_str(), &member.object)
            }
            ChainElement::PrivateFieldExpression(member) => {
                self.match_member(pattern, member.field.name.as_str(), &member.object)
            }
            ChainElement::ComputedMemberExpression(_) => false,
            ChainElement::TSNonNullExpression(inner) => self.match_expr(pattern, &inner.expression),
        }
    }

    fn match_expr_peeled(&self, pattern: PatternRef, expression: &Expression<'_>) -> bool {
        let flags = pattern.flags();
        let index = pattern.index();
        match pattern.kind() {
            NodeKind::Call => matches!(
                expression,
                Expression::CallExpression(call) if self.match_call(pattern, call)
            ),
            NodeKind::Member => self.match_member_expr(pattern, expression),
            NodeKind::Identifier => matches!(
                expression,
                Expression::Identifier(identifier)
                    if flags & FLAG_NAME == 0 || self.names[index].matches(identifier.name.as_str())
            ),
            NodeKind::Literal => matches!(
                expression,
                Expression::StringLiteral(literal) if self.match_string_literal(pattern, literal)
            ),
            NodeKind::ImportExpression => matches!(
                expression,
                Expression::ImportExpression(import) if self.match_import_expression(pattern, import)
            ),
            NodeKind::Any => {
                if flags & (FLAG_PROPERTY | FLAG_OBJECT) != 0 {
                    return match expression {
                        Expression::StaticMemberExpression(member) => self.match_member(
                            pattern,
                            member.property.name.as_str(),
                            &member.object,
                        ),
                        Expression::PrivateFieldExpression(member) => {
                            self.match_member(pattern, member.field.name.as_str(), &member.object)
                        }
                        Expression::Identifier(identifier)
                            if flags & FLAG_OBJECT == 0
                                && flags & FLAG_PROPERTY != 0
                                && self.properties[index].matches(identifier.name.as_str()) =>
                        {
                            true
                        }
                        _ => false,
                    };
                }
                if flags & FLAG_NAME != 0 {
                    return matches!(
                        expression,
                        Expression::Identifier(identifier)
                            if self.names[index].matches(identifier.name.as_str())
                    );
                }
                if flags & FLAG_TYPEOF_STRING != 0 {
                    return matches!(expression, Expression::StringLiteral(_));
                }
                if !self.calls.callee[index].is_none() || flags & FLAG_ARGUMENTS != 0 {
                    return matches!(
                        expression,
                        Expression::CallExpression(call) if self.match_call(pattern, call)
                    );
                }
                true
            }
            NodeKind::Import | NodeKind::ExportFrom | NodeKind::ExportAll => false,
        }
    }

    fn match_member_expr(&self, pattern: PatternRef, expression: &Expression<'_>) -> bool {
        match expression {
            Expression::StaticMemberExpression(member) => {
                self.match_member(pattern, member.property.name.as_str(), &member.object)
            }
            _ => false,
        }
    }

    fn match_member(&self, pattern: PatternRef, property: &str, object: &Expression<'_>) -> bool {
        let kind = pattern.kind();
        if kind != NodeKind::Member && kind != NodeKind::Any {
            return false;
        }
        let index = pattern.index();
        let flags = pattern.flags();
        if flags & FLAG_PROPERTY != 0 && !self.properties[index].matches(property) {
            return false;
        }
        if flags & FLAG_OBJECT != 0 && !self.match_expr(self.objects[index], object) {
            return false;
        }
        true
    }

    fn match_argument(&self, pattern: PatternRef, argument: &Argument<'_>) -> bool {
        match argument {
            Argument::StringLiteral(literal) => self.match_string_literal(pattern, literal),
            Argument::NumericLiteral(_)
            | Argument::BooleanLiteral(_)
            | Argument::NullLiteral(_)
            | Argument::BigIntLiteral(_)
            | Argument::RegExpLiteral(_) => {
                pattern.kind() == NodeKind::Literal && pattern.flags() & FLAG_TYPEOF_STRING == 0
            }
            other => other.as_expression().is_some_and(|expression| {
                self.computed_strings
                    && pattern.kind() == NodeKind::Literal
                    && pattern.flags() & FLAG_TYPEOF_STRING != 0
                    || self.match_expr(pattern, expression)
            }),
        }
    }

    fn match_string_literal(&self, pattern: PatternRef, literal: &StringLiteral<'_>) -> bool {
        let kind = pattern.kind();
        if kind != NodeKind::Literal && kind != NodeKind::Any {
            return false;
        }
        if pattern.flags() & FLAG_NAME != 0 {
            let Some(value) = literal.value.as_str() else {
                return false;
            };
            return self.names[pattern.index()].matches(value);
        }
        true
    }

    fn match_import_source(&self, pattern: PatternRef, literal: &StringLiteral<'_>) -> bool {
        if pattern.flags() & FLAG_SOURCE != 0 {
            return self.match_string_literal(self.sources[pattern.index()], literal);
        }
        matches!(
            pattern.kind(),
            NodeKind::Import | NodeKind::ExportFrom | NodeKind::ExportAll
        )
    }

    fn match_import_expression(&self, pattern: PatternRef, node: &ImportExpression<'_>) -> bool {
        let kind = pattern.kind();
        if kind != NodeKind::ImportExpression && kind != NodeKind::Any {
            return false;
        }
        if pattern.flags() & FLAG_SOURCE != 0 {
            return self.match_expr(self.sources[pattern.index()], &node.source);
        }
        kind == NodeKind::ImportExpression
    }
}

fn node_kind(pattern: &ScriptMatch) -> Result<NodeKind, String> {
    match pattern.node_type.as_deref() {
        None => Ok(NodeKind::Any),
        Some("CallExpression") => Ok(NodeKind::Call),
        Some("MemberExpression") => Ok(NodeKind::Member),
        Some("Identifier") => Ok(NodeKind::Identifier),
        Some("Literal") => Ok(NodeKind::Literal),
        Some("ImportDeclaration") => Ok(NodeKind::Import),
        Some("ExportFromDeclaration") => Ok(NodeKind::ExportFrom),
        Some("ExportAllDeclaration") => Ok(NodeKind::ExportAll),
        Some("ImportExpression") => Ok(NodeKind::ImportExpression),
        Some(other) => Err(format!("unsupported script.query match type {other}")),
    }
}

fn compile_select(kind: NodeKind, select: &str) -> Result<Select, String> {
    let mut parts = select.split('.');
    match (parts.next(), parts.next(), parts.next(), parts.next()) {
        (Some("arguments"), Some(index), Some("value"), None) => {
            if !matches!(kind, NodeKind::Call | NodeKind::Any) {
                return Err(format!(
                    "script.query select arguments.N.value does not apply to {}",
                    kind_name(kind)
                ));
            }
            let index = index.parse::<u16>().map_err(|_| {
                format!("script.query select argument index must be an integer, got {index}")
            })?;
            Ok(Select::Argument(index))
        }
        (Some("source"), Some("value"), None, None) => {
            if !matches!(
                kind,
                NodeKind::Import
                    | NodeKind::ExportFrom
                    | NodeKind::ExportAll
                    | NodeKind::ImportExpression
                    | NodeKind::Any
            ) {
                return Err(format!(
                    "script.query select source.value does not apply to {}",
                    kind_name(kind)
                ));
            }
            Ok(Select::Source)
        }
        (Some("arguments"), Some(index), Some(property), Some("value"))
            if parts.next().is_none() && !property.is_empty() =>
        {
            if !matches!(kind, NodeKind::Call | NodeKind::Any) {
                return Err(format!(
                    "script.query select arguments.N.<property>.value does not apply to {}",
                    kind_name(kind)
                ));
            }
            let index = index.parse::<u16>().map_err(|_| {
                format!("script.query select argument index must be an integer, got {index}")
            })?;
            Ok(Select::ArgumentProperty(index, property.into()))
        }
        _ => Err(format!(
            "unsupported script.query select {select}; expected arguments.<index>.value, arguments.<index>.<property>.value or source.value"
        )),
    }
}

fn kind_name(kind: NodeKind) -> &'static str {
    match kind {
        NodeKind::Any => "an untyped node",
        NodeKind::Call => "CallExpression",
        NodeKind::Member => "MemberExpression",
        NodeKind::Identifier => "Identifier",
        NodeKind::Literal => "Literal",
        NodeKind::Import => "ImportDeclaration",
        NodeKind::ExportFrom => "ExportFromDeclaration",
        NodeKind::ExportAll => "ExportAllDeclaration",
        NodeKind::ImportExpression => "ImportExpression",
    }
}

fn compile_name(constraint: Option<&NameConstraint>) -> NameTest {
    let Some(constraint) = constraint else {
        return NameTest::Any;
    };
    match constraint {
        NameConstraint::Exact(value) => NameTest::Exact(value.clone().into_boxed_str()),
        NameConstraint::Predicate(predicate) => {
            let checks = [
                predicate.equals.is_some(),
                predicate.starts_with.is_some(),
                predicate.ends_with.is_some(),
                predicate.contains.is_some(),
            ];
            if predicate.not_starts_with.is_empty()
                && checks.iter().filter(|set| **set).count() == 1
            {
                if let Some(value) = &predicate.equals {
                    return NameTest::Exact(value.clone().into_boxed_str());
                }
                if let Some(value) = &predicate.starts_with {
                    return NameTest::StartsWith(value.clone().into_boxed_str());
                }
                if let Some(value) = &predicate.ends_with {
                    return NameTest::EndsWith(value.clone().into_boxed_str());
                }
                if let Some(value) = &predicate.contains {
                    return NameTest::Contains(value.clone().into_boxed_str());
                }
            }
            NameTest::Predicate {
                equals: predicate.equals.clone().map(String::into_boxed_str),
                starts_with: predicate.starts_with.clone().map(String::into_boxed_str),
                ends_with: predicate.ends_with.clone().map(String::into_boxed_str),
                contains: predicate.contains.clone().map(String::into_boxed_str),
                not_starts_with: predicate
                    .not_starts_with
                    .iter()
                    .map(|prefix| prefix.clone().into_boxed_str())
                    .collect(),
            }
        }
    }
}

struct QueryCollector<'a, F> {
    program: &'a CompiledScriptQueries,
    objects: Option<salp_language_analysis::LocalObjects>,
    hit: F,
}

impl<'a, F: FnMut(usize, ScriptQueryHit<&'a str>)> Visit<'a> for QueryCollector<'_, F> {
    fn visit_call_expression(&mut self, node: &CallExpression<'a>) {
        if let Some(objects) = &self.objects {
            // Match the production visitor. Parenthesized chains can hide
            // private fields or calls on unrelated local objects.
            if !matches!(node.callee.get_inner_expression(), Expression::StaticMemberExpression(member) if !objects.contains(&member.object))
            {
                return walk::walk_call_expression(self, node);
            }
        }
        let len = self.program.call_queries.len();
        for offset in 0..len {
            let query_index = self.program.call_queries[offset];
            let root = self.program.queries[query_index as usize].root;
            let select = &self.program.queries[query_index as usize].select;
            if self.program.match_call(root, node) {
                if let Some(hit) = select_call(node, select) {
                    (self.hit)(query_index as usize, hit);
                }
            }
        }
        walk::walk_call_expression(self, node);
    }

    fn visit_import_declaration(&mut self, node: &ImportDeclaration<'a>) {
        // `import type` and `import { type X }` are erased and do not link a module.
        if !import_is_type_only(node) {
            self.collect_module(ModuleList::Import, &node.source);
        }
        walk::walk_import_declaration(self, node);
    }

    fn visit_export_all_declaration(&mut self, node: &ExportAllDeclaration<'a>) {
        if node.export_kind != ImportOrExportKind::Type {
            self.collect_module(ModuleList::ExportAll, &node.source);
        }
        walk::walk_export_all_declaration(self, node);
    }

    fn visit_export_from_declaration(&mut self, node: &ExportFromDeclaration<'a>) {
        if !export_from_is_type_only(node) {
            self.collect_module(ModuleList::ExportFrom, &node.source);
        }
        walk::walk_export_from_declaration(self, node);
    }

    fn visit_import_expression(&mut self, node: &ImportExpression<'a>) {
        let len = self.program.import_expr_queries.len();
        for offset in 0..len {
            let query_index = self.program.import_expr_queries[offset];
            let root = self.program.queries[query_index as usize].root;
            let select = &self.program.queries[query_index as usize].select;
            if self.program.match_import_expression(root, node) {
                if let Some(hit) = select_expression(&node.source, select) {
                    (self.hit)(query_index as usize, hit);
                }
            }
        }
        walk::walk_import_expression(self, node);
    }
}

enum ModuleList {
    Import,
    ExportFrom,
    ExportAll,
}

impl<F> QueryCollector<'_, F> {
    fn collect_module<'a>(&mut self, list: ModuleList, source: &StringLiteral<'a>)
    where
        F: FnMut(usize, ScriptQueryHit<&'a str>),
    {
        let len = match list {
            ModuleList::Import => self.program.import_queries.len(),
            ModuleList::ExportFrom => self.program.export_from_queries.len(),
            ModuleList::ExportAll => self.program.export_all_queries.len(),
        };
        for offset in 0..len {
            let query_index = match list {
                ModuleList::Import => self.program.import_queries[offset],
                ModuleList::ExportFrom => self.program.export_from_queries[offset],
                ModuleList::ExportAll => self.program.export_all_queries[offset],
            };
            let root = self.program.queries[query_index as usize].root;
            let select = &self.program.queries[query_index as usize].select;
            if self.program.match_import_source(root, source) {
                if let Some(hit) = select_module(source, select) {
                    (self.hit)(query_index as usize, hit);
                }
            }
        }
    }
}

fn import_is_type_only(node: &ImportDeclaration<'_>) -> bool {
    if node.import_kind == ImportOrExportKind::Type {
        return true;
    }
    let Some(specifiers) = node.specifiers.as_ref() else {
        return false;
    };
    !specifiers.is_empty()
        && specifiers.iter().all(|specifier| {
            matches!(
                specifier,
                ImportDeclarationSpecifier::ImportSpecifier(specifier)
                    if specifier.import_kind == ImportOrExportKind::Type
            )
        })
}

fn export_from_is_type_only(node: &ExportFromDeclaration<'_>) -> bool {
    if node.export_kind == ImportOrExportKind::Type {
        return true;
    }
    !node.specifiers.is_empty()
        && node
            .specifiers
            .iter()
            .all(|specifier| specifier.export_kind == ImportOrExportKind::Type)
}

fn select_call<'a>(node: &CallExpression<'a>, select: &Select) -> Option<ScriptQueryHit<&'a str>> {
    match select {
        Select::Argument(index) => string_argument_hit(node.arguments.get(*index as usize)?),
        Select::ArgumentProperty(index, name) => {
            let Expression::ObjectExpression(object) = node
                .arguments
                .get(*index as usize)?
                .as_expression()?
                .get_inner_expression()
            else {
                return None;
            };
            object.properties.iter().find_map(|property| {
                let ObjectPropertyKind::ObjectProperty(property) = property else {
                    return None;
                };
                // A computed key (`[name]`) has no static name.
                if property
                    .key
                    .static_name()
                    .and_then(|key| key.as_str().map(|key| key == &**name))
                    != Some(true)
                {
                    return None;
                }
                match property.value.get_inner_expression() {
                    Expression::StringLiteral(literal) => string_literal_hit(literal),
                    _ => None,
                }
            })
        }
        Select::Source => None,
    }
}

fn select_module<'a>(
    literal: &StringLiteral<'a>,
    select: &Select,
) -> Option<ScriptQueryHit<&'a str>> {
    if !matches!(select, Select::Source) {
        return None;
    }
    string_literal_hit(literal)
}

fn select_expression<'a>(
    expression: &Expression<'a>,
    select: &Select,
) -> Option<ScriptQueryHit<&'a str>> {
    if !matches!(select, Select::Source) {
        return None;
    }
    match expression.get_inner_expression() {
        Expression::StringLiteral(literal) => string_literal_hit(literal),
        _ => None,
    }
}

fn string_argument_hit<'a>(argument: &Argument<'a>) -> Option<ScriptQueryHit<&'a str>> {
    match argument {
        Argument::StringLiteral(literal) => string_literal_hit(literal),
        _ => argument.as_expression().and_then(|expression| {
            match expression.get_inner_expression() {
                Expression::StringLiteral(literal) => string_literal_hit(literal),
                _ => None,
            }
        }),
    }
}

fn string_literal_hit<'a>(literal: &StringLiteral<'a>) -> Option<ScriptQueryHit<&'a str>> {
    let value = literal.value.as_str()?;
    Some(ScriptQueryHit {
        value,
        range: literal_content_range(literal),
    })
}

/// Source range of the literal contents. Escapes stay in the source text, so
/// the span inside the quotes is the provenance, not `value.len()` bytes.
fn literal_content_range(literal: &StringLiteral<'_>) -> Range<usize> {
    let start = literal.span.start as usize;
    let end = literal.span.end as usize;
    if let Some(raw) = literal.raw.as_ref() {
        let raw = raw.as_str();
        let bytes = raw.as_bytes();
        if raw.len() == end.saturating_sub(start)
            && bytes.len() >= 2
            && matches!(bytes[0], b'\'' | b'"' | b'`')
            && bytes[bytes.len() - 1] == bytes[0]
        {
            return (start + 1)..(end - 1);
        }
    }
    start..end
}

fn source_type(file_path: &str) -> SourceType {
    SourceType::from_path(file_path).unwrap_or_else(|_| {
        if file_path.to_ascii_lowercase().ends_with(".ts") {
            SourceType::ts()
        } else {
            SourceType::mjs()
        }
    })
}

/// Evaluate one `script.query` instruction against source text.
#[cfg(test)]
fn query_script(
    file_path: &str,
    source: &str,
    pattern: &ScriptMatch,
    select: &str,
) -> Vec<ScriptQueryHit> {
    let compiled = CompiledScriptQueries::compile([(0, pattern, select)])
        .unwrap_or_else(|error| panic!("script.query failed to compile: {error}"));
    compiled
        .execute(file_path, source)
        .into_iter()
        .next()
        .unwrap_or_default()
}

/// Resolve a relative module specifier against known project files.
///
/// A `.js` / `.mjs` / `.cjs` specifier also matches the TypeScript source of
/// that name when the JavaScript file is absent. TypeScript projects emit
/// those specifiers while the file on disk is still `.ts`.
pub fn resolve_script_import(
    from_file: &str,
    spec: &str,
    known_files: &std::collections::BTreeSet<String>,
) -> Option<String> {
    if !(spec.starts_with("./") || spec.starts_with("../")) {
        return None;
    }
    let joined = join_relative_script_path(from_file, spec)?;
    let mut candidates = Vec::new();
    candidates.push(joined.clone());
    if let Some(sibling) = typescript_sibling(&joined) {
        candidates.push(sibling);
    }
    if !has_script_extension(&joined) {
        for extension in [".ts", ".js", ".mjs", ".cjs"] {
            candidates.push(format!("{joined}{extension}"));
        }
        for extension in [".ts", ".js", ".mjs", ".cjs"] {
            candidates.push(format!("{joined}/index{extension}"));
        }
    }
    candidates
        .into_iter()
        .find(|candidate| known_files.contains(candidate))
}

/// What the import `spec` must say once its file is `from` and the file it
/// resolved to moved from `old` to `new`, spelled the way it was: with or
/// without an extension, and by folder for an `index` file.
pub fn renamed_script_import(spec: &str, from: &str, old: &str, new: &str) -> Option<String> {
    let split = |path: &'_ str| -> (String, String) {
        match path.rsplit_once('.') {
            Some((stem, extension)) if has_script_extension(path) => {
                (stem.to_owned(), extension.to_owned())
            }
            _ => (path.to_owned(), String::new()),
        }
    };
    let (old_stem, old_extension) = split(old);
    let (new_stem, new_extension) = split(new);
    let (spec_stem, spec_extension) = split(spec);
    let mut target = new_stem;
    let mut folder_import = false;
    if !spec_extension.is_empty() {
        // Scripts name a TypeScript file by the JavaScript it becomes.
        target.push('.');
        target.push_str(&if new_extension == old_extension {
            spec_extension
        } else {
            new_extension.replace("ts", "js")
        });
    } else if old_stem.ends_with("/index") && !spec_stem.ends_with("/index") {
        if let Some(folder) = target.strip_suffix("/index") {
            target = folder.to_owned();
            folder_import = true;
        }
    }
    let folder: Vec<&str> = from.split('/').collect();
    let (_, folder) = folder.split_last()?;
    let target: Vec<&str> = target.split('/').collect();
    // A module's stem can equal the name of the importing directory.
    let directories = if folder_import {
        &target[..]
    } else {
        target.split_last()?.1
    };
    let shared = folder
        .iter()
        .zip(directories)
        .take_while(|(left, right)| left == right)
        .count();
    let mut segments = vec![".."; folder.len() - shared];
    if segments.is_empty() {
        segments.push(".");
    }
    segments.extend(&target[shared..]);
    if shared == target.len() {
        segments.push("index");
    }
    Some(segments.join("/"))
}

fn has_script_extension(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    [".js", ".ts", ".mjs", ".cjs", ".mts", ".cts", ".jsx", ".tsx"]
        .iter()
        .any(|extension| lower.ends_with(extension))
}

fn typescript_sibling(path: &str) -> Option<String> {
    let lower = path.to_ascii_lowercase();
    let (suffix_len, replacement) = if lower.ends_with(".mjs") {
        (4, ".mts")
    } else if lower.ends_with(".cjs") {
        (4, ".cts")
    } else if lower.ends_with(".jsx") {
        (4, ".tsx")
    } else if lower.ends_with(".js") {
        (3, ".ts")
    } else {
        return None;
    };
    let mut sibling = path[..path.len() - suffix_len].to_owned();
    sibling.push_str(replacement);
    Some(sibling)
}

fn join_relative_script_path(from_file: &str, spec: &str) -> Option<String> {
    let parent = from_file
        .rsplit_once('/')
        .map(|(parent, _)| parent)
        .unwrap_or("");
    let mut parts = Vec::new();
    if !parent.is_empty() {
        parts.extend(parent.split('/').filter(|part| !part.is_empty()));
    }
    for part in spec.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            other => parts.push(other),
        }
    }
    if parts.is_empty() {
        return None;
    }
    Some(parts.join("/"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn component_pattern(registry_suffix: &str) -> ScriptMatch {
        serde_json::from_value(serde_json::json!({
            "type": "CallExpression",
            "callee": {
                "type": "MemberExpression",
                "property": "registerCustomComponent",
                "object": { "property": { "endsWith": registry_suffix } }
            },
            "arguments": { "0": { "type": "Literal", "typeof": "string" } }
        }))
        .unwrap()
    }

    #[test]
    fn script_command_embedding_reads_the_file_definition() {
        let bundled = bundled_script_command_embedding().expect("bundled script commands");
        assert_eq!(
            bundled.leading_slash,
            EmbeddedMcfunctionLeadingSlash::Forbidden
        );
        let source = "player.runCommandAsync('say hi'); player.sendMessage('say no');";
        let literals = script_command_literals("BP/scripts/main.js", source);
        assert_eq!(
            literals
                .iter()
                .map(|literal| literal.value.as_str())
                .collect::<Vec<_>>(),
            ["say hi"]
        );

        // Another method, argument and policy are data alone.
        let custom = ScriptCommandEmbedding::parse(
            r#"{"embeddedLanguages":[{
                "contentMediaType":"text/x-mcfunction",
                "match":[{"type":"CallExpression","callee":{"type":"Identifier","name":"run"},
                    "arguments":{"1":{"type":"Literal","typeof":"string"}}}],
                "select":"arguments.1.value"}]}"#,
        )
        .unwrap()
        .unwrap();
        let source = "run(player, 'tag @s add a'); run('tag @s add b');";
        let hits = custom
            .queries
            .execute("main.js", source)
            .into_iter()
            .flatten();
        let literals = custom.literals(source, hits);
        assert_eq!(literals.len(), 1);
        assert_eq!(literals[0].value, "tag @s add a");
        assert_eq!(
            literals[0].leading_slash,
            EmbeddedMcfunctionLeadingSlash::Optional
        );

        assert!(ScriptCommandEmbedding::parse(r#"{"id":"script"}"#)
            .unwrap()
            .is_none());
        let entry = |fields: &str| format!(r#"{{"embeddedLanguages":[{fields}]}}"#);
        let call = r#"[{"type":"CallExpression"}]"#;
        for (invalid, message) in [
            (
                entry(&format!(
                    r#"{{"contentMediaType":"text/x-unknown","match":{call},"select":"arguments.0.value"}}"#
                )),
                "unsupported contentMediaType",
            ),
            (
                entry(
                    r#"{"contentMediaType":"text/x-mcfunction","match":[],"select":"arguments.0.value"}"#,
                ),
                "names no pattern",
            ),
            (
                entry(&format!(
                    r#"{{"contentMediaType":"text/x-mcfunction","match":{call},"select":"callee"}}"#
                )),
                "",
            ),
            (
                entry(&format!(
                    r#"{{"contentMediaType":"text/x-mcfunction","match":{call},"select":"arguments.0.value","x-salp-embedded-language":{{"activation":{{}}}}}}"#
                )),
                "activation",
            ),
            (
                format!(
                    r#"{{"embeddedLanguages":[{0},{0}]}}"#,
                    format_args!(
                        r#"{{"contentMediaType":"text/x-mcfunction","match":{call},"select":"arguments.0.value"}}"#
                    )
                ),
                "declared twice",
            ),
        ] {
            let error = ScriptCommandEmbedding::parse(&invalid).unwrap_err();
            assert!(error.contains(message), "{invalid}: {error}");
        }
    }

    #[test]
    fn matches_register_custom_component_queries() {
        let pattern = component_pattern("itemComponentRegistry");
        let source = "itemComponentRegistry.registerCustomComponent('demo:glow', {});\n";
        let hits = query_script("BP/scripts/main.ts", source, &pattern, "arguments.0.value");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].value, "demo:glow");
        assert_eq!(&source[hits[0].range.clone()], "demo:glow");
    }

    #[test]
    fn selects_a_string_property_of_an_object_argument() {
        let pattern: ScriptMatch = serde_json::from_str(
            r#"{"type":"CallExpression","callee":{"type":"MemberExpression","property":"spawnEntity"}}"#,
        )
        .unwrap();
        let source = "dimension.spawnEntity('demo:cow', loc, { initialPersistence: true, spawnEvent: 'demo:grow' });\n\
            dimension.spawnEntity('demo:pig', loc, { spawnEvent: name });\n\
            dimension.spawnEntity('demo:pig', loc);\n";
        let hits = query_script(
            "BP/scripts/main.ts",
            source,
            &pattern,
            "arguments.2.spawnEvent.value",
        );
        let values: Vec<_> = hits.iter().map(|hit| hit.value.as_str()).collect();
        assert_eq!(values, ["demo:grow"]);
        assert_eq!(&source[hits[0].range.clone()], "demo:grow");
        assert!(validate_query(&pattern, "arguments.x.spawnEvent.value").is_err());
    }

    #[test]
    fn matches_wrapped_and_optional_registries() {
        let pattern = component_pattern("itemComponentRegistry");
        let source = concat!(
            "(itemComponentRegistry).registerCustomComponent('demo:paren', {});\n",
            "(itemComponentRegistry as ItemComponentRegistry).registerCustomComponent('demo:as', {});\n",
            "itemComponentRegistry!.registerCustomComponent('demo:nonnull', {});\n",
            "itemComponentRegistry?.registerCustomComponent('demo:opt', {});\n",
        );
        let hits = query_script("BP/scripts/main.ts", source, &pattern, "arguments.0.value");
        let values: Vec<_> = hits.iter().map(|hit| hit.value.as_str()).collect();
        assert_eq!(
            values,
            ["demo:paren", "demo:as", "demo:nonnull", "demo:opt"]
        );
    }

    #[test]
    fn escaped_string_range_covers_the_source_text() {
        let pattern = component_pattern("itemComponentRegistry");
        let source = "itemComponentRegistry.registerCustomComponent('demo:\\u0067low', {});\n";
        let hits = query_script("BP/scripts/main.ts", source, &pattern, "arguments.0.value");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].value, "demo:glow");
        assert_eq!(&source[hits[0].range.clone()], "demo:\\u0067low");
    }

    #[test]
    fn one_walk_separates_block_and_item_registrations() {
        let block = component_pattern("blockComponentRegistry");
        let item = component_pattern("itemComponentRegistry");
        let compiled = CompiledScriptQueries::compile([
            (3, &block, "arguments.0.value"),
            (4, &item, "arguments.0.value"),
        ])
        .unwrap();
        let source = concat!(
            "blockComponentRegistry.registerCustomComponent('demo:pulse', {});\n",
            "itemComponentRegistry.registerCustomComponent('demo:glow', {});\n",
        );
        let hits = compiled.execute("BP/scripts/main.ts", source);
        assert_eq!(compiled.instruction_index(0), 3);
        assert_eq!(hits[0].len(), 1);
        assert_eq!(hits[0][0].value, "demo:pulse");
        assert_eq!(hits[1][0].value, "demo:glow");
    }

    #[test]
    fn type_only_imports_are_not_module_edges() {
        let pattern: ScriptMatch = serde_json::from_value(serde_json::json!({
            "type": "ImportDeclaration"
        }))
        .unwrap();
        let source = concat!(
            "import type { Hidden } from './type_only';\n",
            "import { type Only } from './also_type';\n",
            "import { type A, value } from './mixed';\n",
            "import './side_effect';\n",
        );
        let hits = query_script("BP/scripts/main.ts", source, &pattern, "source.value");
        let values: Vec<_> = hits.iter().map(|hit| hit.value.as_str()).collect();
        assert_eq!(values, ["./mixed", "./side_effect"]);
    }

    #[test]
    fn type_only_reexports_are_not_module_edges() {
        let named: ScriptMatch = serde_json::from_value(serde_json::json!({
            "type": "ExportFromDeclaration"
        }))
        .unwrap();
        let all: ScriptMatch = serde_json::from_value(serde_json::json!({
            "type": "ExportAllDeclaration"
        }))
        .unwrap();
        let source = concat!(
            "export type { Hidden } from './type_only';\n",
            "export { type Only } from './also_type';\n",
            "export { value } from './value_mod';\n",
            "export type * from './type_star';\n",
            "export * from './star';\n",
        );
        let named_hits = query_script("BP/scripts/main.ts", source, &named, "source.value");
        let all_hits = query_script("BP/scripts/main.ts", source, &all, "source.value");
        assert_eq!(
            named_hits
                .iter()
                .map(|hit| hit.value.as_str())
                .collect::<Vec<_>>(),
            ["./value_mod"]
        );
        assert_eq!(
            all_hits
                .iter()
                .map(|hit| hit.value.as_str())
                .collect::<Vec<_>>(),
            ["./star"]
        );
    }

    #[test]
    fn dynamic_import_selects_the_specifier() {
        let pattern: ScriptMatch = serde_json::from_value(serde_json::json!({
            "type": "ImportExpression",
            "source": { "type": "Literal", "typeof": "string" }
        }))
        .unwrap();
        let source = "await import('./glow_extra.js');\nimport(name);\n";
        let hits = query_script("BP/scripts/main.ts", source, &pattern, "source.value");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].value, "./glow_extra.js");
    }

    #[test]
    fn unknown_select_is_rejected() {
        let pattern = component_pattern("itemComponentRegistry");
        let error = CompiledScriptQueries::compile([(0, &pattern, "callee.name")]).unwrap_err();
        assert!(error.contains("select"), "{error}");
        let error = validate_query(&pattern, "source.value").unwrap_err();
        assert!(error.contains("source.value"), "{error}");
    }

    #[test]
    fn nested_call_constraints_keep_their_own_argument_slots() {
        let pattern: ScriptMatch = serde_json::from_value(serde_json::json!({
            "type": "CallExpression",
            "callee": { "type": "Identifier", "name": "outer" },
            "arguments": { "0": { "type": "CallExpression",
                "arguments": { "0": { "type": "Literal", "typeof": "string" } }
            } }
        }))
        .unwrap();
        let hits = query_script(
            "main.js",
            "outer(inner('ok'), 'wanted'); outer('wrong', 'unwanted'); outer(inner(1), 'no');",
            &pattern,
            "arguments.1.value",
        );
        assert_eq!(
            hits.iter()
                .map(|hit| hit.value.as_str())
                .collect::<Vec<_>>(),
            ["wanted"]
        );
    }

    #[test]
    fn relative_import_from_a_script_moved_to_the_root() {
        let target = "BP/scripts/lib/size.ts";
        let result = renamed_script_import("./size.js", "grow.ts", target, target).unwrap();
        assert_eq!(result, "./BP/scripts/lib/size.js");
        assert_eq!(
            resolve_script_import("grow.ts", &result, &[target.to_owned()].into()).as_deref(),
            Some(target)
        );
    }

    #[test]
    fn relative_import_of_a_module_named_like_an_ancestor_directory() {
        let target = "BP/scripts/tool.ts";
        for (from, expected) in [
            ("BP/scripts/tool/main.ts", "../tool"),
            ("BP/scripts/tool/lib/main.ts", "../../tool"),
        ] {
            let result =
                renamed_script_import("../other", from, "BP/scripts/other.ts", target).unwrap();
            assert_eq!(result, expected);
            assert_eq!(
                resolve_script_import(from, &result, &[target.to_owned()].into()).as_deref(),
                Some(target)
            );
        }
    }

    #[test]
    fn resolves_js_specifiers_to_typescript_sources() {
        let mut files = std::collections::BTreeSet::new();
        files.insert("BP/scripts/items/glow_helpers.ts".to_owned());
        files.insert("BP/scripts/items/real.js".to_owned());
        files.insert("BP/scripts/items/real.ts".to_owned());
        assert_eq!(
            resolve_script_import("BP/scripts/items/glow.ts", "./glow_helpers.js", &files)
                .as_deref(),
            Some("BP/scripts/items/glow_helpers.ts")
        );
        assert_eq!(
            resolve_script_import("BP/scripts/items/glow.ts", "./real.js", &files).as_deref(),
            Some("BP/scripts/items/real.js")
        );
        assert_eq!(
            resolve_script_import("BP/scripts/items/glow.ts", "./missing.js", &files),
            None
        );
    }
}
