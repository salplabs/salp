//! Command-line validation.

use crate::catalog::{ArgumentType, CommandArgument, CommandCatalog};
use crate::match_type::{is_argument_type, MatchResult};
use crate::schema::{queries_name, reference_name, SchemaValueProvider};
use salp_bedrock_catalog::{MissingName, UNDECLARED_HELP};

use crate::tokenize::{strip_command_comment, Token};

struct LinePositionCtx<'a> {
    syntax: crate::SyntaxView<'a>,
    syntax_origin: usize,
    line_byte_start: usize,
    trimmed_start: usize,
}

impl<'a> LinePositionCtx<'a> {
    fn value(&self, token: &Token) -> Option<crate::SyntaxNodeRef<'a>> {
        self.syntax
            .value_at(self.token_range(token).start - self.syntax_origin)
    }
    fn syntax_token(&self, node: crate::SyntaxNodeRef<'a>) -> Token<'a> {
        let raw = node.text();
        let word = raw.trim();
        let start = node.range().start + self.syntax_origin
            - (self.line_byte_start + self.trimmed_start)
            + raw.len()
            - raw.trim_start().len();
        Token {
            start,
            end: start + word.len(),
            word,
        }
    }
    fn token_range(&self, token: &Token) -> std::ops::Range<usize> {
        let offset = self.line_byte_start + self.trimmed_start;
        offset + token.start..offset + token.end
    }
    fn diagnostic(
        &self,
        token: &Token,
        message: String,
        severity: salp_text::Severity,
    ) -> salp_text::SourceDiagnostic {
        salp_text::SourceDiagnostic {
            range: self.token_range(token),
            severity,
            message,
            source: Some("salp-mcfunction".into()),
            ..Default::default()
        }
    }
}

/// Validate one command line into domain findings (byte spans).
pub fn validate_line(
    line: &str,
    catalog: &CommandCatalog,
    schema: &dyn SchemaValueProvider,
) -> Vec<salp_text::SourceDiagnostic> {
    let command = strip_command_comment(line);
    let trimmed_start = command.len() - command.trim_start().len();
    let trimmed = command.trim_start();
    if trimmed.is_empty() {
        return Vec::new();
    }

    let syntax = crate::CommandSyntax::parse(trimmed);
    let tokens = syntax.tokens();
    validate_normalized_line(
        0,
        trimmed_start,
        &tokens,
        syntax.issues(),
        trimmed_start,
        syntax.view(),
        catalog,
        schema,
        &mut Vec::new(),
    )
}

#[allow(clippy::too_many_arguments)]
fn validate_normalized_line<'a>(
    line_byte_start: usize,
    trimmed_start: usize,
    tokens: &[Token],
    issues: &[crate::SyntaxIssue],
    issue_offset: usize,
    syntax: crate::SyntaxView<'_>,
    catalog: &'a CommandCatalog,
    schema: &dyn SchemaValueProvider,
    workspace: &mut Vec<crate::resolve::BoundNode<'a>>,
) -> Vec<salp_text::SourceDiagnostic> {
    let pos = LinePositionCtx {
        syntax,
        syntax_origin: issue_offset,
        line_byte_start,
        trimmed_start,
    };
    let tokens = crate::tokenize::split_attached_block_states(tokens, catalog, schema);
    validate_line_tokens_inner(
        &pos,
        &tokens,
        issues,
        issue_offset,
        catalog,
        schema,
        workspace,
    )
}

/// Diagnostics revisit arguments for overloads and domain checks. Materialize
/// borrowed views once per line in request-local scratch, while reusing the
/// semantic buffer across the document. The AST remains the syntax authority.
#[allow(clippy::too_many_arguments)]
pub(crate) fn validate_retained_line<'a>(
    line_byte_start: usize,
    trimmed_start: usize,
    tokens: &[Token],
    issues: &[crate::SyntaxIssue],
    syntax: crate::SyntaxView<'_>,
    catalog: &'a CommandCatalog,
    schema: &dyn SchemaValueProvider,
    workspace: &mut Vec<crate::resolve::BoundNode<'a>>,
) -> Vec<salp_text::SourceDiagnostic> {
    validate_normalized_line(
        line_byte_start,
        trimmed_start,
        tokens,
        issues,
        0,
        syntax,
        catalog,
        schema,
        workspace,
    )
}

fn append_syntax_findings(
    issues: &[crate::SyntaxIssue],
    offset: usize,
    structured: &[std::ops::Range<usize>],
    findings: &mut Vec<salp_text::SourceDiagnostic>,
) {
    for issue in issues {
        let range = offset + issue.span.start as usize..offset + issue.span.end as usize;
        if !structured
            .iter()
            .any(|argument| argument.start <= range.start && argument.end >= range.end)
        {
            continue;
        }
        if findings.iter().any(|finding| {
            finding.severity == salp_text::Severity::Error
                && finding.range.start <= range.start
                && finding.range.end >= range.end
        }) {
            continue;
        }
        findings.push(salp_text::SourceDiagnostic {
            range,
            message: issue.message().to_owned(),
            severity: salp_text::Severity::Error,
            code: Some("salp::mcfunction::syntax".into()),
            source: Some("salp-mcfunction".into()),
            ..Default::default()
        });
    }
}

fn validate_line_tokens_inner<'a>(
    pos: &LinePositionCtx,
    tokens: &[Token],
    issues: &[crate::SyntaxIssue],
    issue_offset: usize,
    catalog: &'a CommandCatalog,
    schema: &dyn SchemaValueProvider,
    workspace: &mut Vec<crate::resolve::BoundNode<'a>>,
) -> Vec<salp_text::SourceDiagnostic> {
    let bound = crate::resolve::bind_command_in(
        tokens.iter().map(|token| token.word),
        catalog,
        Some(schema),
        std::mem::take(workspace),
    );
    let findings = validate_bound_line(pos, tokens, issues, issue_offset, &bound, catalog, schema);
    *workspace = bound.nodes;
    findings
}

fn validate_bound_line(
    pos: &LinePositionCtx,
    tokens: &[Token],
    issues: &[crate::SyntaxIssue],
    issue_offset: usize,
    bound: &crate::resolve::BoundCommand<'_>,
    catalog: &CommandCatalog,
    schema: &dyn SchemaValueProvider,
) -> Vec<salp_text::SourceDiagnostic> {
    use crate::resolve::BindingFailure;
    if tokens.is_empty() {
        return Vec::new();
    }
    let missing = (!bound.complete)
        .then_some(&bound.expected)
        .into_iter()
        .flatten()
        .find(|binding| !binding.argument.is_optional);
    let failure = bound.failure.clone().or_else(|| {
        missing.map(|binding| BindingFailure::Missing {
            at: tokens.len().saturating_sub(1),
            command: binding.command.command_name.clone(),
        })
    });
    if let Some(failure) = failure {
        let (at, message) = match failure {
            BindingFailure::UnknownCommand(at) => (
                at,
                format!(
                    "Unknown command \"{}\"",
                    tokens.get(at).map_or("", |token| token.word)
                ),
            ),
            BindingFailure::Missing { at, command } => {
                (at, format!("Missing argument for \"{command}\""))
            }
            BindingFailure::Invalid { at, subcommand } => (
                at,
                format!(
                    "Invalid {} \"{}\"",
                    if subcommand { "subcommand" } else { "argument" },
                    tokens.get(at).map_or("", |token| token.word)
                ),
            ),
        };
        return vec![pos.diagnostic(
            &tokens[at.min(tokens.len() - 1)],
            message,
            salp_text::Severity::Error,
        )];
    }
    let structured = if issues.is_empty() {
        Vec::new()
    } else {
        bound
            .nodes
            .iter()
            .filter(|node| {
                matches!(
                    node.binding.argument.argument_type,
                    ArgumentType::Selector
                        | ArgumentType::BlockState
                        | ArgumentType::ScoreData
                        | ArgumentType::JsonData
                )
            })
            .filter_map(|node| tokens.get(node.token))
            .map(|token| pos.token_range(token))
            .collect()
    };
    let mut findings = Vec::new();
    for node in &bound.nodes {
        let Some(token) = tokens.get(node.token) else {
            continue;
        };
        let target = node.binding.argument;
        let decoded = (target.argument_type == ArgumentType::String)
            .then(|| salp_json::decode_string_literal(token.word))
            .flatten();
        let value = decoded.as_deref().unwrap_or(token.word);
        if matches!(
            target.argument_type,
            ArgumentType::Command | ArgumentType::Subcommand
        ) {
            continue;
        }
        // The shared binder already checked the argument's type and schema
        // match. Only domain constraints remain for the selected overload.
        if target.argument_type != ArgumentType::Selector
            && !target.additional.values.is_empty()
            && !target
                .additional
                .values
                .iter()
                .any(|allowed| allowed == value)
        {
            findings.push(pos.diagnostic(
                token,
                format!("Invalid value \"{}\"", token.word),
                salp_text::Severity::Error,
            ));
            continue;
        }
        if target.argument_type == ArgumentType::Selector
            && !target
                .additional
                .values
                .iter()
                .any(|value| value == token.word)
        {
            findings.extend(validate_selector(token.word, pos, token, catalog, schema));
        }
        if target.argument_type == ArgumentType::BlockState {
            if let Some(block) = node.token.checked_sub(1).and_then(|i| tokens.get(i)) {
                findings.extend(validate_block_states(token, block.word, pos, schema));
            }
        }
        findings.extend(unknown_reference(
            &target.additional,
            value,
            pos,
            token,
            schema,
        ));
    }
    append_syntax_findings(issues, issue_offset, &structured, &mut findings);
    findings
}

fn validate_selector(
    selector: &str,
    pos: &LinePositionCtx,
    token: &Token,
    catalog: &CommandCatalog,
    schema: &dyn SchemaValueProvider,
) -> Vec<salp_text::SourceDiagnostic> {
    let mut warnings = Vec::new();
    if is_player_name(selector) {
        return warnings;
    }

    let base = selector.split('[').next().unwrap_or(selector);

    if !catalog
        .selector_completions
        .iter()
        .any(|completion| completion.contains_candidate(base))
    {
        warnings.push(pos.diagnostic(
            token,
            format!("Invalid selector base \"{base}\""),
            salp_text::Severity::Error,
        ));
        return warnings;
    }

    if selector == base {
        return warnings;
    }

    if !selector
        .as_bytes()
        .get(base.len())
        .is_some_and(|b| *b == b'[')
        || !selector.ends_with(']')
    {
        warnings.push(pos.diagnostic(
            token,
            "Expected selector arguments in brackets".into(),
            salp_text::Severity::Error,
        ));
        return warnings;
    }

    let Some(filters) = pos
        .value(token)
        .and_then(|value| value.child(crate::SyntaxKind::List))
    else {
        return warnings;
    };
    validate_selector_fields(
        filters,
        &catalog.selector_arguments,
        pos,
        catalog,
        schema,
        &mut warnings,
    );
    warnings
}

/// Validates `name=value` entries against their definitions: the filters of a
/// selector, or the fields of a structured filter such as `hasitem`.
fn validate_selector_fields(
    fields: crate::SyntaxNodeRef<'_>,
    selector_args: &[crate::SelectorArgument],
    pos: &LinePositionCtx,
    catalog: &CommandCatalog,
    schema: &dyn SchemaValueProvider,
    warnings: &mut Vec<salp_text::SourceDiagnostic>,
) {
    // The catalog lookup already identifies a unique slot for this key.
    let mut used = 0u64;
    let mut overflow = std::collections::BTreeSet::new();

    for field in fields.fields() {
        let Some((key_node, _, value_node)) = field.assignment() else {
            if field.entry().text().trim().is_empty() {
                continue;
            }
            warnings.push(pos.diagnostic(
                &pos.syntax_token(field.entry()),
                "Expected a selector argument with `=`".into(),
                salp_text::Severity::Error,
            ));
            continue;
        };
        let raw_key = key_node.text();
        let decoded_key = salp_json::decode_string_literal(raw_key);
        let name = decoded_key.as_deref().unwrap_or(raw_key);
        let raw_value = value_node.text();
        let negated = raw_value.starts_with('!');
        let value = raw_value.strip_prefix('!').unwrap_or(raw_value);
        let name_token = pos.syntax_token(key_node);
        let value_token = pos.syntax_token(value_node);
        let Some(index) = selector_args
            .iter()
            .position(|item| item.argument_name == name)
        else {
            warnings.push(pos.diagnostic(
                &name_token,
                format!("Unknown selector argument \"{name}\""),
                salp_text::Severity::Error,
            ));
            continue;
        };
        let schema_arg = &selector_args[index];
        let repeated = if index < u64::BITS as usize {
            let bit = 1u64 << index;
            let repeated = used & bit != 0;
            used |= bit;
            repeated
        } else {
            !overflow.insert(index)
        };
        if repeated
            && schema_arg.additional.multiple_instances_allowed.as_deref() != Some("always")
            && !(schema_arg.additional.multiple_instances_allowed.as_deref() == Some("whenNegated")
                && negated)
        {
            warnings.push(pos.diagnostic(
                &name_token,
                format!("Duplicate selector argument \"{name}\""),
                salp_text::Severity::Error,
            ));
        }

        if negated && !schema_arg.additional.supports_negation {
            warnings.push(pos.diagnostic(
                &value_token,
                format!(
                    "Invalid selector value \"{raw_value}\": \"{name}\" does not support negation"
                ),
                salp_text::Severity::Error,
            ));
            continue;
        }
        let selector_arg = schema_arg;
        let decoded = (selector_arg.argument_type == ArgumentType::String)
            .then(|| salp_json::decode_string_literal(value))
            .flatten();
        let value = decoded.as_deref().unwrap_or(value);
        let match_type = is_argument_type(value, selector_arg, None, catalog);
        if schema_arg.argument_type == ArgumentType::ScoreData
            && schema_arg.additional.value_type == Some(ArgumentType::IntegerRange)
        {
            warnings.extend(validate_scores(
                &value_token,
                selector_arg,
                value_node,
                pos,
                schema,
            ));
            continue;
        }
        if match_type != MatchResult::Full {
            warnings.push(pos.diagnostic(
                &value_token,
                format!("Invalid selector value \"{}\" for \"{name}\"", raw_value),
                salp_text::Severity::Error,
            ));
        } else if !schema_arg.additional.values.is_empty()
            && !schema_arg
                .additional
                .values
                .iter()
                .any(|item| item == value)
        {
            warnings.push(pos.diagnostic(
                &value_token,
                format!("Invalid selector value \"{}\"", raw_value),
                salp_text::Severity::Error,
            ));
        } else if !schema_arg.additional.fields.is_empty() {
            // One map of fields, or a list of such maps. Item and slot names
            // in them stay unchecked.
            let maps = if value_node.kind() == crate::SyntaxKind::Map {
                vec![value_node]
            } else {
                value_node
                    .fields()
                    .filter_map(|field| field.value())
                    .collect()
            };
            for map in maps {
                validate_selector_fields(
                    map,
                    &schema_arg.additional.fields,
                    pos,
                    catalog,
                    &crate::EmptySchemaProvider,
                    warnings,
                );
            }
        } else {
            // Empty tag filters select entities with no tags (or any tags when negated).
            let empty_tag = value.is_empty()
                && (schema_arg
                    .additional
                    .schema_reference
                    .as_deref()
                    .and_then(reference_name)
                    == Some("tag")
                    || queries_name(&schema_arg.additional.references) == Some("tag"));
            if !empty_tag {
                warnings.extend(unknown_reference(
                    &schema_arg.additional,
                    value,
                    pos,
                    &value_token,
                    schema,
                ));
            }
        }
    }
}

/// The warning for `value` when it is not among the argument's known
/// project values and those values are authoritative.
fn unknown_reference(
    additional: &crate::catalog::AdditionalData,
    value: &str,
    pos: &LinePositionCtx,
    token: &Token,
    schema: &dyn SchemaValueProvider,
) -> Option<salp_text::SourceDiagnostic> {
    if let Some(reference) = additional.schema_reference.as_deref() {
        let id = additional.schema_reference_id;
        if let Some(missing) = schema.schema_value_missing(id, reference, value) {
            return Some(unknown_name(reference, value, missing, pos, token));
        }
    }
    let unknown = !additional.references.is_empty()
        && schema.reference_value_is_unknown_id(
            additional.references_id,
            &additional.references,
            value,
        );
    unknown.then(|| {
        let name = queries_name(&additional.references).unwrap_or("schema value");
        pos.diagnostic(
            token,
            format!("Unknown {name} \"{value}\""),
            salp_text::Severity::Warning,
        )
    })
}

fn unknown_name(
    reference: &str,
    value: &str,
    missing: MissingName,
    pos: &LinePositionCtx,
    token: &Token,
) -> salp_text::SourceDiagnostic {
    let name = reference_name(reference).unwrap_or("schema value");
    // `salp.check.definedElsewhere` lists a function by its path, however a command spells it.
    let declared = if name == "function" {
        crate::normalize_function_name(value)
    } else {
        value.to_owned()
    };
    salp_text::SourceDiagnostic {
        code: missing
            .unseen
            .then(|| "salp::mcfunction::undeclared_name".into()),
        help: missing.unseen.then(|| UNDECLARED_HELP.into()),
        undeclared: missing.list.map(|list| (list, declared)),
        ..pos.diagnostic(
            token,
            format!("Unknown {name} \"{value}\""),
            salp_text::Severity::Warning,
        )
    }
}

fn validate_scores(
    token: &Token,
    argument: &CommandArgument,
    map: crate::SyntaxNodeRef<'_>,
    pos: &LinePositionCtx,
    schema: &dyn SchemaValueProvider,
) -> Vec<salp_text::SourceDiagnostic> {
    if !token.word.starts_with('{') || !token.word.ends_with('}') {
        return vec![pos.diagnostic(
            token,
            "Expected score map in braces".into(),
            salp_text::Severity::Error,
        )];
    }
    if token.word[1..token.word.len() - 1].trim().is_empty() {
        return Vec::new();
    }
    let reference = argument.additional.key_reference.as_deref();
    let mut diagnostics = Vec::new();
    for field in map.fields() {
        let entry = pos.syntax_token(field.entry());
        let Some((key, _, value)) = field.assignment() else {
            diagnostics.push(pos.diagnostic(
                &entry,
                "Expected scoreboard objective and range".into(),
                salp_text::Severity::Error,
            ));
            continue;
        };
        let name = key.text();
        let range_token = pos.syntax_token(value);
        if name.is_empty() {
            diagnostics.push(pos.diagnostic(
                &entry,
                "Expected scoreboard objective".into(),
                salp_text::Severity::Error,
            ));
        } else if let Some((reference, missing)) = reference.and_then(|reference| {
            let id = argument.additional.key_reference_id;
            let missing = schema.schema_value_missing(id, reference, name)?;
            Some((reference, missing))
        }) {
            let name_token = Token {
                start: entry.start,
                end: entry.start + name.len(),
                word: name,
            };
            diagnostics.push(unknown_name(reference, name, missing, pos, &name_token));
        }
        let range = range_token
            .word
            .strip_prefix('!')
            .unwrap_or(range_token.word);
        if !crate::match_type::is_integer_range(range) {
            diagnostics.push(pos.diagnostic(
                &range_token,
                format!("Invalid score range \"{}\"", range_token.word),
                salp_text::Severity::Error,
            ));
        }
    }
    diagnostics
}

fn validate_block_states(
    token: &Token,
    block: &str,
    pos: &LinePositionCtx,
    schema: &dyn SchemaValueProvider,
) -> Vec<salp_text::SourceDiagnostic> {
    let Some(states) = schema.block_state_domains(block) else {
        return Vec::new();
    };
    if token.word.len() < 2 || !token.word.starts_with('[') || !token.word.ends_with(']') {
        return Vec::new();
    }
    let mut diagnostics = Vec::new();
    let Some(list) = pos.value(token) else {
        return diagnostics;
    };
    for field in list.fields() {
        let entry = pos.syntax_token(field.entry());
        let Some((key, _, value)) = field.assignment() else {
            continue;
        };
        let name = key.text().trim_matches('"');
        let value = value.text();
        match states.get(name) {
            None => diagnostics.push(pos.diagnostic(
                &entry,
                format!("Unknown block state \"{name}\" for \"{block}\""),
                salp_text::Severity::Warning,
            )),
            Some(values) if !values.is_empty() => {
                let parsed = salp_json::JsonDocument::scalar_literal(value.trim())
                    .map(|_| salp_json::JsonDocument::parse(format!("[{}]", value.trim())));
                let root = parsed.as_ref().and_then(|document| document.root()?.at(0));
                if !root
                    .is_some_and(|value| values.iter().any(|allowed| value.equals_value(allowed)))
                {
                    diagnostics.push(pos.diagnostic(
                        &entry,
                        format!("Unknown value {} for block state \"{name}\"", value.trim()),
                        salp_text::Severity::Warning,
                    ));
                }
            }
            _ => {}
        }
    }
    diagnostics
}

fn is_player_name(token: &str) -> bool {
    !token.starts_with('@')
        && token.len() >= 3
        && token.len() <= 16
        && token
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_')
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::{
        AdditionalData, Command, CommandArgument, CompletionSpec, SelectorArgument,
    };
    use crate::schema::EmptySchemaProvider;
    use salp_text::Severity;

    #[test]
    fn validates_modern_execute_chain() {
        let line = "execute at @s if block ~ ~-1 ~ air run tag @s add in_air";
        let catalog = CommandCatalog::bundled().expect("catalog");
        let diags = validate_line(line, &catalog, &EmptySchemaProvider);
        assert!(
            diags.iter().all(|d| d.severity != Severity::Error),
            "unexpected errors: {diags:?}"
        );
    }

    #[test]
    fn validates_nested_execute_subcommands() {
        let cases = [
            "execute as @s at @s if entity @s run say hi",
            "execute in overworld at @s if block ~ ~ ~ stone run say hi",
        ];
        let catalog = CommandCatalog::bundled().expect("catalog");
        for line in cases {
            let diags = validate_line(line, &catalog, &EmptySchemaProvider);
            assert!(
                diags.iter().all(|d| d.severity != Severity::Error),
                "line {line:?} errors: {diags:?}"
            );
        }
    }

    #[test]
    fn validates_title_with_scores_selector() {
        let line = "title @a[scores={mana=12..}] actionbar textures/astroexp/ui/mana_0.png";
        let catalog = CommandCatalog::bundled().expect("catalog");
        let diags = validate_line(line, &catalog, &EmptySchemaProvider);
        assert!(
            diags.iter().all(|d| d.severity != Severity::Error),
            "unexpected errors: {diags:?}"
        );
    }

    #[test]
    fn diagnostic_range_uses_source_byte_offsets() {
        let line = "tag @s add 😀 extra";
        let catalog = CommandCatalog::bundled().expect("catalog");
        let diags = validate_line(line, &catalog, &EmptySchemaProvider);
        let invalid = diags
            .iter()
            .find(|diag| diag.message.contains("Invalid argument"))
            .expect("expected invalid-argument diagnostic");
        assert_eq!(invalid.range.start, 16, "got {:?}", invalid.range);
        assert_eq!(invalid.range.end, line.len());
    }

    #[test]
    fn tokenizes_tilde_negative_coordinate() {
        let tokens = crate::CommandSyntax::parse("~ ~-1 ~").tokens();
        assert!(tokens.iter().any(|token| token.word == "~-1"));
    }

    #[test]
    fn selector_duplicates_cross_the_inline_mask_boundary() {
        let mut catalog = (*CommandCatalog::bundled().unwrap()).clone();
        catalog.selector_arguments = (0..66)
            .map(|i| SelectorArgument {
                argument_name: format!("field{i}"),
                argument_type: ArgumentType::String,
                is_optional: false,
                allow_multiple: false,
                description: String::new(),
                additional: AdditionalData::default(),
            })
            .collect();
        let findings = validate_line(
            "kill @e[field63=a,field64=b,field63=c,field64=d,field65=e]",
            &catalog,
            &EmptySchemaProvider,
        );
        let messages: Vec<_> = findings
            .iter()
            .map(|finding| finding.message.as_str())
            .collect();
        assert_eq!(
            messages,
            [
                r#"Duplicate selector argument "field63""#,
                r#"Duplicate selector argument "field64""#
            ]
        );
    }

    #[test]
    fn selector_validation_accepts_values_only_completion_specs() {
        let mut catalog = CommandCatalog::default();
        catalog.selector_completions.push(CompletionSpec {
            values: vec!["@x".into()],
            ..Default::default()
        });
        catalog.selector_arguments.push(SelectorArgument {
            is_optional: false,
            allow_multiple: false,
            argument_name: "type".into(),
            description: String::new(),
            argument_type: ArgumentType::String,
            additional: AdditionalData::default(),
        });
        catalog.push_command(Command {
            command_name: "test".into(),
            description: String::new(),
            arguments: vec![CommandArgument {
                argument_name: "target".into(),
                description: String::new(),
                argument_type: ArgumentType::Selector,
                is_optional: false,
                allow_multiple: false,
                additional: AdditionalData::default(),
            }],
        });

        assert!(validate_line("test @x[type=zombie]", &catalog, &EmptySchemaProvider).is_empty());
    }
}
