//! Flat Molang syntax storage and borrowed, Copy node views.
use salp_syntax::{Idx, Span, Trivia};
use std::{fmt, ops::Index};

salp_syntax::define_index! { pub struct NodeId; }
salp_syntax::define_index! { pub struct TextId; }
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
#[repr(C)]
pub struct ListRange {
    pub start: u32,
    pub len: u32,
}
impl ListRange {
    pub fn range(self) -> std::ops::Range<usize> {
        self.start as usize..(self.start + self.len) as usize
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
#[repr(u8)]
pub enum Kind<E, L, P, S> {
    Number(f64),
    String(S),
    Path(P),
    Array(L),
    Unary {
        op: UnaryOp,
        value: E,
    },
    Binary {
        op: BinaryOp,
        left: E,
        right: E,
    },
    Ternary {
        condition: E,
        yes: E,
        no: E,
    },
    Assign {
        target: E,
        value: E,
    },
    Call {
        callee: E,
        args: L,
    },
    MathCall {
        func: crate::MathBuiltin,
        args: L,
    },
    /// Evaluate the right expression against a different entity subject.
    Redirect {
        subject: E,
        expression: E,
    },
    Member {
        base: E,
        member: S,
    },
    Index {
        base: E,
        index: E,
    },
    Block(L),
    Return(E),
    Break,
    Continue,
    Loop {
        count: E,
        body: E,
    },
    ForEach {
        target: E,
        array: E,
        body: E,
    },
    Postfix {
        op: PostfixOp,
        value: E,
    },
    /// Parenthesized subexpression preserved for correct minifier output.
    Group(E),
    Void,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnaryOp {
    Negate,
    Not,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PostfixOp {
    Increment,
    Decrement,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BinaryOp {
    Add,
    Subtract,
    Multiply,
    Divide,
    Equal,
    NotEqual,
    Less,
    LessEqual,
    Greater,
    GreaterEqual,
    And,
    Or,
    Coalesce,
}

pub type NodeKind = Kind<NodeId, ListRange, ListRange, TextId>;
pub type MolangKind<'a> = Kind<MolangNode<'a>, MolangList<'a>, Path<'a>, &'a str>;
#[derive(Debug, Clone, Copy, PartialEq)]
#[repr(C)]
pub struct Node {
    pub span: Span,
    pub kind: NodeKind,
}
const _: () = assert!(std::mem::size_of::<Node>() == 24);
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(C)]
struct Text {
    span: Span,
    normalized: bool,
}
const _: () = assert!(std::mem::size_of::<Text>() == 12);
const _: () = assert!(std::mem::size_of::<NodeKind>() == 16);
const _: () = assert!(std::mem::size_of::<ListRange>() == 8);

/// Typed indices remain stable when a single path spills into a larger tree.
#[derive(Debug)]
pub(crate) struct InlineArena<I, A: smallvec::Array<Item: fmt::Debug + Copy>> {
    raw: smallvec::SmallVec<A>,
    index: std::marker::PhantomData<I>,
}
impl<I: Idx, A: smallvec::Array<Item: fmt::Debug + Copy>> InlineArena<I, A> {
    fn new() -> Self {
        Self {
            raw: smallvec::SmallVec::new(),
            index: std::marker::PhantomData,
        }
    }
    fn from_inline(items: A) -> Self {
        Self {
            raw: smallvec::SmallVec::from_buf(items),
            index: std::marker::PhantomData,
        }
    }
    fn push(&mut self, value: A::Item) -> I {
        let id = I::from_usize(self.raw.len());
        self.raw.push(value);
        id
    }
    fn extend_from_within(&mut self, range: std::ops::Range<usize>) {
        self.raw.reserve(range.len());
        for index in range {
            self.raw.push(self.raw[index]);
        }
    }
    pub(crate) fn len(&self) -> usize {
        self.raw.len()
    }
    fn as_slice(&self) -> &[A::Item] {
        &self.raw
    }
}
impl<I, A: smallvec::Array<Item: fmt::Debug + Copy>> Clone for InlineArena<I, A> {
    // The derived clone would copy item by item.
    fn clone(&self) -> Self {
        Self {
            raw: smallvec::SmallVec::from_slice(&self.raw),
            index: std::marker::PhantomData,
        }
    }
}
impl<I: Idx, A: smallvec::Array<Item: fmt::Debug + Copy>> Index<I> for InlineArena<I, A> {
    type Output = A::Item;
    fn index(&self, id: I) -> &Self::Output {
        &self.raw[id.index()]
    }
}
impl<I: Idx, A: smallvec::Array<Item: fmt::Debug + Copy>> std::ops::IndexMut<I>
    for InlineArena<I, A>
{
    fn index_mut(&mut self, id: I) -> &mut Self::Output {
        &mut self.raw[id.index()]
    }
}

/// One owner for source, nodes, child lists and normalized identifiers.
/// Cloning copies flat buffers; dropping never traverses syntax.
#[derive(Debug, Clone)]
pub struct MolangDocument {
    source: salp_revision::Revision,
    pub(crate) nodes: InlineArena<NodeId, [Node; 1]>,
    pub(crate) edges: Vec<NodeId>,
    texts: InlineArena<TextId, [Text; 2]>,
    normalized: String,
    pub(crate) root: NodeId,
    /// Only the parsed document owns its trailing statement separator.
    pub(crate) terminated: bool,
    /// Molang language and evaluation version for this document.
    pub(crate) version: crate::MolangVersion,
    /// Whether `version` was explicitly supplied rather than defaulted.
    pub(crate) version_explicit: bool,
    /// Syntax issues in source order; empty for a valid expression.
    pub(crate) issues: Vec<crate::ParseDiagnostic>,
    /// Comments, scanned on first request: evaluation never reads them.
    trivia: std::sync::OnceLock<Trivia>,
    pub(crate) execution: crate::execution::Cache,
}
// Every parser has already read the complete input. Accessing a node must
// never join pieces or pull the editor's splice machinery into preview WASM.
fn parsed_text(source: &salp_revision::Revision) -> &str {
    source.contiguous().expect("parsed Molang source")
}

impl MolangDocument {
    pub(crate) fn lowercase_pair(
        source: salp_revision::Revision,
        dot: usize,
        version: crate::MolangVersion,
        version_explicit: bool,
    ) -> Self {
        let text = |start, end| Text {
            span: Span::from_usize(start, end),
            normalized: false,
        };
        Self {
            nodes: InlineArena::from_inline([Node {
                kind: Kind::Path(ListRange { start: 0, len: 2 }),
                span: Span::from_usize(0, source.len()),
            }]),
            texts: InlineArena::from_inline([text(0, dot), text(dot + 1, source.len())]),
            version,
            version_explicit,
            ..Self::new(source)
        }
    }
    pub fn number(source: &str, value: f64) -> Self {
        let mut ast = Self::new(source.into());
        ast.root = ast.push(Kind::Number(value), 0..source.len());
        ast
    }
    pub fn number_at(value: f64, span: crate::Span) -> Self {
        let mut ast = Self::new("".into());
        ast.root = ast.push(Kind::Number(value), span);
        ast
    }
    pub(crate) fn new(source: salp_revision::Revision) -> Self {
        Self {
            source,
            nodes: InlineArena::new(),
            edges: Vec::new(),
            texts: InlineArena::new(),
            normalized: String::new(),
            root: NodeId(0),
            terminated: false,
            version: crate::MolangVersion::LATEST,
            version_explicit: false,
            issues: Vec::new(),
            trivia: std::sync::OnceLock::new(),
            execution: crate::execution::Cache::default(),
        }
    }
    pub fn root(&self) -> MolangNode<'_> {
        self.node(self.root)
    }
    pub fn node(&self, id: NodeId) -> MolangNode<'_> {
        MolangNode { ast: self, id }
    }
    pub fn source(&self) -> &str {
        parsed_text(&self.source)
    }
    pub fn revision(&self) -> &salp_revision::Revision {
        &self.source
    }
    pub fn records(&self) -> &[Node] {
        self.nodes.as_slice()
    }
    pub fn trivia(&self) -> &Trivia {
        self.trivia
            .get_or_init(|| crate::semantic_tokens::trivia(self.source()))
    }
    /// The Molang language and evaluation version of this document.
    pub fn version(&self) -> crate::MolangVersion {
        self.version
    }
    /// Explicit version override when the document was parsed with a specific
    /// [`crate::MolangVersion`], or `None` when defaulted.
    pub fn version_override(&self) -> Option<crate::MolangVersion> {
        self.version_explicit.then_some(self.version)
    }
    /// Syntax issues in source order; empty for a valid expression.
    pub fn issues(&self) -> &[crate::ParseDiagnostic] {
        &self.issues
    }
    pub fn has_errors(&self) -> bool {
        !self.issues.is_empty()
    }
    /// Reuse storage between expressions in the same host document.
    pub(crate) fn reset_parse(&mut self, source: salp_revision::Revision) {
        self.source = source;
        self.nodes.raw.clear();
        self.edges.clear();
        self.texts.raw.clear();
        self.normalized.clear();
        self.root = NodeId(0);
        self.terminated = false;
        self.version = crate::MolangVersion::LATEST;
        self.version_explicit = false;
        self.issues.clear();
        self.trivia.take();
        self.execution = crate::execution::Cache::default();
    }
    pub(crate) fn reserve_parse(&mut self, tokens: usize, texts: usize, separators: usize) {
        self.nodes.raw.reserve(tokens / 2 + 1);
        self.texts.raw.reserve(texts);
        if separators > 0 {
            self.edges.reserve(separators + 1);
        }
    }
    pub(crate) fn push(&mut self, kind: NodeKind, span: crate::Span) -> NodeId {
        self.nodes.push(Node {
            kind,
            span: Span::from_usize(span.start, span.end),
        })
    }
    pub(crate) fn list(&mut self, values: &[NodeId]) -> ListRange {
        let start = self.edges.len() as u32;
        self.edges.extend_from_slice(values);
        ListRange {
            start,
            len: values.len() as u32,
        }
    }
    pub(crate) fn text(&mut self, span: crate::Span, normalize: bool) -> TextId {
        let text = &parsed_text(&self.source)[span.clone()];
        if normalize && text.bytes().any(|b| b.is_ascii_uppercase()) {
            let start = self.normalized.len();
            self.normalized.push_str(text);
            self.normalized[start..].make_ascii_lowercase();
            self.texts.push(Text {
                span: Span::from_usize(start, self.normalized.len()),
                normalized: true,
            })
        } else {
            self.texts.push(Text {
                span: Span::from_usize(span.start, span.end),
                normalized: false,
            })
        }
    }
    pub(crate) fn owned_text(&mut self, text: &str) -> TextId {
        let text = self.own_text(text);
        self.texts.push(text)
    }
    /// Store `text` without giving it a record.
    fn own_text(&mut self, text: &str) -> Text {
        let start = self.normalized.len();
        self.normalized.push_str(text);
        Text {
            span: Span::from_usize(start, self.normalized.len()),
            normalized: true,
        }
    }
    pub(crate) fn text_value(&self, id: TextId) -> &str {
        let text = self.texts[id];
        text.span.text(if text.normalized {
            &self.normalized
        } else {
            self.source()
        })
    }
    pub(crate) fn path(&mut self, segments: &[TextId]) -> ListRange {
        let Some(&first) = segments.first() else {
            return ListRange::default();
        };
        if segments
            .iter()
            .enumerate()
            .all(|(index, id)| id.0 == first.0 + index as u32)
        {
            ListRange {
                start: first.0,
                len: segments.len() as u32,
            }
        } else {
            let start = self.texts.len() as u32;
            for &id in segments {
                let text = self.texts[id];
                self.texts.push(text);
            }
            ListRange {
                start,
                len: segments.len() as u32,
            }
        }
    }
    pub(crate) fn append_path(&mut self, range: ListRange, member: TextId) -> ListRange {
        if member.0 == range.start + range.len {
            return ListRange {
                start: range.start,
                len: range.len + 1,
            };
        }
        // Call arguments may interrupt a path's text records. Copy only the
        // compact spans when extending a call's returned member path.
        let start = self.texts.len() as u32;
        self.texts.extend_from_within(range.range());
        self.texts.push(self.texts[member]);
        ListRange {
            start,
            len: range.len + 1,
        }
    }
    /// `range` with its second segment replaced.
    pub(crate) fn renamed_path(&mut self, range: ListRange, second: &str) -> ListRange {
        let start = self.texts.len() as u32;
        self.texts.extend_from_within(range.range());
        let second = self.own_text(second);
        self.texts[TextId(start + 1)] = second;
        ListRange {
            start,
            len: range.len,
        }
    }
    /// Shorten a path's scope to its first letter: `variable` to `v`.
    /// Every path that shares the record has the same scope.
    pub(crate) fn shorten_scope(&mut self, range: ListRange) {
        let span = &mut self.texts[TextId(range.start)].span;
        span.end = span.start + 1;
    }
    pub(crate) fn path_view(&self, range: ListRange) -> Path<'_> {
        Path { ast: self, range }
    }

    /// Temporary names belonging to this expression, excluding quoted text.
    /// A redirect can change the subject. Reject the entire expression in
    /// that case so linked editing never silently edits a subset.
    pub fn temporary_names(&self) -> impl Iterator<Item = std::ops::Range<usize>> + '_ {
        let nodes = self.nodes.as_slice();
        let safe = !self.has_errors()
            && !nodes
                .iter()
                .any(|n| matches!(n.kind, Kind::Redirect { .. }));
        nodes.iter().filter_map(move |node| {
            let Kind::Path(range) = node.kind else {
                return None;
            };
            let path = self.path_view(range);
            if !safe || path.len() != 2 || !matches!(path.first(), Some("temp" | "t")) {
                return None;
            }
            let end = node.span.end as usize;
            Some(end.checked_sub(path.get(1)?.len())?..end)
        })
    }

    /// Every `variable.<name>` (or `v.<name>`) of the expression's own
    /// subject it reads or writes, in source order. An assignment, `for_each`
    /// binding or postfix update writes its target. Names are lowercase, as
    /// Molang compares them. The right side of `->` (`ref->v.x`) reads
    /// another entity's variables and is left out.
    pub fn variable_accesses(&self) -> Vec<VariableAccess<'_>> {
        let mut written = vec![false; self.nodes.len()];
        let mut redirected = vec![false; self.nodes.len()];
        let mut elsewhere = Vec::new();
        for node in self.nodes.as_slice() {
            match node.kind {
                Kind::Assign { target, .. } | Kind::ForEach { target, .. } => {
                    written[target.0 as usize] = true
                }
                Kind::Postfix { value, .. } => written[value.0 as usize] = true,
                Kind::Redirect { expression, .. } => elsewhere.push(expression),
                _ => {}
            }
        }
        while let Some(id) = elsewhere.pop() {
            if !std::mem::replace(&mut redirected[id.0 as usize], true) {
                elsewhere.extend(self.children(id));
            }
        }
        let mut accesses: Vec<VariableAccess<'_>> = self
            .nodes
            .as_slice()
            .iter()
            .enumerate()
            .filter_map(|(index, node)| {
                let Kind::Path(range) = node.kind else {
                    return None;
                };
                if redirected[index] {
                    return None;
                }
                let path = self.path_view(range);
                if path.len() != 2 || !matches!(path.first(), Some("variable" | "v")) {
                    return None;
                }
                Some(VariableAccess {
                    name: path.get(1)?,
                    span: node.span.range(),
                    assigned: written[index],
                })
            })
            .collect();
        accesses.sort_by_key(|access| (access.span.start, access.span.end));
        accesses
    }

    /// Every `variable.<name>` read or written through `->` of a subject
    /// named by a path (`c.owning_entity->v.charge`), in source order, with
    /// the subject's path in long form and lowercase (`context.owning_entity`).
    /// A nested `->` reads its own subject's variables; a subject that is
    /// not a path (`q.x()->v.y`) is left out.
    pub fn redirected_variable_accesses(&self) -> Vec<RedirectedAccess<'_>> {
        let mut written = vec![false; self.nodes.len()];
        for node in self.nodes.as_slice() {
            match node.kind {
                Kind::Assign { target, .. } | Kind::ForEach { target, .. } => {
                    written[target.0 as usize] = true
                }
                Kind::Postfix { value, .. } => written[value.0 as usize] = true,
                _ => {}
            }
        }
        let mut accesses = Vec::new();
        for node in self.nodes.as_slice() {
            let Kind::Redirect {
                subject,
                expression,
            } = node.kind
            else {
                continue;
            };
            let Kind::Path(range) = self.nodes[subject].kind else {
                continue;
            };
            let path = self.path_view(range);
            let subject = (0..path.len())
                .filter_map(|at| path.get(at))
                .enumerate()
                .map(|(at, segment)| match (at, segment) {
                    (0, "c") => "context",
                    (0, "q") => "query",
                    (0, "v") => "variable",
                    (0, "t") => "temp",
                    (_, segment) => segment,
                })
                .collect::<Vec<_>>()
                .join(".");
            let mut stack = vec![expression];
            while let Some(id) = stack.pop() {
                match self.nodes[id].kind {
                    // A nested `->` reads its own subject's variables, but
                    // its subject is evaluated on this one.
                    Kind::Redirect { subject, .. } => {
                        stack.push(subject);
                        continue;
                    }
                    Kind::Path(range) => {
                        let path = self.path_view(range);
                        if path.len() == 2 && matches!(path.first(), Some("variable" | "v")) {
                            if let Some(name) = path.get(1) {
                                accesses.push(RedirectedAccess {
                                    subject: subject.clone(),
                                    access: VariableAccess {
                                        name,
                                        span: self.nodes[id].span.range(),
                                        assigned: written[id.0 as usize],
                                    },
                                });
                            }
                        }
                    }
                    _ => {}
                }
                stack.extend(self.children(id));
            }
        }
        accesses.sort_by_key(|access| (access.access.span.start, access.access.span.end));
        accesses
    }
    /// The direct children of `id` in source order.
    pub(crate) fn children(&self, id: NodeId) -> Children<'_> {
        use Kind::*;
        let own = |ids: [NodeId; 3], len: u8| Children {
            own: ids,
            at: 0,
            len,
            list: [].iter(),
        };
        let list = |range: ListRange| self.edges[range.range()].iter();
        let none = NodeId(0);
        match self.nodes[id].kind {
            Unary { value, .. }
            | Return(value)
            | Postfix { value, .. }
            | Group(value)
            | Member { base: value, .. } => own([value, none, none], 1),
            Binary { left, right, .. }
            | Redirect {
                subject: left,
                expression: right,
            }
            | Assign {
                target: left,
                value: right,
            }
            | Index {
                base: left,
                index: right,
            }
            | Loop {
                count: left,
                body: right,
            } => own([left, right, none], 2),
            Ternary { condition, yes, no } => own([condition, yes, no], 3),
            ForEach {
                target,
                array,
                body,
            } => own([target, array, body], 3),
            Call { callee, args } => Children {
                list: list(args),
                ..own([callee, none, none], 1)
            },
            MathCall { args, .. } | Array(args) | Block(args) => Children {
                list: list(args),
                ..own([none; 3], 0)
            },
            Number(_) | String(_) | Path(_) | Break | Continue | Void => own([none; 3], 0),
        }
    }
}

/// Children stored in the node itself, then those of its list.
#[derive(Clone)]
pub(crate) struct Children<'a> {
    own: [NodeId; 3],
    at: u8,
    len: u8,
    list: std::slice::Iter<'a, NodeId>,
}
impl Iterator for Children<'_> {
    type Item = NodeId;
    fn next(&mut self) -> Option<NodeId> {
        if self.at < self.len {
            self.at += 1;
            return Some(self.own[self.at as usize - 1]);
        }
        self.list.next().copied()
    }
    fn size_hint(&self) -> (usize, Option<usize>) {
        let len = (self.len - self.at) as usize + self.list.len();
        (len, Some(len))
    }
}
impl DoubleEndedIterator for Children<'_> {
    fn next_back(&mut self) -> Option<NodeId> {
        if let Some(&id) = self.list.next_back() {
            return Some(id);
        }
        (self.at < self.len).then(|| {
            self.len -= 1;
            self.own[self.len as usize]
        })
    }
}
impl ExactSizeIterator for Children<'_> {}

/// One read or write of a Molang variable: [`MolangDocument::variable_accesses`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VariableAccess<'a> {
    /// The name after `variable.`, lowercase.
    pub name: &'a str,
    /// The whole path, `v.speed`, in the expression's source.
    pub span: crate::Span,
    /// Whether the expression writes the variable.
    pub assigned: bool,
}

/// One access of another subject's variable through `->`:
/// [`MolangDocument::redirected_variable_accesses`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RedirectedAccess<'a> {
    /// The subject's path in long form, lowercase: `context.owning_entity`.
    pub subject: String,
    pub access: VariableAccess<'a>,
}

#[derive(Clone, Copy)]
pub struct MolangNode<'a> {
    pub(crate) ast: &'a MolangDocument,
    pub id: NodeId,
}
impl<'a> MolangNode<'a> {
    pub fn span(self) -> crate::Span {
        self.ast.nodes[self.id].span.range()
    }
    pub fn kind(self) -> MolangKind<'a> {
        use Kind::*;
        let node = |id| self.ast.node(id);
        let list = |range| MolangList {
            ast: self.ast,
            range,
        };
        let text = |id| self.ast.text_value(id);
        match self.ast.nodes[self.id].kind {
            Number(v) => Number(v),
            String(s) => String(text(s)),
            Path(p) => Path(self.ast.path_view(p)),
            Array(v) => Array(list(v)),
            Block(v) => Block(list(v)),
            Unary { op, value } => Unary {
                op,
                value: node(value),
            },
            Binary { op, left, right } => Binary {
                op,
                left: node(left),
                right: node(right),
            },
            Ternary { condition, yes, no } => Ternary {
                condition: node(condition),
                yes: node(yes),
                no: node(no),
            },
            Assign { target, value } => Assign {
                target: node(target),
                value: node(value),
            },
            Call { callee, args } => Call {
                callee: node(callee),
                args: list(args),
            },
            MathCall { func, args } => MathCall {
                func,
                args: list(args),
            },
            Redirect {
                subject,
                expression,
            } => Redirect {
                subject: node(subject),
                expression: node(expression),
            },
            Member { base, member } => Member {
                base: node(base),
                member: text(member),
            },
            Index { base, index } => Index {
                base: node(base),
                index: node(index),
            },
            Return(v) => Return(node(v)),
            Group(v) => Group(node(v)),
            Loop { count, body } => Loop {
                count: node(count),
                body: node(body),
            },
            ForEach {
                target,
                array,
                body,
            } => ForEach {
                target: node(target),
                array: node(array),
                body: node(body),
            },
            Postfix { op, value } => Postfix {
                op,
                value: node(value),
            },
            Break => Break,
            Continue => Continue,
            Void => Void,
        }
    }
    pub fn to_owned(self) -> MolangDocument {
        let mut ast = self.ast.clone();
        ast.terminated &= self.id == ast.root;
        ast.root = self.id;
        ast
    }
    pub(crate) fn same_syntax(self, other: Self) -> bool {
        let mut stack: smallvec::SmallVec<[(Self, Self); 16]> = smallvec::smallvec![(self, other)];
        while let Some((a, b)) = stack.pop() {
            let ak = a.kind();
            let bk = b.kind();
            if std::mem::discriminant(&ak) != std::mem::discriminant(&bk) {
                return false;
            }
            let equal = match (ak, bk) {
                (Kind::Number(a), Kind::Number(b)) => {
                    a.to_bits() == b.to_bits() || a.is_nan() && b.is_nan()
                }
                (Kind::String(a), Kind::String(b)) => a == b,
                (Kind::Path(a), Kind::Path(b)) => a.iter().eq(b.iter()),
                (Kind::Member { member: a, .. }, Kind::Member { member: b, .. }) => a == b,
                (Kind::Unary { op: a, .. }, Kind::Unary { op: b, .. }) => a == b,
                (Kind::Binary { op: a, .. }, Kind::Binary { op: b, .. }) => a == b,
                (Kind::Postfix { op: a, .. }, Kind::Postfix { op: b, .. }) => a == b,
                (Kind::MathCall { func: a, .. }, Kind::MathCall { func: b, .. }) => a == b,
                _ => true,
            };
            if !equal {
                return false;
            }
            let ac = a.ast.children(a.id);
            let bc = b.ast.children(b.id);
            if ac.len() != bc.len() {
                return false;
            }
            stack.extend(
                ac.zip(bc)
                    .map(|(a_id, b_id)| (a.ast.node(a_id), b.ast.node(b_id))),
            );
        }
        true
    }
}
impl fmt::Debug for MolangNode<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MolangNode")
            .field("id", &self.id)
            .field("span", &self.span())
            .finish()
    }
}
impl PartialEq for MolangNode<'_> {
    fn eq(&self, other: &Self) -> bool {
        self.same_syntax(*other) && self.span() == other.span()
    }
}

#[derive(Debug, Clone, Copy)]
pub struct MolangList<'a> {
    ast: &'a MolangDocument,
    range: ListRange,
}
impl<'a> MolangList<'a> {
    pub fn len(self) -> usize {
        self.range.len as usize
    }
    pub fn is_empty(self) -> bool {
        self.range.len == 0
    }
    pub fn get(self, index: usize) -> Option<MolangNode<'a>> {
        self.ast.edges[self.range.range()]
            .get(index)
            .map(|&id| self.ast.node(id))
    }
    pub fn last(self) -> Option<MolangNode<'a>> {
        self.len().checked_sub(1).and_then(|index| self.get(index))
    }
    pub fn iter(self) -> MolangElements<'a> {
        self.into_iter()
    }
}
pub struct MolangElements<'a> {
    ast: &'a MolangDocument,
    ids: std::slice::Iter<'a, NodeId>,
}
impl<'a> Iterator for MolangElements<'a> {
    type Item = MolangNode<'a>;
    fn next(&mut self) -> Option<Self::Item> {
        self.ids.next().map(|&id| self.ast.node(id))
    }
    fn size_hint(&self) -> (usize, Option<usize>) {
        self.ids.size_hint()
    }
}
impl DoubleEndedIterator for MolangElements<'_> {
    fn next_back(&mut self) -> Option<Self::Item> {
        self.ids.next_back().map(|&id| self.ast.node(id))
    }
}
impl ExactSizeIterator for MolangElements<'_> {}
impl<'a> IntoIterator for MolangList<'a> {
    type Item = MolangNode<'a>;
    type IntoIter = MolangElements<'a>;
    fn into_iter(self) -> Self::IntoIter {
        MolangElements {
            ast: self.ast,
            ids: self.ast.edges[self.range.range()].iter(),
        }
    }
}
impl<'a> IntoIterator for &MolangList<'a> {
    type Item = MolangNode<'a>;
    type IntoIter = MolangElements<'a>;
    fn into_iter(self) -> Self::IntoIter {
        (*self).into_iter()
    }
}
impl PartialEq for MolangList<'_> {
    fn eq(&self, other: &Self) -> bool {
        self.iter().eq(other.iter())
    }
}

#[derive(Debug, Clone, Copy)]
pub struct Path<'a> {
    ast: &'a MolangDocument,
    range: ListRange,
}
impl<'a> Path<'a> {
    pub fn len(self) -> usize {
        self.range.len as usize
    }
    pub fn is_empty(self) -> bool {
        self.range.len == 0
    }
    pub fn get(self, index: usize) -> Option<&'a str> {
        (index < self.len()).then(|| self.ast.text_value(TextId(self.range.start + index as u32)))
    }
    pub fn first(self) -> Option<&'a str> {
        self.get(0)
    }
    pub fn iter(self) -> impl DoubleEndedIterator<Item = &'a str> + ExactSizeIterator {
        (0..self.range.len).map(move |index| self.ast.text_value(TextId(self.range.start + index)))
    }
    pub fn join(self, separator: &str) -> String {
        let mut output = String::new();
        for (index, part) in self.iter().enumerate() {
            if index > 0 {
                output.push_str(separator);
            }
            output.push_str(part);
        }
        output
    }
    /// The dotted spelling when the source already has it.
    pub(crate) fn dotted_source(self) -> Option<&'a str> {
        let texts = &self.ast.texts.as_slice()[self.range.range()];
        let (first, rest) = texts.split_first()?;
        let mut end = first.span.end;
        let mut plain = !first.normalized;
        for text in rest {
            plain &= !text.normalized
                && text.span.start == end + 1
                && self.ast.source().as_bytes()[end as usize] == b'.';
            end = text.span.end;
        }
        plain.then(|| &self.ast.source()[first.span.start as usize..end as usize])
    }
    pub fn to_vec(self) -> Vec<String> {
        self.iter().map(str::to_owned).collect()
    }
}
impl Index<usize> for Path<'_> {
    type Output = str;
    fn index(&self, index: usize) -> &str {
        self.get(index).unwrap()
    }
}
impl PartialEq for Path<'_> {
    fn eq(&self, other: &Self) -> bool {
        self.iter().eq(other.iter())
    }
}

impl fmt::Display for MolangDocument {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.root().fmt(f)
    }
}
enum Print<'a> {
    Node(MolangNode<'a>),
    /// A node beside an operator of this precedence, and whether it is on its
    /// left. Rewriting puts nodes where the source would need parentheses.
    Operand(MolangNode<'a>, u8, bool),
    Text(&'a str),
}
impl fmt::Display for MolangNode<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        // Collect the pieces first: `to_string` would grow its result by
        // each of them through a virtual call.
        if let Kind::Path(path) = self.ast.nodes[self.id].kind {
            return f.write_str(self.ast.path_view(path).dotted().as_str());
        }
        let mut out = String::with_capacity(self.span().len() + 16);
        let mut stack = smallvec::smallvec![Print::Node(*self)];
        let stack: &mut smallvec::SmallVec<[Print<'_>; 32]> = &mut stack;
        while let Some(action) = stack.pop() {
            match action {
                Print::Text(text) => out.push_str(text),
                Print::Operand(node, precedence, left) => {
                    let parens = match node.kind() {
                        MolangKind::Binary { op, .. } => {
                            let (child, _) = binary_precedence(op, self.ast.version);
                            child < precedence || child == precedence && !left
                        }
                        MolangKind::Assign { .. } => precedence > 0,
                        MolangKind::Ternary { .. } => precedence >= TERNARY,
                        MolangKind::Unary { .. } => precedence > REDIRECT,
                        MolangKind::Return(_) => left || precedence == TERNARY,
                        _ => false,
                    };
                    if parens {
                        stack.extend([Print::Text(")"), Print::Node(node), Print::Text("(")]);
                    } else {
                        stack.push(Print::Node(node));
                    }
                }
                Print::Node(node) => match node.kind() {
                    MolangKind::Number(value) => push_number(&mut out, value),
                    MolangKind::String(value) => {
                        out.push('\'');
                        // Strings keep the escapes of their source.
                        let mut escaped = true;
                        for (index, part) in value.split('\'').enumerate() {
                            if !escaped {
                                out.push('\\');
                            }
                            if index > 0 {
                                out.push('\'');
                            }
                            out.push_str(part);
                            let backslashes = part.bytes().rev().take_while(|&byte| byte == b'\\');
                            escaped = backslashes.count() % 2 == 1;
                        }
                        out.push('\'');
                    }
                    MolangKind::Path(path) => {
                        for (index, part) in path.iter().enumerate() {
                            if index > 0 {
                                out.push('.');
                            }
                            out.push_str(part);
                        }
                    }
                    MolangKind::Unary { op, value } => {
                        let precedence = if op == UnaryOp::Negate {
                            separate_minus(&mut out);
                            out.push('-');
                            // `-(a*b)` is `-a*b`.
                            binary_precedence(BinaryOp::Multiply, self.ast.version).0
                        } else {
                            out.push('!');
                            REDIRECT
                        };
                        stack.push(Print::Operand(value, precedence, true));
                    }
                    MolangKind::Group(value) => {
                        stack.extend([Print::Text(")"), Print::Node(value), Print::Text("(")])
                    }
                    MolangKind::Binary { op, left, right } => {
                        let (prec, _) = binary_precedence(op, self.ast.version);
                        stack.extend([
                            Print::Operand(right, prec, false),
                            Print::Text(operator(op)),
                            Print::Operand(left, prec, true),
                        ]);
                    }
                    MolangKind::Assign { target, value } => {
                        stack.extend([Print::Node(value), Print::Text("="), Print::Node(target)])
                    }
                    MolangKind::Ternary { condition, yes, no } => {
                        // `a ? b` has no second branch.
                        let mut open = false;
                        if !matches!(no.kind(), MolangKind::Void) {
                            let no_prec = if self.ast.version.right_assoc_ternary() {
                                TERNARY - 1
                            } else {
                                TERNARY
                            };
                            stack.extend([Print::Operand(no, no_prec, false), Print::Text(":")]);
                            open = lacks_else(yes);
                        }
                        stack.extend([
                            Print::Operand(yes, if open { TERNARY } else { TERNARY - 1 }, false),
                            Print::Text("?"),
                            Print::Operand(condition, TERNARY, true),
                        ]);
                    }
                    MolangKind::Call { callee, args } => {
                        stack.push(Print::Text(")"));
                        push_list(stack, args);
                        stack.extend([Print::Text("("), Print::Node(callee)]);
                    }
                    MolangKind::MathCall { func, args } => {
                        stack.push(Print::Text(")"));
                        push_list(stack, args);
                        stack.extend([
                            Print::Text("("),
                            Print::Text(func.name()),
                            Print::Text("math."),
                        ]);
                    }
                    MolangKind::Array(values) => {
                        stack.push(Print::Text("]"));
                        push_list(stack, values);
                        stack.push(Print::Text("["));
                    }
                    MolangKind::Redirect {
                        subject,
                        expression,
                    } => {
                        stack.extend([
                            Print::Text(")"),
                            Print::Operand(expression, REDIRECT, false),
                            Print::Text("->"),
                            Print::Operand(subject, REDIRECT, true),
                            Print::Text("("),
                        ]);
                    }
                    MolangKind::Member { base, member } => stack.extend([
                        Print::Text(member),
                        Print::Text("."),
                        Print::Operand(base, POSTFIX, true),
                    ]),
                    MolangKind::Index { base, index } => stack.extend([
                        Print::Text("]"),
                        Print::Node(index),
                        Print::Text("["),
                        Print::Operand(base, POSTFIX, true),
                    ]),
                    MolangKind::Block(values) => {
                        // The statements of a document have no braces.
                        let nested = node.id != self.id;
                        if nested {
                            out.push('{');
                            stack.push(Print::Text("}"));
                        }
                        for value in values.iter().rev() {
                            stack.extend([Print::Text(";"), Print::Node(value)]);
                        }
                    }
                    MolangKind::Return(value) => {
                        // A document that is one `return` needs its semicolon;
                        // others get theirs from the block.
                        if node.id == self.id {
                            stack.push(Print::Text(";"));
                        }
                        stack.extend([Print::Operand(value, 1, false), Print::Text("return ")])
                    }
                    MolangKind::Break => out.push_str("break"),
                    MolangKind::Continue => out.push_str("continue"),
                    MolangKind::Loop { count, body } => stack.extend([
                        Print::Text(")"),
                        Print::Node(body),
                        Print::Text(","),
                        Print::Node(count),
                        Print::Text("loop("),
                    ]),
                    MolangKind::ForEach {
                        target,
                        array,
                        body,
                    } => stack.extend([
                        Print::Text(")"),
                        Print::Node(body),
                        Print::Text(","),
                        Print::Node(array),
                        Print::Text(","),
                        Print::Node(target),
                        Print::Text("for_each("),
                    ]),
                    MolangKind::Postfix { op, value } => stack.extend([
                        Print::Text(if op == PostfixOp::Increment {
                            "++"
                        } else {
                            "--"
                        }),
                        Print::Operand(value, POSTFIX, true),
                    ]),
                    MolangKind::Void => {}
                },
            }
        }
        f.write_str(&out)
    }
}
/// Keep a minus sign apart from one before it: `--` is an operator.
fn separate_minus(out: &mut String) {
    if out.ends_with('-') {
        out.push(' ');
    }
}
fn push_number(out: &mut String, value: f64) {
    use fmt::Write;
    // Molang has no literals for these.
    if !value.is_finite() {
        out.push_str(if value.is_nan() {
            "math.sqrt(-1)"
        } else if value > 0.0 {
            "math.exp(1000)"
        } else {
            "(-math.exp(1000))"
        });
        return;
    }
    if value.is_sign_negative() {
        separate_minus(out);
    }
    // Whole numbers print alike as integers, which is faster; `-0` does not.
    let whole = value as i32;
    let written = if f64::from(whole).to_bits() == value.to_bits() {
        write!(out, "{whole}")
    } else {
        write!(out, "{value}")
    };
    written.expect("writing to a string cannot fail");
}
fn push_list<'a>(stack: &mut smallvec::SmallVec<[Print<'a>; 32]>, list: MolangList<'a>) {
    for (index, node) in list.iter().enumerate().rev() {
        stack.push(Print::Node(node));
        if index > 0 {
            stack.push(Print::Text(","));
        }
    }
}
/// Whether a `:` after `node` would become part of it.
fn lacks_else(mut node: MolangNode<'_>) -> bool {
    loop {
        node = match node.kind() {
            MolangKind::Ternary { no, .. } if matches!(no.kind(), MolangKind::Void) => return true,
            MolangKind::Ternary { no, .. } => no,
            MolangKind::Assign { value, .. } | MolangKind::Return(value) => value,
            _ => return false,
        }
    }
}
/// Precedences matching `parser::precedence`. Assignment is 1, `??` is 2,
/// ternary `?:` is 3, `*` is 13, `/` is 14, `->` is 15, postfix is 16.
const TERNARY: u8 = 3;
const REDIRECT: u8 = 15;
const POSTFIX: u8 = 16;
fn binary_precedence(op: BinaryOp, version: crate::MolangVersion) -> (u8, bool) {
    if version.c_like_logic_precedence() {
        match op {
            BinaryOp::Coalesce => (2, false),
            BinaryOp::Or => (4, false),
            BinaryOp::And => (5, false),
            BinaryOp::Equal | BinaryOp::NotEqual => (6, false),
            BinaryOp::Less | BinaryOp::LessEqual | BinaryOp::Greater | BinaryOp::GreaterEqual => {
                (7, false)
            }
            BinaryOp::Add | BinaryOp::Subtract => (12, false),
            BinaryOp::Multiply => (13, false),
            BinaryOp::Divide => (14, false),
        }
    } else {
        match op {
            BinaryOp::Coalesce => (2, false),
            BinaryOp::And => (4, false),
            BinaryOp::Or => (5, false),
            BinaryOp::Less => (6, false),
            BinaryOp::Equal => (7, false),
            BinaryOp::GreaterEqual => (8, false),
            BinaryOp::Greater => (9, false),
            BinaryOp::LessEqual => (10, false),
            BinaryOp::NotEqual => (11, false),
            BinaryOp::Add | BinaryOp::Subtract => (12, false),
            BinaryOp::Multiply => (13, false),
            BinaryOp::Divide => (14, false),
        }
    }
}

fn operator(op: BinaryOp) -> &'static str {
    match op {
        BinaryOp::Add => "+",
        BinaryOp::Subtract => "-",
        BinaryOp::Multiply => "*",
        BinaryOp::Divide => "/",
        BinaryOp::Equal => "==",
        BinaryOp::NotEqual => "!=",
        BinaryOp::Less => "<",
        BinaryOp::LessEqual => "<=",
        BinaryOp::Greater => ">",
        BinaryOp::GreaterEqual => ">=",
        BinaryOp::And => "&&",
        BinaryOp::Or => "||",
        BinaryOp::Coalesce => "??",
    }
}
impl PartialEq for MolangDocument {
    fn eq(&self, other: &Self) -> bool {
        if !self.root().same_syntax(other.root()) {
            return false;
        }
        let mut stack = vec![(self.root, other.root)];
        while let Some((a, b)) = stack.pop() {
            if self.nodes[a].span != other.nodes[b].span {
                return false;
            }
            if let (Kind::Number(a), Kind::Number(b)) = (self.nodes[a].kind, other.nodes[b].kind) {
                if a != b {
                    return false;
                }
            }
            stack.extend(self.children(a).zip(other.children(b)));
        }
        true
    }
}
