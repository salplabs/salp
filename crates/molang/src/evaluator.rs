//! Molang expression evaluator.

use miette::Diagnostic;
use std::sync::atomic::AtomicU32;
use thiserror::Error;

use crate::ast::{BinaryOp, MolangKind, MolangNode, PostfixOp, UnaryOp};
use crate::math_builtin::MathBuiltin;
use crate::value::{MolangHost, MolangValue};

#[derive(Debug, Clone)]
pub(crate) enum Flow {
    Value(MolangValue),
    Return(MolangValue),
    Break,
    Continue,
    Error(String),
}

/// Runtime failure while evaluating Molang (for example an invalid `loop()`).
#[derive(Debug, Error, Diagnostic, Clone, PartialEq, Eq)]
#[error("{message}")]
#[diagnostic(code(salp::molang::runtime))]
pub struct MolangRuntimeError {
    pub message: String,
}

/// Execute a parsed Molang expression with the supplied host.
///
/// Runtime failures that used to panic (invalid `loop` bounds) now resolve to
/// `0`. Prefer [`try_execute`] when the caller needs structured diagnostics.
pub(crate) fn execute_node(expression: MolangNode<'_>, host: &mut impl MolangHost) -> MolangValue {
    try_execute_node(expression, host).unwrap_or(MolangValue::Number(0.0))
}

/// Execute a parsed expression, returning a structured runtime error instead of
/// panicking on invalid `loop()` arguments.
pub(crate) fn try_execute_node(
    expression: MolangNode<'_>,
    host: &mut impl MolangHost,
) -> Result<MolangValue, MolangRuntimeError> {
    match eval(expression, host) {
        Flow::Value(v) | Flow::Return(v) => Ok(match v {
            MolangValue::Null => 0.0.into(),
            other => other,
        }),
        Flow::Break | Flow::Continue => Ok(MolangValue::Number(0.0)),
        Flow::Error(message) => Err(MolangRuntimeError { message }),
    }
}

/// Assigning past the end of an array fills the gap, up to this length.
const MAX_ARRAY_LENGTH: usize = 65_536;
/// Maximum evaluator steps per execution before aborting with a runtime error.
pub const MAX_EVAL_STEPS: u32 = 1_048_576;
/// Divisors with magnitude below Bedrock's float32 epsilon yield `0.0`.
pub(crate) const DIVIDE_EPSILON: f64 = f32::EPSILON as f64;

#[derive(Clone, Copy)]
enum Collection {
    Array,
    Call(crate::NodeId),
    Math(MathBuiltin),
}
enum Task {
    Eval(crate::NodeId),
    Unary(UnaryOp),
    Return,
    BinaryLeft(BinaryOp, crate::NodeId),
    BinaryRight(BinaryOp),
    Ternary(crate::NodeId, crate::NodeId),
    Assign(crate::NodeId),
    Redirect(crate::NodeId),
    Member(crate::ast::TextId),
    IndexValue(bool),
    Collect(crate::ast::ListRange, u32, u32, Collection),
    Block(crate::ast::ListRange, u32),
    LoopCount(crate::NodeId),
    LoopBody(crate::NodeId, usize),
    ForEachStart(crate::NodeId, crate::NodeId),
    ForEachIndex(crate::NodeId, crate::NodeId),
    ForEachBody(crate::NodeId, crate::NodeId, Option<f64>),
    Postfix(crate::NodeId, PostfixOp),
    StoreIndex(crate::NodeId, Option<PostfixOp>),
}
const _: () = assert!(std::mem::size_of::<Task>() <= 32);

fn index_value(base: MolangValue, index: usize) -> MolangValue {
    match base {
        MolangValue::Array(values) => values.get(index).cloned().unwrap_or(MolangValue::Null),
        MolangValue::Object(object) => {
            let mut buf = [0u8; 20];
            object
                .get(crate::value::write_usize_key(index, &mut buf))
                .cloned()
                .unwrap_or(MolangValue::Null)
        }
        _ => MolangValue::Null,
    }
}

pub(crate) fn index_value_at(base: MolangValue, raw_index: f64, wrap: bool) -> MolangValue {
    if wrap {
        if let MolangValue::Array(values) = base {
            if values.is_empty() {
                return MolangValue::Null;
            }
            let index = if !raw_index.is_finite() || raw_index <= 0.0 {
                0
            } else {
                (raw_index.trunc() % (values.len() as f64)) as usize
            };
            return values[index].clone();
        }
    }
    index_value(base, raw_index as usize)
}

pub(crate) fn is_resource_array_base(ast: &crate::MolangDocument, id: crate::NodeId) -> bool {
    matches!(
        ast.nodes[id].kind,
        crate::ast::Kind::Path(path) if ast.path_view(path).first() == Some("array")
    )
}
fn updated(old: &MolangValue, op: PostfixOp) -> MolangValue {
    (old.number()
        + if op == PostfixOp::Increment {
            1.0
        } else {
            -1.0
        })
    .into()
}
type Tasks = smallvec::SmallVec<[Task; 32]>;
type Results = smallvec::SmallVec<[Flow; 16]>;
type Each = smallvec::SmallVec<[std::vec::IntoIter<MolangValue>; 1]>;
fn flow_value(flow: Flow) -> MolangValue {
    match flow {
        Flow::Value(v) | Flow::Return(v) => v,
        _ => MolangValue::Null,
    }
}
/// Read a path outside of a prepared plan, without a remembered position.
fn read(path: crate::Path<'_>, host: &mut impl MolangHost) -> MolangValue {
    host.get_prepared(path, path.dotted().as_str(), &AtomicU32::new(u32::MAX))
}
fn write(
    path: crate::Path<'_>,
    value: MolangValue,
    host: &mut impl MolangHost,
) -> Result<(), String> {
    host.try_set_prepared(
        path,
        path.dotted().as_str(),
        &AtomicU32::new(u32::MAX),
        value,
    )
}
/// The result of any operator but `??`, whose result need not be a number.
#[inline]
pub(crate) fn binary(
    op: BinaryOp,
    left: &MolangValue,
    right: &MolangValue,
    signed_division: bool,
) -> f64 {
    match op {
        // Values of different types are never equal.
        BinaryOp::Equal => (left == right) as u8 as f64,
        BinaryOp::NotEqual => (left != right) as u8 as f64,
        _ => binary_numbers(op, left.number(), right.number(), signed_division),
    }
}
#[inline]
pub(crate) fn binary_numbers(op: BinaryOp, a: f64, b: f64, signed_division: bool) -> f64 {
    let flag = |value: bool| value as u8 as f64;
    match op {
        BinaryOp::Add => a + b,
        BinaryOp::Subtract => a - b,
        BinaryOp::Multiply => a * b,
        BinaryOp::Divide => {
            let abs = b.abs();
            if abs < DIVIDE_EPSILON {
                0.0
            } else if signed_division {
                a / b
            } else {
                a / abs
            }
        }
        BinaryOp::Equal => flag(a == b),
        BinaryOp::NotEqual => flag(a != b),
        BinaryOp::Less => flag(a < b),
        BinaryOp::LessEqual => flag(a <= b),
        BinaryOp::Greater => flag(a > b),
        BinaryOp::GreaterEqual => flag(a >= b),
        BinaryOp::And => flag(a != 0.0 && b != 0.0),
        BinaryOp::Or => flag(a != 0.0 || b != 0.0),
        // A number is never missing.
        BinaryOp::Coalesce => a,
    }
}
#[inline]
pub(crate) fn unary(op: UnaryOp, value: f64) -> f64 {
    match op {
        UnaryOp::Negate => -value,
        UnaryOp::Not => (value == 0.0) as u8 as f64,
    }
}
fn eval(expr: MolangNode<'_>, host: &mut impl MolangHost) -> Flow {
    let ast = expr.ast;
    let mut tasks: Tasks = smallvec::smallvec![Task::Eval(expr.id)];
    let mut results: Results = smallvec::SmallVec::new();
    let mut scratch: smallvec::SmallVec<[MolangValue; 8]> = smallvec::SmallVec::new();
    let mut each = Each::new();
    let mut steps: u32 = 0;
    while let Some(task) = tasks.pop() {
        steps += 1;
        if steps > MAX_EVAL_STEPS {
            return Flow::Error(format!("Molang evaluation exceeded {MAX_EVAL_STEPS} steps"));
        }
        use crate::ast::Kind::*;
        match task {
            Task::Eval(id) => {
                if let Some((flow, body_steps)) =
                    ast.execution
                        .execute_body(ast, id, host, MAX_EVAL_STEPS - steps)
                {
                    steps = steps.saturating_add(body_steps);
                    if matches!(flow, Flow::Error(_)) {
                        return flow;
                    }
                    if steps > MAX_EVAL_STEPS {
                        return Flow::Error(format!(
                            "Molang evaluation exceeded {MAX_EVAL_STEPS} steps"
                        ));
                    }
                    results.push(flow);
                    continue;
                }
                match ast.nodes[id].kind {
                    Number(v) => results.push(Flow::Value(v.into())),
                    String(id) => results.push(Flow::Value(ast.text_value(id).into())),
                    Path(path) => results.push(Flow::Value(read(ast.path_view(path), host))),
                    Void => results.push(Flow::Value(0.0.into())),
                    Break => results.push(Flow::Break),
                    Continue => results.push(Flow::Continue),
                    Group(value) => tasks.push(Task::Eval(value)),
                    Unary { op, value } => {
                        tasks.push(Task::Unary(op));
                        tasks.push(Task::Eval(value));
                    }
                    Binary { op, left, right } => {
                        tasks.push(Task::BinaryLeft(op, right));
                        tasks.push(Task::Eval(left));
                    }
                    Ternary { condition, yes, no } => {
                        tasks.push(Task::Ternary(yes, no));
                        tasks.push(Task::Eval(condition));
                    }
                    Assign { target, value } => {
                        tasks.push(Task::Assign(target));
                        tasks.push(Task::Eval(value));
                    }
                    Redirect {
                        subject,
                        expression,
                    } => {
                        tasks.push(Task::Redirect(expression));
                        tasks.push(Task::Eval(subject));
                    }
                    Member { base, member } => {
                        tasks.push(Task::Member(member));
                        tasks.push(Task::Eval(base));
                    }
                    Index { base, index } => {
                        tasks.push(Task::IndexValue(is_resource_array_base(ast, base)));
                        tasks.push(Task::Eval(index));
                        tasks.push(Task::Eval(base));
                    }
                    Return(value) => {
                        tasks.push(Task::Return);
                        tasks.push(Task::Eval(value));
                    }
                    Postfix { op, value } => {
                        if let Index { base, index } = ast.nodes[value].kind {
                            if path_of(ast.node(base)).is_some() {
                                tasks.push(Task::StoreIndex(base, Some(op)));
                                tasks.push(Task::Eval(index));
                                continue;
                            }
                        }
                        tasks.push(Task::Postfix(value, op));
                        tasks.push(Task::Eval(value));
                    }
                    Array(args) | Call { args, .. } | MathCall { args, .. } => {
                        let mode = match ast.nodes[id].kind {
                            Array(_) => Collection::Array,
                            Call { callee, .. } => Collection::Call(callee),
                            MathCall { func, .. } => Collection::Math(func),
                            _ => unreachable!(),
                        };
                        let start = scratch.len() as u32;
                        if args.len == 0 {
                            results.push(Flow::Value(finish_collection(ast, mode, &[], host)));
                        } else {
                            {
                                tasks.push(Task::Collect(args, 0, start, mode));
                                tasks.push(Task::Eval(ast.edges[args.start as usize]));
                            };
                        }
                    }
                    Block(args) => {
                        if args.len == 0 {
                            results.push(Flow::Value(0.0.into()));
                        } else {
                            {
                                tasks.push(Task::Block(args, 0));
                                tasks.push(Task::Eval(ast.edges[args.start as usize]));
                            };
                        }
                    }
                    Loop { count, body } => {
                        tasks.push(Task::LoopCount(body));
                        tasks.push(Task::Eval(count));
                    }
                    ForEach {
                        target,
                        array,
                        body,
                    } => {
                        tasks.push(Task::ForEachStart(target, body));
                        tasks.push(Task::Eval(array));
                    }
                }
            }
            Task::Unary(op) => {
                let v = flow_value(results.pop().unwrap()).number();
                results.push(Flow::Value(unary(op, v).into()));
            }
            Task::Return => {
                let value = flow_value(results.pop().unwrap());
                results.push(Flow::Return(value));
            }
            Task::BinaryLeft(op, right) => {
                let l = flow_value(results.pop().unwrap());
                let value = match op {
                    BinaryOp::And if !l.truthy() => Some(0.0.into()),
                    BinaryOp::Or if l.truthy() => Some(1.0.into()),
                    BinaryOp::Coalesce if l != MolangValue::Null => Some(l.clone()),
                    _ => None,
                };
                if let Some(value) = value {
                    results.push(Flow::Value(value));
                } else {
                    results.push(Flow::Value(l));
                    {
                        tasks.push(Task::BinaryRight(op));
                        tasks.push(Task::Eval(right));
                    };
                }
            }
            Task::BinaryRight(op) => {
                let r = flow_value(results.pop().unwrap());
                let l = flow_value(results.pop().unwrap());
                results.push(Flow::Value(match op {
                    BinaryOp::Coalesce => r,
                    op => binary(op, &l, &r, ast.version.signed_division_fix()).into(),
                }));
            }
            Task::Ternary(yes, no) => {
                let value = flow_value(results.pop().unwrap());
                tasks.push(Task::Eval(if value.truthy() { yes } else { no }));
            }
            Task::Assign(target) => {
                let value = flow_value(results.pop().unwrap());
                results.push(Flow::Value(0.0.into()));
                if let Some(path) = path_of(ast.node(target)) {
                    if let Err(message) = write(path, value, host) {
                        return Flow::Error(message);
                    }
                } else if let Index { base, index } = ast.nodes[target].kind {
                    if path_of(ast.node(base)).is_some() {
                        results.push(Flow::Value(value));
                        tasks.push(Task::StoreIndex(base, None));
                        tasks.push(Task::Eval(index));
                    }
                }
            }
            Task::Postfix(target, op) => {
                let old = flow_value(results.pop().unwrap());
                if let Some(path) = path_of(ast.node(target)) {
                    if let Err(message) = write(path, updated(&old, op), host) {
                        return Flow::Error(message);
                    }
                }
                results.push(Flow::Value(old));
            }
            Task::StoreIndex(path, postfix) => {
                let index = flow_value(results.pop().unwrap()).number() as usize;
                let Path(path) = ast.nodes[path].kind else {
                    unreachable!()
                };
                let path = ast.path_view(path);
                // The index can itself update this array. Read it after those
                // side effects, as in the lowered postfix expression.
                let array = read(path, host);
                let MolangValue::Array(mut values) = array else {
                    if postfix.is_some() {
                        results.push(Flow::Value(index_value(array, index)));
                    } else {
                        results.pop();
                    }
                    continue;
                };
                if values.len() <= index {
                    if index >= MAX_ARRAY_LENGTH {
                        return Flow::Error(format!(
                            "Cannot grow an array beyond {MAX_ARRAY_LENGTH} elements"
                        ));
                    }
                    values.resize(index + 1, MolangValue::Null);
                }
                // Keep the original index for both halves of a postfix update.
                values[index] = if let Some(op) = postfix {
                    let old = std::mem::replace(&mut values[index], MolangValue::Null);
                    let value = updated(&old, op);
                    results.push(Flow::Value(old));
                    value
                } else {
                    flow_value(results.pop().unwrap())
                };
                if let Err(message) = write(path, MolangValue::Array(values), host) {
                    return Flow::Error(message);
                }
            }
            Task::Redirect(expression) => {
                let subject = match results.pop().unwrap() {
                    Flow::Error(message) => return Flow::Error(message),
                    flow => flow_value(flow),
                };
                match host.redirect(subject, ast.node(expression)) {
                    Ok(value) => results.push(Flow::Value(value)),
                    Err(message) => return Flow::Error(message),
                }
            }
            Task::Member(member) => {
                let value = flow_value(results.pop().unwrap());
                let member = ast.text_value(member);
                results.push(Flow::Value(match value {
                    MolangValue::Object(mut object) => {
                        object.remove(member).unwrap_or(MolangValue::Null)
                    }
                    MolangValue::Array(values) if member == "length" => {
                        (values.len() as f64).into()
                    }
                    _ => MolangValue::Null,
                }));
            }
            Task::IndexValue(wrap) => {
                let index = flow_value(results.pop().unwrap()).number();
                let base = flow_value(results.pop().unwrap());
                results.push(Flow::Value(index_value_at(base, index, wrap)));
            }
            Task::Collect(args, index, start, mode) => {
                scratch.push(flow_value(results.pop().unwrap()));
                if index + 1 < args.len {
                    {
                        tasks.push(Task::Collect(args, index + 1, start, mode));
                        tasks.push(Task::Eval(ast.edges[(args.start + index + 1) as usize]));
                    };
                } else {
                    let value = if matches!(mode, Collection::Array) {
                        MolangValue::Array(scratch.drain(start as usize..).collect())
                    } else {
                        let v = finish_collection(ast, mode, &scratch[start as usize..], host);
                        scratch.truncate(start as usize);
                        v
                    };
                    results.push(Flow::Value(value));
                }
            }
            Task::Block(args, index) => {
                if matches!(results.last(), Some(Flow::Value(_))) && index + 1 < args.len {
                    results.pop();
                    {
                        tasks.push(Task::Block(args, index + 1));
                        tasks.push(Task::Eval(ast.edges[(args.start + index + 1) as usize]));
                    };
                }
            }
            Task::LoopCount(body) => {
                let count = flow_value(results.pop().unwrap()).number();
                if count.is_nan() {
                    return Flow::Error(
                        "First loop() argument must be of type number, received \"number\"".into(),
                    );
                } else if count > 1024.0 {
                    return Flow::Error(format!(
                        "Cannot loop more than 1024x times, received \"{count}\""
                    ));
                } else if count <= 0.0 {
                    results.push(Flow::Value(0.0.into()));
                } else {
                    {
                        tasks.push(Task::LoopBody(body, count.ceil() as usize));
                        tasks.push(Task::Eval(body));
                    };
                }
            }
            Task::LoopBody(body, remaining) => {
                let flow = results.pop().unwrap();
                match flow {
                    Flow::Return(_) | Flow::Error(_) => results.push(flow),
                    Flow::Break => results.push(Flow::Value(0.0.into())),
                    _ if remaining <= 1 => results.push(Flow::Value(0.0.into())),
                    _ => {
                        tasks.push(Task::LoopBody(body, remaining - 1));
                        tasks.push(Task::Eval(body));
                    }
                }
            }
            Task::ForEachStart(target, body) => {
                let MolangValue::Array(values) = flow_value(results.pop().unwrap()) else {
                    results.push(Flow::Value(0.0.into()));
                    continue;
                };
                each.push(values.into_iter());
                // Bind the target once for the loop, even if its index mutates.
                if let Index { base, index } = ast.nodes[target].kind {
                    if path_of(ast.node(base)).is_some() {
                        tasks.push(Task::ForEachIndex(base, body));
                        tasks.push(Task::Eval(index));
                        continue;
                    }
                }
                if let Err(message) = next_each(
                    ast,
                    (target, None),
                    body,
                    &mut each,
                    &mut tasks,
                    &mut results,
                    host,
                ) {
                    return Flow::Error(message);
                }
            }
            Task::ForEachIndex(base, body) => {
                let index = flow_value(results.pop().unwrap()).number();
                if let Err(message) = next_each(
                    ast,
                    (base, Some(index)),
                    body,
                    &mut each,
                    &mut tasks,
                    &mut results,
                    host,
                ) {
                    return Flow::Error(message);
                }
            }
            Task::ForEachBody(target, body, index) => {
                let flow = results.pop().unwrap();
                match flow {
                    Flow::Return(_) | Flow::Error(_) => {
                        each.pop();
                        results.push(flow);
                    }
                    Flow::Break => {
                        each.pop();
                        results.push(Flow::Value(0.0.into()));
                    }
                    _ => {
                        if let Err(message) = next_each(
                            ast,
                            (target, index),
                            body,
                            &mut each,
                            &mut tasks,
                            &mut results,
                            host,
                        ) {
                            return Flow::Error(message);
                        }
                    }
                }
            }
        }
    }
    debug_assert_eq!(results.len(), 1);
    results.pop().unwrap()
}
fn finish_collection(
    ast: &crate::MolangDocument,
    mode: Collection,
    args: &[MolangValue],
    host: &mut impl MolangHost,
) -> MolangValue {
    match mode {
        Collection::Array => MolangValue::Array(vec![]),
        Collection::Math(func) => func.eval(args),
        Collection::Call(callee) => path_of(ast.node(callee))
            .map(|path| {
                MathBuiltin::from_name_path(path)
                    .map(|func| func.eval(args))
                    .unwrap_or_else(|| {
                        call_with_member_fallback(
                            &path.iter().collect::<smallvec::SmallVec<[&str; 4]>>(),
                            args,
                            host,
                        )
                    })
            })
            .unwrap_or(MolangValue::Null),
    }
}
fn next_each(
    ast: &crate::MolangDocument,
    (target, index): (crate::NodeId, Option<f64>),
    body: crate::NodeId,
    each: &mut Each,
    tasks: &mut Tasks,
    results: &mut Results,
    host: &mut impl MolangHost,
) -> Result<(), String> {
    if let Some(value) = each.last_mut().unwrap().next() {
        tasks.push(Task::ForEachBody(target, body, index));
        tasks.push(Task::Eval(body));
        if let Some(index) = index {
            results.push(Flow::Value(value));
            results.push(Flow::Value(index.into()));
            tasks.push(Task::StoreIndex(target, None));
        } else if let Some(path) = path_of(ast.node(target)) {
            write(path, value, host)?;
        }
    } else {
        each.pop();
        results.push(Flow::Value(0.0.into()));
    }
    Ok(())
}
pub(crate) fn call_with_member_fallback(
    path: &[&str],
    args: &[MolangValue],
    host: &mut impl MolangHost,
) -> MolangValue {
    let direct = host.call(path, args);
    if direct != MolangValue::Null || path.len() < 3 {
        return direct;
    }
    for split in (2..path.len()).rev() {
        let value = host.call(&path[..split], args);
        if value == MolangValue::Null {
            continue;
        }
        let mut value = value;
        for property in &path[split..] {
            value = match value {
                MolangValue::Object(mut object) => {
                    object.remove(*property).unwrap_or(MolangValue::Null)
                }
                _ => return MolangValue::Null,
            };
        }
        return value;
    }
    direct
}
pub(crate) fn path_of(expr: MolangNode<'_>) -> Option<crate::ast::Path<'_>> {
    if let MolangKind::Path(path) = expr.kind() {
        Some(path)
    } else {
        None
    }
}

pub fn execute(expression: &crate::MolangDocument, host: &mut impl MolangHost) -> MolangValue {
    try_execute(expression, host).unwrap_or(MolangValue::Number(0.0))
}
pub fn try_execute(
    expression: &crate::MolangDocument,
    host: &mut impl MolangHost,
) -> Result<MolangValue, MolangRuntimeError> {
    if let Some(result) = expression.execution.try_execute(expression, host) {
        result
    } else {
        try_execute_node(expression.root(), host)
    }
}
