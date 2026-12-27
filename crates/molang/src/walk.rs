//! Bottom-up traversal and rewriting over flat arena indices.
use crate::{ast::NodeKind, MolangDocument, MolangNode, NodeId};

/// Visit every reachable node after its children. A replacement is imported
/// into the output arena, so its source may differ from the input's source.
pub fn walk(
    expression: &MolangDocument,
    visit: &mut impl FnMut(MolangNode<'_>) -> Option<MolangDocument>,
) -> MolangDocument {
    let mut next = expression.clone();
    let mut stack = vec![(expression.root, false, 0)];
    let mut results = Vec::new();
    while let Some((id, visited, start)) = stack.pop() {
        if !visited {
            stack.push((id, true, results.len()));
            stack.extend(expression.children(id).rev().map(|child| (child, false, 0)));
            continue;
        }
        let node = next.rebuilt(id, &results[start..]);
        let replacement = visit(next.node(node));
        let node = replacement.map_or(node, |replacement| next.import(replacement.root()));
        results.truncate(start);
        results.push(node);
    }
    next.root = results.pop().unwrap();
    next
}

/// Explicit traversal frames keep rewriting independent of nesting depth.
/// Rewritten documents may share nodes; each is visited once.
pub(crate) fn walk_mut(
    ast: &mut MolangDocument,
    visit: &mut impl FnMut(&mut MolangDocument, NodeId),
) {
    walk_nodes_mut(ast, visit, false);
}

/// Visit only the current subject's nodes when renaming its variables.
pub(crate) fn walk_subject_mut(
    ast: &mut MolangDocument,
    visit: &mut impl FnMut(&mut MolangDocument, NodeId),
) {
    if !ast
        .records()
        .iter()
        .any(|node| matches!(node.kind, NodeKind::Redirect { .. }))
    {
        return walk_mut(ast, visit);
    }
    // A substituted argument can be shared by both subjects. Only copy
    // nodes reachable through a redirect. Ordinary local paths must still
    // be renamed in place, as variable metadata reads the entire arena.
    let mut redirected = vec![false; ast.nodes.len()];
    let mut stack: Vec<_> = ast
        .records()
        .iter()
        .filter_map(|node| match node.kind {
            NodeKind::Redirect { expression, .. } => Some(expression),
            _ => None,
        })
        .collect();
    while let Some(id) = stack.pop() {
        if !std::mem::replace(&mut redirected[id.0 as usize], true) {
            stack.extend(ast.children(id));
        }
    }
    let mut renamed = vec![None; ast.nodes.len()];
    let mut children = smallvec::SmallVec::<[NodeId; 4]>::new();
    walk_nodes_mut(
        ast,
        &mut |ast, id| {
            let at = id.0 as usize;
            let original = ast.nodes[id];
            if matches!(original.kind, NodeKind::Path(_)) {
                visit(ast, id);
            } else {
                children.clear();
                children.extend(ast.children(id).enumerate().map(|(index, child)| {
                    if index == 1 && matches!(original.kind, NodeKind::Redirect { .. }) {
                        child
                    } else {
                        renamed[child.0 as usize].unwrap_or(child)
                    }
                }));
                if ast.children(id).ne(children.iter().copied()) {
                    ast.nodes[id].kind = ast.with_children(original.kind, &children);
                }
            }
            if redirected[at] && ast.nodes[id].kind != original.kind {
                let kind = ast.nodes[id].kind;
                ast.nodes[id] = original;
                renamed[at] = Some(ast.push(kind, original.span.range()));
            }
        },
        true,
    );
    ast.root = renamed[ast.root.0 as usize].unwrap_or(ast.root);
}

fn walk_nodes_mut(
    ast: &mut MolangDocument,
    visit: &mut impl FnMut(&mut MolangDocument, NodeId),
    own_subject: bool,
) {
    let mut stack: smallvec::SmallVec<[(NodeId, bool); 32]> =
        smallvec::smallvec![(ast.root, false)];
    // One bit per node. Nodes that `visit` adds are never reached.
    let mut seen: smallvec::SmallVec<[u64; 8]> =
        smallvec::smallvec![0; ast.nodes.len().div_ceil(64)];
    while let Some((id, visited)) = stack.pop() {
        if visited {
            visit(ast, id);
            continue;
        }
        let (word, bit) = (&mut seen[id.0 as usize / 64], 1 << (id.0 % 64));
        if *word & bit != 0 {
            continue;
        }
        *word |= bit;
        if own_subject {
            if let NodeKind::Redirect { subject, .. } = ast.nodes[id].kind {
                stack.push((id, true));
                stack.push((subject, false));
                continue;
            }
        }
        let children = ast.children(id);
        if children.len() == 0 {
            visit(ast, id);
        } else {
            stack.push((id, true));
            stack.extend(children.rev().map(|child| (child, false)));
        }
    }
}

impl MolangDocument {
    /// Copy the tree at `node` of another document into this one.
    pub(crate) fn import(&mut self, node: MolangNode<'_>) -> NodeId {
        // Rewritten documents may share nodes; each is copied once.
        let mut copies: Vec<Option<NodeId>> = vec![None; node.ast.nodes.len()];
        let mut stack = vec![(node.id, false)];
        let mut children: smallvec::SmallVec<[NodeId; 8]> = smallvec::SmallVec::new();
        while let Some((id, visited)) = stack.pop() {
            if copies[id.0 as usize].is_some() {
                continue;
            }
            if !visited {
                stack.push((id, true));
                stack.extend(node.ast.children(id).rev().map(|child| (child, false)));
                continue;
            }
            children.clear();
            children.extend(
                node.ast
                    .children(id)
                    .map(|child| copies[child.0 as usize].expect("children are copied first")),
            );
            use crate::ast::Kind::*;
            let record = node.ast.nodes[id];
            let kind = match record.kind {
                String(text) => String(self.owned_text(node.ast.text_value(text))),
                Path(range) => {
                    let texts: smallvec::SmallVec<[_; 4]> = node
                        .ast
                        .path_view(range)
                        .iter()
                        .map(|s| self.owned_text(s))
                        .collect();
                    Path(self.path(&texts))
                }
                Member { member, .. } => Member {
                    base: children[0],
                    member: self.owned_text(node.ast.text_value(member)),
                },
                kind => self.with_children(kind, &children),
            };
            copies[id.0 as usize] = Some(self.push(kind, record.span.range()));
        }
        copies[node.id.0 as usize].expect("the root is copied last")
    }

    /// `id` with these children: the node itself when it already has them.
    pub(crate) fn rebuilt(&mut self, id: NodeId, children: &[NodeId]) -> NodeId {
        if self.children(id).eq(children.iter().copied()) {
            return id;
        }
        let node = self.nodes[id];
        let kind = self.with_children(node.kind, children);
        self.push(kind, node.span.range())
    }

    /// `kind` with other children, in the order [`Self::children`] has them.
    pub(crate) fn with_children(&mut self, kind: NodeKind, children: &[NodeId]) -> NodeKind {
        let mut index = 0;
        let mut child = || {
            let id = children[index];
            index += 1;
            id
        };
        use crate::ast::Kind::*;
        match kind {
            Unary { op, .. } => Unary { op, value: child() },
            Binary { op, .. } => Binary {
                op,
                left: child(),
                right: child(),
            },
            Assign { .. } => Assign {
                target: child(),
                value: child(),
            },
            Ternary { .. } => Ternary {
                condition: child(),
                yes: child(),
                no: child(),
            },
            Call { .. } => {
                let callee = child();
                Call {
                    callee,
                    args: self.list(&children[1..]),
                }
            }
            MathCall { func, .. } => MathCall {
                func,
                args: self.list(children),
            },
            Redirect { .. } => Redirect {
                subject: child(),
                expression: child(),
            },
            Member { member, .. } => Member {
                base: child(),
                member,
            },
            Index { .. } => Index {
                base: child(),
                index: child(),
            },
            Array(_) => Array(self.list(children)),
            Block(_) => Block(self.list(children)),
            Return(_) => Return(child()),
            Group(_) => Group(child()),
            Loop { .. } => Loop {
                count: child(),
                body: child(),
            },
            ForEach { .. } => ForEach {
                target: child(),
                array: child(),
                body: child(),
            },
            Postfix { op, .. } => Postfix { op, value: child() },
            kind => kind,
        }
    }
}
