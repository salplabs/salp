//! An object literal implementing its own method is not a Bedrock receiver.
//! Collect before visiting calls so declaration order and nested closures
//! don't affect which strings are safe to edit.
use oxc::ast::ast::{BindingPattern, Expression, Program, VariableDeclarator};
use oxc::ast_visit::{walk, Visit};

#[derive(Default)]
pub struct LocalObjects<'a>(Vec<&'a str>);

impl<'a> LocalObjects<'a> {
    pub fn collect(program: &Program<'a>) -> Self {
        let mut objects = Self::default();
        if program.source_text.contains('=') && program.source_text.contains('{') {
            objects.visit_program(program);
        }
        objects.0.sort_unstable();
        objects
    }

    pub fn contains(&self, receiver: &Expression<'_>) -> bool {
        match receiver.get_inner_expression() {
            Expression::ObjectExpression(_) => true,
            Expression::Identifier(id) => self.0.binary_search(&id.name.as_str()).is_ok(),
            _ => false,
        }
    }
}

impl<'a> Visit<'a> for LocalObjects<'a> {
    fn visit_variable_declarator(&mut self, node: &VariableDeclarator<'a>) {
        if let (BindingPattern::BindingIdentifier(name), Some(init)) = (&node.id, &node.init) {
            if matches!(init.get_inner_expression(), Expression::ObjectExpression(_)) {
                self.0.push(name.name.as_str());
            }
        }
        walk::walk_variable_declarator(self, node);
    }
}
