//! Algebraic rearrangement over compact arena records.
use crate::{ast::Kind, BinaryOp, MolangDocument, NodeId};
use crate::{minifier::is_static, walk::walk_mut};

pub(crate) fn rearrange_optimally(ast: &mut MolangDocument) {
    // Every rewrite needs an operator whose left operand is another one.
    let chained = ast.records().iter().any(|node| {
        matches!(node.kind, Kind::Binary { left, .. }
            if matches!(ast.nodes[left].kind, Kind::Binary { .. }))
    });
    if !chained {
        return;
    }
    for _ in 0..50 {
        let mut changed = false;
        walk_mut(ast, &mut |ast, id| {
            changed |= rearrange_node(ast, id);
        });
        if !changed {
            break;
        }
    }
}
/// Returns `true` when the node was rewritten.
fn rearrange_node(ast: &mut MolangDocument, id: NodeId) -> bool {
    let Kind::Binary {
        op: outer,
        left,
        right: c,
    } = ast.nodes[id].kind
    else {
        return false;
    };
    let Kind::Binary {
        op: inner,
        left: l,
        right: r,
    } = ast.nodes[left].kind
    else {
        return false;
    };
    if !is_static(ast.node(c)) {
        return false;
    }
    let (l_static, r_static) = (is_static(ast.node(l)), is_static(ast.node(r)));
    use BinaryOp::*;
    if !matches!(
        (outer, inner),
        (Add | Subtract, Add | Subtract) | (Multiply | Divide, Multiply | Divide)
    ) {
        return false;
    }
    let span = ast.nodes[id].span.range();
    let (r_kind, c_kind) = (ast.nodes[r].kind, ast.nodes[c].kind);
    let mut binary = |op, left, right| ast.push(Kind::Binary { op, left, right }, span.clone());
    let (op, left, right) = match (l_static, r_static) {
        (true, true) => return false,
        // `x - 2 - 3` is `x - (2 + 3)`, and `x / 2 / 3` is `x / (2 * 3)`.
        (false, true) if inner == outer && matches!(inner, Subtract | Divide) => {
            if inner == Divide {
                // Guard against turning two non-zero divisors into a product
                // smaller than Bedrock's division epsilon.
                if let (Kind::Number(rv), Kind::Number(cv)) = (r_kind, c_kind) {
                    if rv.abs() >= crate::evaluator::DIVIDE_EPSILON
                        && cv.abs() >= crate::evaluator::DIVIDE_EPSILON
                        && (rv * cv).abs() < crate::evaluator::DIVIDE_EPSILON
                    {
                        return false;
                    }
                }
            }
            let combine = if inner == Subtract { Add } else { Multiply };
            (inner, l, binary(combine, r, c))
        }
        // `x - 2 + 3` is `(3 - 2) + x`, and `x / 2 * 3` is `(3 / 2) * x`.
        (false, true) if matches!(inner, Subtract | Divide) => (outer, binary(inner, c, r), l),
        // `x + 2 - 3` is `(2 - 3) + x`.
        (false, true) => (inner, binary(outer, r, c), l),
        // `2 - x + 3` is `(2 + 3) - x`.
        _ => (inner, binary(outer, l, c), r),
    };
    ast.nodes[id].kind = Kind::Binary { op, left, right };
    true
}
