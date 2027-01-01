//! Static resolution and minification over flat arena records.
use crate::evaluator::{binary_numbers, execute_node, unary};
use crate::parser::{parse_strict, MolangError};
use crate::{ast::Kind, BinaryOp, MolangDocument, MolangNode, NodeId, PostfixOp, UnaryOp};
use crate::{value::MapHost, walk::walk_mut};
use std::collections::{BTreeMap, BTreeSet};
use thiserror::Error;

/// Cross-expression naming state used by [`minify`].
#[derive(Debug, Default, Clone)]
pub struct MinificationContext {
    pub global_variable_map: BTreeMap<String, String>,
    pub next_global_index: usize,
    /// Variables other content reads, as `v.name` or `variable.name`.
    pub protected_variable_names: BTreeSet<String>,
}
pub fn minify(expression: &MolangDocument, context: &mut MinificationContext) -> MolangDocument {
    let mut assigned = assigned_names(expression);
    let mut out = resolve_static(expression);
    if assigned.is_empty() && context.global_variable_map.is_empty() {
        // Without new names the order of the renames does not matter.
        for id in 0..out.nodes.len() as u32 {
            shorten_path(&mut out, NodeId(id), context);
        }
        return out;
    }
    let taken = taken_names(expression, &assigned);
    let mut next_temp = 0;
    crate::walk::walk_subject_mut(&mut out, &mut |ast, id| {
        rename_path(ast, id, context, &mut assigned, &taken, &mut next_temp)
    });
    out
}
pub fn resolve_static(expression: &MolangDocument) -> MolangDocument {
    let mut ast = expression.clone();
    if ast.nodes.len() > 1 {
        crate::rearrange::rearrange_optimally(&mut ast);
        walk_mut(&mut ast, &mut fold_static);
    }
    ast
}
fn fold_static(ast: &mut MolangDocument, id: NodeId) {
    let kind = ast.nodes[id].kind;
    let span = ast.nodes[id].span.range();
    let number = |id| {
        if let Kind::Number(value) = ast.nodes[id].kind {
            Some(value)
        } else {
            None
        }
    };
    let copy = match kind {
        Kind::Group(value) if number(value).is_some() => Some(value),
        Kind::Unary { op, value } if number(value).is_some() => {
            ast.nodes[id].kind = Kind::Number(unary(op, number(value).unwrap()));
            None
        }
        Kind::Unary { .. } | Kind::Call { .. } | Kind::MathCall { .. }
            if is_static(ast.node(id)) =>
        {
            let v = execute_node(ast.node(id), &mut MapHost::default()).number();
            ast.nodes[id].kind = Kind::Number(v);
            None
        }
        Kind::Binary { op, left, right } => {
            let signed_division = ast.version.signed_division_fix();
            if op == BinaryOp::Divide {
                if let (
                    Kind::Binary {
                        op: BinaryOp::Multiply,
                        left: il,
                        right: ir,
                    },
                    Some(denom),
                ) = (ast.nodes[left].kind, number(right))
                {
                    let (l, r) = (number(il), number(ir));
                    let abs = denom.abs();
                    if l.is_some() ^ r.is_some() && abs >= crate::evaluator::DIVIDE_EPSILON {
                        let (factor, rest) = if let Some(factor) = l {
                            (factor, ir)
                        } else {
                            (r.unwrap(), il)
                        };
                        let effective_denom = if signed_division { denom } else { abs };
                        let factor = ast.push(Kind::Number(factor / effective_denom), span);
                        ast.nodes[id].kind = Kind::Binary {
                            op: BinaryOp::Multiply,
                            left: factor,
                            right: rest,
                        };
                        return;
                    }
                }
            }
            let (l, r) = (number(left), number(right));
            if let (Some(l), Some(r)) = (l, r) {
                ast.nodes[id].kind = Kind::Number(binary_numbers(op, l, r, signed_division));
                return;
            }
            use BinaryOp::*;
            // Removing the operator also removes its conversion to a number.
            // A host path or coalescing expression can still return a string.
            let numeric = |id| match ast.nodes[id].kind {
                Kind::Binary { op, .. } => op != Coalesce,
                Kind::Unary { .. } | Kind::MathCall { .. } | Kind::Number(_) => true,
                _ => false,
            };
            match op {
                Add if l == Some(0.0) && numeric(right) => Some(right),
                Add | Subtract if r == Some(0.0) && numeric(left) => Some(left),
                Subtract if l == Some(0.0) => {
                    ast.nodes[id].kind = Kind::Unary {
                        op: UnaryOp::Negate,
                        value: right,
                    };
                    None
                }
                Subtract
                    if ast.node(left).same_syntax(ast.node(right)) && is_pure(ast.node(left)) =>
                {
                    ast.nodes[id].kind = Kind::Number(0.0);
                    None
                }
                // A pure operand may still be infinite or NaN. Only fold zero
                // products above, when both numbers are known.
                Multiply if l == Some(1.0) && numeric(right) => Some(right),
                Multiply | Divide if r == Some(1.0) && numeric(left) => Some(left),
                Add if ast.node(left).same_syntax(ast.node(right)) && is_pure(ast.node(left)) => {
                    let two = ast.push(Kind::Number(2.0), span);
                    ast.nodes[id].kind = Kind::Binary {
                        op: Multiply,
                        left: two,
                        right: left,
                    };
                    None
                }
                _ => None,
            }
        }
        _ => None,
    };
    if let Some(child) = copy {
        ast.nodes[id] = ast.nodes[child];
    }
}
pub fn expression_is_static(expression: &MolangDocument) -> bool {
    is_static(expression.root())
}
pub(crate) fn is_static(expression: MolangNode<'_>) -> bool {
    all_nodes(expression, false)
}
fn is_pure(expression: MolangNode<'_>) -> bool {
    all_nodes(expression, true)
}
fn all_nodes(expression: MolangNode<'_>, pure: bool) -> bool {
    // Most checks end at their first node.
    match expression.ast.nodes[expression.id].kind {
        Kind::Number(_) | Kind::String(_) => return true,
        Kind::Path(_) if !pure => return false,
        _ => {}
    }
    let mut stack: smallvec::SmallVec<[NodeId; 16]> = smallvec::smallvec![expression.id];
    while let Some(id) = stack.pop() {
        let allowed = match expression.ast.nodes[id].kind {
            Kind::Number(_) | Kind::String(_) => true,
            Kind::Path(path) if pure => matches!(
                expression.ast.path_view(path).first(),
                Some("variable" | "v" | "temp" | "t")
            ),
            Kind::Group(_) | Kind::Unary { .. } | Kind::Binary { .. } => true,
            Kind::Return(_) | Kind::Array(_) | Kind::Block(_) | Kind::Ternary { .. } if !pure => {
                true
            }
            Kind::MathCall { func, .. } => func.is_deterministic(),
            Kind::Call { callee, args } if !pure => {
                if !matches!(expression.ast.nodes[callee].kind, Kind::Path(path) if crate::MathBuiltin::from_name_path(expression.ast.path_view(path)).is_some_and(|f| f.is_deterministic()))
                {
                    return false;
                }
                stack.extend(expression.ast.edges[args.range()].iter().copied());
                continue;
            }
            _ => false,
        };
        if !allowed {
            return false;
        }
        stack.extend(expression.ast.children(id));
    }
    true
}
pub fn minify_string(source: &str) -> Result<String, MolangError> {
    Ok(minify(
        &parse_strict(source, "<molang>")?,
        &mut MinificationContext::default(),
    )
    .to_string())
}
pub fn transform_custom_syntax(expression: &MolangDocument) -> MolangDocument {
    lower_postfix(expression).unwrap_or_else(|_| expression.clone())
}

pub(crate) fn lower_postfix(expression: &MolangDocument) -> Result<MolangDocument, crate::Span> {
    let mut ast = expression.clone();
    let has_postfix = |node: &crate::ast::Node| matches!(node.kind, Kind::Postfix { .. });
    if !expression.records().iter().any(has_postfix) {
        return Ok(ast);
    }
    let mut whole_temp = false;
    let root_value = !expression.terminated;
    let mut consumed = vec![None; expression.nodes.len()];
    let mut stack: smallvec::SmallVec<[(NodeId, bool); 32]> =
        smallvec::smallvec![(expression.root, root_value)];
    while let Some((id, used)) = stack.pop() {
        // Expanded arguments can be shared. One use of their result is enough.
        let prior = &mut consumed[id.0 as usize];
        if *prior == Some(true) || *prior == Some(used) {
            continue;
        }
        *prior = Some(used);
        let kind = expression.nodes[id].kind;
        if let Kind::Path(range) = kind {
            whole_temp |=
                range.len == 1 && matches!(expression.path_view(range).first(), Some("t" | "temp"));
        }
        for (index, child) in expression.children(id).enumerate() {
            let needed = match kind {
                Kind::Group(_) => used,
                Kind::Block(list) => used && index + 1 == list.len as usize,
                Kind::Ternary { .. }
                | Kind::Redirect { .. }
                | Kind::Binary {
                    op: BinaryOp::Coalesce,
                    ..
                } => index == 0 || used,
                Kind::Loop { .. } => index == 0,
                Kind::ForEach { .. } => index == 1,
                _ => true,
            };
            stack.push((child, needed));
        }
    }
    let mut taken = None;
    let mut conflict = None;
    let mut next_temp = 0;
    walk_mut(&mut ast, &mut |ast, id| {
        let Kind::Postfix { op, value: target } = ast.nodes[id].kind else {
            return;
        };
        let span = ast.nodes[id].span.range();
        let dynamic = matches!(ast.nodes[target].kind, Kind::Index { index, .. } if !is_static(ast.node(index)));
        // Preserve the bare t[0]++ form when t itself is the array.
        let capture = consumed[id.0 as usize] == Some(true)
            && !(whole_temp
                && id == expression.root
                && matches!(ast.nodes[target].kind, Kind::Index { .. }));
        if whole_temp && (dynamic || capture) {
            conflict = Some(span);
            return;
        }
        let mut temporary = |ast: &mut MolangDocument| {
            let names = taken.get_or_insert_with(|| {
                let mut names = taken_names(expression, &[]);
                // Function expansion appends __m<call> to temporary
                // names. Reserve those caller prefixes as well.
                for (scope, name) in &mut names {
                    if *scope == "t" {
                        if let Some((prefix, _)) = name.split_once("__m") {
                            *name = prefix;
                        }
                    }
                }
                names
            });
            let name = MinificationContext::default().free_name("t", &mut next_temp, names);
            let parts = [ast.owned_text("t"), ast.owned_text(&name)];
            let path = ast.path(&parts);
            ast.push(Kind::Path(path), span.clone())
        };
        let mut statements = smallvec::SmallVec::<[NodeId; 3]>::new();
        let target = match ast.nodes[target].kind {
            Kind::Index { base, index } if dynamic => {
                let temp = temporary(ast);
                statements.push(ast.push(
                    Kind::Assign {
                        target: temp,
                        value: index,
                    },
                    span.clone(),
                ));
                ast.push(Kind::Index { base, index: temp }, span.clone())
            }
            _ => target,
        };
        // Arithmetic can neither recover a string nor undo numeric rounding.
        let prior = if capture {
            let old = temporary(ast);
            statements.push(ast.push(
                Kind::Assign {
                    target: old,
                    value: target,
                },
                span.clone(),
            ));
            old
        } else {
            target
        };
        let mut push = |kind| ast.push(kind, span.clone());
        let one = push(Kind::Number(1.0));
        let updated = push(Kind::Binary {
            op: if op == PostfixOp::Increment {
                BinaryOp::Add
            } else {
                BinaryOp::Subtract
            },
            left: prior,
            right: one,
        });
        let assignment = push(Kind::Assign {
            target,
            value: updated,
        });
        statements.push(assignment);
        let list = ast.list(&statements);
        let block = ast.push(Kind::Block(list), span.clone());
        if capture {
            // The assignment block yields zero. A conditional returns the
            // saved value without converting it to a number.
            ast.nodes[id].kind = Kind::Ternary {
                condition: block,
                yes: one,
                no: prior,
            };
            return;
        }
        let prior = ast.push(
            Kind::Binary {
                op: BinaryOp::Add,
                left: block,
                right: target,
            },
            span,
        );
        ast.nodes[id].kind = Kind::Binary {
            op: if op == PostfixOp::Increment {
                BinaryOp::Subtract
            } else {
                BinaryOp::Add
            },
            left: prior,
            right: one,
        };
    });
    conflict.map_or(Ok(ast), Err)
}
/// Lower postfix operations using the same scratch namespace as
/// [`crate::lower_custom_syntax`].
pub fn try_transform_custom_syntax(
    expression: &MolangDocument,
) -> Result<MolangDocument, TransformError> {
    let mut stack: smallvec::SmallVec<[NodeId; 32]> = smallvec::smallvec![expression.root];
    while let Some(id) = stack.pop() {
        if let Kind::Postfix { value, .. } = expression.nodes[id].kind {
            if !matches!(
                expression.nodes[value].kind,
                Kind::Path(_) | Kind::Index { .. }
            ) {
                return Err(TransformError);
            }
        }
        stack.extend(expression.children(id));
    }
    lower_postfix(expression).map_err(|_| TransformError)
}
#[derive(Debug, Error, Clone, PartialEq, Eq)]
#[error("cannot safely transform this postfix operator")]
pub struct TransformError;
/// The short spelling of a path's scope: `variable` is `v`.
fn short_scope(head: &str) -> Option<&'static str> {
    Some(match head {
        "variable" | "v" => "v",
        "temp" | "t" => "t",
        "query" | "q" => "q",
        "context" | "c" => "c",
        _ => return None,
    })
}

/// A `v.name` or `t.name` the expression assigns.
struct Assigned<'a> {
    scope: &'static str,
    name: &'a str,
    renamed: Renamed,
}
enum Renamed {
    Undecided,
    Keep,
    To(String),
}

/// Sorted by scope and name.
fn assigned_names(expression: &MolangDocument) -> Vec<Assigned<'_>> {
    let mut found = Vec::new();
    let assigns = |node: &crate::ast::Node| matches!(node.kind, Kind::Assign { .. });
    if !expression.records().iter().any(assigns) {
        return found;
    }
    let mut stack: smallvec::SmallVec<[NodeId; 32]> = smallvec::smallvec![expression.root];
    while let Some(id) = stack.pop() {
        if let Kind::Redirect { subject, .. } = expression.nodes[id].kind {
            stack.push(subject);
            continue;
        }
        if let Kind::Assign { target, .. } = expression.nodes[id].kind {
            if let Kind::Path(range) = expression.nodes[target].kind {
                let path = expression.path_view(range);
                if let (2, Some(scope @ ("v" | "t")), Some(name)) =
                    (path.len(), path.first().and_then(short_scope), path.get(1))
                {
                    found.push(Assigned {
                        scope,
                        name,
                        renamed: Renamed::Undecided,
                    });
                }
            }
        }
        stack.extend(expression.children(id));
    }
    found.sort_unstable_by_key(|assigned| (assigned.scope, assigned.name));
    found.dedup_by_key(|assigned| (assigned.scope, assigned.name));
    found
}

/// Names like the generated `v0` that the expression uses but does not assign,
/// so that they keep their meaning.
fn taken_names<'a>(
    expression: &'a MolangDocument,
    assigned: &[Assigned<'_>],
) -> Vec<(&'static str, &'a str)> {
    let paths = expression.records().iter().filter_map(|node| {
        let Kind::Path(range) = node.kind else {
            return None;
        };
        let path = expression.path_view(range);
        let scope = path.first().and_then(short_scope)?;
        let name = path.get(1)?;
        let generated = matches!(name.as_bytes(), [b'v', b'0'..=b'9', ..]);
        (generated && find_assigned(assigned, scope, name).is_none()).then_some((scope, name))
    });
    paths.collect()
}
fn find_assigned(assigned: &[Assigned<'_>], scope: &str, name: &str) -> Option<usize> {
    assigned
        .binary_search_by_key(&(scope, name), |found| (found.scope, found.name))
        .ok()
}

impl MinificationContext {
    fn is_protected(&self, scope: &str, name: &str) -> bool {
        let long = if scope == "v" { "variable" } else { "temp" };
        !self.protected_variable_names.is_empty()
            && [scope, long].iter().any(|scope| {
                self.protected_variable_names
                    .contains(&format!("{scope}.{name}"))
            })
    }
    /// The short name of the variable `name`, given on its first use.
    fn global_name(&mut self, name: &str, taken: &[(&str, &str)]) -> String {
        let name = format!("v.{name}");
        if let Some(short) = self.global_variable_map.get(&name) {
            return member_name(short).to_owned();
        }
        let mut next = self.next_global_index;
        let short = self.free_name("v", &mut next, taken);
        self.next_global_index = next;
        self.global_variable_map.insert(name, format!("v.{short}"));
        short
    }
    /// The next generated name that means nothing else yet.
    fn free_name(&self, scope: &str, next: &mut usize, taken: &[(&str, &str)]) -> String {
        loop {
            let short = format!("v{next}");
            *next += 1;
            if !taken.contains(&(scope, &short)) && !self.is_protected(scope, &short) {
                return short;
            }
        }
    }
}
fn member_name(path: &str) -> &str {
    path.split_once('.').map_or(path, |(_, name)| name)
}

/// Shorten the scope of a path. Members of a variable another expression
/// renamed follow it.
fn shorten_path(ast: &mut MolangDocument, id: NodeId, context: &MinificationContext) {
    let Kind::Path(range) = ast.nodes[id].kind else {
        return;
    };
    let path = ast.path_view(range);
    let Some(scope) = path.first().and_then(short_scope) else {
        return;
    };
    if path.len() >= 2 && scope == "v" && !context.global_variable_map.is_empty() {
        let short = context.global_variable_map.get(&format!("v.{}", &path[1]));
        if let Some(short) = short {
            rename_member(ast, id, range, member_name(short));
            return;
        }
    }
    if path.first() != Some(scope) {
        ast.shorten_scope(range);
    }
}

fn rename_member(ast: &mut MolangDocument, id: NodeId, range: crate::ast::ListRange, name: &str) {
    let range = ast.renamed_path(range, name);
    if ast.path_view(range)[0].len() > 1 {
        ast.shorten_scope(range);
    }
    ast.nodes[id].kind = Kind::Path(range);
}

fn rename_path(
    ast: &mut MolangDocument,
    id: NodeId,
    context: &mut MinificationContext,
    assigned: &mut [Assigned<'_>],
    taken: &[(&str, &str)],
    next_temp: &mut usize,
) {
    let Kind::Path(range) = ast.nodes[id].kind else {
        return;
    };
    let path = ast.path_view(range);
    if let (Some(scope), Some(name)) = (path.first().and_then(short_scope), path.get(1)) {
        // A one-letter variable is short enough already.
        if let (Some(at), true) = (find_assigned(assigned, scope, name), name.len() > 1) {
            let assigned = &mut assigned[at];
            if matches!(assigned.renamed, Renamed::Undecided) {
                assigned.renamed = if context.is_protected(scope, name) {
                    Renamed::Keep
                } else if scope == "v" {
                    Renamed::To(context.global_name(name, taken))
                } else {
                    Renamed::To(context.free_name("t", next_temp, taken))
                };
            }
            if let Renamed::To(short) = &assigned.renamed {
                rename_member(ast, id, range, short);
                return;
            }
        }
    }
    shorten_path(ast, id, context);
}
