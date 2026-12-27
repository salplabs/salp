//! What to underline for an error: engines report one position inside the
//! code that failed, often its last argument.

use oxc::allocator::Allocator;
use oxc::ast::ast::{
    ArrowFunctionExpression, CallExpression, ComputedMemberExpression, Expression, Function,
    IdentifierReference, NewExpression, PrivateFieldExpression, StaticMemberExpression,
    ThrowStatement,
};
use oxc::ast_visit::{walk, Visit};
use oxc::parser::Parser;
use oxc::span::{GetSpan, SourceType, Span};
use oxc::syntax::scope::ScopeFlags;
use std::ops::Range;

/// The code around `offset` that threw, up to the end of its line: what a
/// `throw` throws, else the closest call, `new` or member access, else a name.
pub(crate) fn thrown_code(path: &str, source: &str, offset: usize) -> Range<usize> {
    let allocator = Allocator::default();
    let kind = SourceType::from_path(path).unwrap_or_else(|_| SourceType::mjs());
    let parsed = Parser::new(&allocator, source, kind).parse();
    let mut finder = Finder {
        offset: offset as u32,
        thrown: None,
        access: None,
        name: None,
    };
    finder.visit_program(&parsed.program);
    let found = finder.thrown.or(finder.access).or(finder.name);
    let one = source[offset..].chars().next().map_or(0, char::len_utf8);
    let range = found.map_or(offset..offset + one, |span| {
        span.start as usize..span.end as usize
    });
    let line = source[range.clone()].lines().next().unwrap_or_default();
    range.start..range.start + line.trim_end().len()
}

struct Finder {
    offset: u32,
    thrown: Option<Span>,
    access: Option<Span>,
    name: Option<Span>,
}

impl Finder {
    fn holds(&self, span: Span) -> bool {
        (span.start..span.end).contains(&self.offset)
    }

    /// Code outside a function did not throw what its body did.
    fn enter_function(&mut self, body: Option<Span>) {
        if body.is_some_and(|body| self.holds(body)) {
            (self.thrown, self.access) = (None, None);
        }
    }

    /// Nodes are visited from the outside in, so the closest one stays.
    fn access(&mut self, span: Span) {
        if self.holds(span) {
            self.access = Some(span);
        }
    }

    /// A called member (`a.b` of `a.b()`) is underlined with its call.
    fn visit_callee(&mut self, callee: &Expression<'_>) {
        match callee {
            Expression::StaticMemberExpression(member) => self.visit_expression(&member.object),
            _ => self.visit_expression(callee),
        }
    }
}

impl<'a> Visit<'a> for Finder {
    fn visit_function(&mut self, function: &Function<'a>, flags: ScopeFlags) {
        self.enter_function(function.body.as_ref().map(|body| body.span));
        walk::walk_function(self, function, flags);
    }

    fn visit_arrow_function_expression(&mut self, function: &ArrowFunctionExpression<'a>) {
        self.enter_function(Some(function.body.span()));
        walk::walk_arrow_function_expression(self, function);
    }

    fn visit_throw_statement(&mut self, throw: &ThrowStatement<'a>) {
        if self.holds(throw.span) {
            self.thrown = Some(throw.argument.span());
        }
        walk::walk_throw_statement(self, throw);
    }

    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        self.access(call.span);
        self.visit_callee(&call.callee);
        self.visit_arguments(&call.arguments);
    }

    fn visit_new_expression(&mut self, new: &NewExpression<'a>) {
        self.access(new.span);
        self.visit_callee(&new.callee);
        self.visit_arguments(&new.arguments);
    }

    fn visit_static_member_expression(&mut self, member: &StaticMemberExpression<'a>) {
        self.access(member.span);
        walk::walk_static_member_expression(self, member);
    }

    fn visit_computed_member_expression(&mut self, member: &ComputedMemberExpression<'a>) {
        self.access(member.span);
        walk::walk_computed_member_expression(self, member);
    }

    fn visit_private_field_expression(&mut self, member: &PrivateFieldExpression<'a>) {
        self.access(member.span);
        walk::walk_private_field_expression(self, member);
    }

    fn visit_identifier_reference(&mut self, name: &IdentifierReference<'a>) {
        if self.holds(name.span) {
            self.name = Some(name.span);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `‸` marks the reported position.
    fn underlined(marked: &str) -> String {
        let offset = marked.find('‸').unwrap();
        let source = marked.replace('‸', "");
        source[thrown_code("a.ts", &source, offset)].to_owned()
    }

    #[test]
    fn underlines_the_expression_that_threw() {
        for (marked, expected) in [
            ("throw new ‸Error('no');", "new Error('no')"),
            ("throw new Error(`no ${‸kind}`);", "new Error(`no ${kind}`)"),
            ("const e = new ‸Error('é'); throw e;", "new Error('é')"),
            ("const a: X = JSON.‸parse(text);", "JSON.parse(text)"),
            ("run(it.‸size.width);", "it.size"),
            ("run(it.size.‸width);", "it.size.width"),
            ("list[‸0].id;", "list[0]"),
            ("const a = 1 + ‸gone;", "gone"),
            ("each(() => { ‸gone; });", "gone"),
            ("each(() => ‸gone);", "gone"),
            ("throw new ‸Error(\n\t'no'\n);", "new Error("),
            ("const a = ‸1;", "1"),
            ("a‸", ""),
        ] {
            assert_eq!(underlined(marked), expected, "{marked}");
        }
    }
}
