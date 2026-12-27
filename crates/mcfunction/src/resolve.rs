//! Catalog binding over command AST argument views.
//!
//! One recovering grammar walker supplies validation, completion, hover and
//! embedded-language discovery. Bindings borrow immutable catalog definitions;
//! no command argument or completion metadata is cloned during resolution.

use crate::catalog::{ArgumentType, Command, CommandArgument, CommandCatalog};
use crate::match_type::{is_argument_type, MatchResult};
use crate::schema::SchemaValueProvider;

#[derive(Debug, Clone, Copy)]
pub struct ArgumentBinding<'a> {
    pub command: &'a Command,
    pub argument: &'a CommandArgument,
}

#[derive(Debug, Clone)]
pub(crate) enum BindingFailure {
    UnknownCommand(usize),
    Missing { at: usize, command: String },
    Invalid { at: usize, subcommand: bool },
}

/// Semantic tree edges identify the enclosing command/subcommand definition.
/// Token indices refer to borrowed views of nodes in the document syntax AST.
#[derive(Debug, Clone, Copy)]
#[non_exhaustive]
pub struct BoundNode<'a> {
    pub token: usize,
    /// Index of the enclosing command/subcommand argument in `BoundCommand::nodes`.
    pub parent: Option<usize>,
    pub binding: ArgumentBinding<'a>,
}

#[derive(Debug, Clone, Default)]
pub struct BoundCommand<'a> {
    pub nodes: Vec<BoundNode<'a>>,
    pub expected: Vec<ArgumentBinding<'a>>,
    pub consumed: usize,
    pub(crate) complete: bool,
    pub(crate) failure: Option<BindingFailure>,
}

impl BoundCommand<'_> {
    pub fn is_complete(&self) -> bool {
        self.complete && self.failure.is_none()
    }
}

/// Bind an AST's borrowed argument views to one immutable catalog/context.
pub fn resolve_command<'a>(
    tokens: &[crate::Token<'_>],
    catalog: &'a CommandCatalog,
    schema: &dyn SchemaValueProvider,
) -> BoundCommand<'a> {
    bind_command(tokens.iter().map(|token| token.word), catalog, Some(schema))
}

const MAX_COMMAND_DEPTH: usize = 64;

#[derive(Default)]
struct Branch<'a> {
    expected: Vec<ArgumentBinding<'a>>,
    consumed: usize,
    complete: bool,
    failure: Option<BindingFailure>,
    command_start: usize,
    signature: Option<&'a Command>,
}

/// A cheap checkpoint into borrowed token/AST views. Alternatives clone the
/// cursor without materializing another array of words.
struct Cursor<I: Iterator> {
    words: std::iter::Peekable<I>,
    position: usize,
}

impl<'w, I: Iterator<Item = &'w str> + Clone> Clone for Cursor<I> {
    fn clone(&self) -> Self {
        Self {
            words: self.words.clone(),
            position: self.position,
        }
    }
}

impl<'w, I: Iterator<Item = &'w str> + Clone> Cursor<I> {
    fn new(words: I) -> Self {
        Self {
            words: words.peekable(),
            position: 0,
        }
    }
    fn peek(&mut self) -> Option<&'w str> {
        self.words.peek().copied()
    }
    fn advance_to(&mut self, position: usize) {
        while self.position < position {
            self.words.next();
            self.position += 1;
        }
    }
}

/// Alternatives and nested commands append to one request-local semantic arena.
/// Losing spans are discarded in place. Parent indices retain the semantic tree
/// without an intermediate edge graph or a second flattening allocation.
struct Binder<'a, 's, const NODES: bool, const TRACE: bool> {
    catalog: &'a CommandCatalog,
    schema: Option<&'s dyn SchemaValueProvider>,
    arena: Vec<BoundNode<'a>>,
    trace: ArgumentTrace<'a>,
}

impl<'a, 's, const NODES: bool, const TRACE: bool> Binder<'a, 's, NODES, TRACE> {
    fn new(catalog: &'a CommandCatalog, schema: Option<&'s dyn SchemaValueProvider>) -> Self {
        Self {
            catalog,
            schema,
            arena: Vec::new(),
            trace: ArgumentTrace::default(),
        }
    }
    fn node(
        &mut self,
        token: usize,
        binding: ArgumentBinding<'a>,
        parent: Option<usize>,
    ) -> Option<usize> {
        if !NODES {
            return None;
        }
        let id = self.arena.len();
        self.arena.push(BoundNode {
            token,
            parent,
            binding,
        });
        Some(id)
    }
    // Each alternative appends a contiguous preorder subtree. Keep only the
    // winning span, adjusting its internal parent indices when it moves.
    fn choose<'w, I: Iterator<Item = &'w str> + Clone>(
        &mut self,
        definitions: impl Iterator<Item = &'a Command>,
        cursor: Cursor<I>,
        depth: usize,
        modifier: Option<(ArgumentBinding<'a>, Option<ArgumentBinding<'a>>)>,
        parent: Option<usize>,
    ) -> Branch<'a> {
        let allow_extra = modifier.is_some();
        let mut definitions = definitions.peekable();
        let Some(first) = definitions.next() else {
            return Branch::default();
        };
        if definitions.peek().is_none() {
            let mut branch = self.definition(first, cursor, depth, allow_extra, parent);
            if branch.failure.is_some() {
                branch.expected.clear();
            } else if branch.expected.len() > 1 {
                dedupe_bindings(&mut branch.expected);
            }
            return branch;
        }
        let start = self.arena.len();
        let mut best = None;
        let mut best_range = start..start;
        let mut expected = Vec::new();
        let ends_start = self.trace.modifier_ends.len();
        for definition in std::iter::once(first).chain(definitions) {
            let candidate_start = self.arena.len();
            let mut candidate =
                self.definition(definition, cursor.clone(), depth, allow_extra, parent);
            let rank =
                |value: &Branch<'_>| (value.failure.is_none(), value.consumed, value.complete);
            if candidate.failure.is_none() {
                if TRACE
                    && allow_extra
                    && candidate.complete
                    && candidate.consumed < self.trace.slots.len()
                {
                    self.trace.modifier_ends.push(candidate.consumed);
                }
                if expected.is_empty() {
                    expected = std::mem::take(&mut candidate.expected);
                } else {
                    expected.append(&mut candidate.expected);
                }
            }
            if best
                .as_ref()
                .is_none_or(|current| rank(&candidate) > rank(current))
            {
                best_range = candidate_start..self.arena.len();
                best = Some(candidate);
            }
        }
        // The cursor may already be inside a longer overload. At the end
        // of each shorter one, also offer the enclosing continuations,
        // after the longer overloads' arguments just as at end of input.
        if TRACE {
            if let Some((binding, stop)) =
                modifier.filter(|(binding, _)| binding.argument.allow_multiple)
            {
                for index in ends_start..self.trace.modifier_ends.len() {
                    let token = self.trace.modifier_ends[index];
                    self.propose(token, depth, binding);
                    if let Some(stop) = stop {
                        self.propose(token, depth, stop);
                    }
                }
            }
            self.trace.modifier_ends.truncate(ends_start);
        }
        if NODES {
            let length = best_range.len();
            self.arena.copy_within(best_range.clone(), start);
            self.arena.truncate(start + length);
            let shift = best_range.start - start;
            if shift != 0 {
                for node in &mut self.arena[start..] {
                    if let Some(parent) = &mut node.parent {
                        if *parent >= best_range.start {
                            *parent -= shift;
                        }
                    }
                }
            }
        }
        if expected.len() > 1 {
            dedupe_bindings(&mut expected);
        }
        let mut result = best.unwrap_or_default();
        result.expected = expected;
        result
    }
    fn propose(&mut self, token: usize, depth: usize, binding: ArgumentBinding<'a>) {
        if TRACE {
            let slot = &mut self.trace.slots[token];
            let previous = &mut self.trace.depths[token];
            if depth > *previous {
                slot.clear();
                *previous = depth;
            }
            if depth == *previous
                && !slot
                    .iter()
                    .any(|arg| completion_key(arg) == completion_key(binding.argument))
            {
                slot.push(binding.argument);
            }
        }
    }
    fn matches(&self, word: &str, binding: ArgumentBinding<'a>) -> bool {
        if word.is_empty() {
            return false;
        }
        let argument = binding.argument;
        if argument.argument_type == ArgumentType::String {
            // Partial matches cannot advance the cursor. Skip substring
            // searches when checking alternatives with fixed choices.
            if !argument.additional.values.is_empty() {
                let decoded = salp_json::decode_string_literal(word);
                let value = decoded.as_deref().unwrap_or(word);
                return argument.additional.values.iter().any(|item| item == value);
            }
            if let Some(schema) = self.schema {
                return crate::match_type::argument_string_match(word, argument, schema)
                    == MatchResult::Full;
            }
        }
        is_argument_type(
            word,
            argument,
            Some(&binding.command.command_name),
            self.catalog,
        ) == MatchResult::Full
    }
    fn named<'w, I: Iterator<Item = &'w str> + Clone>(
        &mut self,
        mut cursor: Cursor<I>,
        depth: usize,
        parent: Option<usize>,
    ) -> Branch<'a> {
        let base = cursor.position;
        let Some(name) = cursor.peek() else {
            return Branch::default();
        };
        cursor.advance_to(base + 1);
        let mut definitions = self
            .catalog
            .definitions_for_first(salp_language_analysis::command_name(name), cursor.peek())
            .peekable();
        if definitions.peek().is_none() {
            return Branch {
                consumed: base,
                failure: Some(BindingFailure::UnknownCommand(base)),
                ..Default::default()
            };
        }
        self.choose(definitions, cursor, depth, None, parent)
    }
    fn definition<'w, I: Iterator<Item = &'w str> + Clone>(
        &mut self,
        definition: &'a Command,
        mut cursor: Cursor<I>,
        depth: usize,
        allow_extra: bool,
        parent: Option<usize>,
    ) -> Branch<'a> {
        let base = cursor.position;
        let mut result = Branch {
            signature: Some(definition),
            consumed: base,
            ..Default::default()
        };
        if depth >= MAX_COMMAND_DEPTH {
            result.failure = Some(BindingFailure::Invalid {
                at: base,
                subcommand: false,
            });
            return result;
        }
        for (argument_index, argument) in definition.arguments.iter().enumerate() {
            let binding = ArgumentBinding {
                command: definition,
                argument,
            };
            if argument.argument_type == ArgumentType::Subcommand {
                let stop = definition
                    .arguments
                    .get(argument_index + 1)
                    .map(|argument| ArgumentBinding {
                        command: definition,
                        argument,
                    });
                let mut repeated = false;
                loop {
                    if cursor.peek().is_none() {
                        result.expected.push(binding);
                        if repeated {
                            if let Some(stop) = stop {
                                result.expected.push(stop);
                            }
                        }
                        result.consumed = cursor.position;
                        result.complete = definition.arguments
                            [argument_index + usize::from(repeated)..]
                            .iter()
                            .all(|argument| argument.is_optional);
                        return result;
                    }
                    if repeated {
                        self.propose(cursor.position, depth, binding);
                        if let Some(stop) = stop {
                            self.propose(cursor.position, depth, stop);
                        }
                    }
                    if repeated
                        && stop.is_some_and(|stop| self.matches(cursor.peek().unwrap(), stop))
                    {
                        break;
                    }
                    self.propose(cursor.position, depth, binding);
                    let word = cursor.peek().unwrap();
                    let mut candidates = self
                        .catalog
                        .subcommands_for(&definition.command_name)
                        .iter()
                        .filter(|sub| sub.command_name == word)
                        .peekable();
                    if candidates.peek().is_none() {
                        result.failure = Some(BindingFailure::Invalid {
                            at: cursor.position,
                            subcommand: true,
                        });
                        result.consumed = cursor.position;
                        return result;
                    }
                    let head = self.node(cursor.position, binding, parent);
                    cursor.advance_to(cursor.position + 1);
                    let nested = self.choose(
                        candidates,
                        cursor.clone(),
                        depth + 1,
                        Some((binding, stop)),
                        head,
                    );
                    result.consumed = nested.consumed;
                    if nested.command_start > result.command_start {
                        result.command_start = nested.command_start;
                        result.signature = nested.signature;
                    }
                    if nested.failure.is_some() || !nested.expected.is_empty() {
                        result.complete = nested.complete
                            && definition.arguments[argument_index + 1..]
                                .iter()
                                .all(|argument| argument.is_optional);
                        result.failure = nested.failure;
                        result.expected = nested.expected;
                        if nested.complete && argument.allow_multiple {
                            result.expected.push(binding);
                            result.expected.extend(stop);
                        }
                        return result;
                    }
                    cursor.advance_to(nested.consumed);
                    if !argument.allow_multiple {
                        break;
                    }
                    repeated = true;
                }
                continue;
            }
            if cursor.peek().is_none() {
                result.consumed = cursor.position;
                result.expected.push(binding);
                result.complete = definition.arguments[argument_index..]
                    .iter()
                    .all(|argument| argument.is_optional);
                return result;
            }
            self.propose(cursor.position, depth, binding);
            let node = self.node(cursor.position, binding, parent);
            if argument.argument_type == ArgumentType::Command {
                let nested = self.named(cursor.clone(), depth + 1, node);
                result.command_start = cursor.position.max(nested.command_start);
                result.signature = nested.signature;
                result.complete = nested.complete;
                result.expected = nested.expected;
                result.failure = nested.failure;
                result.consumed = nested.consumed;
                return result;
            }
            if !self.matches(cursor.peek().unwrap(), binding) {
                result.failure = Some(BindingFailure::Invalid {
                    at: cursor.position,
                    subcommand: false,
                });
                result.consumed = cursor.position;
                return result;
            }
            cursor.advance_to(cursor.position + 1);
            result.consumed = cursor.position;
            if argument.allow_multiple {
                // Repeat while words still match; the first other word is
                // left for the following argument.
                while let Some(word) = cursor.peek() {
                    self.propose(cursor.position, depth, binding);
                    if !self.matches(word, binding) {
                        break;
                    }
                    self.node(cursor.position, binding, parent);
                    cursor.advance_to(cursor.position + 1);
                    result.consumed = cursor.position;
                }
                if cursor.peek().is_none() {
                    result.expected.push(binding);
                }
            }
        }
        result.complete = true;
        if !allow_extra && cursor.peek().is_some() {
            result.failure = Some(BindingFailure::Invalid {
                at: cursor.position,
                subcommand: false,
            });
        }
        result
    }
    fn finish(self, branch: Branch<'a>) -> BoundCommand<'a> {
        BoundCommand {
            nodes: self.arena,
            expected: branch.expected,
            consumed: branch.consumed,
            complete: branch.complete,
            failure: branch.failure,
        }
    }
}

pub(crate) fn bind_command<'a, 'w>(
    words: impl Iterator<Item = &'w str> + Clone,
    catalog: &'a CommandCatalog,
    schema: Option<&dyn SchemaValueProvider>,
) -> BoundCommand<'a> {
    bind_command_in(words, catalog, schema, Vec::new())
}

/// Reuse semantic storage across lines in one diagnostics request.
pub(crate) fn bind_command_in<'a, 'w>(
    words: impl Iterator<Item = &'w str> + Clone,
    catalog: &'a CommandCatalog,
    schema: Option<&dyn SchemaValueProvider>,
    mut arena: Vec<BoundNode<'a>>,
) -> BoundCommand<'a> {
    arena.clear();
    arena.reserve(words.size_hint().0);
    let mut binder = Binder::<true, false>::new(catalog, schema);
    binder.arena = arena;
    let result = binder.named(Cursor::new(words), 0, None);
    binder.finish(result)
}

/// Locate the active command using the same overload/recovery decisions as
/// validation, without constructing semantic nodes.
pub(crate) fn active_command<'w, 'a>(
    words: impl Iterator<Item = &'w str> + Clone,
    catalog: &'a CommandCatalog,
    schema: &dyn SchemaValueProvider,
) -> (usize, Option<&'a Command>) {
    let branch =
        Binder::<false, false>::new(catalog, Some(schema)).named(Cursor::new(words), 0, None);
    (branch.command_start, branch.signature)
}

pub fn next_completion_arguments<'a>(
    path: &[&str],
    catalog: &'a CommandCatalog,
    schema: &dyn SchemaValueProvider,
) -> Vec<&'a CommandArgument> {
    next_completion_bindings(path, catalog, schema)
        .into_iter()
        .map(|binding| binding.argument)
        .collect()
}

/// [`next_completion_arguments`] with the command each argument belongs to.
pub(crate) fn next_completion_bindings<'a>(
    path: &[&str],
    catalog: &'a CommandCatalog,
    schema: &dyn SchemaValueProvider,
) -> Vec<ArgumentBinding<'a>> {
    if path.len() <= 1 {
        return Vec::new();
    }
    Binder::<false, false>::new(catalog, Some(schema))
        .named(Cursor::new(path[..path.len() - 1].iter().copied()), 0, None)
        .expected
}

pub fn hover_description_for_token(
    path: &[&str],
    token_index: usize,
    catalog: &CommandCatalog,
    schema: Option<&dyn SchemaValueProvider>,
) -> Option<String> {
    let word = *path.get(token_index)?;
    if word.is_empty() {
        return None;
    }
    if token_index == 0 {
        return command_description(salp_language_analysis::command_name(word), catalog);
    }
    let bound = bind_command(path.iter().copied(), catalog, schema);
    bound
        .nodes
        .iter()
        .filter(|node| node.token == token_index)
        .find_map(|node| {
            describe_token_at(
                node.binding.command,
                node.binding.argument,
                word,
                catalog,
                schema,
            )
        })
}

/// Request-local scratch. Retain the high-water mark of the line length
/// so short lines do not discard the argument buffers of longer ones.
#[derive(Default)]
pub(crate) struct ArgumentTrace<'a> {
    slots: Vec<Vec<&'a CommandArgument>>,
    depths: Vec<usize>,
    // Nested choices borrow the tail and release it before the next line.
    modifier_ends: Vec<usize>,
}

impl<'a> ArgumentTrace<'a> {
    pub(crate) fn trace(
        &mut self,
        tokens: &[crate::Token<'_>],
        catalog: &'a CommandCatalog,
        schema: &dyn SchemaValueProvider,
    ) -> &[Vec<&'a CommandArgument>] {
        if self.slots.len() < tokens.len() {
            self.slots.resize_with(tokens.len(), Vec::new);
            self.depths.resize(tokens.len(), 0);
        }
        let slots = &mut self.slots[..tokens.len()];
        for slot in slots.iter_mut() {
            slot.clear();
        }
        self.depths[..tokens.len()].fill(0);
        let words = tokens.iter().map(|token| token.word);
        let mut binder = Binder::<false, true>::new(catalog, Some(schema));
        binder.trace = std::mem::take(self);
        binder.named(Cursor::new(words), 0, None);
        *self = binder.trace;
        &self.slots[..tokens.len()]
    }
}

fn completion_key(argument: &CommandArgument) -> (&str, &ArgumentType, &[String]) {
    (
        &argument.argument_name,
        &argument.argument_type,
        &argument.additional.values,
    )
}

fn dedupe_bindings(bindings: &mut Vec<ArgumentBinding<'_>>) {
    let mut seen = std::collections::BTreeSet::new();
    bindings.retain(|binding| seen.insert(completion_key(binding.argument)));
}

fn command_description(name: &str, catalog: &CommandCatalog) -> Option<String> {
    catalog
        .command_definitions(name)
        .first()
        .map(|command| command.description.clone())
        .filter(|description| !description.is_empty())
}

fn subcommand_description(
    base_command: &str,
    name: &str,
    catalog: &CommandCatalog,
) -> Option<String> {
    catalog
        .subcommands_for(base_command)
        .iter()
        .find(|sub| sub.command_name == name)
        .map(|sub| sub.description.clone())
        .filter(|description| !description.is_empty())
}

fn argument_description(argument: &CommandArgument) -> Option<String> {
    (!argument.description.is_empty()).then(|| argument.description.clone())
}

fn string_argument_fallback(argument: &CommandArgument) -> Option<String> {
    if !argument.argument_name.is_empty() {
        return Some(format!(
            "Specifies the {} value.",
            argument.argument_name.replace('_', " ")
        ));
    }
    if argument.additional.schema_reference.is_some() || !argument.additional.references.is_empty()
    {
        return Some("A schema-backed identifier.".into());
    }
    None
}

fn describe_token_at(
    command: &Command,
    argument: &CommandArgument,
    word: &str,
    catalog: &CommandCatalog,
    schema: Option<&dyn SchemaValueProvider>,
) -> Option<String> {
    match argument.argument_type {
        ArgumentType::Subcommand => subcommand_description(&command.command_name, word, catalog),
        ArgumentType::Command => {
            command_description(salp_language_analysis::command_name(word), catalog)
        }
        ArgumentType::Selector => argument_description(argument).or_else(|| {
            Some(if word.starts_with('@') {
                "A target selector that selects one or more entities.".into()
            } else if argument.additional.values.iter().any(|value| value == word) {
                format!("The `{word}` option.")
            } else {
                "A player name used as a command target.".into()
            })
        }),
        ArgumentType::Coordinate => argument_description(argument)
            .or_else(|| Some("A relative (~), local (^), or absolute coordinate.".into())),
        ArgumentType::String => {
            if !argument.additional.values.is_empty()
                && argument.additional.values.iter().any(|value| value == word)
            {
                return argument_description(argument)
                    .or_else(|| Some(format!("The `{word}` option.")));
            }
            if let Some(schema) = schema {
                if argument.additional.schema_reference.is_some()
                    || !argument.additional.references.is_empty()
                {
                    if let Some(hover) = schema.reference_hover(
                        argument.additional.schema_reference.as_deref(),
                        &argument.additional.references,
                        word,
                    ) {
                        return Some(hover);
                    }
                }
            }
            if let (Some(schema), Some(reference)) =
                (schema, argument.additional.schema_reference.as_deref())
            {
                if schema.schema_value_is_known(reference, word) {
                    return argument_description(argument);
                }
            }
            argument_description(argument).or_else(|| string_argument_fallback(argument))
        }
        _ => argument_description(argument),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ArgumentType;

    #[test]
    fn cursor_binding_preserves_overloads_and_active_command_on_recovery() {
        let catalog = CommandCatalog::from_jsonc(
            r#"{"vanilla":[{"commands":[
                {"commandName":"outer","arguments":[{"type":"command"}]},
                {"commandName":"inner","arguments":[{"type":"boolean"}]},
                {"commandName":"inner","arguments":[{"type":"number"}]}
            ]}]}"#,
            &salp_project_config::RequiresContext::modern_default(),
        )
        .unwrap();
        for (source, start, complete) in [
            ("outer inner 12", 1, true),
            ("outer outer inner 12", 2, true),
            ("outer inner invalid", 1, false),
            ("outer unknown 12", 1, false),
            ("outer", 0, false),
        ] {
            let document = crate::CommandDocument::new(source);
            let views = document.token_views(&document.lines()[0]);
            let bound = bind_command(
                views.clone().map(|token| token.word),
                &catalog,
                Some(&crate::EmptySchemaProvider),
            );
            assert_eq!(bound.is_complete(), complete, "{source}: {bound:?}");
            assert_eq!(
                active_command(
                    views.map(|token| token.word),
                    &catalog,
                    &crate::EmptySchemaProvider
                )
                .0,
                start,
                "{source}"
            );
            assert!(
                bound
                    .nodes
                    .windows(2)
                    .all(|pair| pair[0].token <= pair[1].token),
                "{source}"
            );
        }
    }

    #[test]
    fn resolves_execute_subcommand_chain() {
        let catalog = CommandCatalog::bundled().unwrap();

        let resolved = next_completion_arguments(
            &["execute", "at", "@s", ""],
            &catalog,
            &crate::EmptySchemaProvider,
        );
        assert!(
            resolved
                .iter()
                .any(|arg| matches!(arg.argument_type, ArgumentType::Subcommand)),
            "{resolved:?}"
        );
    }

    #[test]
    fn resolves_if_discriminator_after_execute() {
        let catalog = CommandCatalog::bundled().unwrap();

        let resolved = next_completion_arguments(
            &["execute", "if", ""],
            &catalog,
            &crate::EmptySchemaProvider,
        );
        assert!(
            resolved.iter().any(|arg| {
                matches!(arg.argument_type, ArgumentType::String)
                    && arg.additional.values.contains(&"block".to_string())
            }),
            "{resolved:?}"
        );
    }

    #[test]
    fn resolves_nested_if_discriminator() {
        let catalog = CommandCatalog::bundled().unwrap();

        let resolved = next_completion_arguments(
            &["execute", "at", "@s", "if", ""],
            &catalog,
            &crate::EmptySchemaProvider,
        );
        assert!(
            resolved.iter().any(|arg| {
                matches!(arg.argument_type, ArgumentType::String)
                    && arg.additional.values.contains(&"block".to_string())
            }),
            "{resolved:?}"
        );
    }

    #[test]
    fn hover_describes_execute_subcommand_with_legacy_definitions() {
        let catalog = CommandCatalog::bundled().unwrap();
        let path = ["execute", "if", "block"];
        let description = hover_description_for_token(&path, 1, &catalog, None).expect("if");
        assert!(
            description.contains("condition"),
            "expected if subcommand description, got: {description}"
        );
    }

    #[test]
    fn hover_describes_string_discriminator() {
        let catalog = CommandCatalog::bundled().unwrap();
        let path = ["execute", "if", "block"];
        let description = hover_description_for_token(&path, 2, &catalog, None).expect("block");
        assert!(
            description.contains("block"),
            "unexpected block description: {description}"
        );
    }

    #[test]
    fn hover_describes_selector_argument() {
        let catalog = CommandCatalog::bundled().unwrap();
        let path = ["execute", "at", "@s"];
        let description = hover_description_for_token(&path, 2, &catalog, None).expect("@s");
        assert!(!description.is_empty(), "{description}");
    }

    #[test]
    fn hover_describes_subcommands_before_run_stop() {
        let catalog = CommandCatalog::bundled().unwrap();
        let path = [
            "execute", "at", "@s", "if", "block", "~", "~-1", "~", "air", "run", "tag", "@s",
            "add", "in_air",
        ];
        let if_desc = hover_description_for_token(&path, 3, &catalog, None).expect("if");
        let block_desc = hover_description_for_token(&path, 4, &catalog, None).expect("block");
        assert!(if_desc.contains("condition"), "{if_desc}");
        assert!(block_desc.contains("block"), "{block_desc}");
    }

    #[test]
    fn hover_describes_chained_subcommands() {
        let catalog = CommandCatalog::bundled().unwrap();
        let path = ["execute", "at", "@s", "if", "block"];
        let at = hover_description_for_token(&path, 1, &catalog, None).expect("at");
        let if_desc = hover_description_for_token(&path, 3, &catalog, None).expect("if");
        assert!(at.contains("execution position"), "{at}");
        assert!(if_desc.contains("condition"), "{if_desc}");
    }

    #[test]
    fn hover_describes_nested_command_after_run() {
        let catalog = CommandCatalog::bundled().unwrap();
        let path = ["execute", "at", "@s", "run", "say"];
        let description = hover_description_for_token(&path, 4, &catalog, None).expect("say");
        assert!(
            description.contains("message"),
            "unexpected say description: {description}"
        );
    }

    #[test]
    fn traced_slots_match_restarted_completion_arguments() {
        use crate::schema::EmptySchemaProvider;

        fn assert_line(catalog: &CommandCatalog, source: &str) {
            let tokens = crate::CommandSyntax::parse(source.trim()).tokens();
            let split = crate::tokenize::split_attached_block_states(
                &tokens,
                catalog,
                &EmptySchemaProvider,
            );
            let mut trace = ArgumentTrace::default();
            let traced = trace.trace(split.as_ref(), catalog, &EmptySchemaProvider);
            let mut path = Vec::new();
            for (index, token) in split.as_ref().iter().enumerate() {
                path.push("");
                let expected = next_completion_arguments(&path, catalog, &EmptySchemaProvider);
                path.pop();
                path.push(token.word);
                let actual = &traced[index];
                assert_eq!(
                    actual.len(),
                    expected.len(),
                    "{source}\n token {index} {:?}\n expected {expected:?}\n actual {actual:?}",
                    token.word
                );
                for (actual, expected) in actual.iter().zip(&expected) {
                    assert_eq!(actual.argument_name, expected.argument_name, "{source}");
                    assert_eq!(actual.argument_type, expected.argument_type, "{source}");
                    assert_eq!(
                        actual.additional.schema_reference, expected.additional.schema_reference,
                        "{source} {:?}",
                        token.word
                    );
                    assert_eq!(
                        actual.additional.values, expected.additional.values,
                        "{source}"
                    );
                }
            }
        }

        let modern = CommandCatalog::bundled().unwrap();
        for source in [
            r#"execute as @s at @s run execute as @s at @s run execute as @s at @s run tellraw @s {"rawtext":[{"text":"hello"}]}"#,
            "execute as @s at @s run say hello",
            "execute run say hello",
            "execute garbage run say hello",
            "execute as run say hello",
            "execute if block ~ ~ ~ stone run say yes",
            "execute if block ~ ~-1 ~ air run say yes",
            r#"execute if block ~ ~ ~ stone ["open_bit"=true] run say yes"#,
            "execute positioned as @s run say hi",
            "execute as @s run execute as @s run say hi",
            r#"tellraw @s {"rawtext":[{"text":"hello"}]}"#,
            r#"titleraw @s title {"rawtext":[]}"#,
            r#"give @s stone 1 0 {"minecraft:keep_on_death":{}}"#,
            "say hello",
            r#"execute as @e[tag="x"] run say hi"#,
            r#"execute as @s run titleraw @a title {"rawtext": [ "#,
            r#"tellraw @a {"rawtext":[{"text":"unfinished"#,
            "setblock ~ ~ ~ stone",
            "tp @s ~ ~ ~",
            "scoreboard players set @s obj 1",
            "/execute as @s run say hi",
            r#"say tellraw @a {"rawtext":[]}"#,
            "execute at @s if block ~ ~ ~ stone run tag @s add in_air",
        ] {
            assert_line(&modern, source);
        }

        let legacy = CommandCatalog::for_context(&salp_project_config::RequiresContext {
            target_version: Some("1.19.0".into()),
            ..Default::default()
        })
        .unwrap();
        for source in [
            "execute @s ~ ~ ~ say hi",
            "execute @s ~ ~ ~ detect ~ ~ ~ stone 0 say hi",
            "say hello",
        ] {
            assert_line(&legacy, source);
        }
    }
}
