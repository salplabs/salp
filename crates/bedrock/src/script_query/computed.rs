//! Strings a script puts together where it names files: template literals,
//! `+`, and constants of the same file.

use super::{literal_content_range, source_type, CompiledScriptQueries, Select};
use crate::lightning_cache::ScriptFileRule;
use oxc::{
    allocator::Allocator,
    ast::ast::{
        BinaryOperator, BindingIdentifier, BindingPattern, CallExpression, ChainElement,
        Declaration, ExportDeclaration, Expression, IdentifierReference, MemberExpression,
        NewExpression, ObjectPropertyKind, Program, SimpleAssignmentTarget, StaticMemberExpression,
        TSTypeQuery, TaggedTemplateExpression, TemplateLiteral, UnaryExpression,
        VariableDeclaration, VariableDeclarationKind,
    },
    ast_visit::{walk, Visit},
    parser::Parser,
    span::GetSpan,
};
use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};
use std::ops::Range;

/// What a script does with a string it puts together.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ScriptTextUse {
    Command,
    /// Names the file `<pack>/<folder><text><extension>`; the folder ends in `/`.
    File {
        folder: String,
        extension: String,
    },
}

/// A string argument that is not one plain string literal.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScriptText {
    pub used_as: ScriptTextUse,
    /// The text, with an `a` for each part only the running script knows:
    /// commands read a letter as a player name as well as a position.
    pub value: String,
    /// Where `value` has those stand-ins.
    pub unknown: Vec<usize>,
    /// The first member whose object cannot safely be renamed. Only a
    /// literal folder before this point can still follow a folder move.
    pub member_limit: Option<usize>,
    /// The parts known from the source, in order.
    pub parts: Vec<ScriptTextPart>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScriptTextPart {
    /// The part's bytes in [`ScriptText::value`].
    pub at: Range<usize>,
    /// The literal contents in the source that spell it.
    pub source: Range<usize>,
    /// The literal's quote: `'`, `"` or a backtick.
    pub quote: u8,
    /// Set when the text comes from a constant.
    pub constant: Option<ScriptConstantUse>,
}

/// One use of a constant.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScriptConstantUse {
    /// The expression that reads it, with its `${}` in a template.
    pub site: Range<usize>,
    pub in_template: bool,
    /// How often this file reads the constant; `None` when something else
    /// may read it too.
    pub uses: Option<usize>,
}

/// The strings `source` puts together and runs as commands, or passes where
/// `rules` expect a file name.
pub(crate) fn script_texts(
    file_path: &str,
    source: &str,
    queries: &CompiledScriptQueries,
    rules: impl Fn(usize) -> Option<ScriptFileRule>,
) -> Vec<ScriptText> {
    let allocator = Allocator::default();
    let parsed = Parser::new(&allocator, source, source_type(file_path)).parse();
    let mut names = Names::default();
    names.visit_program(&parsed.program);
    let queries = CompiledScriptQueries {
        computed_strings: true,
        ..queries.clone()
    };
    let mut collector = Collector {
        queries: &queries,
        rules,
        names: &names,
        texts: Vec::new(),
    };
    collector.visit_program(&parsed.program);
    collector.texts
}

#[derive(Debug, Clone)]
struct Literal {
    value: String,
    source: Range<usize>,
    quote: u8,
}

enum Constant {
    Text(Literal),
    Members(BTreeMap<String, Option<Literal>>),
}

/// A string literal, or a template without substitutions.
fn literal(expression: &Expression<'_>) -> Option<Literal> {
    match expression.get_inner_expression() {
        Expression::StringLiteral(literal) => {
            let source = literal_content_range(literal);
            Some(Literal {
                value: literal.value.as_str()?.to_owned(),
                quote: *literal.raw.as_ref()?.as_str().as_bytes().first()?,
                source,
            })
        }
        Expression::TemplateLiteral(template) if template.expressions.is_empty() => {
            quasi(template, 0)
        }
        _ => None,
    }
}

fn quasi(template: &TemplateLiteral<'_>, index: usize) -> Option<Literal> {
    let quasi = template.quasis.get(index)?;
    Some(Literal {
        value: quasi.value.cooked.as_ref()?.as_str()?.to_owned(),
        source: quasi.span.start as usize..quasi.span.end as usize,
        quote: b'`',
    })
}

#[derive(Default)]
struct MemberReads<'a> {
    unsafe_object: bool,
    total: usize,
    by_key: BTreeMap<&'a str, usize>,
}

/// The file's constants and how often it reads them. Names are not scoped:
/// one that is declared twice counts as unknown.
#[derive(Default)]
struct Names<'a> {
    /// A dynamic key can overwrite any member of that object.
    member_writes: BTreeSet<(&'a str, Option<Cow<'a, str>>)>,
    declared: BTreeMap<String, usize>,
    constants: BTreeMap<String, Constant>,
    exported: BTreeSet<String>,
    reads: BTreeMap<String, usize>,
    member_reads: BTreeMap<&'a str, MemberReads<'a>>,
    non_escaping_reads: BTreeMap<&'a str, usize>,
    exporting: bool,
}

impl<'a> Names<'a> {
    // A method receives the entire object as `this` and can mutate it or
    // return an alias. No member keeps a known value in that case.
    fn record_receiver(&mut self, callee: &Expression<'a>) {
        // An assertion can be inside an optional chain: (table?.change!)().
        let member = match callee.get_inner_expression() {
            Expression::ChainExpression(chain) => match &chain.expression {
                ChainElement::TSNonNullExpression(inner) => inner.expression.get_member_expr(),
                element => element.as_member_expression(),
            },
            expression => expression.as_member_expression(),
        };
        let Some(member) = member else { return };
        if let Expression::Identifier(object) = member.object().get_inner_expression() {
            self.member_writes.insert((object.name.as_str(), None));
        }
    }

    fn record_write(&mut self, member: &MemberExpression<'a>) {
        if let Expression::Identifier(object) = member.object().get_inner_expression() {
            let key = match member {
                MemberExpression::ComputedMemberExpression(computed) => {
                    let expression = computed.expression.get_inner_expression();
                    match expression {
                        Expression::BooleanLiteral(value) => {
                            Some(Cow::Borrowed(if value.value { "true" } else { "false" }))
                        }
                        _ => expression
                            .as_property_key()
                            .static_name()
                            .and_then(|name| name.into_cow_str()),
                    }
                }
                MemberExpression::StaticMemberExpression(member) => {
                    Some(Cow::Borrowed(member.property.name.as_str()))
                }
                MemberExpression::PrivateFieldExpression(_) => return,
            };
            self.member_reads
                .entry(object.name.as_str())
                .or_default()
                .unsafe_object = true;
            self.member_writes.insert((object.name.as_str(), key));
        }
    }

    fn constant(&self, name: &str) -> Option<&Constant> {
        (self.declared.get(name) == Some(&1))
            .then(|| self.constants.get(name))
            .flatten()
    }

    fn uses(&self, name: &str) -> Option<usize> {
        (!self.exported.contains(name)).then(|| self.reads.get(name).copied().unwrap_or(0))
    }

    /// Unknown when anything takes the whole object.
    fn member_uses(&self, name: &str, member: &str) -> Option<usize> {
        let reads = self.member_reads.get(name)?;
        (self.uses(name)? == reads.total).then_some(())?;
        reads.by_key.get(member).copied()
    }
}

impl<'a> Visit<'a> for Names<'a> {
    fn visit_call_expression(&mut self, node: &CallExpression<'a>) {
        self.record_receiver(&node.callee);
        walk::walk_call_expression(self, node);
    }

    fn visit_tagged_template_expression(&mut self, node: &TaggedTemplateExpression<'a>) {
        self.record_receiver(&node.tag);
        walk::walk_tagged_template_expression(self, node);
    }

    fn visit_simple_assignment_target(&mut self, node: &SimpleAssignmentTarget<'a>) {
        if let Some(member) = node
            .as_member_expression()
            .or_else(|| node.get_expression()?.get_member_expr())
        {
            self.record_write(member);
        }
        walk::walk_simple_assignment_target(self, node);
    }

    fn visit_unary_expression(&mut self, node: &UnaryExpression<'a>) {
        if node.operator.is_delete() {
            if let Some(member) = node.argument.get_member_expr() {
                self.record_write(member);
            }
        }
        walk::walk_unary_expression(self, node);
    }

    fn visit_binding_identifier(&mut self, node: &BindingIdentifier<'a>) {
        *self.declared.entry(node.name.to_string()).or_default() += 1;
    }

    fn visit_identifier_reference(&mut self, node: &IdentifierReference<'a>) {
        *self.reads.entry(node.name.to_string()).or_default() += 1;
    }

    fn visit_member_expression(&mut self, node: &MemberExpression<'a>) {
        if let Expression::Identifier(object) = node.object().get_inner_expression() {
            *self
                .non_escaping_reads
                .entry(object.name.as_str())
                .or_default() += 1;
        }
        walk::walk_member_expression(self, node);
    }

    fn visit_ts_type_query(&mut self, node: &TSTypeQuery<'a>) {
        // A type can depend on the initializer, so keep its read count.
        // It cannot pass the object to code that might change it.
        if let Some(object) = node
            .expr_name
            .as_ts_type_name()
            .and_then(|name| name.get_identifier_reference())
        {
            *self
                .non_escaping_reads
                .entry(object.name.as_str())
                .or_default() += 1;
        }
        walk::walk_ts_type_query(self, node);
    }

    fn visit_static_member_expression(&mut self, node: &StaticMemberExpression<'a>) {
        if let Expression::Identifier(object) = &node.object {
            let reads = self.member_reads.entry(object.name.as_str()).or_default();
            reads.total += 1;
            *reads.by_key.entry(node.property.name.as_str()).or_default() += 1;
        }
        walk::walk_static_member_expression(self, node);
    }

    fn visit_export_declaration(&mut self, node: &ExportDeclaration<'a>) {
        self.exporting = matches!(node.declaration, Declaration::VariableDeclaration(_));
        walk::walk_export_declaration(self, node);
    }

    fn visit_variable_declaration(&mut self, node: &VariableDeclaration<'a>) {
        let exported = std::mem::take(&mut self.exporting);
        for declarator in &node.declarations {
            let (BindingPattern::BindingIdentifier(name), Some(init)) =
                (&declarator.id, &declarator.init)
            else {
                continue;
            };
            if exported {
                self.exported.insert(name.name.to_string());
            }
            if node.kind != VariableDeclarationKind::Const {
                continue;
            }
            let constant = match init.get_inner_expression() {
                Expression::ObjectExpression(object) => {
                    // Keep the same parsing hints even for unsafe members.
                    // Substituting a placeholder could turn a player name
                    // or part of a chat message into a command argument.
                    let mut plain = true;
                    let mut members = BTreeMap::new();
                    let mut other_keys = BTreeSet::new();
                    for property in &object.properties {
                        let ObjectPropertyKind::ObjectProperty(property) = property else {
                            plain = false;
                            continue;
                        };
                        let Some(key) = property.key.static_name() else {
                            plain = false;
                            continue;
                        };
                        let Some(key) = key.as_str() else {
                            plain = false;
                            continue;
                        };
                        plain &= property.key.literal_name().is_some()
                            && key != "__proto__"
                            && !other_keys.contains(key);
                        if let Some(value) = literal(&property.value) {
                            members
                                .entry(key.to_owned())
                                .and_modify(|previous| {
                                    plain = false;
                                    *previous = None;
                                })
                                .or_insert(Some(value));
                        } else if plain {
                            plain = !members.contains_key(key);
                            other_keys.insert(key.to_owned());
                        }
                    }
                    if !plain {
                        self.member_reads
                            .entry(name.name.as_str())
                            .or_default()
                            .unsafe_object = true;
                    }
                    Constant::Members(members)
                }
                init => match literal(init) {
                    Some(text) => Constant::Text(text),
                    None => continue,
                },
            };
            self.constants.insert(name.name.to_string(), constant);
        }
        walk::walk_variable_declaration(self, node);
    }
}

/// A script argument naming a definition. These spans are for navigation
/// only: a computed expression is not a literal that rename can replace.
pub(crate) struct IdentifierUse {
    pub kind: &'static str,
    pub value: String,
    pub range: Range<usize>,
}

pub(super) fn identifier_uses(program: &Program<'_>, uses: &mut Vec<IdentifierUse>) {
    // Avoid collecting bindings and receiver information for scripts that
    // cannot contain an identifier call.
    if !program.source_text.contains("\\u")
        && ![
            "spawnEntity",
            "getEntities",
            "EntityTypes",
            "ItemTypes",
            "BlockTypes",
            "BlockPermutation",
            "ItemStack",
            "spawnParticle",
            "playSound",
            "playAnimation",
            "runCommand",
        ]
        .iter()
        .any(|name| program.source_text.contains(name))
    {
        return;
    }
    let mut names = Names::default();
    names.visit_program(program);
    IdentifierCollector {
        names,
        objects: salp_language_analysis::LocalObjects::collect(program),
        uses,
    }
    .visit_program(program);
}

struct IdentifierCollector<'a, 's> {
    names: Names<'s>,
    objects: salp_language_analysis::LocalObjects,
    uses: &'a mut Vec<IdentifierUse>,
}

impl IdentifierCollector<'_, '_> {
    fn known_text(&self, expression: &Expression<'_>) -> Option<ScriptText> {
        let mut text = ScriptText {
            used_as: ScriptTextUse::Command,
            value: String::new(),
            unknown: Vec::new(),
            member_limit: None,
            parts: Vec::new(),
        };
        self.names.append(expression, None, &mut text);
        (text.unknown.is_empty() && text.member_limit.is_none() && !text.value.is_empty())
            .then_some(text)
    }

    fn argument(&mut self, kind: &'static str, expression: &Expression<'_>) {
        let expression = expression.get_inner_expression();
        let Some(text) = self.known_text(expression) else {
            return;
        };
        let span = expression.span();
        let range =
            literal(expression).map_or(span.start as usize..span.end as usize, |v| v.source);
        if kind == "command" {
            let (command, offset, _) = salp_language_analysis::embedded_command_source(&text.value);
            let doc = salp_language_analysis::CommandDocument::new(command);
            doc.visit_identifiers(|kind, value, bytes| {
                let bytes = bytes.start + offset..bytes.end + offset;
                let site = text
                    .parts
                    .iter()
                    .find(|p| {
                        p.constant.is_none()
                            && p.at.start <= bytes.start
                            && p.at.end >= bytes.end
                            && p.source.len() == p.at.len()
                    })
                    .map(|p| {
                        p.source.start + (bytes.start - p.at.start)
                            ..p.source.start + (bytes.end - p.at.start)
                    })
                    .unwrap_or_else(|| range.clone());
                self.uses.push(IdentifierUse {
                    kind,
                    value: value.into(),
                    range: site,
                });
            });
        } else {
            self.uses.push(IdentifierUse {
                kind,
                value: text.value,
                range,
            });
        }
    }
}

impl<'a> Visit<'a> for IdentifierCollector<'_, '_> {
    fn visit_variable_declaration(&mut self, node: &VariableDeclaration<'a>) {
        // The binding pass already knows all simple literals and rejects
        // shadowed names. Fold subsequent immutable string expressions in
        // source order, bounding expansion through repeated concatenations.
        if node.kind == VariableDeclarationKind::Const {
            for declaration in &node.declarations {
                let (BindingPattern::BindingIdentifier(name), Some(init)) =
                    (&declaration.id, &declaration.init)
                else {
                    continue;
                };
                if self.names.declared.get(name.name.as_str()) != Some(&1)
                    || self.names.constants.contains_key(name.name.as_str())
                    || !matches!(
                        init.get_inner_expression(),
                        Expression::TemplateLiteral(_)
                            | Expression::BinaryExpression(_)
                            | Expression::Identifier(_)
                            | Expression::StaticMemberExpression(_)
                    )
                {
                    continue;
                }
                if let Some(text) = self
                    .known_text(init)
                    .filter(|text| text.value.len() <= 4096)
                {
                    let span = init.span();
                    self.names.constants.insert(
                        name.name.to_string(),
                        Constant::Text(Literal {
                            value: text.value,
                            source: span.start as usize..span.end as usize,
                            quote: 0,
                        }),
                    );
                }
            }
        }
        walk::walk_variable_declaration(self, node);
    }

    fn visit_call_expression(&mut self, node: &CallExpression<'a>) {
        if let Expression::StaticMemberExpression(member) = node.callee.get_inner_expression() {
            let receiver = member.object.get_inner_expression();
            let object = match receiver {
                Expression::Identifier(id) => id.name.as_str(),
                _ => "",
            };
            let kind = match (object, member.property.name.as_str()) {
                (_, "spawnEntity") | ("EntityTypes", "get") => Some("entity"),
                (_, "getEntities") => Some("filter"),
                ("ItemTypes", "get") => Some("item"),
                ("BlockTypes", "get") | ("BlockPermutation", "resolve") => Some("block"),
                (_, "spawnParticle") => Some("particle"),
                (_, "playSound") => Some("soundDefinition"),
                (_, "playAnimation") => Some("clientAnimation"),
                (_, "runCommand" | "runCommandAsync") => Some("command"),
                _ => None,
            };
            if let (Some(kind), Some(arg)) =
                (kind, node.arguments.first().and_then(|a| a.as_expression()))
            {
                if !self.objects.contains(receiver) {
                    if kind == "filter" {
                        if let Expression::ObjectExpression(options) = arg.get_inner_expression() {
                            for property in &options.properties {
                                let ObjectPropertyKind::ObjectProperty(field) = property else {
                                    continue;
                                };
                                if field
                                    .key
                                    .static_name()
                                    .is_some_and(|key| key.as_str() == Some("type"))
                                {
                                    self.argument("entity", &field.value);
                                }
                            }
                        }
                    } else {
                        self.argument(kind, arg);
                    }
                }
            }
        }
        walk::walk_call_expression(self, node);
    }

    fn visit_new_expression(&mut self, node: &NewExpression<'a>) {
        if matches!(node.callee.get_inner_expression(), Expression::Identifier(id) if id.name == "ItemStack")
        {
            if let Some(arg) = node.arguments.first().and_then(|a| a.as_expression()) {
                self.argument("item", arg);
            }
        }
        walk::walk_new_expression(self, node);
    }
}

struct Collector<'a, R> {
    queries: &'a CompiledScriptQueries,
    rules: R,
    names: &'a Names<'a>,
    texts: Vec<ScriptText>,
}

impl<'a, R: Fn(usize) -> Option<ScriptFileRule>> Visit<'a> for Collector<'_, R> {
    fn visit_call_expression(&mut self, node: &CallExpression<'a>) {
        for &query_index in &self.queries.call_queries {
            let query = &self.queries.queries[query_index as usize];
            let Select::Argument(argument) = query.select else {
                continue;
            };
            let Some(expression) = node
                .arguments
                .get(argument as usize)
                .and_then(|argument| argument.as_expression())
                .filter(|_| self.queries.match_call(query.root, node))
                // The index has the names plain string literals spell.
                .filter(|expression| {
                    !matches!(
                        expression.get_inner_expression(),
                        Expression::StringLiteral(_)
                    )
                })
            else {
                continue;
            };
            let index = query.instruction_index;
            let used_as = if index == super::COMMAND_QUERY {
                ScriptTextUse::Command
            } else if let Some(rule) = (self.rules)(index as usize) {
                ScriptTextUse::File {
                    folder: rule.folder,
                    extension: rule.extension,
                }
            } else {
                continue;
            };
            let mut text = ScriptText {
                used_as,
                value: String::new(),
                unknown: Vec::new(),
                member_limit: None,
                parts: Vec::new(),
            };
            self.names.append(expression, None, &mut text);
            if !text.parts.is_empty() {
                self.texts.push(text);
            }
        }
        walk::walk_call_expression(self, node);
    }
}

impl Names<'_> {
    /// Adds what `expression` evaluates to; `hole` is its `${}` in a template.
    fn append(
        &self,
        expression: &Expression<'_>,
        hole: Option<Range<usize>>,
        text: &mut ScriptText,
    ) {
        let expression = expression.get_inner_expression();
        let constant_use = |uses| ScriptConstantUse {
            site: hole.clone().unwrap_or_else(|| {
                let span = expression.span();
                span.start as usize..span.end as usize
            }),
            in_template: hole.is_some(),
            uses,
        };
        if let Some(found) = literal(expression) {
            return text.push(&found, None);
        }
        match expression {
            Expression::TemplateLiteral(template) => {
                for index in 0..template.quasis.len() {
                    match quasi(template, index) {
                        Some(found) => text.push(&found, None),
                        None => text.push_unknown(),
                    }
                    if let Some(inner) = template.expressions.get(index) {
                        let start = template.quasis[index].span.end as usize;
                        let end = template
                            .quasis
                            .get(index + 1)
                            .map_or(start, |next| next.span.start as usize);
                        self.append(inner, Some(start..end), text);
                    }
                }
                return;
            }
            Expression::BinaryExpression(sum) if sum.operator == BinaryOperator::Addition => {
                let (value, unknown, parts) =
                    (text.value.len(), text.unknown.len(), text.parts.len());
                self.append(&sum.left, None, text);
                self.append(&sum.right, None, text);
                if text.parts.len() == parts {
                    // Neither side is known text: this may add numbers.
                    if let Some(limit) = &mut text.member_limit {
                        *limit = (*limit).min(value);
                    }
                    text.value.truncate(value);
                    text.unknown.truncate(unknown);
                    text.push_unknown();
                }
                return;
            }
            Expression::Identifier(name) => {
                if let Some(Constant::Text(found)) = self.constant(&name.name) {
                    return text.push(found, Some(constant_use(self.uses(&name.name))));
                }
            }
            Expression::StaticMemberExpression(member) => {
                if let Expression::Identifier(object) = &member.object {
                    let (name, key) = (&*object.name, &*member.property.name);
                    if !self.exported.contains(name)
                        && self.reads.get(name) == self.non_escaping_reads.get(name)
                        && !self.member_writes.contains(&(name, None))
                        && !self
                            .member_writes
                            .contains(&(name, Some(Cow::Borrowed(key))))
                    {
                        if let Some(Constant::Members(members)) = self.constant(name) {
                            if let Some(Some(found)) = members.get(key) {
                                // An initializer can guide parsing without
                                // authorizing an edit to the expression.
                                if self
                                    .member_reads
                                    .get(name)
                                    .is_some_and(|reads| reads.unsafe_object)
                                {
                                    text.member_limit.get_or_insert(text.value.len());
                                }
                                let uses = self.member_uses(name, key);
                                return text.push(found, Some(constant_use(uses)));
                            }
                        }
                    }
                }
                text.member_limit.get_or_insert(text.value.len());
            }
            Expression::ComputedMemberExpression(_) | Expression::ChainExpression(_) => {
                text.member_limit.get_or_insert(text.value.len());
            }
            _ => {}
        }
        text.push_unknown();
    }
}

impl ScriptText {
    fn push(&mut self, literal: &Literal, constant: Option<ScriptConstantUse>) {
        let start = self.value.len();
        self.value.push_str(&literal.value);
        // An empty quasi after a dynamic suffix can still take a closing
        // command quote. Its zero-width span is inside the backticks.
        let after_hole = literal.quote == b'`'
            && constant.is_none()
            && !self.parts.is_empty()
            && self.unknown.last().is_some_and(|at| *at + 1 == start);
        if !literal.value.is_empty() || after_hole {
            self.parts.push(ScriptTextPart {
                at: start..self.value.len(),
                source: literal.source.clone(),
                quote: literal.quote,
                constant,
            });
        }
    }

    fn push_unknown(&mut self) {
        self.unknown.push(self.value.len());
        self.value.push('a');
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_unmodified_object_members_have_known_text() {
        for write in [
            "loot.cow = 'pig'",
            "loot['cow'] = 'pig'",
            "loot['cow' as const] = 'pig'",
            "loot[('cow')] = 'pig'",
            "loot.cow! = 'pig'",
            "delete loot.cow",
            "[loot.cow] = ['pig']",
            "function change() { loot.cow = 'pig' }",
        ] {
            let source = format!("const loot = {{ cow: 'cow', hen: 'hen' }}; {write}; tables.getLootTable(loot.cow); tables.getLootTable(loot.hen)");
            let texts = crate::script_texts("main.ts", &source);
            assert_eq!(
                texts
                    .iter()
                    .map(|text| text.value.as_str())
                    .collect::<Vec<_>>(),
                ["hen"],
                "{write}"
            );
        }
        let source =
            "const loot = { cow: 'cow' }; loot[key] = 'pig'; tables.getLootTable(loot.cow)";
        assert!(crate::script_texts("main.ts", source).is_empty());
    }

    #[test]
    fn non_plain_objects_do_not_supply_editable_members() {
        for override_property in [
            "...other",
            "[key]: 'pig'",
            "cow: choose()",
            "get cow() { return 'pig' }",
            "cow",
        ] {
            let source = format!(
                "const loot = {{ cow: 'cow', {override_property}, hen: 'hen' }};
                 tables.getLootTable(loot.cow); tables.getLootTable(loot.hen)"
            );
            let hints = crate::script_texts("main.ts", &source);
            assert!(!hints.is_empty());
            assert!(
                hints.iter().all(|text| text.member_limit == Some(0)),
                "{override_property}"
            );
        }
    }

    #[test]
    fn member_read_counts_are_scoped_to_the_object_and_key() {
        let source = "
            const first = {a:'one', b:'two'};
            const second = {a:'other'};
            tables.getLootTable(first.a);
            tables.getLootTable(first.b);
            tables.getLootTable(second.a);
            tables.getLootTable(first.a);
        ";
        let texts = crate::script_texts("main.js", source);
        let counts = texts
            .iter()
            .map(|text| {
                (
                    text.value.as_str(),
                    text.parts[0].constant.as_ref().unwrap().uses,
                )
            })
            .collect::<Vec<_>>();
        assert_eq!(
            counts,
            [
                ("one", Some(2)),
                ("two", Some(1)),
                ("other", Some(1)),
                ("one", Some(2))
            ]
        );
    }

    #[test]
    fn numeric_writes_leave_named_members_alone() {
        let source =
            "const loot = { 0: 'cow', hen: 'hen' }; loot[0] = 'pig'; tables.getLootTable(loot.hen)";
        let texts = crate::script_texts("main.js", source);
        assert_eq!(texts.len(), 1);
        assert_eq!(texts[0].value, "hen");
    }

    #[test]
    fn puts_strings_together_from_templates_sums_and_constants() {
        let source = r#"
const NAME = 'demo'
export const SHARED = 'go'
const LOOT = { cow: 'mobs/cow' } as const
let changing = 'x'
player.runCommand('plain')
player.runCommand(`function ${NAME}/${SHARED}`)
player.runCommand('function ' + NAME + '/' + kind)
player.runCommand(`function ${changing}`)
player.runCommand(a + b)
world.getLootTableManager().getLootTable(LOOT.cow)
"#;
        let texts = crate::script_texts("main.ts", source);
        let values = texts
            .iter()
            .map(|text| (text.value.as_str(), text.unknown.as_slice()))
            .collect::<Vec<_>>();
        assert_eq!(
            values,
            [
                ("function demo/go", &[][..]),
                ("function demo/a", &[14][..]),
                ("function a", &[9][..]),
                ("mobs/cow", &[][..]),
            ]
        );
        let spelled = texts[0]
            .parts
            .iter()
            .map(|part| {
                let constant = part.constant.as_ref();
                (
                    &source[part.source.clone()],
                    constant.map(|constant| (&source[constant.site.clone()], constant.uses)),
                )
            })
            .collect::<Vec<_>>();
        assert_eq!(
            spelled,
            [
                ("function ", None),
                ("demo", Some(("${NAME}", Some(2)))),
                ("/", None),
                ("go", Some(("${SHARED}", None))),
            ]
        );
        assert_eq!(
            texts[3].used_as,
            ScriptTextUse::File {
                folder: "loot_tables/".into(),
                extension: ".json".into()
            }
        );
        assert_eq!(texts[3].parts[0].constant.as_ref().unwrap().uses, Some(1));
    }
}
