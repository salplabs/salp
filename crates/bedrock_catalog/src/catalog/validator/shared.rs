use super::{locate, owned, Base, Environment, Node, NodeId, Reference, Resolved, Schema};
use std::{
    collections::HashMap,
    sync::{Arc, LazyLock, RwLock},
};

static BASES: LazyLock<RwLock<HashMap<Box<str>, &'static Arc<str>>>> =
    LazyLock::new(Default::default);
static NODES: LazyLock<RwLock<HashMap<(NodeId, usize), &'static Node>>> =
    LazyLock::new(Default::default);
static SLOTS: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

/// A slot no other shared reference or check has.
pub(super) fn slot() -> u32 {
    SLOTS.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

/// The process-wide copy of document key `key`.
fn base(key: &str) -> Base {
    if let Some(base) = BASES.read().unwrap().get(key) {
        return base;
    }
    let mut bases = BASES.write().unwrap();
    if let Some(base) = bases.get(key) {
        return base;
    }
    let base: &'static Arc<str> = Box::leak(Box::new(Arc::from(key)));
    bases.insert(key.into(), base);
    base
}

/// The shared node for `schema`, a node of a bundled chunk, read in
/// document `base`. Compiling one is shallow: its subschemas compile when
/// first followed, into shared nodes of their own.
pub(super) fn node(schema: Schema<'static>, base: Base) -> &'static Node {
    let base = self::base(base);
    let key = (schema.id(), Arc::as_ptr(base) as *const u8 as usize);
    if let Some(node) = NODES.read().unwrap().get(&key) {
        return node;
    }
    let mut nodes = NODES.write().unwrap();
    if let Some(node) = nodes.get(&key) {
        return node;
    }
    let node: &'static Node = Box::leak(Box::new(Node::compile_with(schema, base, true)));
    nodes.insert(key, node);
    node
}

/// The target of `reference`, a reference of a shared tree, when it
/// resolves alike in every context: into a bundled document, along a path
/// and to a subtree that projection leaves as authored. `None` leaves the
/// reference to each validator.
pub(super) fn target(
    environment: Environment<'_>,
    reference: &Reference,
) -> Option<Option<&'static Resolved>> {
    static TARGETS: LazyLock<RwLock<HashMap<(NodeId, usize), &'static Resolved>>> =
        LazyLock::new(Default::default);
    let schemas = environment.schemas?;
    if !schemas.overrides.is_empty() {
        return None;
    }
    let Some((key, pointer)) = locate(reference.base, reference.reference) else {
        return Some(None);
    };
    let document = match schemas.bundle.form(&key, true) {
        None => return Some(None),
        Some(Err(_)) => return None,
        Some(Ok(document)) => document,
    };
    // The bundle keeps its chunks for the process.
    let root = owned(&**document.chunk()).node(document.word());
    let Some(target) = root.static_pointer(&pointer)? else {
        return Some(None);
    };
    let target = target.canonical();
    let base = self::base(&key);
    let entry = (target.id(), Arc::as_ptr(base) as *const u8 as usize);
    if let Some(resolved) = TARGETS.read().unwrap().get(&entry) {
        return Some(Some(resolved));
    }
    let mut targets = TARGETS.write().unwrap();
    if let Some(resolved) = targets.get(&entry) {
        return Some(Some(resolved));
    }
    let resolved: &'static Resolved = Box::leak(Box::new(Resolved {
        node: Node::compile(target, base),
        target: None,
    }));
    targets.insert(entry, resolved);
    Some(Some(resolved))
}
