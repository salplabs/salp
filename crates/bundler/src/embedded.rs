//! Compact selected literals in the existing Oxc tree before codegen. Their
//! original spans and the input to the source map stay intact.
use oxc::allocator::Allocator;
use oxc::ast::ast::{CallExpression, Expression, ObjectPropertyKind, Program};
use oxc::ast_visit::{walk_js_mut, VisitJsMut};
use salp_language_analysis::ScriptSelect;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum LiteralLanguage {
    Command,
    Molang,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct LiteralRule {
    pub method: Box<str>,
    pub select: ScriptSelect,
    pub language: LiteralLanguage,
}

pub(super) fn compact<'a>(
    allocator: &'a Allocator,
    program: &mut Program<'a>,
    rules: &[LiteralRule],
) {
    let source = program.source_text;
    if !rules.is_empty()
        && (source.contains("\\u") || rules.iter().any(|rule| source.contains(&*rule.method)))
    {
        Literals {
            objects: salp_language_analysis::LocalObjects::collect(program),
            allocator,
            rules,
            scratch: String::new(),
        }
        .visit_program(program);
    }
}

struct Literals<'a, 'r> {
    objects: salp_language_analysis::LocalObjects,
    allocator: &'a Allocator,
    rules: &'r [LiteralRule],
    scratch: String,
}

impl<'a> VisitJsMut<'a> for Literals<'a, '_> {
    fn visit_call_expression(&mut self, call: &mut CallExpression<'a>) {
        if let Expression::StaticMemberExpression(member) = call.callee.get_inner_expression() {
            if self.objects.contains(&member.object) {
                return walk_js_mut::walk_call_expression(self, call);
            }
            for rule in self.rules {
                if member.property.name.as_str() != &*rule.method {
                    continue;
                }
                let (index, key) = match &rule.select {
                    ScriptSelect::Argument(i) => (*i, None),
                    ScriptSelect::ArgumentProperty(i, key) => (*i, Some(key)),
                    ScriptSelect::Source => continue,
                };
                let Some(arg) = call
                    .arguments
                    .get_mut(index as usize)
                    .and_then(|a| a.as_expression_mut())
                else {
                    continue;
                };
                let mut value = arg.get_inner_expression_mut();
                if let Some(key) = key {
                    let Expression::ObjectExpression(object) = value else {
                        continue;
                    };
                    let Some(property) = object.properties.iter_mut().find_map(|p| {
                        let ObjectPropertyKind::ObjectProperty(p) = p else {
                            return None;
                        };
                        (p.key.static_name()?.as_str()? == &**key).then_some(p)
                    }) else {
                        continue;
                    };
                    value = property.value.get_inner_expression_mut();
                }
                let Expression::StringLiteral(literal) = value else {
                    continue;
                };
                let Some(text) = literal.value.as_str() else {
                    continue;
                };
                let changed = match rule.language {
                    LiteralLanguage::Command if text.trim_start().starts_with('/') => false,
                    LiteralLanguage::Command => {
                        salp_language_analysis::format_embedded_command(text, &mut self.scratch)
                    }
                    LiteralLanguage::Molang => salp_molang_syntax::compact(text, &mut self.scratch),
                };
                if changed {
                    literal.value = self.allocator.alloc_str(&self.scratch).into();
                    literal.raw = None;
                }
            }
        }
        walk_js_mut::walk_call_expression(self, call);
    }
}
