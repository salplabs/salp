//! Lazily prepared, flat instructions for common native Molang expressions.
//!
//! Planning is iterative and never changes the AST. Control-flow constructs
//! needing loop state keep using the arena interpreter; this plan covers the
//! arithmetic/query/assignment expressions evaluated in animation hot loops.
use crate::{
    ast::{Kind, ListRange, TextId},
    BinaryOp, MathBuiltin, MolangDocument, MolangHost, MolangValue, NodeId, PostfixOp, UnaryOp,
};
use smallvec::{smallvec, SmallVec};
use std::sync::OnceLock;

#[derive(Debug, Default)]
pub(crate) struct Cache {
    prepared: OnceLock<Box<Prepared>>,
    used: std::sync::atomic::AtomicBool,
    /// Where a host last found the path that is the whole document.
    hint: std::sync::atomic::AtomicU32,
}
// Keep documents that are only parsed compact. The one document-level
// execution plan allocation is made only when the source is evaluated again.
const _: () = assert!(std::mem::size_of::<Cache>() <= 24);

impl Clone for Cache {
    // Rewriters clone arena storage before changing it. A plan belongs to one
    // immutable completed arena version and must never survive those edits.
    fn clone(&self) -> Self {
        Self::default()
    }
}
#[derive(Debug)]
struct Prepared {
    plan: Plan,
    root: bool,
    bodies: Vec<(NodeId, ListRange)>,
}
impl Prepared {
    fn compile(ast: &MolangDocument) -> Self {
        if let Some(plan) = Plan::compile(ast) {
            return Self {
                plan,
                root: true,
                bodies: Vec::new(),
            };
        }
        let mut candidates: Vec<_> = ast
            .records()
            .iter()
            .filter_map(|node| match node.kind {
                Kind::Loop { body, .. } | Kind::ForEach { body, .. } => Some(body),
                _ => None,
            })
            .collect();
        candidates.sort_unstable();
        candidates.dedup();
        let mut plan = Plan::default();
        let mut bodies = Vec::new();
        for body in candidates {
            if let Some(body_plan) = Plan::compile_node(ast, body) {
                bodies.push((body, plan.append(body_plan)));
            }
        }
        Self {
            plan,
            root: false,
            bodies,
        }
    }
}
impl Cache {
    pub(crate) fn try_execute(
        &self,
        ast: &MolangDocument,
        host: &mut impl MolangHost,
    ) -> Option<Result<MolangValue, crate::MolangRuntimeError>> {
        // Most documents are one path or number: those need no plan.
        match ast.nodes[ast.root].kind {
            Kind::Number(value) => return Some(Ok(value.into())),
            Kind::Path(path) => {
                let path = ast.path_view(path);
                return Some(Ok(
                    match host.get_prepared(path, path.dotted().as_str(), &self.hint) {
                        MolangValue::Null => 0.0.into(),
                        value => value,
                    },
                ));
            }
            _ => {}
        }
        let prepared = if let Some(prepared) = self.prepared.get() {
            prepared
        } else {
            // One-shot evaluation should not pay instruction preparation.
            // Once the immutable document is reused, amortize that work.
            if !self.used.swap(true, std::sync::atomic::Ordering::Relaxed) {
                return None;
            }
            self.prepared
                .get_or_init(|| Box::new(Prepared::compile(ast)))
        };
        prepared.root.then(|| prepared.plan.try_execute(ast, host))
    }
    pub(crate) fn execute_body(
        &self,
        ast: &MolangDocument,
        id: NodeId,
        host: &mut impl MolangHost,
        max_steps: u32,
    ) -> Option<(crate::evaluator::Flow, u32)> {
        let prepared = self.prepared.get()?;
        let index = prepared
            .bodies
            .binary_search_by_key(&id.0, |(id, _)| id.0)
            .ok()?;
        Some(
            prepared
                .plan
                .execute_range(ast, prepared.bodies[index].1, host, max_steps),
        )
    }
}
#[derive(Debug, Clone, Copy)]
enum Instruction {
    Number(f64),
    String(TextId),
    Path(u32),
    Unary(UnaryOp),
    Binary(BinaryOp),
    /// A binary operator whose right operand is this number.
    BinaryNumber(BinaryOp, f64),
    Boolean,
    Math(MathBuiltin, u32),
    Call(u32, u32),
    UnknownCall(u32),
    Array(u32),
    Store(u32),
    Postfix(u32, PostfixOp),
    Member(TextId),
    Index(bool),
    Drop,
    Return,
    Jump(u32),
    IfFalse(u32),
    And(u32),
    Or(u32),
    Coalesce(u32),
}
const _: () = assert!(std::mem::size_of::<Instruction>() == 16);
#[derive(Debug, Default)]
struct Plan {
    code: Vec<Instruction>,
    paths: Vec<PathBinding>,
    path_text: String,
}
#[derive(Debug)]
struct PathBinding {
    segments: ListRange,
    text: salp_syntax::Span,
    hint: std::sync::atomic::AtomicU32,
}
enum Task {
    Node(NodeId, bool),
    Emit(Instruction),
    Conditional(NodeId, NodeId, bool),
    Alternative(NodeId, bool, usize),
    Short(BinaryOp, NodeId),
    Patch(usize),
}
impl Plan {
    /// All prepared bodies share the same flat buffers. Relocate code labels,
    /// path indices and text spans when adding an independently compiled body.
    fn append(&mut self, other: Self) -> ListRange {
        let len = u32::try_from(other.code.len()).expect("Molang instruction count fits u32");
        if self.code.is_empty() {
            *self = other;
            return ListRange { start: 0, len };
        }
        let start = u32::try_from(self.code.len()).expect("Molang instruction count fits u32");
        let paths = u32::try_from(self.paths.len()).expect("Molang path count fits u32");
        let text = u32::try_from(self.path_text.len()).expect("Molang path text fits u32");
        self.code
            .extend(other.code.into_iter().map(|mut instruction| {
                match &mut instruction {
                    Instruction::Jump(target)
                    | Instruction::IfFalse(target)
                    | Instruction::And(target)
                    | Instruction::Or(target)
                    | Instruction::Coalesce(target) => *target += start,
                    Instruction::Path(id)
                    | Instruction::Call(id, _)
                    | Instruction::Store(id)
                    | Instruction::Postfix(id, _) => *id += paths,
                    _ => {}
                }
                instruction
            }));
        self.paths.extend(other.paths.into_iter().map(|mut path| {
            path.text.start += text;
            path.text.end += text;
            path
        }));
        self.path_text.push_str(&other.path_text);
        ListRange { start, len }
    }
    fn compile(ast: &MolangDocument) -> Option<Self> {
        // Do not allocate a partial plan for loop-heavy programs that use the
        // general interpreter. This decision is cached alongside real plans.
        if ast.records().iter().any(|node| {
            matches!(
                node.kind,
                Kind::Loop { .. } | Kind::ForEach { .. } | Kind::Break | Kind::Continue
            )
        }) {
            return None;
        }
        Self::compile_node(ast, ast.root)
    }
    fn compile_node(ast: &MolangDocument, root: NodeId) -> Option<Self> {
        let mut code = Vec::new();
        let mut paths = Vec::new();
        let mut path_text = String::new();
        let mut bind = |segments: ListRange| {
            let start = path_text.len();
            for (index, part) in ast.path_view(segments).iter().enumerate() {
                if index > 0 {
                    path_text.push('.');
                }
                path_text.push_str(part);
            }
            let id = paths.len() as u32;
            paths.push(PathBinding {
                segments,
                text: salp_syntax::Span::from_usize(start, path_text.len()),
                hint: std::sync::atomic::AtomicU32::new(u32::MAX),
            });
            id
        };
        let mut tasks: SmallVec<[Task; 32]> = smallvec![Task::Node(root, false)];
        while let Some(task) = tasks.pop() {
            match task {
                Task::Emit(instruction) => code.push(instruction),
                Task::Node(id, value_context) => match ast.nodes[id].kind {
                    Kind::Number(v) => code.push(Instruction::Number(v)),
                    Kind::String(id) => code.push(Instruction::String(id)),
                    Kind::Path(path) => code.push(Instruction::Path(bind(path))),
                    Kind::Void => code.push(Instruction::Number(0.0)),
                    Kind::Group(value) => tasks.push(Task::Node(value, value_context)),
                    Kind::Unary { op, value } => {
                        tasks.push(Task::Emit(Instruction::Unary(op)));
                        tasks.push(Task::Node(value, true));
                    }
                    Kind::Binary { op, left, right } => {
                        if matches!(op, BinaryOp::And | BinaryOp::Or | BinaryOp::Coalesce) {
                            tasks.push(Task::Short(op, right));
                        } else if let Kind::Number(right) = ast.nodes[right].kind {
                            tasks.push(Task::Emit(Instruction::BinaryNumber(op, right)));
                        } else {
                            tasks.push(Task::Emit(Instruction::Binary(op)));
                            tasks.push(Task::Node(right, true));
                        }
                        tasks.push(Task::Node(left, true));
                    }
                    Kind::Ternary { condition, yes, no } => {
                        tasks.push(Task::Conditional(yes, no, value_context));
                        tasks.push(Task::Node(condition, true));
                    }
                    Kind::Assign { target, value } => {
                        let Kind::Path(path) = ast.nodes[target].kind else {
                            return None;
                        };
                        tasks.push(Task::Emit(Instruction::Store(bind(path))));
                        tasks.push(Task::Node(value, true));
                    }
                    Kind::Postfix { op, value } => {
                        let Kind::Path(path) = ast.nodes[value].kind else {
                            return None;
                        };
                        code.push(Instruction::Postfix(bind(path), op));
                    }
                    Kind::MathCall { func, args } => {
                        tasks.push(Task::Emit(Instruction::Math(func, args.len)));
                        tasks.extend(
                            ast.edges[args.range()]
                                .iter()
                                .rev()
                                .map(|&id| Task::Node(id, true)),
                        );
                    }
                    Kind::Call { callee, args } => {
                        let instruction = if let Kind::Path(path) = ast.nodes[callee].kind {
                            if let Some(func) = MathBuiltin::from_name_path(ast.path_view(path)) {
                                Instruction::Math(func, args.len)
                            } else {
                                Instruction::Call(bind(path), args.len)
                            }
                        } else {
                            Instruction::UnknownCall(args.len)
                        };
                        tasks.push(Task::Emit(instruction));
                        tasks.extend(
                            ast.edges[args.range()]
                                .iter()
                                .rev()
                                .map(|&id| Task::Node(id, true)),
                        );
                    }
                    Kind::Array(values) => {
                        tasks.push(Task::Emit(Instruction::Array(values.len)));
                        tasks.extend(
                            ast.edges[values.range()]
                                .iter()
                                .rev()
                                .map(|&id| Task::Node(id, true)),
                        );
                    }
                    Kind::Redirect { .. } => return None,
                    Kind::Member { base, member } => {
                        tasks.push(Task::Emit(Instruction::Member(member)));
                        tasks.push(Task::Node(base, true));
                    }
                    Kind::Index { base, index } => {
                        tasks.push(Task::Emit(Instruction::Index(
                            crate::evaluator::is_resource_array_base(ast, base),
                        )));
                        tasks.push(Task::Node(index, true));
                        tasks.push(Task::Node(base, true));
                    }
                    Kind::Block(values) => {
                        if values.len == 0 {
                            code.push(Instruction::Number(0.0));
                        } else {
                            for (index, &id) in ast.edges[values.range()].iter().enumerate().rev() {
                                if index + 1 < values.len as usize {
                                    tasks.push(Task::Emit(Instruction::Drop));
                                }
                                tasks.push(Task::Node(id, value_context));
                            }
                        }
                    }
                    Kind::Return(value) if !value_context => {
                        tasks.push(Task::Emit(Instruction::Return));
                        tasks.push(Task::Node(value, true));
                    }
                    // A return used as an operand has local flow-coercion
                    // semantics. Keep those and loop control in the general
                    // interpreter rather than compiling an incorrect exit.
                    Kind::Return(_)
                    | Kind::Break
                    | Kind::Continue
                    | Kind::Loop { .. }
                    | Kind::ForEach { .. } => return None,
                },
                Task::Conditional(yes, no, context) => {
                    let at = code.len();
                    code.push(Instruction::IfFalse(0));
                    tasks.push(Task::Alternative(no, context, at));
                    tasks.push(Task::Node(yes, context));
                }
                Task::Alternative(no, context, branch) => {
                    let at = code.len();
                    code.push(Instruction::Jump(0));
                    patch(&mut code, branch);
                    tasks.push(Task::Patch(at));
                    tasks.push(Task::Node(no, context));
                }
                Task::Short(op, right) => {
                    let at = code.len();
                    code.push(match op {
                        BinaryOp::And => Instruction::And(0),
                        BinaryOp::Or => Instruction::Or(0),
                        _ => Instruction::Coalesce(0),
                    });
                    tasks.push(Task::Patch(at));
                    if op != BinaryOp::Coalesce {
                        tasks.push(Task::Emit(Instruction::Boolean));
                    }
                    tasks.push(Task::Node(right, true));
                }
                Task::Patch(at) => patch(&mut code, at),
            }
        }
        Some(Self {
            code,
            paths,
            path_text,
        })
    }
    #[cfg(test)]
    fn execute(&self, ast: &MolangDocument, host: &mut impl MolangHost) -> MolangValue {
        self.try_execute(ast, host)
            .unwrap_or(MolangValue::Number(0.0))
    }
    fn try_execute(
        &self,
        ast: &MolangDocument,
        host: &mut impl MolangHost,
    ) -> Result<MolangValue, crate::MolangRuntimeError> {
        match self.execute_flow(ast, host) {
            crate::evaluator::Flow::Value(MolangValue::Null)
            | crate::evaluator::Flow::Return(MolangValue::Null) => Ok(0.0.into()),
            crate::evaluator::Flow::Value(value) | crate::evaluator::Flow::Return(value) => {
                Ok(value)
            }
            crate::evaluator::Flow::Error(message) => Err(crate::MolangRuntimeError { message }),
            _ => unreachable!("prepared expressions do not emit loop-control flow"),
        }
    }
    fn execute_flow(
        &self,
        ast: &MolangDocument,
        host: &mut impl MolangHost,
    ) -> crate::evaluator::Flow {
        self.execute_range(
            ast,
            ListRange {
                start: 0,
                len: self.code.len() as u32,
            },
            host,
            crate::evaluator::MAX_EVAL_STEPS,
        )
        .0
    }
    fn execute_range(
        &self,
        ast: &MolangDocument,
        range: ListRange,
        host: &mut impl MolangHost,
        max_steps: u32,
    ) -> (crate::evaluator::Flow, u32) {
        let mut returned = false;
        let mut steps: u32 = 0;
        let check_budget = range.len > max_steps;
        let signed_division = ast.version.signed_division_fix();

        let mut values: SmallVec<[MolangValue; 16]> = SmallVec::new();
        let mut pc = range.start as usize;
        let end = (range.start + range.len) as usize;
        while pc < end {
            steps += 1;
            if check_budget && steps > max_steps {
                return (
                    crate::evaluator::Flow::Error(format!(
                        "Molang evaluation exceeded {} steps",
                        crate::evaluator::MAX_EVAL_STEPS
                    )),
                    steps,
                );
            }
            let instruction = self.code[pc];
            pc += 1;
            use Instruction::*;
            match instruction {
                Number(v) => values.push(v.into()),
                String(id) => values.push(ast.text_value(id).into()),
                Path(id) => {
                    let path = &self.paths[id as usize];
                    values.push(host.get_prepared(
                        ast.path_view(path.segments),
                        path.text.text(&self.path_text),
                        &path.hint,
                    ));
                }
                Unary(op) => {
                    let value = values.last_mut().unwrap();
                    *value = crate::evaluator::unary(op, value.number()).into();
                }
                Boolean => {
                    let value = values.last_mut().unwrap();
                    *value = (value.truthy() as u8 as f64).into();
                }
                Binary(op) => {
                    let right = values.pop().unwrap();
                    let left = values.last_mut().unwrap();
                    *left = crate::evaluator::binary(op, left, &right, signed_division).into();
                }
                BinaryNumber(op, right) => {
                    let left = values.last_mut().unwrap();
                    *left =
                        crate::evaluator::binary(op, left, &right.into(), signed_division).into();
                }
                Math(func, count) => {
                    let start = values.len() - count as usize;
                    let value = func.eval(&values[start..]);
                    values.truncate(start);
                    values.push(value);
                }
                Call(path, count) => {
                    let start = values.len() - count as usize;
                    let path = &self.paths[path as usize];
                    let value = crate::evaluator::call_with_member_fallback(
                        &ast.path_view(path.segments)
                            .iter()
                            .collect::<SmallVec<[&str; 4]>>(),
                        &values[start..],
                        host,
                    );
                    values.truncate(start);
                    values.push(value);
                }
                UnknownCall(count) => {
                    values.truncate(values.len() - count as usize);
                    values.push(MolangValue::Null);
                }
                Array(count) => {
                    let start = values.len() - count as usize;
                    let array = values.drain(start..).collect();
                    values.push(MolangValue::Array(array));
                }
                Store(id) => {
                    let value = values.pop().unwrap();
                    let path = &self.paths[id as usize];
                    if let Err(message) = host.try_set_prepared(
                        ast.path_view(path.segments),
                        path.text.text(&self.path_text),
                        &path.hint,
                        value,
                    ) {
                        return (crate::evaluator::Flow::Error(message), steps);
                    }
                    values.push(0.0.into());
                }
                Postfix(path, op) => {
                    let path = &self.paths[path as usize];
                    let segments = ast.path_view(path.segments);
                    let joined = path.text.text(&self.path_text);
                    let old = host.get_prepared(segments, joined, &path.hint);
                    let next = old.number()
                        + if op == PostfixOp::Increment {
                            1.0
                        } else {
                            -1.0
                        };
                    if let Err(message) =
                        host.try_set_prepared(segments, joined, &path.hint, next.into())
                    {
                        return (crate::evaluator::Flow::Error(message), steps);
                    }
                    values.push(old);
                }
                Member(id) => {
                    let member = ast.text_value(id);
                    let value = match values.pop().unwrap() {
                        MolangValue::Object(mut object) => {
                            object.remove(member).unwrap_or(MolangValue::Null)
                        }
                        MolangValue::Array(array) if member == "length" => {
                            (array.len() as f64).into()
                        }
                        _ => MolangValue::Null,
                    };
                    values.push(value);
                }
                Index(wrap) => {
                    let raw_index = values.pop().unwrap().number();
                    let base = values.pop().unwrap();
                    values.push(crate::evaluator::index_value_at(base, raw_index, wrap));
                }
                Drop => {
                    values.pop();
                }
                Return => {
                    returned = true;
                    break;
                }
                Jump(target) => pc = target as usize,
                IfFalse(target) => {
                    if !values.pop().unwrap().truthy() {
                        pc = target as usize;
                    }
                }
                And(target) => {
                    if !values.pop().unwrap().truthy() {
                        values.push(0.0.into());
                        pc = target as usize;
                    }
                }
                Or(target) => {
                    if values.pop().unwrap().truthy() {
                        values.push(1.0.into());
                        pc = target as usize;
                    }
                }
                Coalesce(target) => {
                    if values.last().unwrap() != &MolangValue::Null {
                        pc = target as usize;
                    } else {
                        values.pop();
                    }
                }
            }
        }
        let value = values.pop().unwrap();
        let flow = if returned {
            crate::evaluator::Flow::Return(value)
        } else {
            crate::evaluator::Flow::Value(value)
        };
        (flow, steps)
    }
}
fn patch(code: &mut [Instruction], at: usize) {
    let target = u32::try_from(code.len()).expect("Molang instruction count fits u32");
    match &mut code[at] {
        Instruction::Jump(to)
        | Instruction::IfFalse(to)
        | Instruction::And(to)
        | Instruction::Or(to)
        | Instruction::Coalesce(to) => *to = target,
        _ => unreachable!(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    include!("../tests/support/corpus.rs");
    fn agrees(source: &str) -> bool {
        let ast = crate::parse_expression(source);
        if ast.records().iter().any(
            |node| matches!(node.kind, Kind::MathCall { func, .. } if !func.is_deterministic()),
        ) {
            return false;
        }
        let Some(plan) = Plan::compile(&ast) else {
            return false;
        };
        let mut host = crate::MapHost::default();
        for (name, value) in [
            ("v.x", 3.0),
            ("v.y", -2.0),
            ("query.life_time", 0.2),
            ("query.is_alive", 1.0),
        ] {
            host.insert(name, value);
        }
        let mut reference = host.clone();
        let actual = plan.execute(&ast, &mut host);
        let expected = crate::evaluator::execute_node(ast.root(), &mut reference);
        assert_eq!(format!("{actual:?}"), format!("{expected:?}"), "{source}");
        assert_eq!(
            format!("{:?}", host.values()),
            format!("{:?}", reference.values()),
            "host after {source}"
        );
        true
    }
    #[test]
    fn prepared_instructions_match_arena_execution() {
        let mut count = 0;
        for source in inputs() {
            count += agrees(&source) as usize;
        }
        let atoms = [
            "0",
            "1",
            "-2",
            "v.x",
            "v.y",
            "v.missing",
            "'text'",
            "[1,2][0]",
            "math.sin(90)",
        ];
        for a in atoms {
            for b in atoms {
                for op in ["+", "-", "*", "/", "==", "!=", "<", ">=", "&&", "||", "??"] {
                    count += agrees(&format!("{a}{op}{b}")) as usize;
                }
                for source in [
                    format!("{a}?{b}:v.x"),
                    format!("v.x={a};return {b};"),
                    format!("{a}?return {b}:2"),
                    format!("math.max({a},{b})"),
                    format!("[({a}),({b})][1]"),
                ] {
                    count += agrees(&source) as usize;
                }
            }
        }
        assert!(count > 1200);
    }
    #[test]
    fn prepared_path_hints_are_validated_across_hosts_and_reordering() {
        let ast = std::sync::Arc::new(crate::parse_expression("v.x=v.x+1;return v.x*2;"));
        let mut threads = Vec::new();
        for offset in 0..4 {
            let ast = ast.clone();
            threads.push(std::thread::spawn(move || {
                let mut host = crate::MapHost::default();
                for n in 0..offset {
                    host.insert(format!("other.{n}"), 99.0);
                }
                host.insert("v.x", offset as f64);
                for n in 1..101 {
                    assert_eq!(
                        crate::execute(&ast, &mut host).number(),
                        ((offset + n) * 2) as f64
                    );
                    if n % 2 == 0 {
                        let first = host.values().keys().next().unwrap().clone();
                        let value = host.remove(&first).unwrap();
                        host.insert(first, value);
                    }
                }
                host.remove("v.x");
                assert_eq!(crate::execute(&ast, &mut host).number(), 2.0);
            }));
        }
        for thread in threads {
            thread.join().unwrap();
        }
    }
    #[test]
    fn prepared_loop_bodies_preserve_control_flow_and_host_changes() {
        for source in [
            "v.x=0;loop(4,{v.x=v.x+2;});return v.x;",
            "loop(4,{return v.x+2;});return 99;",
            "loop(4,{v.x?return 7:3;});return 99;",
            "for_each(t.x,[1,2,3],{v.x=v.x+t.x;});return v.x;",
            "for_each(t.x,[1,2],{return t.x;});return 99;",
            "loop(2,{v.x++;});loop(3,{v.x=v.x? v.x*2:1;});return v.x;",
            "for_each(t.x,[1,2],{v.x=v.x+1;});loop(3,{return v.x;});",
            "loop(3,{v.x++;v.x>1?break;});return v.x;",
            "loop(2,{loop(3,{v.x++;});});return v.x;",
            "loop(2,{v.x=v.x+(return 2);});return v.x;",
            "loop(1025,{v.x++;});",
        ] {
            let ast = crate::parse_expression(source);
            let reference_ast = ast.clone();
            let mut host = crate::MapHost::default();
            host.insert("v.x", 3.0);
            let mut reference = host.clone();
            for _ in 0..2 {
                let actual = crate::try_execute(&ast, &mut host);
                let expected =
                    crate::evaluator::try_execute_node(reference_ast.root(), &mut reference);
                assert_eq!(format!("{actual:?}"), format!("{expected:?}"), "{source}");
                assert_eq!(
                    format!("{:?}", host.values()),
                    format!("{:?}", reference.values()),
                    "{source}"
                );
            }
        }
    }
    #[test]
    fn one_shot_execution_does_not_allocate_a_prepared_program() {
        let ast = crate::parse_expression("v.x+2");
        let mut host = crate::MapHost::default();
        host.insert("v.x", 3.0);
        assert_eq!(crate::execute(&ast, &mut host).number(), 5.0);
        assert!(ast.execution.prepared.get().is_none());
        assert_eq!(crate::execute(&ast, &mut host).number(), 5.0);
        assert!(ast.execution.prepared.get().is_some());
    }
    #[test]
    fn prepared_cache_does_not_survive_rewrites() {
        let parsed = crate::parse_expression("1+2");
        assert_eq!(
            crate::execute(&parsed, &mut crate::MapHost::default()).number(),
            3.0
        );
        assert_eq!(
            crate::execute(&parsed, &mut crate::MapHost::default()).number(),
            3.0
        );
        assert!(parsed.execution.prepared.get().is_some());
        let rewritten = crate::walk(&parsed, &mut |node| {
            if matches!(node.kind(), crate::MolangKind::Number(1.0)) {
                Some(MolangDocument::number_at(7.0, node.span()))
            } else {
                None
            }
        });
        assert_eq!(
            crate::execute(&rewritten, &mut crate::MapHost::default()).number(),
            9.0
        );
        assert!(Plan::compile(&crate::parse_expression("1+(return 2;)")).is_none());
        assert!(Plan::compile(&crate::parse_expression("loop(2,{v.x++;})")).is_none());
    }
}
