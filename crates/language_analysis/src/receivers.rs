//! Keep locally constructed receivers out of embedded script edits. Reference
//! IDs distinguish shadowed bindings even in a bundled or minified module.
use oxc::ast::{
    ast::{Expression, Program},
    AstKind,
};
use oxc::semantic::SemanticBuilder;

#[derive(Default)]
pub struct LocalObjects(Vec<bool>);

impl LocalObjects {
    pub fn collect(program: &Program<'_>) -> Self {
        let source = program.source_text;
        if !source.contains('=') || !(source.contains('{') || source.contains("new")) {
            return Self::default();
        }
        let semantic = SemanticBuilder::new()
            .with_build_nodes(true)
            .build(program)
            .semantic;
        let scopes = semantic.scoping();
        let mut local = Vec::new();
        for symbol in scopes.symbol_ids() {
            let AstKind::VariableDeclarator(decl) = semantic.symbol_declaration(symbol).kind()
            else {
                continue;
            };
            if decl
                .init
                .as_ref()
                .is_some_and(|init| constructed(init.get_inner_expression()))
            {
                for reference in scopes.get_resolved_reference_ids(symbol) {
                    if local.is_empty() {
                        local.resize(scopes.references_len(), false);
                    }
                    local[reference.index()] = true;
                }
            }
        }
        Self(local)
    }

    pub fn contains(&self, receiver: &Expression<'_>) -> bool {
        match receiver.get_inner_expression() {
            Expression::Identifier(id) => id
                .reference_id
                .get()
                .is_some_and(|r| self.0.get(r.index()) == Some(&true)),
            expr => constructed(expr),
        }
    }
}

fn constructed(expr: &Expression<'_>) -> bool {
    matches!(
        expr,
        Expression::ObjectExpression(_)
            | Expression::NewExpression(_)
            | Expression::ThisExpression(_)
    )
}
