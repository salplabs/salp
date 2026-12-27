//! Compile-time lowering for Molang's function and class conveniences.
//!
//! You can construct the same class in a variable repeatedly, including in
//! branches and loops. For another class, use a second variable, such as
//! `v.dog` alongside `v.cat`.

use std::collections::{BTreeMap, BTreeSet};
use thiserror::Error;

use crate::ast::{Kind, ListRange, TextId};
use crate::{minifier::lower_postfix, MolangDocument, NodeId, Path, Span};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CustomDiagnosticKind {
    MalformedDeclaration,
    UnsupportedConstruction,
    ConflictingClass,
    TemporaryConflict,
    UndefinedMethod,
    Arity,
    RecursiveExpansion,
    InvalidThis,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CustomDiagnostic {
    pub kind: CustomDiagnosticKind,
    pub message: String,
    pub span: Span,
}

#[derive(Debug, Clone)]
pub struct CustomLowering {
    pub expression: MolangDocument,
    pub diagnostics: Vec<CustomDiagnostic>,
}

#[derive(Debug, Error, Clone, PartialEq, Eq)]
#[error("custom Molang syntax could not be lowered")]
pub struct CustomSyntaxError {
    pub diagnostics: Vec<CustomDiagnostic>,
}

#[derive(Debug, Error)]
pub enum CustomParseError {
    #[error(transparent)]
    Parse(#[from] crate::MolangError),
    #[error(transparent)]
    Lower(#[from] CustomSyntaxError),
}

/// Calls and constructions nested inside each other.
const MAX_EXPANSION_DEPTH: u32 = 32;
/// Calls and constructions replaced in one document. Declarations that use each
/// other twice double their size at every level.
const MAX_EXPANSIONS: usize = 16_384;
/// Nodes that arguments may add to one document. A body that uses its parameter
/// twice doubles its argument, which may be another such call.
const MAX_ARGUMENT_NODES: usize = 1 << 20;

/// Its one parameter is a string, its body a block.
#[derive(Clone, Copy)]
struct Function {
    name: TextId,
    parameter: TextId,
    body: NodeId,
}
struct Class {
    name: TextId,
    parameter: TextId,
    body: NodeId,
    /// Statements that are no methods.
    constructor: ListRange,
    methods: Vec<Function>,
}
/// Declarations sorted by name.
trait Named {
    fn name(&self) -> TextId;
}
impl Named for Function {
    fn name(&self) -> TextId {
        self.name
    }
}
impl Named for Class {
    fn name(&self) -> TextId {
        self.name
    }
}
fn find<'a, T: Named>(ast: &MolangDocument, declared: &'a [T], name: &str) -> Option<&'a T> {
    let at = declared.binary_search_by(|item| ast.text_value(item.name()).cmp(name));
    at.ok().map(|at| &declared[at])
}
/// A later declaration replaces an earlier one with its name.
fn declare<T: Named>(ast: &MolangDocument, declared: &mut Vec<T>, item: T) {
    let name = ast.text_value(item.name());
    match declared.binary_search_by(|other| ast.text_value(other.name()).cmp(name)) {
        Ok(at) => declared[at] = item,
        Err(at) => declared.insert(at, item),
    }
}

// A redirect changes the entity. A macro expansion introduces private
// temporaries. Neither a branch nor a loop creates a variable scope.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Storage {
    Entity(usize),
    Temp(Option<usize>),
}

#[derive(Clone, Copy)]
struct Receiver {
    storage: Storage,
    name: TextId,
}

impl Receiver {
    fn prefix(self) -> &'static str {
        match self.storage {
            Storage::Entity(_) => "v",
            Storage::Temp(_) => "t",
        }
    }
}

struct Binding {
    class: TextId,
    first: NodeId,
}

/// What names mean inside an expansion. Each adds one parameter to those of
/// the scope it is used in.
#[derive(Clone, Copy)]
struct Scope {
    parent: Option<usize>,
    frame: usize,
    /// The body of the function, method or class being expanded.
    body: NodeId,
    parameter: TextId,
    /// What `arg.<parameter>` stands for; a constructor may lack it.
    /// Names belong to the caller, but entity variables belong to the
    /// entity at the point where the argument is substituted.
    argument: Option<NodeId>,
    lowered: Option<(usize, Argument)>,
    /// The caller's variable that `this` stands for.
    this: Option<Receiver>,
    depth: u32,
}
/// An argument and the number of nodes in its tree.
#[derive(Clone, Copy)]
struct Argument {
    id: NodeId,
    size: usize,
}
enum Task {
    Visit(NodeId, Option<usize>),
    Grouped(NodeId, Option<usize>),
    Entity(usize),
    /// The result is the lowered argument of this scope.
    Argument(usize),
    Substitute(usize),
    Build(NodeId, usize),
    Block(Span, usize),
}

// Expansion order can change when a forward call acquires a method body.
// Identify a scope by its lexical caller, its entity and its source node.
#[derive(Default)]
struct ClassScopes {
    frames: BTreeMap<(Option<usize>, usize, NodeId), usize>,
    forward: BTreeMap<(Storage, String), Binding>,
}

struct Lowering {
    ast: MolangDocument,
    functions: Vec<Function>,
    classes: Vec<Class>,
    instances: BTreeMap<(Storage, String), Binding>,
    bindings: ClassScopes,
    discover: bool,
    unresolved: bool,
    entity: usize,
    reserved_temps: Option<BTreeSet<String>>,
    diagnostics: Vec<CustomDiagnostic>,
    scopes: Vec<Scope>,
    tasks: Vec<Task>,
    results: Vec<NodeId>,
    /// What is left of `MAX_ARGUMENT_NODES`.
    argument_nodes: usize,
    /// Whether an argument that did not fit was reported.
    arguments_exceeded: bool,
}

/// Lower conveniences with explicit frames and one output arena.
/// Generated temporaries use names in `temp` that the script does not use.
/// Hosts must reserve this namespace for scratch values during execution.
pub fn lower_custom_syntax(expression: &MolangDocument) -> CustomLowering {
    // A macro argument or a body's last statement can be used or discarded
    // depending on the call site. Decide which postfix values to save afterwards.
    let mut lowered = if uses_custom_syntax(expression) {
        let mut pass = expand_declarations(expression.clone(), ClassScopes::default(), true);
        // A loop may run a constructor before an earlier call on its next
        // iteration. Expanding that call can in turn reveal another constructor.
        // Stop discovery once there are no new bindings, then resolve external
        // calls as usual. Apply the same depth limit as for nested expansions.
        for _ in 0..MAX_EXPANSION_DEPTH {
            if !pass.unresolved {
                break;
            }
            let mut bindings = pass.bindings;
            let changed = pass.instances.len() > bindings.forward.len();
            bindings.forward = pass.instances;
            pass = expand_declarations(expression.clone(), bindings, changed);
        }
        if pass.unresolved {
            pass.report(
                expression.root,
                CustomDiagnosticKind::RecursiveExpansion,
                "class bindings exceed the custom syntax expansion depth",
            );
        }
        CustomLowering {
            expression: pass.ast,
            diagnostics: pass.diagnostics,
        }
    } else {
        CustomLowering {
            expression: expression.clone(),
            diagnostics: Vec::new(),
        }
    };
    if !lowered
        .expression
        .records()
        .iter()
        .any(|node| matches!(node.kind, Kind::Postfix { .. }))
    {
        return lowered;
    }
    match lower_postfix(&lowered.expression) {
        Ok(ast) => lowered.expression = ast,
        Err(span) => {
            // A walker can import nodes whose spans belong to a different source.
            let span = if expression.source().get(span.clone()).is_some() {
                span
            } else {
                0..0
            };
            let line = expression.source()[..span.start]
                .bytes()
                .filter(|b| *b == b'\n')
                .count()
                + 1;
            lowered.diagnostics.push(CustomDiagnostic {
                kind: CustomDiagnosticKind::TemporaryConflict,
                message: format!("Line {line}: postfix needs a free temporary name. Store the array or value in a variable instead of the whole temp namespace."),
                span,
            });
        }
    }
    lowered
}

fn expand_declarations(mut ast: MolangDocument, bindings: ClassScopes, discover: bool) -> Lowering {
    // The parser unwraps a single top-level statement. Put a lone
    // declaration through the same declaration and removal pass as a list.
    if declaration(&ast, ast.root, "function").is_some()
        || declaration(&ast, ast.root, "class").is_some()
    {
        let span = ast.nodes[ast.root].span.range();
        let list = ast.list(&[ast.root]);
        ast.root = ast.push(Kind::Block(list), span);
    }
    let mut lowering = Lowering {
        reserved_temps: None,
        functions: Vec::new(),
        classes: Vec::new(),
        instances: BTreeMap::new(),
        discover,
        bindings,
        unresolved: false,
        entity: 0,
        diagnostics: Vec::new(),
        scopes: Vec::new(),
        tasks: vec![Task::Visit(ast.root, None)],
        results: Vec::new(),
        argument_nodes: MAX_ARGUMENT_NODES,
        arguments_exceeded: false,
        ast,
    };
    lowering.declare();
    lowering.run();
    lowering
}

/// Without a declaration, a call of one or `this` there is nothing to lower.
fn uses_custom_syntax(ast: &MolangDocument) -> bool {
    ast.records().iter().any(|node| {
        matches!(node.kind, Kind::Path(path) if matches!(
            ast.path_view(path).first(),
            Some("function" | "class" | "f" | "this")
        ))
    })
}

impl Lowering {
    /// Read the declarations at the top level and in blocks directly inside it.
    fn declare(&mut self) {
        let mut stack = Vec::new();
        if let Kind::Block(_) = self.ast.nodes[self.ast.root].kind {
            stack.extend(self.ast.children(self.ast.root).rev());
        }
        while let Some(id) = stack.pop() {
            if let Some(args) = declaration(&self.ast, id, "function") {
                match parse_function(&self.ast, args) {
                    Ok(function) => declare(&self.ast, &mut self.functions, function),
                    Err(message) => self.malformed(id, message),
                }
            } else if let Some(args) = declaration(&self.ast, id, "class") {
                self.declare_class(id, args);
            } else if let Kind::Block(_) = self.ast.nodes[id].kind {
                stack.extend(self.ast.children(id).rev());
            }
        }
    }

    fn declare_class(&mut self, id: NodeId, args: ListRange) {
        if args.len != 3 {
            return self.malformed(
                id,
                "class declaration expects name, constructor argument, and body",
            );
        }
        let [name, parameter, body] = [0, 1, 2].map(|at| self.ast.edges[args.start as usize + at]);
        let kind = |id: NodeId| self.ast.nodes[id].kind;
        let (Kind::String(name), Kind::String(parameter), Kind::Block(_)) =
            (kind(name), kind(parameter), kind(body))
        else {
            return self.malformed(
                id,
                "class declaration arguments must be strings and a block",
            );
        };
        let mut methods = Vec::new();
        let mut constructor = Vec::new();
        for statement in self.ast.children(body).collect::<Vec<_>>() {
            match declaration(&self.ast, statement, "function") {
                Some(args) => match parse_function(&self.ast, args) {
                    Ok(method) => declare(&self.ast, &mut methods, method),
                    Err(message) => self.malformed(statement, message),
                },
                None => constructor.push(statement),
            }
        }
        let class = Class {
            name,
            parameter,
            body,
            constructor: self.ast.list(&constructor),
            methods,
        };
        declare(&self.ast, &mut self.classes, class);
    }

    fn malformed(&mut self, id: NodeId, message: &str) {
        self.report(id, CustomDiagnosticKind::MalformedDeclaration, message);
    }
    fn report(&mut self, id: NodeId, kind: CustomDiagnosticKind, message: impl Into<String>) {
        self.diagnostics.push(CustomDiagnostic {
            kind,
            message: message.into(),
            span: self.ast.nodes[id].span.range(),
        });
    }
    /// Report a problem and put nothing in place of `id`.
    fn reject(&mut self, id: NodeId, kind: CustomDiagnosticKind, message: impl Into<String>) {
        self.report(id, kind, message);
        let void = self.ast.push(Kind::Void, self.ast.nodes[id].span.range());
        self.results.push(void);
    }

    fn run(&mut self) {
        while let Some(task) = self.tasks.pop() {
            match task {
                Task::Visit(id, scope) => self.visit(id, scope, false),
                Task::Grouped(id, scope) => self.visit(id, scope, true),
                Task::Entity(entity) => self.entity = entity,
                Task::Argument(scope) => {
                    let id = self.results.pop().unwrap();
                    let size = self.tree_size(id);
                    let argument = self.spend(id, size);
                    self.scopes[scope].lowered = Some((self.entity, argument));
                }
                Task::Substitute(scope) => {
                    let (_, argument) = self.scopes[scope].lowered.unwrap();
                    let id = self.spend(argument.id, argument.size).id;
                    self.results.push(id);
                }
                Task::Build(id, start) => {
                    let id = self.ast.rebuilt(id, &self.results[start..]);
                    self.results.truncate(start);
                    self.results.push(id);
                }
                Task::Block(span, start) => {
                    let list = self.ast.list(&self.results[start..]);
                    self.results.truncate(start);
                    self.results.push(self.ast.push(Kind::Block(list), span));
                }
            }
        }
        self.ast.root = self.results.pop().unwrap();
    }

    fn visit(&mut self, id: NodeId, scope: Option<usize>, grouped: bool) {
        let kind = self.ast.nodes[id].kind;
        match kind {
            // Groups are opaque to macro expansion, but a receiver's fields
            // must use the same namespace on both sides of parentheses.
            Kind::Group(_) if self.classes.is_empty() => return self.results.push(id),
            Kind::Path(path) if grouped => {
                if path.len > 1 {
                    if let Some(receiver) = self.receiver(path, scope) {
                        if self.bound_class(receiver).is_some() {
                            return self.visit_path(id, path, scope);
                        }
                        self.unresolved |= self.discover;
                    }
                }
                return self.results.push(id);
            }
            _ if grouped => {}
            Kind::Path(path) => return self.visit_path(id, path, scope),
            Kind::Assign { target, value } if self.construct(id, target, value, scope) => return,
            Kind::Call { callee, args } if self.expand(id, callee, args, scope) => return,
            _ => {}
        }
        let ast = &self.ast;
        let start = self.tasks.len();
        self.tasks.push(Task::Build(id, self.results.len()));
        let visit = |id| {
            if grouped || matches!(kind, Kind::Group(_)) {
                Task::Grouped(id, scope)
            } else {
                Task::Visit(id, scope)
            }
        };
        if let Kind::Redirect {
            subject,
            expression,
        } = kind
        {
            // The subject expression does not prove which entity a later
            // redirect will reach. Bind only within this redirect.
            let redirected = self.frame(id, scope);
            self.tasks.extend([
                Task::Entity(self.entity),
                visit(expression),
                Task::Entity(redirected),
                visit(subject),
            ]);
        } else if !grouped && matches!(kind, Kind::Block(_)) {
            self.tasks.extend(
                ast.children(id)
                    .rev()
                    .filter(|&statement| {
                        declaration(ast, statement, "function").is_none()
                            && declaration(ast, statement, "class").is_none()
                    })
                    .map(visit),
            );
        } else {
            self.tasks.extend(ast.children(id).rev().map(visit));
            if self.tasks.len() == start + 1 {
                self.tasks.pop();
                self.results.push(id);
            }
        }
    }

    fn visit_path(&mut self, id: NodeId, range: ListRange, scope: Option<usize>) {
        let path = self.ast.path_view(range);
        let inner = scope.map(|scope| (scope, self.scopes[scope]));
        let (mut mapped, local) = match (path.first(), inner) {
            (Some("arg"), Some((call, _))) => {
                let Some(owner) = self.argument(path, call) else {
                    return self.results.push(id);
                };
                let source = self.scopes[owner];
                self.tasks.push(Task::Substitute(owner));
                if !source
                    .lowered
                    .is_some_and(|(entity, _)| entity == self.entity || self.classes.is_empty())
                {
                    self.tasks.push(Task::Argument(owner));
                    self.tasks
                        .push(Task::Visit(source.argument.unwrap(), source.parent));
                }
                return;
            }
            (
                Some("this"),
                Some((
                    _,
                    Scope {
                        this: Some(this), ..
                    },
                )),
            ) => {
                let local = match this.storage {
                    Storage::Temp(call) => call,
                    Storage::Entity(_) => None,
                };
                let parts = [this.prefix(), self.ast.text_value(this.name)]
                    .into_iter()
                    .chain(path.iter().skip(1))
                    .map(str::to_owned)
                    .collect::<Vec<_>>();
                (parts, local)
            }
            (Some("this"), _) => {
                return self.reject(
                    id,
                    CustomDiagnosticKind::InvalidThis,
                    "`this` is only valid inside a class constructor or method",
                );
            }
            (Some("variable" | "temp"), _) if path.len() > 1 && !self.classes.is_empty() => {
                let receiver = self.receiver(range, scope).unwrap();
                let mut parts = path.to_vec();
                if self.bound_class(receiver).is_some() {
                    parts[0] = receiver.prefix().to_owned();
                } else if self.discover {
                    self.unresolved = true;
                }
                (
                    parts,
                    if path.first() == Some("temp") {
                        scope
                    } else {
                        None
                    },
                )
            }
            (Some("t" | "temp"), Some((call, _))) if path.len() > 1 => (path.to_vec(), Some(call)),
            _ => return self.results.push(id),
        };
        // `this` on a temporary belongs to the caller, even inside a method.
        if let Some(call) = local {
            let mut name = format!("{}__m{call}", mapped[1]);
            let reserved = self.reserved_temps.get_or_insert_with(|| {
                self.ast
                    .records()
                    .iter()
                    .filter_map(|node| {
                        let Kind::Path(range) = node.kind else {
                            return None;
                        };
                        let path = self.ast.path_view(range);
                        if !matches!(path.first(), Some("t" | "temp")) {
                            return None;
                        }
                        let name = path.get(1)?;
                        name.contains("__m").then(|| name.to_owned())
                    })
                    .collect()
            });
            while reserved.contains(&name) {
                name.push('_');
            }
            mapped[1] = name;
        }
        let texts: Vec<_> = mapped
            .iter()
            .map(|part| self.ast.owned_text(part))
            .collect();
        let path = self.ast.path(&texts);
        let span = self.ast.nodes[id].span.range();
        self.results.push(self.ast.push(Kind::Path(path), span));
    }

    /// The expression that `arg.<parameter>` stands for; the innermost
    /// declaration of the parameter wins.
    fn argument(&self, path: Path<'_>, call: usize) -> Option<usize> {
        let joined = path.dotted();
        let name = joined.as_str().strip_prefix("arg.")?;
        std::iter::successors(Some(call), |&call| self.scopes[call].parent).find(|&call| {
            let scope = self.scopes[call];
            scope.argument.is_some() && self.ast.text_value(scope.parameter) == name
        })
    }
    /// The nodes below `id`, itself included, counted up to one more than may
    /// still be added.
    fn tree_size(&self, id: NodeId) -> usize {
        let mut stack = vec![id];
        let mut size = 0;
        while let Some(id) = stack.pop() {
            size += 1;
            if size > self.argument_nodes {
                break;
            }
            stack.extend(self.ast.children(id));
        }
        size
    }
    /// Use `size` nodes for the argument `id`, or nothing in its place when
    /// they are too many. Only the first such argument is reported.
    fn spend(&mut self, id: NodeId, size: usize) -> Argument {
        if let Some(left) = self.argument_nodes.checked_sub(size) {
            self.argument_nodes = left;
            return Argument { id, size };
        }
        self.argument_nodes = 0;
        if !std::mem::replace(&mut self.arguments_exceeded, true) {
            self.report(
                id,
                CustomDiagnosticKind::RecursiveExpansion,
                format!("custom syntax arguments expand to more than {MAX_ARGUMENT_NODES} nodes"),
            );
        }
        let id = self.ast.push(Kind::Void, self.ast.nodes[id].span.range());
        Argument { id, size: 0 }
    }
    fn visit_argument(&mut self, id: NodeId, inner: usize, outer: Option<usize>) {
        self.scopes[inner].argument = Some(id);
        // A class construction in an unused argument binds nothing. Wait
        // for its first use, which may be inside an entity redirect.
        if self.classes.is_empty() {
            self.tasks.push(Task::Argument(inner));
            self.tasks.push(Task::Visit(id, outer));
        }
    }
    /// `scope` and the ones it is used in.
    fn enclosing(&self, scope: Scope) -> impl Iterator<Item = Scope> + '_ {
        std::iter::successors(Some(scope), |scope| {
            scope.parent.map(|parent| self.scopes[parent])
        })
    }

    /// Enter the declaration with `body`, unless that would never end.
    fn enter(&mut self, id: NodeId, mut inner: Scope, what: &str) -> Option<usize> {
        // Both branches of a condition are expanded, so a declaration that
        // uses itself has no end.
        let recursive = inner.depth > MAX_EXPANSION_DEPTH
            || self
                .enclosing(inner)
                .skip(1)
                .any(|scope| scope.body == inner.body);
        let message = if recursive {
            format!("recursive {what}")
        } else if self.scopes.len() >= MAX_EXPANSIONS {
            format!("custom syntax expands more than {MAX_EXPANSIONS} times")
        } else {
            if !self.classes.is_empty() {
                inner.frame = self.frame(id, inner.parent);
            }
            self.scopes.push(inner);
            return Some(self.scopes.len() - 1);
        };
        self.reject(id, CustomDiagnosticKind::RecursiveExpansion, message);
        None
    }

    fn receiver(&self, range: ListRange, scope: Option<usize>) -> Option<Receiver> {
        let storage = match self.ast.path_view(range).first()? {
            "v" | "variable" => Storage::Entity(self.entity),
            "t" | "temp" => Storage::Temp(scope),
            _ => return None,
        };
        Some(Receiver {
            storage,
            name: TextId(range.start + 1),
        })
    }

    fn frame(&mut self, id: NodeId, scope: Option<usize>) -> usize {
        let caller = scope.map(|i| self.scopes[i].frame);
        let next = self.bindings.frames.len() + 1;
        *self
            .bindings
            .frames
            .entry((caller, self.entity, id))
            .or_insert(next)
    }

    fn key(&self, receiver: Receiver) -> (Storage, String) {
        let storage = match receiver.storage {
            Storage::Temp(Some(call)) => Storage::Temp(Some(self.scopes[call].frame)),
            storage => storage,
        };
        (storage, self.ast.text_value(receiver.name).to_owned())
    }

    fn bound_class(&self, receiver: Receiver) -> Option<TextId> {
        let key = self.key(receiver);
        self.instances
            .get(&key)
            .or_else(|| self.bindings.forward.get(&key))
            .map(|binding| binding.class)
    }

    /// `v.name = c.Class(argument)` becomes the constructor's statements.
    fn construct(
        &mut self,
        id: NodeId,
        target: NodeId,
        value: NodeId,
        scope: Option<usize>,
    ) -> bool {
        let ast = &self.ast;
        let Kind::Path(instance) = ast.nodes[target].kind else {
            return false;
        };
        let Kind::Call { callee, args } = ast.nodes[value].kind else {
            return false;
        };
        let Kind::Path(callee) = ast.nodes[callee].kind else {
            return false;
        };
        let callee = ast.path_view(callee);
        if instance.len != 2 || callee.len() != 2 || callee.first() != Some("c") {
            return false;
        }
        let name = &callee[1];
        let Some(class) = find(ast, &self.classes, name) else {
            return false;
        };
        let Some(receiver) = self.receiver(instance, scope) else {
            return false;
        };
        let variable = ast.text_value(receiver.name);
        let key = self.key(receiver);
        let binding = self.instances.entry(key).or_insert(Binding {
            class: class.name,
            first: id,
        });
        if binding.class != class.name {
            let first = ast.text_value(binding.class);
            let start = ast.nodes[binding.first].span.range().start;
            let (line, column) = crate::line_column(ast.source(), start);
            let message = format!(
                "`{}.{variable}` was first constructed as `{first}` at line {line}, column {column}. Use a second variable for class `{name}`.",
                receiver.prefix()
            );
            self.reject(id, CustomDiagnosticKind::ConflictingClass, message);
            return true;
        }
        let constructor = class.constructor;
        let outer = scope.map(|scope| self.scopes[scope]);
        let inner = Scope {
            parent: scope,
            frame: 0,
            body: class.body,
            parameter: class.parameter,
            argument: None,
            lowered: None,
            this: Some(receiver),
            depth: outer.map_or(0, |outer| outer.depth) + 1,
        };
        let argument = ast.edges[args.range()].first().copied();
        let what = format!("constructor expansion `{name}`");
        let arity = format!("constructor `{name}` expects one argument");
        let Some(inner) = self.enter(id, inner, &what) else {
            return true;
        };
        if args.len != 1 {
            self.report(value, CustomDiagnosticKind::Arity, arity);
        }
        let span = self.ast.nodes[id].span.range();
        self.tasks.push(Task::Block(span, self.results.len()));
        self.tasks.extend(
            self.ast.edges[constructor.range()]
                .iter()
                .rev()
                .map(|&id| Task::Visit(id, Some(inner))),
        );
        if let Some(argument) = argument {
            self.visit_argument(argument, inner, scope);
        }
        true
    }

    /// Replace a call of a function or method with its body; false when the
    /// callee is neither.
    fn expand(
        &mut self,
        id: NodeId,
        callee: NodeId,
        args: ListRange,
        scope: Option<usize>,
    ) -> bool {
        let Kind::Path(range) = self.ast.nodes[callee].kind else {
            return false;
        };
        let path = self.ast.path_view(range);
        let (called, name, what) = match (path.first(), path.len()) {
            (Some("f"), 2) => (
                find(&self.ast, &self.functions, &path[1]),
                &path[1],
                "function",
            ),
            (Some("c"), 2) if find(&self.ast, &self.classes, &path[1]).is_some() => {
                self.report(
                    id,
                    CustomDiagnosticKind::UnsupportedConstruction,
                    "class construction is only valid as a direct assignment",
                );
                return false;
            }
            (Some("v" | "variable" | "t" | "temp"), 3..) => {
                let Some(receiver) = self.receiver(range, scope) else {
                    return false;
                };
                let class = match self.bound_class(receiver) {
                    Some(class) => find(&self.ast, &self.classes, self.ast.text_value(class)),
                    // Don't let an alphabetical guess manufacture bindings
                    // while we are still discovering actual constructors.
                    None if self.discover && !self.classes.is_empty() => {
                        self.unresolved = true;
                        self.results.push(id);
                        return true;
                    }
                    // Preserve existing calls on externally supplied v.* instances.
                    None if path.first() == Some("v") => find(&self.ast, &self.classes, &path[1])
                        .or_else(|| {
                            self.classes
                                .iter()
                                .find(|class| find(&self.ast, &class.methods, &path[2]).is_some())
                        }),
                    None => None,
                };
                let Some(class) = class else {
                    return false;
                };
                (
                    find(&self.ast, &class.methods, &path[2]),
                    &path[2],
                    "method",
                )
            }
            _ => return false,
        };
        let Some(&function) = called else {
            let message = format!("undefined {what} `{name}`");
            self.reject(id, CustomDiagnosticKind::UndefinedMethod, message);
            return true;
        };
        if args.len != 1 {
            let message = format!("{what} `{name}` expects one argument");
            self.reject(id, CustomDiagnosticKind::Arity, message);
            return true;
        }
        let is_function = path.first() == Some("f");
        let what = if is_function {
            format!("function expansion `{name}`")
        } else {
            "method expansion".into()
        };
        let outer = scope.map(|scope| self.scopes[scope]);
        let inner = Scope {
            parent: scope,
            frame: 0,
            body: function.body,
            parameter: function.parameter,
            argument: None,
            lowered: None,
            this: if is_function {
                outer.and_then(|outer| outer.this)
            } else {
                self.receiver(range, scope)
            },
            depth: outer.map_or(0, |outer| outer.depth) + 1,
        };
        if let Some(inner) = self.enter(id, inner, &what) {
            self.tasks.push(Task::Visit(function.body, Some(inner)));
            self.visit_argument(self.ast.edges[args.start as usize], inner, scope);
        }
        true
    }
}
pub fn try_lower_custom_syntax(
    expression: &MolangDocument,
) -> Result<MolangDocument, CustomSyntaxError> {
    let lowered = lower_custom_syntax(expression);
    if lowered.diagnostics.is_empty() {
        Ok(lowered.expression)
    } else {
        Err(CustomSyntaxError {
            diagnostics: lowered.diagnostics,
        })
    }
}
pub fn lower_custom_syntax_strict(
    source: &str,
    name: impl Into<String>,
) -> Result<MolangDocument, CustomParseError> {
    Ok(try_lower_custom_syntax(&crate::parse_strict(
        source, name,
    )?)?)
}
/// The arguments when `id` is the call `name(...)`.
fn declaration(ast: &MolangDocument, id: NodeId, name: &str) -> Option<ListRange> {
    let Kind::Call { callee, args } = ast.nodes[id].kind else {
        return None;
    };
    let Kind::Path(path) = ast.nodes[callee].kind else {
        return None;
    };
    (path.len == 1 && ast.path_view(path).first() == Some(name)).then_some(args)
}
fn parse_function(ast: &MolangDocument, args: ListRange) -> Result<Function, &'static str> {
    let &[name, parameter, body] = &ast.edges[args.range()] else {
        return Err("function declaration expects name, argument, and body");
    };
    match (
        ast.nodes[name].kind,
        ast.nodes[parameter].kind,
        ast.nodes[body].kind,
    ) {
        (Kind::String(name), Kind::String(parameter), Kind::Block(_)) => Ok(Function {
            name,
            parameter,
            body,
        }),
        _ => Err("function declaration arguments must be strings and a block"),
    }
}
