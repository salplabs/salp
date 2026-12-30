//! Draft-07 validation of parsed [`JsonNode`] documents.
//!
//! Each schema object compiles into a [`Node`] the first time a document
//! reaches it, so a document costs only the schemas it reaches and nothing
//! compiles ahead of it. A node keeps just the checks that can fail:
//! annotations are dropped and trivial subschemas fold away (`not: {}`, an
//! `if` that always or never holds). Children are [`Link`]s, cells that point
//! at their compiled node once followed, so walking a schema is a chain of
//! loads rather than lookups. `$ref` targets resolve once per validator,
//! together with the context answers their projection read, which lets one
//! validator serve every context that gives the same answers.
//!
//! Failures keep the instance nodes they concern, so diagnostics carry exact
//! spans, unions report the branch that came closest to matching, and unknown
//! names and values come with the closest allowed spelling.

use std::fmt::Write as _;
use std::sync::atomic::{AtomicBool, Ordering::Relaxed};
use std::sync::{Arc, Mutex, OnceLock};

use crate::pattern::Pattern;
use salp_json::{
    fuzzy_completion_score, JsonArray, JsonDocument, JsonKind, JsonMember, JsonNode, JsonObject,
};
use salp_syntax::{Idx, Severity, Span};
use serde::Deserialize;
use serde_json::Value;

use super::{
    BedrockSchemaDiagnostic, BedrockSchemaFix, BedrockSchemaFixTarget, EmbeddedSchemas,
    UndeclaredName, MAX_SCHEMA_FIXES,
};
use crate::schema_ir::{Array, Kind as Shape, NodeId, Object, Schema, SchemaArc};
use crate::schema_keywords::{
    compare_versions, format_requirement, record_reads, recording_reads, ContextRead,
    DocumentVersion, FormatRequirement, IndexQuery, QueryScope, ReferenceCheck, ReferencePath,
    REFERENCE_SET_KEYWORD, REMOVED_KEYWORD,
};
use crate::BedrockSchemaContext;

/// Nested schema applications a pass follows. Each level is a stack frame;
/// documents nest at most `salp_json::MAX_NESTING` containers, which real
/// schemas check in far fewer levels, so reaching it means a reference cycle
/// that consumes no instance. The pass then reports where it stopped instead
/// of passing what it did not check.
const MAX_DEPTH: u32 = 384;

/// `properties` maps up to this size are scanned; larger ones are indexed.
const SCANNED_PROPERTIES: usize = 8;

#[derive(Debug)]
pub(super) enum ValidationError {
    /// A memoized reference gave different answers in this context.
    Stale,
    /// The schema data could not be loaded. Retrying a stale validator
    /// cannot recover a failed read.
    Schema(Box<super::BedrockSchemaError>),
}

/// A `$ref` target and the document its own references resolve against.
struct Target {
    schema: SchemaArc,
    base: Arc<str>,
    reads: Arc<[ContextRead]>,
}

/// The document a schema's references resolve against: the validator's or a
/// target's own base, borrowed thin.
type Base = &'static Arc<str>;

/// Validation of one schema root.
///
/// Compiled nodes borrow schema values owned by `root` and by the targets
/// their references resolved. Nodes and targets sit in `OnceLock`s inside
/// the tree that owns them and are never replaced, so everything a node
/// points at lives exactly as long as the validator; nodes are only ever lent
/// out for a borrow of it.
pub(super) struct SchemaValidator {
    root: SchemaArc,
    /// Boxed so compiled nodes can borrow it thinly while the validator moves.
    base: Box<Arc<str>>,
    /// Context answers the root projection read.
    pub(super) reads: Arc<[ContextRead]>,
    /// The projection base of the context the root was projected in.
    pub(super) projection_base: crate::schema_keywords::ProjectionBase,
    /// The `format_version` of the documents this validator checks, which
    /// `x-salp-requires` `formatVersion` bounds compare; `None` leaves them
    /// open.
    format_version: Option<Box<str>>,
    /// `format_version`, parsed once for every bound the validator meets.
    document_version: DocumentVersion,
    /// The schema is a file type's that has no `format_version`, so a missing
    /// one leaves nothing undecided.
    pub(super) unversioned: bool,
    root_node: OnceLock<Node>,
    /// Every target resolved so far, by document key and pointer, so all
    /// references to one target share its compiled tree. Boxed so entries
    /// stay put as the table grows; never removed before the validator.
    targets: Mutex<Vec<TargetEntry>>,
    /// The document validated last with retention, for the next to reuse.
    previous: Mutex<Option<Previous>>,
    /// Targets of shared references this validator resolved itself.
    shared_targets: Slots<Option<&'static Resolved>>,
    /// Flattenings of shared checks that inlined such targets.
    flats: Slots<Box<Flat>>,
}

/// A per-validator value for each slot of the shared trees, read without
/// locking: slots index pages allocated on first use. Slots past the pages,
/// which the bundle never needs, fall back to a locked map.
struct Slots<T> {
    /// Allocated on first use: most validators never reach a shared tree
    /// whose targets differ by context.
    pages: OnceLock<Box<[OnceLock<SlotPage<T>>]>>,
    overflow: Mutex<std::collections::HashMap<u32, Box<OnceLock<T>>>>,
}

/// One page of [`Slots`], allocated on first use.
type SlotPage<T> = Box<[OnceLock<T>]>;

const SLOT_PAGE: usize = 1024;
const SLOT_PAGES: usize = 512;

impl<T> Default for Slots<T> {
    fn default() -> Self {
        Self {
            pages: OnceLock::new(),
            overflow: Default::default(),
        }
    }
}

impl<T> Slots<T> {
    /// The cell for `slot`.
    #[inline]
    fn get(&self, slot: u32) -> &OnceLock<T> {
        let (page, at) = (slot as usize / SLOT_PAGE, slot as usize % SLOT_PAGE);
        let pages = self
            .pages
            .get_or_init(|| (0..SLOT_PAGES).map(|_| OnceLock::new()).collect());
        match pages.get(page) {
            Some(page) => {
                &page.get_or_init(|| (0..SLOT_PAGE).map(|_| OnceLock::new()).collect())[at]
            }
            None => {
                let mut overflow = self.overflow.lock().unwrap();
                // Boxed cells stay put, and none is removed before `self`.
                let cell: *const OnceLock<T> = &**overflow.entry(slot).or_default();
                unsafe { &*cell }
            }
        }
    }
}

/// A resolved target by its document key and decoded pointer.
type TargetEntry = (Box<str>, Box<str>, Box<Resolved>);

/// What a pass found valid, kept for the next version of a document.
struct Previous {
    document: Arc<JsonDocument>,
    /// The link that accepted each member or item value, by node index.
    accepted: Box<[usize]>,
    /// What that pass, and the passes whose acceptances it reused, read
    /// from their context, document-scoped reads aside (see `impure`): its
    /// acceptances hold in a context that answers alike.
    reads: Arc<[ContextRead]>,
}

/// Extend a borrow of validator-owned data to the validator's lifetime.
///
/// SAFETY (for every caller): the data is the root or a resolved target,
/// neither of which moves or drops before the validator does, and the result
/// is only reachable through borrows of the validator.
fn owned<T: ?Sized>(value: &T) -> &'static T {
    unsafe { &*(value as *const T) }
}

/// The node `schema` holds, borrowed for the validator's lifetime.
///
/// SAFETY: as [`owned`]: `schema` is the root or a resolved target.
fn node(schema: &SchemaArc) -> Schema<'static> {
    owned(&**schema.chunk()).node(schema.word())
}

impl std::fmt::Debug for SchemaValidator {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SchemaValidator")
            .field("base", &self.base)
            .finish_non_exhaustive()
    }
}

/// Where references resolve and reference sets read their values.
#[derive(Clone, Copy)]
pub(super) struct Environment<'e> {
    /// `None` resolves only references within the root itself.
    pub(super) schemas: Option<&'e EmbeddedSchemas>,
    pub(super) context: Option<&'e BedrockSchemaContext>,
}

impl SchemaValidator {
    pub(super) fn new(
        root: SchemaArc,
        base: &str,
        reads: Arc<[ContextRead]>,
        projection_base: crate::schema_keywords::ProjectionBase,
        format_version: Option<&str>,
    ) -> Self {
        Self {
            root,
            base: Box::new(base.into()),
            reads,
            projection_base,
            format_version: format_version.map(Box::from),
            document_version: DocumentVersion::parse(format_version),
            unversioned: false,
            root_node: OnceLock::new(),
            targets: Mutex::new(Vec::new()),
            previous: Mutex::new(None),
            shared_targets: Default::default(),
            flats: Default::default(),
        }
    }

    /// A validator for a schema whose references all point into itself.
    pub(super) fn standalone(schema: Value) -> Self {
        Self::new(
            SchemaArc::from_value(&schema),
            "",
            Arc::from([]),
            crate::BedrockSchemaContext::default().projection_base(),
            None,
        )
    }

    /// The validator's entry for the target of `reference`, shared by every
    /// reference to it, and whether this call resolved it.
    fn resolved(
        &self,
        environment: Environment<'_>,
        reference: &Reference,
        error: &mut Option<ValidationError>,
    ) -> Option<(&'static Resolved, bool)> {
        // Within a standalone root a reference names its target alone.
        let (key, pointer) = match environment.schemas {
            None => (String::new(), reference.reference.to_owned()),
            Some(_) => locate(reference.base, reference.reference)?,
        };
        let mut targets = self.targets.lock().unwrap();
        let position = targets
            .binary_search_by(|(k, p, _)| (&**k, &**p).cmp(&(key.as_str(), pointer.as_str())));
        let position = match position {
            Ok(found) => return Some((owned(&*targets[found].2), false)),
            Err(position) => position,
        };
        let resolved = match environment.schemas {
            None => Box::new(Resolved {
                node: Node::compile(resolve_local(node(&self.root), &pointer)?, reference.base),
                target: None,
            }),
            Some(schemas) => {
                let (schema, reads) =
                    recording_reads(|| schemas.fragment_arc(&key, &pointer, true));
                let schema = match schema {
                    Ok(schema) => schema?,
                    Err(cause) => {
                        *error = Some(ValidationError::Schema(Box::new(cause)));
                        return None;
                    }
                };
                // Boxed before compiling: the node borrows the target in place.
                let mut resolved = Box::new(Resolved {
                    node: Node::Any,
                    target: Some(Target {
                        schema,
                        base: key.as_str().into(),
                        reads: reads.into(),
                    }),
                });
                let target = owned(resolved.target.as_ref().expect("just set"));
                resolved.node = Node::compile(node(&target.schema), owned(&target.base));
                resolved
            }
        };
        let entry = owned(&*resolved);
        targets.insert(position, (key.into(), pointer.into(), resolved));
        Some((entry, true))
    }

    /// [`Self::resolved`] for a reference of a shared tree, memoized by the
    /// reference here rather than in it.
    fn resolved_shared(
        &self,
        environment: Environment<'_>,
        reference: &'static Reference,
        error: &mut Option<ValidationError>,
    ) -> Option<(&'static Resolved, bool)> {
        let Some(slot) = reference.shared else {
            return self.resolved(environment, reference, error);
        };
        let cell = self.shared_targets.get(slot);
        if let Some(resolved) = cell.get() {
            return resolved.map(|resolved| (owned(resolved), false));
        }
        let resolved = self.resolved(environment, reference, error);
        if error.is_none() {
            let _ = cell.set(resolved.map(|(resolved, _)| resolved));
        }
        resolved
    }

    fn root(&self) -> &Node {
        self.root_node
            .get_or_init(|| Node::compile(node(&self.root), owned(&*self.base)))
    }

    /// Findings for `instance`. With `retain`, the document `instance` is the
    /// root of, values unchanged since the previous retained document skip
    /// the checks they passed there.
    pub(super) fn validate(
        &self,
        environment: Environment<'_>,
        instance: JsonNode<'_>,
        retain: Option<&Arc<JsonDocument>>,
    ) -> Result<Vec<BedrockSchemaDiagnostic>, ValidationError> {
        record_reads(&self.reads);
        let previous = retain.and_then(|_| self.previous.lock().unwrap().take());
        let mut run = Run::new(self, environment);
        if let Some(document) = retain {
            run.accepted = vec![0; instance.document().node_count()];
            let context = environment.context;
            if let Some(previous) = previous.as_ref().filter(|previous| {
                previous.reads.is_empty()
                    || context.is_some_and(|context| context.answers_match(&previous.reads))
            }) {
                run.edit = Edit::between(instance.document(), &previous.document);
                run.reusable = &previous.accepted;
            }
            let ((), mut reads) = recording_reads(|| {
                run.check(self.root(), instance, true);
            });
            // A reused acceptance skipped its checks, and the reads they made:
            // carry them over, for the next pass and for caches outside.
            if run.reused {
                if let Some(previous) = &previous {
                    record_reads(&previous.reads);
                    reads.extend(previous.reads.iter().cloned());
                }
            }
            record_reads(&reads);
            let mut seen = std::collections::HashSet::new();
            reads.retain(|read| {
                !run.document_reads.iter().any(|key| **key == *read.key())
                    && seen.insert(read.key().to_owned())
            });
            if let Some(error) = run.error {
                if let Some(previous) = previous {
                    self.previous.lock().unwrap().get_or_insert(previous);
                }
                return Err(error);
            }
            *self.previous.lock().unwrap() = Some(Previous {
                document: Arc::clone(document),
                accepted: std::mem::take(&mut run.accepted).into(),
                reads: reads.into(),
            });
        } else {
            // Non-retaining validation (such as closed-file batch linting) skips
            // the shared `previous` lock, `Edit::between`, `run.accepted`, and
            // read-deduplication HashSet completely.
            run.check(self.root(), instance, true);
            if let Some(error) = run.error {
                return Err(error);
            }
        }
        let mut failures = flatten(std::mem::take(&mut run.failures), &mut run.unions);
        failures.append(&mut run.warnings);
        let mut diagnostics: Vec<BedrockSchemaDiagnostic> = Vec::with_capacity(failures.len());
        for failure in failures {
            let diagnostic = failure.diagnostic();
            // `allOf` branches and repeated references can find one fault twice.
            if !diagnostics.iter().any(|seen| {
                seen.code == diagnostic.code
                    && seen.instance_path == diagnostic.instance_path
                    && seen.message == diagnostic.message
            }) {
                diagnostics.push(diagnostic);
            }
        }
        diagnostics.extend(run.stopped.take().map(Failure::diagnostic));
        Ok(diagnostics)
    }

    #[cfg(test)]
    pub(super) fn is_valid(
        &self,
        environment: Environment<'_>,
        instance: JsonNode<'_>,
    ) -> Result<bool, ValidationError> {
        record_reads(&self.reads);
        let mut run = Run::new(self, environment);
        let valid = run.check(self.root(), instance, false);
        if let Some(error) = run.error {
            Err(error)
        } else {
            Ok(valid)
        }
    }
}

/// A subschema, compiled when first followed.
struct Link {
    schema: Schema<'static>,
    base: Base,
    node: OnceLock<Node>,
}

impl Link {
    fn new(schema: Schema<'static>, base: Base) -> Self {
        Self {
            schema,
            base,
            node: OnceLock::new(),
        }
    }

    fn rejects_all(&self) -> bool {
        self.schema.as_bool() == Some(false)
    }
}

/// A compiled schema object.
enum Node {
    /// Accepts every value.
    Any,
    /// Accepts nothing.
    Never,
    /// Accepts nothing with the project's target version or experiments: the
    /// `false` schema, which schemas write as a branch of such a condition, or
    /// an unmet `x-salp-requires` with what it would accept otherwise.
    Unavailable(Option<Box<Node>>),
    /// Draft 7 ignores every sibling of `$ref`.
    Reference(Reference),
    Checks(Checks),
    /// A node of a bundled chunk, compiled once per process and shared by
    /// every validator that reaches it.
    Shared(&'static Node),
}

impl Node {
    /// The files this node's own reference lists.
    fn path(&self) -> Option<&ReferencePath> {
        match self {
            Self::Shared(node) => node.path(),
            Self::Checks(checks) => checks.checks.iter().find_map(|check| match check {
                Check::ReferenceSet(set) => set.0.path.as_ref(),
                _ => None,
            }),
            _ => None,
        }
    }
}

struct Checks {
    /// Part of a [`Node::Shared`] tree, so `flat` is shared too, unless it
    /// inlined a target only one validator may use: then that validator
    /// keeps it in this slot of its [`Slots`].
    shared: Option<u32>,
    checks: Box<[Check]>,
    /// The checks with every `allOf` branch inlined, built on first use.
    flat: OnceLock<Flat>,
}

/// A conjunction of checks gathered from a node and, transitively, the
/// schemas it always applies (`allOf` branches, `$ref`s among them, the live
/// branch of a constant `if`). Every `properties` group it reaches is merged
/// into one, so an object's members are read once however many schemas
/// describe them.
struct Flat {
    checks: Box<[FlatCheck]>,
    /// Inlined targets whose projection read the context; each pass must
    /// confirm their answers, as following the reference would.
    reads: Box<[&'static Target]>,
}

enum FlatCheck {
    One(&'static Check),
    /// An inlined [`Node::Never`].
    False,
    /// An inlined [`Node::Unavailable`].
    Unavailable(Option<&'static Node>),
    Members(&'static Members),
    Merged(Box<Merged>),
    Switch(Box<Switch>),
}

/// Conditionals that all test one property against string values (`if
/// {"properties": {"test": {"const": "is_daytime"}}}`, as Bedrock filters
/// and versioned components chain them), dispatched by that property's value
/// instead of evaluating every condition.
struct Switch {
    property: &'static str,
    /// The conditionals in their authored order.
    arms: Box<[&'static Conditional]>,
    /// Each discriminated value once, with its slice range in `case_arms`.
    cases: Box<[(&'static str, u32, u32)]>,
    index: NameIndex,
    /// Flattened arm indices across all cases, ascending within each case.
    case_arms: Box<[u32]>,
    /// Whether any arm has an `else`, which applies when its value differs.
    otherwise: bool,
}

/// Conditionals on one property this many times or more become a [`Switch`].
const MIN_SWITCH_ARMS: usize = 4;

impl Switch {
    /// Replace each run of consecutive conditionals that discriminate on
    /// one property with a switch. Only adjacent arms are grouped, so checks
    /// keep their order and findings their sequence.
    fn group(checks: Vec<FlatCheck>) -> Vec<FlatCheck> {
        let property = |check: &FlatCheck| match check {
            FlatCheck::One(Check::If(conditional)) => {
                discriminator(conditional.condition.schema).map(|(property, _)| property)
            }
            _ => None,
        };
        let mut out = Vec::with_capacity(checks.len());
        let mut checks = checks.into_iter().peekable();
        while let Some(check) = checks.next() {
            let Some(tested) = property(&check) else {
                out.push(check);
                continue;
            };
            let mut run = vec![check];
            while checks
                .peek()
                .is_some_and(|next| property(next) == Some(tested))
            {
                run.push(checks.next().expect("peeked"));
            }
            if run.len() < MIN_SWITCH_ARMS {
                out.extend(run);
                continue;
            }
            let mut arms = Vec::with_capacity(run.len());
            let mut pairs: Vec<(&'static str, u32)> = Vec::with_capacity(run.len());
            for (arm, check) in run.into_iter().enumerate() {
                let FlatCheck::One(Check::If(conditional)) = check else {
                    unreachable!("runs hold conditionals");
                };
                let (_, values) = discriminator(conditional.condition.schema).expect("in a run");
                for value in values {
                    pairs.push((value, arm as u32));
                }
                arms.push(&**conditional);
            }
            pairs.sort_unstable_by(|a, b| {
                a.0.len()
                    .cmp(&b.0.len())
                    .then_with(|| a.0.cmp(b.0))
                    .then_with(|| a.1.cmp(&b.1))
            });
            pairs.dedup();
            let mut cases: Vec<(&'static str, u32, u32)> = Vec::new();
            let mut case_arms: Vec<u32> = Vec::with_capacity(pairs.len());
            for (value, arm) in pairs {
                let pos = case_arms.len() as u32;
                case_arms.push(arm);
                match cases.last_mut() {
                    Some(last) if last.0 == value => last.2 = pos + 1,
                    _ => cases.push((value, pos, pos + 1)),
                }
            }
            let index = NameIndex::from_sorted(&cases, |(value, ..)| value);
            let otherwise = arms.iter().any(|arm| arm.otherwise.is_some());
            out.push(FlatCheck::Switch(Box::new(Switch {
                property: tested,
                arms: arms.into(),
                cases: cases.into(),
                index,
                case_arms: case_arms.into(),
                otherwise,
            })));
        }
        out
    }

    #[inline]
    fn get(&self, value: &str) -> &[u32] {
        match self.index.find(value, |position| self.cases[position].0) {
            Some(position) => {
                let (_, start, end) = self.cases[position];
                &self.case_arms[start as usize..end as usize]
            }
            None => &[],
        }
    }
}

/// The property and string values a condition tests, when it asserts
/// nothing but `{"properties": {P: {"const": v}}}` or `{P: {"enum": [...]}}`.
fn discriminator(condition: Schema<'static>) -> Option<(&'static str, Vec<&'static str>)> {
    let mut tested = None;
    for (keyword, value) in condition.as_object()? {
        match keyword {
            "properties" => {
                let properties = value.as_object()?;
                if properties.len() != 1 {
                    return None;
                }
                tested = properties.member(0);
            }
            keyword if asserts(keyword) => return None,
            _ => {}
        }
    }
    let (property, schema) = tested?;
    let mut values = None;
    for (keyword, value) in schema.as_object()? {
        match keyword {
            "const" | "enum" if values.is_some() => return None,
            "const" => values = Some(vec![value.as_str()?]),
            "enum" => {
                values = Some(
                    value
                        .as_array()?
                        .iter()
                        .map(Schema::as_str)
                        .collect::<Option<Vec<_>>>()?,
                )
            }
            // Every tested value is a string already.
            "type" if value.as_str() == Some("string") => {}
            keyword if asserts(keyword) => return None,
            _ => {}
        }
    }
    Some((property, values?))
}

/// Several `properties` groups as one: every name points at each group's
/// schema for it, and each group keeps its own `additionalProperties`, which
/// applies to names that group does not match.
struct Merged {
    groups: Box<[&'static Members]>,
    /// Groups with an additionalProperties rule, in the same bit positions
    /// as the per-member match mask.
    additional: u64,
    /// Each name once, with the range of `entries` describing it.
    names: Box<[(&'static str, u32, u32)]>,
    index: NameIndex,
    /// Every group's schema per name, in group order.
    entries: Box<[(u8, &'static Link)]>,
    patterns: Box<[(u8, &'static Pattern, &'static Link)]>,
}

/// Groups one merge may hold: one bit each in a match mask.
const MAX_MERGED: usize = 64;
/// `allOf` levels inlined before a branch is applied as is.
const MAX_INLINE_DEPTH: u32 = 16;

impl Merged {
    fn new(groups: Vec<&'static Members>) -> Self {
        let total_properties: usize = groups.iter().map(|members| members.properties.len()).sum();
        let mut properties: Vec<(&'static str, u8, &'static Link)> =
            Vec::with_capacity(total_properties);
        for (group, members) in groups.iter().enumerate() {
            for (name, link) in members.properties.iter() {
                properties.push((*name, group as u8, link));
            }
        }
        // Sort once into `(len, name, group)` order so `names` is already
        // ordered for `NameIndex` without a second sort pass.
        properties.sort_unstable_by(|a, b| {
            a.0.len()
                .cmp(&b.0.len())
                .then_with(|| a.0.cmp(b.0))
                .then_with(|| a.1.cmp(&b.1))
        });
        let mut names: Vec<(&'static str, u32, u32)> = Vec::new();
        for (position, (name, ..)) in properties.iter().enumerate() {
            match names.last_mut() {
                Some(last) if last.0 == *name => last.2 = position as u32 + 1,
                _ => names.push((name, position as u32, position as u32 + 1)),
            }
        }
        let index = NameIndex::from_sorted(&names, |(name, ..)| name);
        let patterns = groups
            .iter()
            .enumerate()
            .flat_map(|(group, members)| {
                members
                    .patterns
                    .iter()
                    .map(move |(regex, link)| (group as u8, regex, link))
            })
            .collect();
        Self {
            additional: groups.iter().enumerate().fold(0, |mask, (group, members)| {
                mask | (u64::from(members.additional.is_some()) << group)
            }),
            groups: groups.into(),
            names: names.into(),
            index,
            entries: properties
                .into_iter()
                .map(|(_, group, link)| (group, link))
                .collect(),
            patterns,
        }
    }

    /// The schemas named `name`, in group order.
    #[inline]
    fn get(&self, name: &str) -> &[(u8, &'static Link)] {
        match self.index.find(name, |position| self.names[position].0) {
            Some(position) => {
                let (_, start, end) = self.names[position];
                &self.entries[start as usize..end as usize]
            }
            None => &[],
        }
    }
}

struct Reference {
    reference: &'static str,
    base: Base,
    /// Set once followed, to the validator's entry for the target; `None`
    /// inside when the target does not exist. In a shared tree, only a target
    /// that resolves alike in every context is set here.
    target: OnceLock<Option<&'static Resolved>>,
    /// Part of a [`Node::Shared`] tree: its slot in each validator's
    /// [`Slots`], where that validator keeps a target only it may use.
    shared: Option<u32>,
    /// Set once a shared reference is known to resolve per context: its
    /// bundled target lies under a projected object. Only the bundle decides
    /// that, so later uses go straight to the validator's slot.
    contextual: AtomicBool,
}

struct Resolved {
    node: Node,
    /// The catalog target `node` borrows; `None` within a standalone root.
    target: Option<Target>,
}

enum Check {
    Type(Types),
    Enum(Array<'static>),
    Strings(Box<Strings>),
    Const(Schema<'static>),
    /// The query, its [`crate::schema_keywords::query_key`] and the marker.
    ReferenceSet(Box<(IndexQuery, Arc<str>, Schema<'static>)>),
    /// The validated document's `format_version` bound.
    FormatVersion(FormatRequirement),
    /// Accepts every value with a warning: the `deprecationMessage`.
    Deprecated(&'static str),
    /// Rejects every value; holds the sibling `deprecationMessage`.
    Removed(Option<&'static str>),
    Minimum {
        bound: f64,
        limit: Schema<'static>,
        exclusive: bool,
    },
    Maximum {
        bound: f64,
        limit: Schema<'static>,
        exclusive: bool,
    },
    MultipleOf(Schema<'static>),
    MinLength(Schema<'static>),
    MaxLength(u64),
    /// The pattern and the sibling `patternErrorMessage`.
    Pattern(Pattern, Option<&'static str>),
    Format(&'static str),
    Items(Link),
    Tuple(Box<Tuple>),
    MinItems(Schema<'static>),
    MaxItems(u64),
    UniqueItems,
    Contains(Link),
    Members(Box<Members>),
    Required(Box<[&'static str]>),
    MinProperties(Schema<'static>),
    MaxProperties(u64),
    Dependencies(Box<[(&'static str, Dependency)]>),
    PropertyNames(Link),
    /// A subschema that always applies: an `allOf` branch, or the live branch
    /// of an `if` whose condition is constant.
    Apply(Link),
    AnyOf(Box<[Link]>),
    /// An `anyOf` whose branches each bound the format version: the
    /// branches' bounds, compiled once, select the one to check.
    VersionedAnyOf(Box<VersionedBranches>),
    OneOf(Box<[Link]>),
    Not(Link),
    /// `not` of a schema that accepts everything.
    Never,
    If(Box<Conditional>),
}

/// The branches of a versioned `anyOf` and their format-version bounds.
struct VersionedBranches {
    gates: Box<[FormatRequirement]>,
    branches: Box<[Link]>,
}

/// A large all-string `enum` and its [`StringSet`].
struct Strings {
    options: Array<'static>,
    set: StringSet,
}

/// A set of strings as an open-addressing table. Each slot packs the top
/// [`TAG_BITS`] of its string's hash above the string's index, so a probe
/// compares text only when the tags agree.
struct StringSet {
    strings: Box<[&'static str]>,
    slots: Box<[u32]>,
}

const TAG_BITS: u32 = 12;
const INDEX_MASK: u32 = (1 << (32 - TAG_BITS)) - 1;
const EMPTY_SLOT: u32 = u32::MAX;

impl StringSet {
    /// `None` when there are too many strings to index in a slot.
    fn new(strings: Box<[&'static str]>) -> Option<Self> {
        if strings.len() >= INDEX_MASK as usize {
            return None;
        }
        // At most half full, so probes stay short.
        let mut slots = vec![EMPTY_SLOT; (strings.len() * 2).next_power_of_two().max(4)];
        let mask = slots.len() - 1;
        for (index, text) in strings.iter().enumerate() {
            let hash = string_hash(text);
            let mut at = hash as usize & mask;
            while slots[at] != EMPTY_SLOT {
                at = (at + 1) & mask;
            }
            slots[at] = (hash >> (32 - TAG_BITS)) << (32 - TAG_BITS) | index as u32;
        }
        Some(Self {
            strings,
            slots: slots.into(),
        })
    }

    #[inline]
    fn contains(&self, text: &str) -> bool {
        let hash = string_hash(text);
        let tag = hash >> (32 - TAG_BITS);
        let mask = self.slots.len() - 1;
        let mut at = hash as usize & mask;
        loop {
            let slot = self.slots[at];
            if slot == EMPTY_SLOT {
                return false;
            }
            if slot >> (32 - TAG_BITS) == tag && self.strings[(slot & INDEX_MASK) as usize] == text
            {
                return true;
            }
            at = (at + 1) & mask;
        }
    }
}

/// A fast, non-cryptographic hash of `text`: eight bytes per multiply.
#[inline]
fn string_hash(text: &str) -> u32 {
    const SEED: u64 = 0x51_7c_c1_b7_27_22_0a_95;
    let bytes = text.as_bytes();
    let mut hash = bytes.len() as u64;
    let (chunks, remainder) = bytes.as_chunks::<8>();
    for chunk in chunks {
        hash = (hash.rotate_left(5) ^ u64::from_le_bytes(*chunk)).wrapping_mul(SEED);
    }
    let mut tail = [0u8; 8];
    tail[..remainder.len()].copy_from_slice(remainder);
    hash = (hash.rotate_left(5) ^ u64::from_le_bytes(tail)).wrapping_mul(SEED);
    (hash >> 32) as u32 ^ hash as u32
}

struct Tuple {
    items: Box<[Link]>,
    additional: Option<Link>,
}

struct Conditional {
    condition: Link,
    then: Option<Link>,
    otherwise: Option<Link>,
}

enum Dependency {
    Names(Array<'static>),
    Schema(Link),
}

/// `properties`, `patternProperties` and `additionalProperties`, which share
/// one pass over an object's members.
struct Members {
    /// Sorted by [`NameIndex::build`] when `index` covers them.
    properties: Box<[(&'static str, Link)]>,
    index: Option<NameIndex>,
    patterns: Box<[(Pattern, Link)]>,
    additional: Option<Link>,
    known: Option<Object<'static>>,
}

impl Members {
    #[inline]
    fn get(&self, name: &str) -> Option<&Link> {
        if let Some(index) = &self.index {
            index
                .find(name, |position| self.properties[position].0)
                .map(|position| &self.properties[position].1)
        } else {
            self.properties
                .iter()
                .find_map(|(property, link)| (*property == name).then_some(link))
        }
    }
}

/// Lookup of names without hashing. Names are grouped by length, and
/// `starts[n]` is where names of length `n` begin, so a name finds the few
/// candidates of its own length by indexing and only compares bytes among
/// those. A length no name has misses without touching a name.
struct NameIndex {
    starts: Box<[u32]>,
}

impl NameIndex {
    /// Sort `entries` for lookup by `name` and index them.
    fn build<T>(entries: &mut [T], name: impl Fn(&T) -> &str) -> Self {
        entries.sort_unstable_by(|a, b| {
            let (a, b) = (name(a), name(b));
            a.len().cmp(&b.len()).then(a.cmp(b))
        });
        Self::from_sorted(entries, name)
    }

    /// Index `entries` that are already sorted by `(name.len(), name)`.
    fn from_sorted<T>(entries: &[T], name: impl Fn(&T) -> &str) -> Self {
        let longest = entries.last().map(|entry| name(entry).len()).unwrap_or(0);
        let mut starts = vec![0u32; longest + 2];
        for entry in entries.iter() {
            starts[name(entry).len() + 1] += 1;
        }
        for length in 1..starts.len() {
            starts[length] += starts[length - 1];
        }
        Self {
            starts: starts.into(),
        }
    }

    /// The position of `name`, reading the name at a position with `name_at`.
    #[inline]
    fn find<'a>(&self, name: &str, name_at: impl Fn(usize) -> &'a str) -> Option<usize> {
        let length = name.len();
        let (start, end) = (
            *self.starts.get(length)? as usize,
            *self.starts.get(length + 1)? as usize,
        );
        let (mut low, mut high) = (start, end);
        while low < high {
            let middle = (low + high) / 2;
            match name_at(middle).cmp(name) {
                std::cmp::Ordering::Less => low = middle + 1,
                std::cmp::Ordering::Greater => high = middle,
                std::cmp::Ordering::Equal => return Some(middle),
            }
        }
        None
    }
}

/// Keywords that can report a value; every other key is an annotation.
fn asserts(keyword: &str) -> bool {
    matches!(
        keyword,
        "$ref"
            | "type"
            | "enum"
            | "const"
            | "minimum"
            | "maximum"
            | "exclusiveMinimum"
            | "exclusiveMaximum"
            | "multipleOf"
            | "minLength"
            | "maxLength"
            | "pattern"
            | "format"
            | "items"
            | "additionalItems"
            | "minItems"
            | "maxItems"
            | "uniqueItems"
            | "contains"
            | "properties"
            | "patternProperties"
            | "additionalProperties"
            | "required"
            | "minProperties"
            | "maxProperties"
            | "dependencies"
            | "propertyNames"
            | "allOf"
            | "anyOf"
            | "oneOf"
            | "not"
            | "if"
            | "x-salp-requires"
            | "deprecationMessage"
            | REMOVED_KEYWORD
            | REFERENCE_SET_KEYWORD
    )
}

/// `Some(true)` for a schema that accepts everything, `Some(false)` for one
/// that accepts nothing, without compiling it.
fn constant(schema: Schema<'_>) -> Option<bool> {
    match schema.kind() {
        Shape::Bool(value) => Some(value),
        Shape::Object(map) => {
            let mut accepts_all = true;
            for (keyword, value) in map {
                if keyword == "not" && constant(value) == Some(true) {
                    // A Draft-07 reference ignores all its siblings.
                    return schema_keyword(map, "$ref")
                        .and_then(Schema::as_str)
                        .is_none()
                        .then_some(false);
                }
                accepts_all &= !asserts(keyword);
            }
            accepts_all.then_some(true)
        }
        _ => Some(true),
    }
}

fn is_removed(schema: Object<'_>) -> bool {
    schema_keyword(schema, REMOVED_KEYWORD).and_then(Schema::as_bool) == Some(true)
}

impl Node {
    /// The node for `schema`: a shared one when `schema` is a node of a
    /// bundled chunk, which reads the same for every validator.
    fn compile(schema: Schema<'static>, base: Base) -> Self {
        let schema = schema.canonical();
        if schema.chunk().is_bundled() && matches!(schema.kind(), Shape::Object(_)) {
            return Self::Shared(shared::node(schema, base));
        }
        Self::compile_with(schema, base, false)
    }

    fn compile_with(schema: Schema<'static>, base: Base, shared: bool) -> Self {
        let map = match schema.kind() {
            Shape::Object(map) => map,
            Shape::Bool(false) => return Self::Unavailable(None),
            _ => return Self::Any,
        };
        if let Some(reference) = schema_keyword(map, "$ref").and_then(Schema::as_str) {
            return Self::Reference(Reference {
                reference,
                base,
                target: OnceLock::new(),
                shared: shared.then(shared::slot),
                contextual: AtomicBool::new(false),
            });
        }
        match constant(schema) {
            Some(true) => return Self::Any,
            Some(false) if schema_keyword(map, "x-salp-requires").is_some() => {
                let otherwise = Self::compile_checks(schema, map, base, shared, true);
                return Self::Unavailable(Some(Box::new(otherwise)));
            }
            Some(false) => return Self::Never,
            None => {}
        }
        Self::compile_checks(schema, map, base, shared, false)
    }

    /// The assertions of `schema`; those besides its requirements if `unmet`.
    fn compile_checks(
        schema: Schema<'static>,
        map: Object<'static>,
        base: Base,
        shared: bool,
        unmet: bool,
    ) -> Self {
        let link = |schema: Schema<'static>| Link::new(schema, base);
        let links = |schemas: Array<'static>| schemas.iter().map(link).collect::<Box<[_]>>();
        let mut checks = Vec::new();
        let mut members = false;
        for (keyword, value) in map {
            let check = match keyword {
                // Projecting an unmet requirement sets `not`.
                "x-salp-requires" | "not" if unmet => None,
                "type" => {
                    let types = match value.kind() {
                        Shape::String(name) => Types::named(name),
                        Shape::Array(names) => names
                            .iter()
                            .filter_map(Schema::as_str)
                            .fold(Types(0), |types, name| {
                                Types(types.0 | Types::named(name).0)
                            }),
                        _ => Types(0),
                    };
                    (types.0 != 0).then_some(Check::Type(types))
                }
                "enum" => value.as_array().map(|options| {
                    let set = (options.len() > SCANNED_PROPERTIES
                        && options.iter().all(Schema::is_string))
                    .then(|| StringSet::new(options.iter().filter_map(Schema::as_str).collect()))
                    .flatten();
                    match set {
                        Some(set) => Check::Strings(Box::new(Strings { options, set })),
                        None => Check::Enum(options),
                    }
                }),
                "const" => Some(Check::Const(value)),
                "x-salp-requires" => format_requirement(schema).map(Check::FormatVersion),
                // Beside `x-salp-removed`, the message explains that error.
                "deprecationMessage" => value
                    .as_str()
                    .filter(|_| !is_removed(map))
                    .map(Check::Deprecated),
                REMOVED_KEYWORD => is_removed(map).then(|| {
                    Check::Removed(
                        schema_keyword(map, "deprecationMessage").and_then(Schema::as_str),
                    )
                }),
                REFERENCE_SET_KEYWORD => IndexQuery::deserialize(value).ok().map(|query| {
                    let key = crate::schema_keywords::query_key(&query);
                    Check::ReferenceSet(Box::new((query, key, value)))
                }),
                "minimum" | "exclusiveMinimum" => value.as_f64().map(|bound| Check::Minimum {
                    bound,
                    limit: value,
                    exclusive: keyword == "exclusiveMinimum",
                }),
                "maximum" | "exclusiveMaximum" => value.as_f64().map(|bound| Check::Maximum {
                    bound,
                    limit: value,
                    exclusive: keyword == "exclusiveMaximum",
                }),
                "multipleOf" => value
                    .as_f64()
                    .filter(|multiple| *multiple > 0.0)
                    .map(|_| Check::MultipleOf(value)),
                "minLength" => count_limit(value).map(|_| Check::MinLength(value)),
                "maxLength" => count_limit(value).map(Check::MaxLength),
                "pattern" => value.as_str().and_then(|pattern| {
                    Some(Check::Pattern(
                        crate::pattern::compiled(pattern)?,
                        schema_keyword(map, "patternErrorMessage").and_then(Schema::as_str),
                    ))
                }),
                // Bundled schemas use `uri` and the unknown `color-hex`.
                "format" => value
                    .as_str()
                    .filter(|format| *format == "uri")
                    .map(Check::Format),
                "items" => match value.as_array() {
                    Some(items) => Some(Check::Tuple(Box::new(Tuple {
                        items: links(items),
                        additional: schema_keyword(map, "additionalItems")
                            .filter(|additional| constant(*additional) != Some(true))
                            .map(link),
                    }))),
                    None => (constant(value) != Some(true)).then(|| Check::Items(link(value))),
                },
                "minItems" => count_limit(value).map(|_| Check::MinItems(value)),
                "maxItems" => count_limit(value).map(Check::MaxItems),
                "uniqueItems" => (value.as_bool() == Some(true)).then_some(Check::UniqueItems),
                "contains" => Some(Check::Contains(link(value))),
                "properties" | "patternProperties" | "additionalProperties" if !members => {
                    members = true;
                    Some(Check::Members(Box::new(Members::compile(map, base))))
                }
                "required" => value.as_array().map(|names| {
                    Check::Required(names.iter().filter_map(Schema::as_str).collect())
                }),
                "minProperties" => count_limit(value).map(|_| Check::MinProperties(value)),
                "maxProperties" => count_limit(value).map(Check::MaxProperties),
                "dependencies" => value.as_object().map(|dependencies| {
                    Check::Dependencies(
                        dependencies
                            .iter()
                            .map(|(name, dependency)| {
                                let dependency = match dependency.as_array() {
                                    Some(names) => Dependency::Names(names),
                                    None => Dependency::Schema(link(dependency)),
                                };
                                (name, dependency)
                            })
                            .collect(),
                    )
                }),
                "propertyNames" => {
                    (constant(value) != Some(true)).then(|| Check::PropertyNames(link(value)))
                }
                "allOf" => {
                    for branch in value.as_array().into_iter().flatten() {
                        if constant(branch) != Some(true) {
                            checks.push(Check::Apply(link(branch)));
                        }
                    }
                    None
                }
                "anyOf" => value
                    .as_array()
                    .filter(|branches| {
                        !branches.iter().any(|branch| constant(branch) == Some(true))
                    })
                    .map(|branches| {
                        let gates: Option<Box<[FormatRequirement]>> =
                            branches.iter().map(format_requirement).collect();
                        match gates {
                            Some(gates) if !gates.is_empty() => {
                                Check::VersionedAnyOf(Box::new(VersionedBranches {
                                    gates,
                                    branches: links(branches),
                                }))
                            }
                            _ => Check::AnyOf(links(branches)),
                        }
                    }),
                "oneOf" => value
                    .as_array()
                    .map(|branches| Check::OneOf(links(branches))),
                "not" => match constant(value) {
                    Some(true) => Some(Check::Never),
                    Some(false) => None,
                    None => Some(Check::Not(link(value))),
                },
                "if" => {
                    let then = schema_keyword(map, "then");
                    let otherwise = schema_keyword(map, "else");
                    match constant(value) {
                        Some(true) => then.map(|then| Check::Apply(link(then))),
                        Some(false) => otherwise.map(|otherwise| Check::Apply(link(otherwise))),
                        None if then.is_some() || otherwise.is_some() => {
                            Some(Check::If(Box::new(Conditional {
                                condition: link(value),
                                then: then.map(link),
                                otherwise: otherwise.map(link),
                            })))
                        }
                        None => None,
                    }
                }
                _ => None,
            };
            checks.extend(check);
        }
        if checks.is_empty() {
            Self::Any
        } else {
            Self::Checks(Checks {
                shared: shared.then(shared::slot),
                checks: checks.into(),
                flat: OnceLock::new(),
            })
        }
    }
}

impl Members {
    fn compile(map: Object<'static>, base: Base) -> Self {
        let known = schema_keyword(map, "properties").and_then(Schema::as_object);
        let mut properties: Box<[_]> = known
            .into_iter()
            .flatten()
            .map(|(name, schema)| (name, Link::new(schema, base)))
            .collect();
        let index = (properties.len() > SCANNED_PROPERTIES)
            .then(|| NameIndex::build(&mut properties, |(name, _)| name));
        let patterns = schema_keyword(map, "patternProperties")
            .and_then(Schema::as_object)
            .into_iter()
            .flatten()
            .filter_map(|(pattern, schema)| {
                Some((crate::pattern::compiled(pattern)?, Link::new(schema, base)))
            })
            .collect();
        Self {
            properties,
            index,
            patterns,
            additional: schema_keyword(map, "additionalProperties")
                .map(|schema| Link::new(schema, base)),
            known,
        }
    }
}

#[derive(Clone, Copy, Debug)]
enum Segment<'d> {
    Key(&'d str, Span),
    Index(u32),
}

/// One validation pass over an instance.
struct Run<'v, 'e, 'd> {
    validator: &'v SchemaValidator,
    environment: Environment<'e>,
    path: Vec<Segment<'d>>,
    failures: Vec<Failure<'v, 'd>>,
    /// Deprecations and unshared names met on the way to accepting values. Recorded whether or
    /// not failures are collected, as a union reads its branches without
    /// collecting; whoever discards a branch discards its warnings.
    warnings: Vec<Failure<'v, 'd>>,
    /// Targets whose recorded answers this pass has confirmed. A pass meets
    /// few targets that read the context at all, so a list suffices.
    confirmed: Vec<*const Target>,
    /// Reference-set values read in this pass, by the schema value naming
    /// the set; as few as the reference keywords a document reaches.
    sets: Vec<(crate::schema_ir::NodeId, Option<Arc<Vec<String>>>)>,
    unions: Unions<'v>,
    /// Document-scoped values read so far: checks that read any are not
    /// reusable, as their answer depends on more than their own value.
    impure: u32,
    /// The link that accepted each member or item value, by node index;
    /// empty unless the document is retained.
    accepted: Vec<usize>,
    /// Where this document differs from the previous retained one.
    edit: Option<Edit<'v>>,
    /// What the previous document's pass accepted, by its node index.
    reusable: &'v [usize],
    depth: u32,
    /// The first place this pass stopped at [`MAX_DEPTH`], and how often it
    /// did: a check that stopped passed without being decided, so its
    /// acceptance is not reusable.
    stopped: Option<Failure<'v, 'd>>,
    stops: u32,
    error: Option<ValidationError>,
    /// References of shared trees this pass resolved for its validator only;
    /// a flattening that met one is not shared.
    local: u32,
    /// Whether this pass reused an acceptance of the previous one.
    reused: bool,
    /// Keys of the document-scoped reads this pass made, which `impure`
    /// keeps out of reuse instead.
    document_reads: Vec<Arc<str>>,
}

impl<'v, 'e, 'd> Run<'v, 'e, 'd> {
    fn new(validator: &'v SchemaValidator, environment: Environment<'e>) -> Self {
        Self {
            validator,
            environment,
            path: Vec::new(),
            failures: Vec::new(),
            warnings: Vec::new(),
            confirmed: Vec::new(),
            sets: Vec::new(),
            unions: Unions::default(),
            impure: 0,
            accepted: Vec::new(),
            edit: None,
            reusable: &[],
            depth: 0,
            stopped: None,
            stops: 0,
            error: None,
            local: 0,
            reused: false,
            document_reads: Vec::new(),
        }
    }

    /// Stop checking `instance` at the depth limit; it passes undecided.
    #[cold]
    fn stop(&mut self, instance: JsonNode<'d>) -> bool {
        self.stops += 1;
        if self.stopped.is_none() {
            self.stopped = Some(Failure {
                kind: Kind::Stopped,
                node: instance,
                span: instance.span(),
                path: self.path.as_slice().into(),
            });
        }
        true
    }

    #[cold]
    fn fail(&mut self, kind: Kind<'v, 'd>, node: JsonNode<'d>) {
        self.fail_at(kind, node, node.span());
    }

    #[cold]
    fn fail_at(&mut self, kind: Kind<'v, 'd>, node: JsonNode<'d>, span: Span) {
        self.failures.push(Failure {
            kind,
            node,
            span,
            path: self.path.as_slice().into(),
        });
    }

    /// Record a failure when collecting; always `false`.
    #[inline]
    fn reject(&mut self, collect: bool, kind: Kind<'v, 'd>, node: JsonNode<'d>) -> bool {
        if collect {
            self.fail(kind, node);
        }
        false
    }

    fn reject_unavailable(
        &mut self,
        otherwise: Option<&'v Node>,
        instance: JsonNode<'d>,
        collect: bool,
    ) -> bool {
        if collect {
            let warnings = self.warnings.len();
            let matches = otherwise.is_some_and(|node| self.check(node, instance, false));
            self.warnings.truncate(warnings);
            self.fail(Kind::Unavailable { matches }, instance);
        }
        false
    }

    #[inline]
    fn follow(&self, link: &'v Link) -> &'v Node {
        link.node
            .get_or_init(|| Node::compile(link.schema, link.base))
    }

    #[inline]
    fn check_link(&mut self, link: &'v Link, instance: JsonNode<'d>, collect: bool) -> bool {
        let node = self.follow(link);
        self.check(node, instance, collect)
    }

    /// A member or item value against `link`: skipped when an identical value
    /// passed the same link in the previous document's pass, and recorded
    /// for the next pass when it passes now.
    #[inline]
    fn check_value(&mut self, link: &'v Link, value: JsonNode<'d>, collect: bool) -> bool {
        if self.accepted.is_empty() {
            return self.check_link(link, value, collect);
        }
        let id = value.id().index();
        let key = link as *const Link as usize;
        let previous = self.edit.as_ref().and_then(|edit| edit.previous(value));
        if previous.is_some_and(|previous| self.reusable.get(previous) == Some(&key)) {
            self.reused = true;
            self.accepted[id] = key;
            return true;
        }
        let (impure, stops) = (self.impure, self.stops);
        let warnings = self.warnings.len();
        let valid = self.check_link(link, value, collect);
        // Reusing an acceptance would lose the warnings that came with it.
        if valid
            && impure == self.impure
            && stops == self.stops
            && warnings == self.warnings.len()
            && self.error.is_none()
        {
            if let Some(accepted) = self.accepted.get_mut(id) {
                *accepted = key;
            }
        }
        valid
    }

    /// Failures `link` reports for `instance`, without adding them to this pass.
    fn collect(&mut self, link: &'v Link, instance: JsonNode<'d>) -> Vec<Failure<'v, 'd>> {
        let start = self.failures.len();
        let warnings = self.warnings.len();
        self.check_link(link, instance, true);
        self.warnings.truncate(warnings);
        self.failures.split_off(start)
    }

    /// Whether `instance` meets `link`, which only asks: a schema that decides
    /// something else, such as an `if`, does not warn about the value.
    #[inline]
    fn meets(&mut self, link: &'v Link, instance: JsonNode<'d>) -> bool {
        let warnings = self.warnings.len();
        let valid = self.check_link(link, instance, false);
        self.warnings.truncate(warnings);
        valid
    }

    /// Whether `instance` matches the union branch `link`, with the warnings
    /// it came with, which stay out of this pass.
    fn matches(&mut self, link: &'v Link, instance: JsonNode<'d>) -> Option<Vec<Failure<'v, 'd>>> {
        let start = self.warnings.len();
        let valid = self.check_link(link, instance, false);
        let warnings = self.warnings.split_off(start);
        valid.then_some(warnings)
    }

    /// Whether `instance` is valid. With `collect`, every failure is recorded;
    /// without, the first failure returns.
    fn check(&mut self, mut node: &'v Node, instance: JsonNode<'d>, collect: bool) -> bool {
        // A value still being typed has nothing to check; the parser reports it.
        if self.error.is_some() || instance.kind() == JsonKind::Missing {
            return true;
        }
        if self.depth >= MAX_DEPTH {
            return self.stop(instance);
        }
        while let Node::Shared(shared) = node {
            node = shared;
        }
        match node {
            Node::Shared(_) => unreachable!(),
            Node::Any => true,
            Node::Never => self.reject(collect, Kind::False, instance),
            Node::Unavailable(otherwise) => {
                self.reject_unavailable(otherwise.as_deref(), instance, collect)
            }
            Node::Reference(reference) => match self.target(reference) {
                Some(target) => {
                    self.depth += 1;
                    let valid = self.check(target, instance, collect);
                    self.depth -= 1;
                    valid
                }
                None => true,
            },
            Node::Checks(checks) => {
                let Some(flat) = self.flat(checks) else {
                    return true;
                };
                self.depth += 1;
                let mut valid = true;
                for check in flat.checks.iter() {
                    let ok = match check {
                        FlatCheck::One(check) => self.apply(check, instance, collect),
                        FlatCheck::False => self.reject(collect, Kind::False, instance),
                        FlatCheck::Unavailable(otherwise) => {
                            self.reject_unavailable(*otherwise, instance, collect)
                        }
                        FlatCheck::Members(members) => match instance.as_object() {
                            Some(object) => self.check_members(members, object, collect),
                            None => true,
                        },
                        FlatCheck::Merged(merged) => match instance.as_object() {
                            Some(object) => self.check_merged(merged, object, collect),
                            None => true,
                        },
                        FlatCheck::Switch(switch) => self.check_switch(switch, instance, collect),
                    };
                    if !ok {
                        valid = false;
                        if !collect || self.error.is_some() {
                            break;
                        }
                    }
                }
                self.depth -= 1;
                valid
            }
        }
    }

    /// `checks` with its `allOf` branches inlined; `None` when this pass
    /// turned stale while inlining them.
    fn flat(&mut self, checks: &'v Checks) -> Option<&'v Flat> {
        // As for references: overrides may replace what a shared flattening
        // inlined.
        let bundled = self
            .environment
            .schemas
            .is_some_and(|schemas| schemas.overrides.is_empty());
        let flat = checks
            .flat
            .get()
            .filter(|_| checks.shared.is_none() || bundled);
        let flat = flat.or_else(|| {
            checks
                .shared
                .and_then(|slot| self.validator.flats.get(slot).get())
                .map(|flat| owned(&**flat))
        });
        if let Some(flat) = flat {
            for target in flat.reads.iter() {
                self.confirm(target)?;
            }
            return Some(flat);
        }
        let local_before = self.local;
        let mut gathered = Vec::new();
        let mut groups = Vec::new();
        let mut reads = Vec::new();
        self.gather(
            owned(&*checks.checks),
            0,
            &mut gathered,
            &mut groups,
            &mut reads,
        );
        if self.error.is_some() {
            return None;
        }
        let mut members = Some(groups);
        let flat: Vec<FlatCheck> = gathered
            .into_iter()
            .filter_map(|check| match check {
                // The first group stands for all of them.
                FlatCheck::Members(_) => {
                    let mut groups = members.take()?;
                    Some(if groups.len() == 1 {
                        FlatCheck::Members(groups.pop().expect("one group"))
                    } else {
                        FlatCheck::Merged(Box::new(Merged::new(groups)))
                    })
                }
                other => Some(other),
            })
            .collect();
        let flat = Flat {
            checks: Switch::group(flat).into(),
            reads: reads.into(),
        };
        if let (Some(slot), true) = (checks.shared, self.local != local_before) {
            let cell = self.validator.flats.get(slot);
            return Some(owned(&**cell.get_or_init(|| Box::new(flat))));
        }
        if let (Some(slot), false) = (checks.shared, bundled) {
            let cell = self.validator.flats.get(slot);
            return Some(owned(&**cell.get_or_init(|| Box::new(flat))));
        }
        let _ = checks.flat.set(flat);
        checks.flat.get()
    }

    fn gather(
        &mut self,
        checks: &'static [Check],
        depth: u32,
        out: &mut Vec<FlatCheck>,
        groups: &mut Vec<&'static Members>,
        reads: &mut Vec<&'static Target>,
    ) {
        for check in checks {
            match check {
                Check::Apply(link) if depth < MAX_INLINE_DEPTH => {
                    let mut node: &'static Node = owned(self.follow(link));
                    let mut references = 0;
                    loop {
                        match node {
                            Node::Shared(shared) => node = shared,
                            Node::Any => break,
                            Node::Never => {
                                out.push(FlatCheck::False);
                                break;
                            }
                            Node::Unavailable(otherwise) => {
                                out.push(FlatCheck::Unavailable(otherwise.as_deref()));
                                break;
                            }
                            // References may lead to themselves. Checking them has a limit.
                            Node::Reference(_) if references == MAX_INLINE_DEPTH => {
                                out.push(FlatCheck::One(check));
                                break;
                            }
                            Node::Reference(reference) => {
                                references += 1;
                                let Some((target, resolved)) = self.resolve_reference(reference)
                                else {
                                    break;
                                };
                                if let Some(resolved) = resolved {
                                    if !reads.iter().any(|known| std::ptr::eq(*known, resolved)) {
                                        reads.push(resolved);
                                    }
                                }
                                node = target;
                            }
                            Node::Checks(inner) => {
                                self.gather(&inner.checks, depth + 1, out, groups, reads);
                                break;
                            }
                        }
                    }
                }
                Check::Members(members) if groups.len() < MAX_MERGED => {
                    if groups.is_empty() {
                        out.push(FlatCheck::Members(members));
                    }
                    groups.push(members);
                }
                // A conjunction needs each distinct type check once.
                Check::Type(types)
                    if out.iter().any(
                        |seen| matches!(seen, FlatCheck::One(Check::Type(seen)) if seen == types),
                    ) => {}
                check => out.push(FlatCheck::One(check)),
            }
        }
    }

    /// Confirm that `target` gives the answers recorded when it resolved.
    fn confirm(&mut self, target: &'static Target) -> Option<()> {
        if self.confirmed.contains(&(target as *const Target)) {
            return Some(());
        }
        self.confirmed.push(target);
        let answers = self
            .environment
            .context
            .is_some_and(|context| context.answers_match(&target.reads));
        if !answers {
            self.error = Some(ValidationError::Stale);
            return None;
        }
        record_reads(&target.reads);
        Some(())
    }

    /// The target node of `reference`, and its catalog target when that read
    /// the context.
    fn resolve_reference(
        &mut self,
        reference: &'static Reference,
    ) -> Option<(&'static Node, Option<&'static Target>)> {
        let resolved = self.resolve(reference)?;
        let target = resolved
            .target
            .as_ref()
            .filter(|target| !target.reads.is_empty());
        Some((&resolved.node, target))
    }

    fn target(&mut self, reference: &'v Reference) -> Option<&'v Node> {
        self.resolve(owned(reference))
            .map(|resolved| &resolved.node)
    }

    /// The entry `reference` resolves to, its recorded answers confirmed.
    fn resolve(&mut self, reference: &'static Reference) -> Option<&'static Resolved> {
        let mut resolved_now = false;
        // A shared reference's own target holds only what resolves alike for
        // every validator of the bundle; a test catalog's overrides may
        // replace any document, so it resolves each reference itself.
        let bundled = self
            .environment
            .schemas
            .is_some_and(|schemas| schemas.overrides.is_empty());
        let resolved = match reference.target.get() {
            Some(resolved) if reference.shared.is_none() || bundled => *resolved,
            _ if reference.shared.is_some() => match if reference.contextual.load(Relaxed) {
                None
            } else {
                shared::target(self.environment, reference)
            } {
                Some(resolved) => *reference.target.get_or_init(|| resolved),
                // Context, or a test catalog's overrides, decide this target:
                // this validator resolves it, as a reference of its own.
                None => {
                    if bundled {
                        reference.contextual.store(true, Relaxed);
                    }
                    self.local += 1;
                    let (resolved, fresh) = self.validator.resolved_shared(
                        self.environment,
                        reference,
                        &mut self.error,
                    )?;
                    resolved_now = fresh;
                    Some(resolved)
                }
            },
            _ => {
                let resolved =
                    self.validator
                        .resolved(self.environment, reference, &mut self.error);
                if self.error.is_some() {
                    return None;
                }
                *reference.target.get_or_init(|| {
                    let (resolved, fresh) = resolved?;
                    resolved_now = fresh;
                    Some(resolved)
                })
            }
        };
        let resolved: &'static Resolved = resolved?;
        // A target resolved just now recorded its reads as it projected; one
        // resolved earlier must give the same answers in this context.
        let Some(target) = resolved
            .target
            .as_ref()
            .filter(|target| !target.reads.is_empty())
        else {
            return Some(resolved);
        };
        if resolved_now {
            self.confirmed.push(target);
        } else {
            self.confirm(owned(target))?;
        }
        Some(resolved)
    }

    fn apply(&mut self, check: &'v Check, instance: JsonNode<'d>, collect: bool) -> bool {
        match check {
            Check::Type(types) => {
                types.matches(instance) || self.reject(collect, Kind::Type(*types), instance)
            }
            Check::Enum(options) => {
                options.iter().any(|option| equals(instance, option))
                    || self.reject(collect, Kind::Enum(Options::Values(*options)), instance)
            }
            Check::Strings(strings) => {
                let Strings { options, set } = &**strings;
                instance.text().is_some_and(|text| set.contains(text))
                    || self.reject(collect, Kind::Enum(Options::Values(*options)), instance)
            }
            Check::Const(value) => {
                equals(instance, *value) || self.reject(collect, Kind::Const(*value), instance)
            }
            Check::ReferenceSet(set) => {
                self.check_reference_set(&set.0, &set.1, set.2, instance, collect)
            }
            Check::FormatVersion(requirement) => {
                let version = self.validator.format_version.as_deref();
                requirement.admits_version(self.validator.document_version)
                    || self.reject(
                        collect,
                        Kind::FormatVersion(*requirement, version),
                        instance,
                    )
            }
            // Without a version every bound holds, so the version these belong
            // to is undecided, unless files of this type never have one.
            Check::Deprecated(_) | Check::Removed(_)
                if self.validator.document_version == DocumentVersion::Unknown
                    && !self.validator.unversioned =>
            {
                true
            }
            Check::Deprecated(message) => {
                self.warnings.push(Failure {
                    kind: Kind::Deprecated(message),
                    node: instance,
                    span: instance.span(),
                    path: self.path.as_slice().into(),
                });
                true
            }
            Check::Removed(message) => {
                let version = self.validator.format_version.as_deref().unwrap_or_default();
                self.reject(collect, Kind::Removed(*message, version), instance)
            }
            Check::Minimum {
                bound,
                limit,
                exclusive,
            } => instance.as_f64().is_none_or(|number| {
                (if *exclusive {
                    number > *bound
                } else {
                    number >= *bound
                }) || self.reject(
                    collect,
                    Kind::Minimum {
                        limit: *limit,
                        exclusive: *exclusive,
                    },
                    instance,
                )
            }),
            Check::Maximum {
                bound,
                limit,
                exclusive,
            } => instance.as_f64().is_none_or(|number| {
                (if *exclusive {
                    number < *bound
                } else {
                    number <= *bound
                }) || self.reject(
                    collect,
                    Kind::Maximum {
                        limit: *limit,
                        exclusive: *exclusive,
                    },
                    instance,
                )
            }),
            Check::MultipleOf(limit) => {
                is_multiple(instance, *limit)
                    || self.reject(collect, Kind::MultipleOf(*limit), instance)
            }
            Check::MinLength(limit) => instance.text().is_none_or(|text| {
                text.chars().count() as u64 >= count_limit(*limit).unwrap()
                    || self.reject(collect, Kind::MinLength(*limit), instance)
            }),
            Check::MaxLength(limit) => instance.text().is_none_or(|text| {
                text.chars().count() as u64 <= *limit
                    || self.reject(collect, Kind::MaxLength(*limit), instance)
            }),
            Check::Pattern(regex, message) => instance.text().is_none_or(|text| {
                regex.is_match(text)
                    || self.reject(
                        collect,
                        Kind::Pattern {
                            pattern: regex.as_str(),
                            message: *message,
                        },
                        instance,
                    )
            }),
            Check::Format(format) => instance.text().is_none_or(|text| {
                format_matches(format, text) || self.reject(collect, Kind::Format(format), instance)
            }),
            Check::Items(_)
            | Check::Tuple(_)
            | Check::MinItems(_)
            | Check::MaxItems(_)
            | Check::UniqueItems
            | Check::Contains(_) => match instance.as_array() {
                Some(array) => self.check_array(check, array, collect),
                None => true,
            },
            Check::Members(members) => match instance.as_object() {
                Some(object) => self.check_members(members, object, collect),
                None => true,
            },
            Check::Required(_)
            | Check::MinProperties(_)
            | Check::MaxProperties(_)
            | Check::Dependencies(_)
            | Check::PropertyNames(_) => match instance.as_object() {
                Some(object) => self.check_object(check, object, collect),
                None => true,
            },
            Check::Apply(link) => self.check_link(link, instance, collect),
            Check::AnyOf(branches) => self.check_any_of(branches, instance, collect),
            Check::VersionedAnyOf(versioned) => {
                // Report errors from the branch for this version, even if an
                // inactive one happens to accept the instance.
                let VersionedBranches { gates, branches } = &**versioned;
                let version = self.validator.document_version;
                let mut active = gates
                    .iter()
                    .zip(branches.iter())
                    .filter(|(gate, _)| gate.admits_version(version));
                match (active.next(), active.next()) {
                    (Some((_, branch)), None) => self.check_link(branch, instance, collect),
                    _ => self.check_any_of(branches, instance, collect),
                }
            }
            Check::OneOf(branches) => self.check_one_of(branches, instance, collect),
            Check::Not(link) => {
                !self.meets(link, instance) || self.reject(collect, Kind::Not, instance)
            }
            Check::Never => self.reject(collect, Kind::Not, instance),
            Check::If(conditional) => {
                let Conditional {
                    condition,
                    then,
                    otherwise,
                } = &**conditional;
                let met = self.matches(condition, instance);
                let branch = if met.is_some() { then } else { otherwise };
                let valid = branch
                    .as_ref()
                    .is_none_or(|branch| self.check_link(branch, instance, collect));
                if valid {
                    // A condition decides which names count, so what it says of
                    // the name holds. That it met something deprecated doesn't.
                    let unshared = met.into_iter().flatten().filter(Failure::is_unshared);
                    self.warnings.extend(unshared);
                }
                valid
            }
        }
    }

    fn check_reference_set(
        &mut self,
        query: &'v IndexQuery,
        key: &'v Arc<str>,
        value: Schema<'v>,
        instance: JsonNode<'d>,
        collect: bool,
    ) -> bool {
        if let Some(owner) = &query.owner {
            let owner = self.owner(owner, instance);
            return self.check_owned_reference(query, owner, instance, collect);
        }
        if query.used_by.is_some() {
            let definition = match self.path.get(1) {
                Some(Segment::Key(name, _)) => Some(*name),
                _ => None,
            };
            return self.check_owned_reference(query, definition, instance, collect);
        }
        let address = value.id();
        let position = match self.sets.iter().position(|(set, _)| *set == address) {
            Some(position) => position,
            None => {
                // Findings depend on the values read, so the read is recorded;
                // document-scoped ones also change with the document (below).
                let values = self
                    .environment
                    .context
                    .map(|context| context.recorded_reference_set_keyed(query, key));
                self.sets.push((address, values));
                self.sets.len() - 1
            }
        };
        if query.scope == QueryScope::Document {
            self.impure += 1;
            if !self.document_reads.contains(key) {
                self.document_reads.push(Arc::clone(key));
            }
        }
        let values = &self.sets[position].1;
        let Some(values) = values else {
            return true;
        };
        if self.environment.context.is_none_or(|context| {
            context.admits_reference(query, values, instance.text(), instance.document())
        }) {
            return true;
        }
        let values = Arc::clone(values);
        self.reject(
            collect,
            Kind::Reference(Options::References(values), Missing::of(query)),
            instance,
        )
    }

    /// Whether the `owner` this value's place in the file leads to has the
    /// name, when Salp knows that owner.
    fn check_owned_reference(
        &mut self,
        query: &'v IndexQuery,
        owner: Option<&'d str>,
        instance: JsonNode<'d>,
        collect: bool,
    ) -> bool {
        self.impure += 1;
        let Some(context) = self.environment.context else {
            return true;
        };
        let Some((owner, owned)) =
            owner.and_then(|owner| Some((owner, context.owned_query(query, owner)?)))
        else {
            return true;
        };
        let values = context.recorded_reference_set(&owned);
        if !context.admits_reference(&owned, &values, instance.text(), instance.document()) {
            return self.reject(
                collect,
                Kind::Reference(Options::References(values), Missing::of(query)),
                instance,
            );
        }
        if let Some(name) = instance.text() {
            let users = context.users_lacking(&owned, name);
            if !users.is_empty() {
                self.warnings.push(Failure {
                    kind: Kind::Unshared {
                        name,
                        definition: owner,
                        users: users.to_vec(),
                    },
                    node: instance,
                    span: instance.span(),
                    path: self.path.as_slice().into(),
                });
            }
        }
        true
    }

    /// The string a relative pointer (`2/into`, `4/description/identifier`)
    /// leads to from this value.
    fn owner(&self, pointer: &str, instance: JsonNode<'d>) -> Option<&'d str> {
        let (up, field) = pointer.split_once('/')?;
        let depth = self.path.len().checked_sub(up.parse().ok()?)?;
        let mut node = instance.document().root()?;
        for segment in &self.path[..depth] {
            node = match segment {
                Segment::Key(name, _) => node.get(name)?,
                Segment::Index(index) => node.as_array()?.get(*index as usize)?,
            };
        }
        let around = node.span();
        let inside = instance.span();
        let encloses = around.start <= inside.start && inside.end <= around.end;
        field
            .split('/')
            .try_fold(node, |node, name| node.get(name))
            .filter(|_| encloses)
            .and_then(JsonNode::as_str)
    }

    fn check_array(&mut self, check: &'v Check, array: JsonArray<'d>, collect: bool) -> bool {
        let node = array.node();
        let len = array.len() as u64;
        match check {
            Check::Items(link) => {
                let mut valid = true;
                for (index, item) in array.iter().enumerate() {
                    self.path.push(Segment::Index(index as u32));
                    let ok = self.check_value(link, item, collect);
                    self.path.pop();
                    if !ok {
                        valid = false;
                        if !collect {
                            break;
                        }
                    }
                }
                valid
            }
            Check::Tuple(tuple) => {
                let Tuple { items, additional } = &**tuple;
                let mut valid = true;
                for (index, item) in array.iter().enumerate() {
                    let link = match (items.get(index), additional) {
                        (Some(link), _) => link,
                        (None, Some(additional)) if additional.rejects_all() => {
                            return self.reject(collect, Kind::MaxItems(items.len() as u64), node);
                        }
                        (None, Some(additional)) => additional,
                        (None, None) => break,
                    };
                    self.path.push(Segment::Index(index as u32));
                    let ok = self.check_value(link, item, collect);
                    self.path.pop();
                    if !ok {
                        valid = false;
                        if !collect {
                            break;
                        }
                    }
                }
                valid
            }
            Check::MinItems(limit) => {
                len >= count_limit(*limit).unwrap()
                    || self.reject(collect, Kind::MinItems(*limit), node)
            }
            Check::MaxItems(limit) => {
                len <= *limit || self.reject(collect, Kind::MaxItems(*limit), node)
            }
            Check::UniqueItems => {
                let items: Vec<_> = array.iter().collect();
                let unique = items.iter().enumerate().all(|(index, item)| {
                    items[index + 1..].iter().all(|other| !item.json_eq(*other))
                });
                unique || self.reject(collect, Kind::UniqueItems, node)
            }
            Check::Contains(link) => {
                array.iter().any(|item| self.meets(link, item))
                    || self.reject(collect, Kind::Contains, node)
            }
            _ => true,
        }
    }

    fn check_members(
        &mut self,
        members: &'v Members,
        object: JsonObject<'d>,
        collect: bool,
    ) -> bool {
        // A single named rule can stop at its entry. Keep entries()'s
        // first-key span and last value when the document repeats a key.
        if let ([(name, link)], [], None) = (
            &*members.properties,
            &*members.patterns,
            &members.additional,
        ) {
            return object
                .entries()
                .find(|member| member.key.as_str() == *name)
                .is_none_or(|member| {
                    self.check_member(link, member.key.as_str(), member, members.known, collect)
                });
        }
        let mut valid = true;
        for member in object.entries() {
            let name = member.key.as_str();
            let mut matched = false;
            let mut ok = true;
            if let Some(link) = members.get(name) {
                matched = true;
                ok = self.check_member(link, name, member, members.known, collect);
            }
            for (regex, link) in members.patterns.iter() {
                if !(ok || collect) {
                    break;
                }
                if regex.is_match(name) {
                    matched = true;
                    ok &= self.check_member(link, name, member, members.known, collect);
                }
            }
            if let (false, Some(additional)) = (matched, &members.additional) {
                ok = self.check_member(additional, name, member, members.known, collect);
            }
            if !ok {
                valid = false;
                if !collect || self.error.is_some() {
                    return false;
                }
            }
        }
        valid
    }

    fn check_merged(&mut self, merged: &'v Merged, object: JsonObject<'d>, collect: bool) -> bool {
        let mut valid = true;
        for member in object.entries() {
            let name = member.key.as_str();
            let mut matched = 0u64;
            let mut ok = true;
            for &(group, link) in merged.get(name) {
                matched |= 1 << group;
                ok &= self.check_member(
                    link,
                    name,
                    member,
                    merged.groups[group as usize].known,
                    collect,
                );
                if !(ok || collect) {
                    break;
                }
            }
            for &(group, regex, link) in merged.patterns.iter() {
                if !(ok || collect) {
                    break;
                }
                if regex.is_match(name) {
                    matched |= 1 << group;
                    ok &= self.check_member(
                        link,
                        name,
                        member,
                        merged.groups[group as usize].known,
                        collect,
                    );
                }
            }
            // Visit only unmatched rules, still in authored group order.
            let mut remaining = merged.additional & !matched;
            while remaining != 0 && (ok || collect) {
                let members = merged.groups[remaining.trailing_zeros() as usize];
                remaining &= remaining - 1;
                let additional = members.additional.as_ref().expect("group has a rule");
                ok &= self.check_member(additional, name, member, members.known, collect);
            }
            if !ok {
                valid = false;
                if !collect || self.error.is_some() {
                    return false;
                }
            }
        }
        valid
    }

    /// A member value against its schema; a `false` schema rejects the name.
    fn check_member(
        &mut self,
        link: &'v Link,
        name: &'d str,
        member: JsonMember<'d>,
        known: Option<Object<'v>>,
        collect: bool,
    ) -> bool {
        if link.rejects_all() {
            if collect {
                let declared = known.is_some_and(|known| known.contains_key(name));
                let kind = if declared {
                    Kind::Forbidden(name)
                } else {
                    Kind::Unknown { name, known }
                };
                self.fail_at(kind, member.value, member.key.span());
            }
            return false;
        }
        self.path.push(Segment::Key(name, member.key.span()));
        let ok = self.check_value(link, member.value, collect);
        self.path.pop();
        ok
    }

    fn check_required(
        &mut self,
        names: &'v [&'static str],
        object: JsonObject<'d>,
        collect: bool,
    ) -> bool {
        let mut valid = true;
        for &name in names {
            if !object.contains_key(name) {
                valid = false;
                if !collect {
                    return false;
                }
                self.fail(Kind::Required(name), object.node());
            }
        }
        valid
    }

    fn check_object(&mut self, check: &'v Check, object: JsonObject<'d>, collect: bool) -> bool {
        let node = object.node();
        match check {
            Check::Required(names) => self.check_required(names, object, collect),
            Check::MinProperties(limit) => {
                object.len() as u64 >= count_limit(*limit).unwrap()
                    || self.reject(collect, Kind::MinProperties(*limit), node)
            }
            Check::MaxProperties(limit) => {
                object.len() as u64 <= *limit
                    || self.reject(collect, Kind::MaxProperties(*limit), node)
            }
            Check::Dependencies(dependencies) => {
                let mut valid = true;
                for (name, dependency) in dependencies.iter() {
                    if !object.contains_key(name) {
                        continue;
                    }
                    let ok = match dependency {
                        Dependency::Names(names) => {
                            let names = names.iter().filter_map(Schema::as_str).collect::<Vec<_>>();
                            let mut ok = true;
                            for name in names {
                                if !object.contains_key(name) {
                                    ok = false;
                                    if !collect {
                                        break;
                                    }
                                    self.fail(Kind::Required(name), node);
                                }
                            }
                            ok
                        }
                        Dependency::Schema(link) => self.check_link(link, node, collect),
                    };
                    if !ok {
                        valid = false;
                        if !collect {
                            return false;
                        }
                    }
                }
                valid
            }
            Check::PropertyNames(link) => {
                let mut valid = true;
                for member in object.entries() {
                    let key = member.key.node();
                    if self.check_link(link, key, false) {
                        continue;
                    }
                    valid = false;
                    if !collect {
                        return false;
                    }
                    let reasons = flatten(self.collect(link, key), &mut self.unions);
                    let name = member.key.as_str();
                    let kind = match reasons.into_iter().find_map(|failure| match failure.kind {
                        Kind::Enum(options) => Some(Ok((options, None))),
                        Kind::Reference(options, missing) => Some(Ok((options, Some(missing)))),
                        Kind::Const(_) | Kind::False | Kind::Unavailable { .. } => Some(Err(None)),
                        Kind::Pattern { pattern, message } => Some(Err(Some((pattern, message)))),
                        _ => None,
                    }) {
                        Some(Ok((options, reference))) => Kind::Name {
                            name,
                            options: Some(options),
                            reference,
                        },
                        Some(Err(None)) | None => Kind::Name {
                            name,
                            options: None,
                            reference: None,
                        },
                        Some(Err(Some((pattern, message)))) => Kind::NamePattern {
                            name,
                            pattern,
                            message,
                        },
                    };
                    self.fail_at(kind, member.value, member.key.span());
                }
                valid
            }
            _ => true,
        }
    }

    fn check_any_of(
        &mut self,
        branches: &'v [Link],
        instance: JsonNode<'d>,
        collect: bool,
    ) -> bool {
        // A branch that matches without a warning beats one that warns.
        let mut warned: Option<Vec<Failure<'v, 'd>>> = None;
        for branch in branches {
            let Some(warnings) = self.matches(branch, instance) else {
                continue;
            };
            if let Some(first) = &mut warned {
                keep_users_lacking_both(first, &warnings);
            }
            if warnings.is_empty() || warned.get_or_insert(warnings).is_empty() {
                return true;
            }
        }
        if let Some(warnings) = warned {
            self.warnings.extend(warnings);
            return true;
        }
        if self.matches_respelled(branches, instance) {
            return true;
        }
        if collect && self.error.is_none() {
            let failed = branches
                .iter()
                .map(|branch| self.collect(branch, instance))
                .collect();
            self.fail(Kind::Union(failed), instance);
        }
        false
    }

    /// Whether `instance` is a path one of `branches` lists with its extension
    /// where they list it without, or the other way around.
    fn matches_respelled(&mut self, branches: &'v [Link], instance: JsonNode<'d>) -> bool {
        let Some(text) = instance.text() else {
            return false;
        };
        let Some(path) = branches
            .iter()
            .find_map(|branch| self.follow(branch).path())
        else {
            return false;
        };
        path.respelled(text).into_iter().any(|text| {
            let document = JsonDocument::parse(Value::from(text).to_string());
            let mut run = Run::new(self.validator, self.environment);
            let matches = document.root().is_some_and(|value| {
                branches
                    .iter()
                    .any(|branch| run.check_link(branch, value, false))
            });
            if run.error.is_some() {
                self.error = run.error;
            }
            matches
        })
    }

    /// The arms of `switch` whose condition `instance` meets apply their
    /// `then`, the others their `else`, as each `if` would.
    fn check_switch(&mut self, switch: &'v Switch, instance: JsonNode<'d>, collect: bool) -> bool {
        // An absent (or still typed) property meets every condition, as does
        // a value that is not an object.
        let value = instance
            .as_object()
            .and_then(|object| object.get(switch.property))
            .filter(|value| value.kind() != JsonKind::Missing);
        let Some(value) = value else {
            return self.apply_arms(switch, |_| true, instance, collect);
        };
        let matched: &[u32] = value.text().map_or(&[], |text| switch.get(text));
        if !switch.otherwise {
            let mut valid = true;
            for &arm in matched {
                if let Some(then) = &switch.arms[arm as usize].then {
                    if !self.check_link(then, instance, collect) {
                        valid = false;
                        if !collect || self.error.is_some() {
                            return false;
                        }
                    }
                }
            }
            return valid;
        }
        self.apply_arms(
            switch,
            |arm| matched.binary_search(&(arm as u32)).is_ok(),
            instance,
            collect,
        )
    }

    fn apply_arms(
        &mut self,
        switch: &'v Switch,
        meets: impl Fn(usize) -> bool,
        instance: JsonNode<'d>,
        collect: bool,
    ) -> bool {
        let mut valid = true;
        for (arm, conditional) in switch.arms.iter().enumerate() {
            let branch = if meets(arm) {
                &conditional.then
            } else {
                &conditional.otherwise
            };
            if let Some(branch) = branch {
                if !self.check_link(branch, instance, collect) {
                    valid = false;
                    if !collect || self.error.is_some() {
                        return false;
                    }
                }
            }
        }
        valid
    }

    fn check_one_of(
        &mut self,
        branches: &'v [Link],
        instance: JsonNode<'d>,
        collect: bool,
    ) -> bool {
        let mut matched = None;
        for branch in branches {
            if let Some(warnings) = self.matches(branch, instance) {
                if matched.is_some() {
                    return self.reject(collect, Kind::Ambiguous, instance);
                }
                matched = Some(warnings);
            }
        }
        match matched {
            Some(warnings) => {
                self.warnings.extend(warnings);
                true
            }
            None => self.check_any_of(branches, instance, collect),
        }
    }
}

/// Compiled nodes and reference targets of bundled chunks, which read the
/// same for every validator in the process. Bundled chunks are never
/// dropped, so what is compiled from them is kept for the process too:
/// bounded by the bundle, and paid once however many validators, contexts
/// and `format_version`s reach a node.
mod shared {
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
}

/// A keyword of a schema object.
#[inline]
pub(super) fn schema_keyword<'v>(schema: Object<'v>, name: &str) -> Option<Schema<'v>> {
    schema.get(name)
}

/// The one region in which a document differs from its previous version.
/// Nodes are numbered in source order, so a value that ends before the
/// region keeps its number, and one that starts after it shifts by the
/// difference in node count. A pairing is trusted only when the previous
/// node has the same kind, shifted span and subtree size: an edit that
/// reparses the rest of the file (an unclosed quote) breaks those.
struct Edit<'v> {
    previous: &'v JsonDocument,
    /// Bytes both sources start with.
    prefix: u32,
    /// Where the common suffix starts in the current source.
    suffix: u32,
    bytes: i64,
    nodes: i64,
}

impl<'v> Edit<'v> {
    fn between(current: &JsonDocument, previous: &'v JsonDocument) -> Option<Self> {
        let (now, before) = (current.source().as_bytes(), previous.source().as_bytes());
        let shortest = now.len().min(before.len());
        let prefix = common_prefix(now, before);
        let suffix = common_suffix(&now[prefix..], &before[prefix.min(before.len())..])
            .min(shortest - prefix);
        Some(Self {
            previous,
            prefix: u32::try_from(prefix).ok()?,
            suffix: u32::try_from(now.len() - suffix).ok()?,
            bytes: before.len() as i64 - now.len() as i64,
            nodes: previous.node_count() as i64 - current.node_count() as i64,
        })
    }

    /// The previous document's node index for `value`, when unchanged.
    #[inline]
    fn previous(&self, value: JsonNode<'_>) -> Option<usize> {
        let span = value.span();
        let id = value.id().index() as i64;
        let (id, start) = if span.end <= self.prefix {
            (id, span.start as i64)
        } else if span.start >= self.suffix {
            (id + self.nodes, span.start as i64 + self.bytes)
        } else {
            return None;
        };
        let id = usize::try_from(id)
            .ok()
            .filter(|id| *id < self.previous.node_count())?;
        let candidate = self.previous.node(salp_json::NodeId::from_usize(id));
        (candidate.kind() == value.kind()
            && candidate.span().start as i64 == start
            && candidate.span().len() == span.len()
            && candidate.subtree_len() == value.subtree_len())
        .then_some(id)
    }
}

/// Leading bytes `a` and `b` share, compared 32 at a time.
fn common_prefix(a: &[u8], b: &[u8]) -> usize {
    let shortest = a.len().min(b.len());
    let mut same = 0;
    while same + 32 <= shortest && a[same..same + 32] == b[same..same + 32] {
        same += 32;
    }
    same + a[same..shortest]
        .iter()
        .zip(&b[same..shortest])
        .take_while(|(a, b)| a == b)
        .count()
}

/// Trailing bytes `a` and `b` share, compared 32 at a time.
fn common_suffix(a: &[u8], b: &[u8]) -> usize {
    let shortest = a.len().min(b.len());
    let (a, b) = (&a[a.len() - shortest..], &b[b.len() - shortest..]);
    let mut same = 0;
    while same + 32 <= shortest
        && a[shortest - same - 32..shortest - same] == b[shortest - same - 32..shortest - same]
    {
        same += 32;
    }
    same + a[..shortest - same]
        .iter()
        .rev()
        .zip(b[..shortest - same].iter().rev())
        .take_while(|(a, b)| a == b)
        .count()
}

/// The document key and decoded pointer `reference`, written in document
/// `base`, points at.
fn locate(base: &str, reference: &str) -> Option<(String, String)> {
    let (key, pointer) = super::resolve_schema_reference_with_pointer(base, reference)?;
    let pointer = pointer.map_or_else(String::new, |pointer| percent_decode(&pointer));
    Some((key, pointer))
}

/// `reference` within `root`, for validators without a schema catalog.
fn resolve_local<'v>(root: Schema<'v>, reference: &str) -> Option<Schema<'v>> {
    let fragment = reference.strip_prefix('#')?;
    root.pointer(&percent_decode(fragment))
}

fn percent_decode(text: &str) -> String {
    if !text.contains('%') {
        return text.to_owned();
    }
    let bytes = text.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        let hex = |offset: usize| {
            bytes
                .get(index + offset)
                .and_then(|byte| (*byte as char).to_digit(16))
        };
        match (bytes[index], hex(1), hex(2)) {
            (b'%', Some(high), Some(low)) => {
                decoded.push((high * 16 + low) as u8);
                index += 3;
            }
            (byte, ..) => {
                decoded.push(byte);
                index += 1;
            }
        }
    }
    String::from_utf8(decoded).unwrap_or_else(|_| text.to_owned())
}

/// JSON equality with a schema literal; property names compare as strings.
fn equals(node: JsonNode<'_>, expected: Schema<'_>) -> bool {
    match node.kind() {
        JsonKind::Key => expected.as_str() == node.text(),
        _ => crate::schema_ir::instance_equals(node, expected),
    }
}

// A count larger than u64::MAX exceeds every possible instance size.
// Keep the original minimum for diagnostics even when the comparison saturates.
fn count_limit(value: Schema<'_>) -> Option<u64> {
    value.as_u64().or_else(|| {
        value
            .as_f64()
            .filter(|n| *n >= 0.0 && n.fract() == 0.0)
            .map(|n| n as u64)
    })
}

fn minimum_count(limit: Schema<'_>, noun: &str) -> String {
    let n = count_limit(limit).unwrap();
    if n == u64::MAX {
        return match noun {
            "property" => format!("{limit} properties"),
            _ => format!("{limit} {noun}s"),
        };
    }
    count(n, noun)
}

fn is_multiple(instance: JsonNode<'_>, limit: Schema<'_>) -> bool {
    if instance.is_integer_literal() {
        if let Some(divisor) = limit.as_u64() {
            if let Some(value) = instance
                .as_i64()
                .map(i64::unsigned_abs)
                .or_else(|| instance.as_u64())
            {
                return value % divisor == 0;
            }
        }
    }
    !instance.is_number()
        || limit
            .as_number()
            .is_some_and(|divisor| instance.is_multiple_of(&divisor))
}

/// Draft 7 asserts formats. Bundled schemas use `uri` (and the unknown
/// `color-hex`, which is ignored), so only `uri` is checked.
fn format_matches(format: &str, text: &str) -> bool {
    match format {
        "uri" => text.split_once(':').is_some_and(|(scheme, rest)| {
            let mut chars = scheme.chars();
            chars
                .next()
                .is_some_and(|first| first.is_ascii_alphabetic())
                && chars.all(|char| char.is_ascii_alphanumeric() || matches!(char, '+' | '-' | '.'))
                && !rest.chars().any(char::is_whitespace)
        }),
        _ => true,
    }
}

/// A set of JSON Schema type names.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Types(u8);

impl Types {
    const NAMES: [&'static str; 7] = [
        "object", "array", "string", "number", "integer", "boolean", "null",
    ];

    fn named(name: &str) -> Self {
        Types(match name {
            "object" => 1,
            "array" => 2,
            "string" => 4,
            "number" => 8,
            "integer" => 16,
            "boolean" => 32,
            "null" => 64,
            _ => 0,
        })
    }

    fn has(self, name: &str) -> bool {
        self.0 & Self::named(name).0 != 0
    }

    fn matches(self, node: JsonNode<'_>) -> bool {
        let bits = self.0;
        match node.kind() {
            JsonKind::Object => bits & 1 != 0,
            JsonKind::Array => bits & 2 != 0,
            JsonKind::String | JsonKind::Key => bits & 4 != 0,
            JsonKind::Number => {
                bits & 8 != 0 || (bits & 16 != 0 && salp_json::JsonRead::is_integer(node))
            }
            JsonKind::True | JsonKind::False => bits & 32 != 0,
            JsonKind::Null | JsonKind::Missing => bits & 64 != 0,
        }
    }

    /// Names to offer, omitting the narrower integer when number is allowed.
    fn names(self) -> impl Iterator<Item = &'static str> {
        Self::NAMES
            .into_iter()
            .filter(move |name| self.has(name) && !(*name == "integer" && self.has("number")))
    }
}

/// Allowed values, borrowed from the schema where possible.
enum Options<'v> {
    Values(Array<'v>),
    References(Arc<Vec<String>>),
    /// Distinct alternatives from tied union branches.
    Merged(Arc<UnionOptions<'v>>),
    Single(Schema<'v>),
}

impl Options<'_> {
    fn len(&self) -> usize {
        match self {
            Self::Single(_) => 1,
            Self::Values(values) => values.len(),
            Self::References(values) => values.len(),
            Self::Merged(values) => values.order.len(),
        }
    }

    fn value(&self, index: usize) -> Value {
        match self {
            Self::Single(value) => value.to_value(),
            Self::Values(values) => values.get(index).map_or(Value::Null, Schema::to_value),
            Self::Merged(values) => {
                let (part, at) = values.order[index];
                values.parts[part as usize].value(at as usize)
            }
            Self::References(values) => Value::String(values[index].clone()),
        }
    }

    fn text(&self, index: usize) -> Option<&str> {
        match self {
            Self::Single(value) => value.as_str(),
            Self::Values(values) => values.get(index).and_then(Schema::as_str),
            Self::Merged(values) => {
                let (part, at) = values.order[index];
                values.parts[part as usize].text(at as usize)
            }
            Self::References(values) => Some(&values[index]),
        }
    }

    fn display(&self, index: usize) -> String {
        match self.text(index) {
            Some(text) => Value::String(text.to_owned()).to_string(),
            None => self.value(index).to_string(),
        }
    }

    fn same_source(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Single(a), Self::Single(b)) => a.id() == b.id(),
            (Self::Values(a), Self::Values(b)) => a.node().id() == b.node().id(),
            (Self::References(a), Self::References(b)) => Arc::ptr_eq(a, b),
            (Self::Merged(a), Self::Merged(b)) => Arc::ptr_eq(a, b),
            _ => false,
        }
    }
}

/// Keep the first occurrence of each option in branch order. A reference
/// alongside a vanilla enum can have thousands of alternatives. Borrow their
/// strings for deduplication and materialize only the selected fixes.
struct UnionOptions<'v> {
    parts: Vec<Options<'v>>,
    /// Branch and position within it.
    order: Vec<(u32, u32)>,
}

impl<'v> UnionOptions<'v> {
    fn new(parts: Vec<Options<'v>>) -> Self {
        use std::collections::HashSet;
        let total: usize = parts.iter().map(Options::len).sum();
        assert!(u32::try_from(total.max(parts.len())).is_ok());
        let mut order = Vec::with_capacity(total);
        let mut strings = HashSet::with_capacity(total);
        // Keep the previous JSON spelling comparison for non-string values.
        // A numeric 1 and the string "1" are separate choices.
        let mut other = HashSet::new();
        for (branch, part) in parts.iter().enumerate() {
            for at in 0..part.len() {
                let first = match part.text(at) {
                    Some(text) => strings.insert(text),
                    None => other.insert(part.value(at).to_string()),
                };
                if first {
                    order.push((branch as u32, at as u32));
                }
            }
        }
        Self { parts, order }
    }
}

/// One validation can report the same union at many array items or keys.
/// Compare the actual lists in branch order, not the schema location alone:
/// a reference can have different owners in the same file.
#[derive(Default)]
struct Unions<'v>(Vec<Arc<UnionOptions<'v>>>);

impl<'v> Unions<'v> {
    fn merge(&mut self, parts: Vec<Options<'v>>) -> Options<'v> {
        if let Some(values) = self.0.iter().find(|seen| {
            seen.parts.len() == parts.len()
                && seen.parts.iter().zip(&parts).all(|(a, b)| a.same_source(b))
        }) {
            return Options::Merged(Arc::clone(values));
        }
        let values = Arc::new(UnionOptions::new(parts));
        self.0.push(Arc::clone(&values));
        Options::Merged(values)
    }
}

enum Kind<'v, 'd> {
    False,
    /// See [`Node::Unavailable`]; a member declared `false` is
    /// [`Kind::Forbidden`]. `matches` says that the value is right otherwise.
    Unavailable {
        matches: bool,
    },
    Type(Types),
    Enum(Options<'v>),
    /// Not among the names the project defines, nor the options beside them.
    Reference(Options<'v>, Missing<'v>),
    Const(Schema<'v>),
    Required(&'v str),
    /// A member the object's schema does not declare, and those it does.
    Unknown {
        name: &'d str,
        known: Option<Object<'v>>,
    },
    /// A member the object's schema declares as `false`.
    Forbidden(&'d str),
    /// A name `propertyNames` rejects, and those it allows if it lists them.
    Name {
        name: &'d str,
        options: Option<Options<'v>>,
        /// Set when the project's own names are among the options.
        reference: Option<Missing<'v>>,
    },
    NamePattern {
        name: &'d str,
        pattern: &'v str,
        message: Option<&'v str>,
    },
    Minimum {
        limit: Schema<'v>,
        exclusive: bool,
    },
    Maximum {
        limit: Schema<'v>,
        exclusive: bool,
    },
    MultipleOf(Schema<'v>),
    MinLength(Schema<'v>),
    MaxLength(u64),
    /// The pattern and the schema's `patternErrorMessage`.
    Pattern {
        pattern: &'v str,
        message: Option<&'v str>,
    },
    Format(&'v str),
    MinItems(Schema<'v>),
    MaxItems(u64),
    UniqueItems,
    Contains,
    MinProperties(Schema<'v>),
    MaxProperties(u64),
    Not,
    /// The bound and the document's `format_version`, which it excludes.
    FormatVersion(FormatRequirement, Option<&'v str>),
    /// The schema's `deprecationMessage`.
    Deprecated(&'v str),
    /// A name that some of the files using the `definition` it is in have, and
    /// the users that don't.
    Unshared {
        name: &'d str,
        definition: &'d str,
        users: Vec<String>,
    },
    /// The schema's `deprecationMessage` and the document's `format_version`.
    Removed(Option<&'v str>, &'v str),
    /// Every branch failed, with each branch's failures.
    Union(Vec<Vec<Failure<'v, 'd>>>),
    /// Several `oneOf` branches matched.
    Ambiguous,
    /// Checking stopped at the depth limit; what lies below is unchecked.
    Stopped,
}

/// What it means that nothing defines a name.
#[derive(Clone, Copy, Default)]
struct Missing<'v> {
    /// Something Salp cannot see may define it.
    unseen: bool,
    /// The `salp.check.definedElsewhere` list for it.
    declare: Option<&'v str>,
    /// What the reference writes before the name.
    prefix: Option<&'v str>,
}

impl<'v> Missing<'v> {
    fn of(query: &'v IndexQuery) -> Self {
        Self {
            unseen: query.check == Some(ReferenceCheck::Declared),
            declare: query.declare.as_deref(),
            prefix: query.prefix.as_deref(),
        }
    }

    /// A name that may be of either kind: the more lenient of the two.
    fn or(self, other: Self) -> Self {
        let (first, second) = if other.unseen && !self.unseen {
            (other, self)
        } else {
            (self, other)
        };
        Self {
            unseen: first.unseen,
            declare: first.declare.or(second.declare),
            prefix: first.prefix.or(second.prefix),
        }
    }
}

struct Failure<'v, 'd> {
    kind: Kind<'v, 'd>,
    node: JsonNode<'d>,
    span: Span,
    path: Box<[Segment<'d>]>,
}

/// Concrete failures, with each union replaced by the failures of the branch
/// that came closest to matching.
fn flatten<'v, 'd>(
    failures: Vec<Failure<'v, 'd>>,
    unions: &mut Unions<'v>,
) -> Vec<Failure<'v, 'd>> {
    let mut output = Vec::with_capacity(failures.len());
    for failure in failures {
        match failure.kind {
            Kind::Union(branches) => output.extend(closest_branch(
                unions,
                branches,
                failure.node,
                failure.span,
                failure.path,
            )),
            _ => output.push(failure),
        }
    }
    output
}

fn closest_branch<'v, 'd>(
    unions: &mut Unions<'v>,
    branches: Vec<Vec<Failure<'v, 'd>>>,
    node: JsonNode<'d>,
    span: Span,
    path: Box<[Segment<'d>]>,
) -> Vec<Failure<'v, 'd>> {
    let depth = path.len();
    let mut branches: Vec<Vec<Failure<'v, 'd>>> = branches
        .into_iter()
        .map(|failures| flatten(failures, unions))
        .filter(|failures| !failures.is_empty())
        .collect();
    let at_union = |failure: &Failure<'_, '_>| failure.path.len() == depth;
    // A branch a version or experiment excludes is the closest when the value
    // matched it otherwise, and offers nothing here when not.
    let gated = |failure: &Failure<'_, '_>| {
        at_union(failure)
            && matches!(
                failure.kind,
                Kind::FormatVersion(..) | Kind::Unavailable { .. }
            )
    };
    let only_gated = |failure: &Failure<'_, '_>| {
        gated(failure) && !matches!(failure.kind, Kind::Unavailable { matches: false })
    };
    if let Some(index) = branches
        .iter()
        .position(|failures| failures.iter().all(only_gated))
    {
        return branches.swap_remove(index);
    }
    if branches.iter().any(|failures| !failures.iter().any(gated)) {
        branches.retain(|failures| !failures.iter().any(gated));
    }
    // Every branch wants another type here: one type error naming them all.
    if !branches.is_empty()
        && branches.iter().all(|failures| {
            failures
                .iter()
                .any(|failure| at_union(failure) && matches!(failure.kind, Kind::Type(_)))
        })
    {
        let types = branches
            .iter()
            .flatten()
            .filter_map(|failure| match failure.kind {
                Kind::Type(types) if at_union(failure) => Some(types.0),
                _ => None,
            })
            .fold(0, |all, types| all | types);
        return vec![Failure {
            kind: Kind::Type(Types(types)),
            node,
            span,
            path,
        }];
    }
    // A branch that failed only deeper inside the value matched more of it;
    // a type mismatch matched less than any other failure at the same depth.
    let rank = |failures: &Vec<Failure<'_, '_>>| {
        let shallowest = failures
            .iter()
            .map(|failure| failure.path.len())
            .min()
            .unwrap_or(0);
        let mistyped = failures.iter().any(|failure| {
            failure.path.len() == shallowest && matches!(failure.kind, Kind::Type(_))
        });
        (shallowest, !mistyped, std::cmp::Reverse(failures.len()))
    };
    let Some(best) = branches.iter().map(rank).max() else {
        return vec![Failure {
            kind: Kind::Union(Vec::new()),
            node,
            span,
            path,
        }];
    };
    let mut tied = branches.iter().filter(|failures| rank(failures) == best);
    // Branches that each allow other values here: one list of all of them.
    let single_value = |failures: &Vec<Failure<'_, '_>>| {
        failures.len() == 1
            && matches!(
                failures[0].kind,
                Kind::Enum(_) | Kind::Reference(..) | Kind::Const(_)
            )
    };
    if tied.clone().count() > 1 && tied.clone().all(single_value) {
        let first = tied.next().expect("tied branches")[0].path.clone();
        if tied.all(|failures| failures[0].path == first) {
            let mut parts = Vec::new();
            let mut location = None;
            let mut reference: Option<Missing<'_>> = None;
            for failures in branches
                .iter_mut()
                .filter(|failures| rank(failures) == best)
            {
                let failure = failures.pop().expect("one failure");
                let values = match failure.kind {
                    Kind::Enum(options) => options,
                    Kind::Reference(options, missing) => {
                        reference = Some(reference.map_or(missing, |known| known.or(missing)));
                        options
                    }
                    Kind::Const(value) => Options::Single(value),
                    _ => unreachable!(),
                };
                parts.push(values);
                location.get_or_insert((failure.node, failure.span, failure.path));
            }
            let merged = unions.merge(parts);
            let (node, span, path) = location.expect("merged location");
            return vec![Failure {
                kind: match reference {
                    Some(missing) => Kind::Reference(merged, missing),
                    None => Kind::Enum(merged),
                },
                node,
                span,
                path,
            }];
        }
    }
    let index = branches
        .iter()
        .position(|failures| rank(failures) == best)
        .expect("best branch");
    // Vanilla's names are often listed beside a reference to the project's.
    let references = branches
        .iter()
        .filter(|failures| rank(failures) == best)
        .flatten()
        .filter_map(|failure| match failure.kind {
            Kind::Reference(_, missing) => Some((failure.path.clone(), missing)),
            _ => None,
        })
        .collect::<Vec<_>>();
    let mut chosen = branches.swap_remove(index);
    for failure in &mut chosen {
        let missing = references
            .iter()
            .filter(|(path, _)| *path == failure.path)
            .map(|(_, missing)| *missing)
            .reduce(Missing::or);
        if let Some(missing) = missing {
            failure.kind = match std::mem::replace(&mut failure.kind, Kind::False) {
                Kind::Enum(options) | Kind::Reference(options, _) => {
                    Kind::Reference(options, missing)
                }
                Kind::Const(value) => Kind::Reference(Options::Single(value), missing),
                kind => kind,
            };
        }
    }
    chosen
}

impl PartialEq for Segment<'_> {
    fn eq(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Key(a, _), Self::Key(b, _)) => a == b,
            (Self::Index(a), Self::Index(b)) => a == b,
            _ => false,
        }
    }
}

/// Leaves in `first` only the users that lack a name by `second` too: each
/// branch of a union looks in another place, and one that has it is enough.
fn keep_users_lacking_both(first: &mut Vec<Failure<'_, '_>>, second: &[Failure<'_, '_>]) {
    let mut others = second.iter().filter_map(|failure| match &failure.kind {
        Kind::Unshared { users, .. } => Some(users),
        _ => None,
    });
    let Some(others) = others.next() else {
        return;
    };
    first.retain_mut(|failure| match &mut failure.kind {
        Kind::Unshared { users, .. } => {
            users.retain(|user| others.binary_search(user).is_ok());
            !users.is_empty()
        }
        _ => true,
    });
}

impl Failure<'_, '_> {
    fn is_unshared(&self) -> bool {
        matches!(self.kind, Kind::Unshared { .. })
    }

    fn pointer(&self) -> String {
        let mut pointer = String::new();
        for segment in self.path.iter() {
            pointer.push('/');
            match segment {
                Segment::Key(key, _) => {
                    pointer.push_str(&salp_json::escape_pointer_segment_cow(key))
                }
                Segment::Index(index) => {
                    let _ = write!(pointer, "{index}");
                }
            }
        }
        pointer
    }

    /// The instance as messages quote it.
    fn found(&self) -> String {
        describe(self.node)
    }

    fn diagnostic(self) -> BedrockSchemaDiagnostic {
        let pointer = self.pointer();
        let found = self.found();
        let node_span = self.node.span();
        let pointer_span = match self.kind {
            Kind::Unknown { .. }
            | Kind::Forbidden(_)
            | Kind::Name { .. }
            | Kind::NamePattern { .. }
            | Kind::Unshared { .. } => self.span,
            _ => match self.path.last() {
                Some(Segment::Key(_, key_span)) => *key_span,
                _ => {
                    if self.node.is_object() || self.node.is_array() {
                        Span::new(node_span.start, node_span.start + 1)
                    } else {
                        node_span
                    }
                }
            },
        };
        let existing_target = Some(BedrockSchemaFixTarget::Existing {
            key_start: pointer_span.start,
            value: node_span,
        });
        let (code, message, fixes): (&str, String, Vec<BedrockSchemaFix>) = match &self.kind {
            Kind::False => (
                "validation",
                "This value is not allowed here.".into(),
                Vec::new(),
            ),
            Kind::Unavailable { .. } => (
                "unavailable",
                "This is not available with the project's `targetVersion` and experiments.".into(),
                Vec::new(),
            ),
            Kind::Type(types) => {
                let names = types.names().collect::<Vec<_>>();
                // An object or nothing replaces the value, and every other type keeps its meaning.
                let (keeping, replacing): (Vec<_>, Vec<_>) = names
                    .iter()
                    .partition(|name| !matches!(**name, "object" | "null"));
                let fixes = keeping
                    .into_iter()
                    .chain(replacing)
                    .filter_map(|name| super::convert_value(self.node, name))
                    .take(MAX_SCHEMA_FIXES)
                    .map(|value| super::set_fix(&pointer, value, existing_target))
                    .collect();
                (
                    "type",
                    format!(
                        "Expected {}, found {}.",
                        list(&names, "or"),
                        a_kind(self.node)
                    ),
                    fixes,
                )
            }
            // The closest spelling of a too new version is an unrelated one.
            Kind::Enum(options) if newest_below(options, self.node).is_some() => {
                let newest = newest_below(options, self.node).unwrap_or_default();
                (
                    "newer-version",
                    format!("Expected a version up to `{newest}`; found {found}."),
                    vec![super::set_fix(&pointer, newest.into(), existing_target)],
                )
            }
            Kind::Reference(options, missing) if missing.unseen => (
                "undeclared",
                did_you_mean(
                    format!("Nothing in this project defines {found}."),
                    suggestion(options, self.node.text().unwrap_or_default()),
                ),
                closest(options, self.node.text())
                    .into_iter()
                    .map(|value| super::set_fix(&pointer, value, existing_target))
                    .collect(),
            ),
            Kind::Reference(options, _) if options.len() == 0 => (
                "reference",
                format!("{found} is not defined in this project."),
                Vec::new(),
            ),
            Kind::Enum(options) | Kind::Reference(options, _) => {
                let mut message =
                    format!("Expected one of {}; found {found}.", options_text(options));
                let current = self.node.text();
                message = did_you_mean(
                    message,
                    current.and_then(|current| suggestion(options, current)),
                );
                let fixes = closest(options, current)
                    .into_iter()
                    .map(|value| super::set_fix(&pointer, value, existing_target))
                    .collect();
                let code = if matches!(self.kind, Kind::Reference(..)) {
                    "reference"
                } else {
                    "enum"
                };
                (code, message, fixes)
            }
            Kind::Const(expected) => (
                "enum",
                format!("Expected {expected}; found {found}."),
                vec![super::set_fix(
                    &pointer,
                    expected.to_value(),
                    existing_target,
                )],
            ),
            Kind::Required(name) => (
                "required",
                format!("Missing required property `{name}`."),
                vec![BedrockSchemaFix {
                    title: format!("Add `{name}`"),
                    pointer: format!("{pointer}/{}", salp_json::escape_pointer_segment(name)),
                    // Editors fill in the property's starter value.
                    value: Some(Value::Null),
                    rename: None,
                    target: Some(BedrockSchemaFixTarget::InsertInto { parent: node_span }),
                }],
            ),
            Kind::Unknown { name, known } => {
                let known = known.iter().flat_map(|properties| properties.keys());
                let suggestion = suggest(name, known);
                (
                    "unknown-property",
                    did_you_mean(format!("Unknown property `{name}`."), suggestion),
                    name_fixes(&pointer, name, suggestion, existing_target),
                )
            }
            Kind::Forbidden(name) => (
                "forbidden-property",
                format!("Property `{name}` is not allowed here."),
                vec![remove_fix(&pointer, name, existing_target)],
            ),
            Kind::Name {
                name,
                options,
                reference,
            } => {
                let suggestion = options
                    .as_ref()
                    .and_then(|options| suggestion(options, name));
                (
                    match reference {
                        Some(missing) if missing.unseen => "undeclared",
                        Some(_) => "reference-name",
                        None => "property-name",
                    },
                    did_you_mean(
                        format!("Property name `{name}` is not allowed here."),
                        suggestion,
                    ),
                    name_fixes(&pointer, name, suggestion, existing_target),
                )
            }
            Kind::NamePattern {
                name,
                pattern,
                message,
            } => (
                "property-name",
                match message {
                    Some(message) => format!("`{name}` is not a valid name. {message}"),
                    None => format!("Property name `{name}` must match `{pattern}`."),
                },
                vec![remove_fix(&pointer, name, existing_target)],
            ),
            Kind::Minimum { limit, exclusive } => (
                "validation",
                format!(
                    "Expected a number {} {limit}; found {found}.",
                    if *exclusive {
                        "greater than"
                    } else {
                        "of at least"
                    }
                ),
                (!exclusive)
                    .then(|| super::set_fix(&pointer, limit.to_value(), existing_target))
                    .into_iter()
                    .collect(),
            ),
            Kind::Maximum { limit, exclusive } => (
                "validation",
                format!(
                    "Expected a number {} {limit}; found {found}.",
                    if *exclusive {
                        "less than"
                    } else {
                        "of at most"
                    }
                ),
                (!exclusive)
                    .then(|| super::set_fix(&pointer, limit.to_value(), existing_target))
                    .into_iter()
                    .collect(),
            ),
            Kind::MultipleOf(multiple) => (
                "validation",
                format!("Expected a multiple of {multiple}; found {found}."),
                Vec::new(),
            ),
            Kind::MinLength(limit) => (
                "validation",
                format!(
                    "Expected at least {}; found {found}.",
                    minimum_count(*limit, "character")
                ),
                Vec::new(),
            ),
            Kind::MaxLength(limit) => (
                "validation",
                format!(
                    "Expected at most {}; found {found}.",
                    count(*limit, "character")
                ),
                Vec::new(),
            ),
            Kind::Pattern { pattern, message } => (
                "validation",
                match message {
                    Some(message) => format!("{found} is not valid here. {message}"),
                    None => format!("Expected a string matching `{pattern}`; found {found}."),
                },
                Vec::new(),
            ),
            Kind::Format(format) => (
                "validation",
                format!("Expected a valid {format}; found {found}."),
                Vec::new(),
            ),
            Kind::MinItems(limit) => (
                "validation",
                format!(
                    "Expected at least {}; found {}.",
                    minimum_count(*limit, "item"),
                    self.node.as_array().map_or(0, JsonArray::len)
                ),
                Vec::new(),
            ),
            Kind::MaxItems(limit) => (
                "validation",
                format!(
                    "Expected at most {}; found {}.",
                    count(*limit, "item"),
                    self.node.as_array().map_or(0, JsonArray::len)
                ),
                Vec::new(),
            ),
            Kind::UniqueItems => (
                "validation",
                "Array items must be unique.".into(),
                Vec::new(),
            ),
            Kind::Contains => (
                "validation",
                "No item in this array has the required form.".into(),
                Vec::new(),
            ),
            Kind::MinProperties(limit) => (
                "validation",
                format!(
                    "Expected at least {}; found {}.",
                    minimum_count(*limit, "property"),
                    self.node.as_object().map_or(0, JsonObject::len)
                ),
                Vec::new(),
            ),
            Kind::MaxProperties(limit) => (
                "validation",
                format!(
                    "Expected at most {}; found {}.",
                    count(*limit, "property"),
                    self.node.as_object().map_or(0, JsonObject::len)
                ),
                Vec::new(),
            ),
            Kind::Not => (
                "validation",
                "This value has a form that is not allowed here.".into(),
                Vec::new(),
            ),
            Kind::FormatVersion(requirement, version) => {
                let actual = match version {
                    Some(version) => format!("this file uses {version}"),
                    None => "this file has no format version".into(),
                };
                (
                    "format-version",
                    format!("This requires `format_version` {requirement}; {actual}."),
                    Vec::new(),
                )
            }
            Kind::Deprecated(message) => ("deprecated", (*message).into(), Vec::new()),
            Kind::Unshared {
                name,
                definition,
                users,
            } => (
                "unshared",
                format!(
                    "`{name}` is missing from {}, which also {} `{definition}`.",
                    some_of(
                        &users
                            .iter()
                            .map(|user| format!("`{user}`"))
                            .collect::<Vec<_>>()
                    ),
                    if users.len() == 1 { "uses" } else { "use" }
                ),
                Vec::new(),
            ),
            Kind::Removed(message, version) => {
                let name = match self.path.last() {
                    Some(Segment::Key(name, _)) => Some(*name),
                    _ => None,
                };
                let subject = name.map_or_else(|| "This value".into(), |name| format!("`{name}`"));
                let mut text = format!("{subject} is not supported in `format_version` {version}.");
                if let Some(message) = message {
                    let _ = write!(text, " {message}");
                }
                let fixes = name
                    .map(|name| BedrockSchemaFix {
                        title: format!("Remove `{name}`"),
                        pointer: pointer.clone(),
                        value: None,
                        rename: None,
                        target: existing_target,
                    })
                    .into_iter()
                    .collect();
                ("removed", text, fixes)
            }
            Kind::Union(_) => (
                "union",
                "Value does not match any allowed schema form.".into(),
                Vec::new(),
            ),
            Kind::Ambiguous => (
                "union",
                "Value matches more than one allowed schema form.".into(),
                Vec::new(),
            ),
            Kind::Stopped => (
                "validation-limit",
                format!(
                    "Validation stopped here: the schema nests more than {MAX_DEPTH} levels, \
                     likely through a reference cycle. This value was not checked."
                ),
                Vec::new(),
            ),
        };
        let missing = match self.kind {
            Kind::Reference(_, missing) => self.node.text().map(|name| (name, missing)),
            Kind::Name {
                name,
                reference: Some(missing),
                ..
            } => Some((name, missing)),
            _ => None,
        };
        let declare = missing.and_then(|(name, missing)| {
            Some(UndeclaredName {
                list: missing.declare?.to_owned(),
                name: missing
                    .prefix
                    .and_then(|prefix| name.strip_prefix(prefix))
                    .unwrap_or(name)
                    .to_owned(),
            })
        });
        let unseen = missing.is_some_and(|(_, missing)| missing.unseen);
        BedrockSchemaDiagnostic {
            declare,
            accepts_string: matches!(self.kind, Kind::Type(types) if types.names().any(|name| name == "string")),
            severity: if unseen
                || matches!(
                    self.kind,
                    Kind::Stopped | Kind::Deprecated(_) | Kind::Unshared { .. }
                ) {
                Severity::Warning
            } else {
                Severity::Error
            },
            help: match self.kind {
                Kind::FormatVersion(FormatRequirement::Beta, _) => {
                    "Use `beta` as the file's `format_version`, or remove this value."
                }
                _ => help(code),
            }
            .into(),
            code: code.into(),
            instance_path: pointer,
            message,
            fixes,
            span: Some(self.span),
            pointer_span: Some(pointer_span),
        }
    }
}

/// The option `name` is probably a misspelling of.
fn suggestion<'o>(options: &'o Options<'_>, name: &str) -> Option<&'o str> {
    suggest(
        name,
        (0..options.len()).filter_map(|index| options.text(index)),
    )
}

/// `message`, naming the `suggestion` if there is one.
pub(super) fn did_you_mean(mut message: String, suggestion: Option<&str>) -> String {
    if let Some(suggestion) = suggestion {
        let _ = write!(message, " Did you mean `{suggestion}`?");
    }
    message
}

/// Fixes for a property whose name isn't accepted: the `suggestion` first.
fn name_fixes(
    pointer: &str,
    name: &str,
    suggestion: Option<&str>,
    target: Option<BedrockSchemaFixTarget>,
) -> Vec<BedrockSchemaFix> {
    suggestion
        .map(|suggestion| super::rename_fix(pointer, name, suggestion, target))
        .into_iter()
        .chain([remove_fix(pointer, name, target)])
        .collect()
}

fn remove_fix(
    pointer: &str,
    name: &str,
    target: Option<BedrockSchemaFixTarget>,
) -> BedrockSchemaFix {
    BedrockSchemaFix {
        title: format!("Remove `{name}`"),
        pointer: format!("{pointer}/{}", salp_json::escape_pointer_segment(name)),
        value: None,
        rename: None,
        target,
    }
}

/// What to do about a name only something Salp cannot see may define.
pub const UNDECLARED_HELP: &str = "Check the spelling. If a script or another add-on defines it, list it in `salp.check.definedElsewhere` in config.json.";

pub(super) fn help(code: &str) -> &'static str {
    match code {
        "unknown-property" => "Remove or rename the unsupported property.",
        "forbidden-property" => "Remove this property.",
        "property-name" => "Rename or remove this property.",
        "reference" | "reference-name" => "Check the spelling, or add what this name refers to.",
        "undeclared" => UNDECLARED_HELP,
        "unshared" => {
            "Add the name there too. If it is never needed there, ignore this or turn the rule off."
        }
        "unavailable" => "Remove this, or check the project's `targetVersion` and experiments.",
        "required" => "Add the required property to this object.",
        "enum" | "newer-version" => "Replace the highlighted value with one of the allowed values.",
        "type" => "Change the highlighted value to the expected JSON type.",
        "validation-limit" => "Break the schema's reference cycle; values here were not validated.",
        "deprecated" => "Use the replacement, or remove this. Newer versions may reject it.",
        "removed" => "Use the replacement, or remove this. Minecraft rejects or ignores it.",
        "format-version" => "Use a compatible `format_version`, or remove this value.",
        _ => "Check the highlighted value against the Bedrock field documentation.",
    }
}

fn count(count: u64, noun: &str) -> String {
    match (count, noun) {
        (1, _) => format!("1 {noun}"),
        (_, "property") => format!("{count} properties"),
        _ => format!("{count} {noun}s"),
    }
}

/// The first few `names`, and how many more there are.
pub(super) fn some_of<S: AsRef<str>>(names: &[S]) -> String {
    const SHOWN: usize = 3;
    let mut shown: Vec<&str> = names.iter().take(SHOWN).map(S::as_ref).collect();
    let more = count(names.len().saturating_sub(SHOWN) as u64, "other");
    if names.len() > SHOWN {
        shown.push(&more);
    }
    list(&shown, "and")
}

fn list(items: &[&str], conjunction: &str) -> String {
    match items {
        [] => String::new(),
        [only] => (*only).to_owned(),
        [init @ .., last] => format!("{} {conjunction} {last}", init.join(", ")),
    }
}

fn a_kind(node: JsonNode<'_>) -> &'static str {
    match node.kind() {
        JsonKind::Object => "an object",
        JsonKind::Array => "an array",
        JsonKind::String | JsonKind::Key => "a string",
        JsonKind::Number => "a number",
        JsonKind::True | JsonKind::False => "a boolean",
        JsonKind::Null | JsonKind::Missing => "null",
    }
}

/// A scalar as written, or what kind of container it is.
fn describe(node: JsonNode<'_>) -> String {
    match node.kind() {
        JsonKind::Object | JsonKind::Array => a_kind(node).into(),
        JsonKind::Key => Value::String(node.text().unwrap_or_default().to_owned()).to_string(),
        _ => node.source_text().to_owned(),
    }
}

/// The first options, as messages list them.
fn options_text(options: &Options<'_>) -> String {
    const DISPLAYED: usize = 3;
    let total = options.len();
    let shown = if total <= DISPLAYED {
        total
    } else {
        DISPLAYED - 1
    };
    let mut text = String::new();
    for index in 0..shown {
        if index > 0 {
            text.push_str(if total <= DISPLAYED && index == shown - 1 {
                " or "
            } else {
                ", "
            });
        }
        text.push_str(&options.display(index));
    }
    if shown < total {
        let _ = write!(text, " or {} other candidates", total - shown);
    }
    text
}

/// The newest version among `options` when `node` is a newer one. Options that
/// are not versions, such as `beta`, do not count.
fn newest_below<'o>(options: &'o Options<'_>, node: JsonNode<'_>) -> Option<&'o str> {
    let written = node.text()?;
    let mut newest: Option<&str> = None;
    for version in (0..options.len()).filter_map(|index| options.text(index)) {
        match compare_versions(written, version) {
            Some(order) if !order.is_gt() => return None,
            None => continue,
            Some(_) => {}
        }
        if newest.is_none_or(|newest| {
            compare_versions(version, newest).is_some_and(|order| order.is_gt())
        }) {
            newest = Some(version);
        }
    }
    newest
}

/// Allowed values closest to what was written, best first.
fn closest(options: &Options<'_>, current: Option<&str>) -> Vec<Value> {
    let total = options.len();
    let Some(current) = current else {
        return (0..total.min(MAX_SCHEMA_FIXES))
            .map(|index| options.value(index))
            .collect();
    };
    let length = current.chars().count();
    let ascii = current.is_ascii();
    let query = salp_json::FuzzyQuery::new(current);
    // Keep only the best few indices. Strict comparisons preserve the
    // original branch order for equal scores, including at the cutoff.
    let mut ranked = [None; MAX_SCHEMA_FIXES];
    for index in 0..total {
        let Some(text) = options.text(index) else {
            continue;
        };
        let score = if ascii && text.is_ascii() {
            match text.len().cmp(&length) {
                std::cmp::Ordering::Less => fuzzy_completion_score(current, text),
                std::cmp::Ordering::Equal if !text.eq_ignore_ascii_case(current) => None,
                _ => query.score(text),
            }
        } else {
            // Unicode folding can be asymmetric even for equal lengths.
            query
                .score(text)
                .or_else(|| fuzzy_completion_score(current, text))
        };
        let Some(score) = score else { continue };
        if let Some(at) = ranked
            .iter()
            .position(|slot| slot.is_none_or(|(prior, _)| score > prior))
        {
            ranked[at..].rotate_right(1);
            ranked[at] = Some((score, index));
        }
    }
    if ranked[0].is_none() && total <= MAX_SCHEMA_FIXES {
        return (0..total).map(|index| options.value(index)).collect();
    }
    ranked
        .into_iter()
        .flatten()
        .map(|(_, index)| options.value(index))
        .collect()
}

/// The candidate `written` most plausibly misspells: a missing namespace, a
/// case slip, or a small edit (Damerau–Levenshtein) relative to the length of
/// its name without the namespace.
pub(super) fn suggest<'c>(
    written: &str,
    candidates: impl Iterator<Item = &'c str>,
) -> Option<&'c str> {
    let local = written.split_once(':').map_or(written, |(_, local)| local);
    let limit = match local.chars().count() {
        // Its namespace tells even a short name from an unrelated word.
        0..=2 => usize::from(local.len() < written.len()),
        3..=5 => 1,
        6..=11 => 2,
        _ => 3,
    };
    let letters = salp_json::ascii_letters(written);
    let mut best: Option<(usize, &'c str)> = None;
    for candidate in candidates {
        if candidate == written {
            return None;
        }
        let distance = if candidate.eq_ignore_ascii_case(written)
            || candidate
                .split_once(':')
                .is_some_and(|(_, local)| local == written)
        {
            0
        } else {
            // A tie cannot replace the first winner. Still look for an
            // exact match, which suppresses even a zero-distance suggestion.
            let Some(bound) = best.map_or(Some(limit), |(d, _)| d.checked_sub(1)) else {
                continue;
            };
            if let Some(a) = letters {
                // Avoid building a mask for a name that cannot fit. Only
                // ASCII byte lengths are also character counts.
                if written.len().abs_diff(candidate.len()) > bound && candidate.is_ascii() {
                    continue;
                }
                if let Some(b) = salp_json::ascii_letters(candidate) {
                    // One edit can introduce and remove at most one letter.
                    if (a & !b).count_ones() as usize > bound
                        || (b & !a).count_ones() as usize > bound
                    {
                        continue;
                    }
                }
            }
            match edit_distance(written, candidate, bound) {
                Some(distance) => distance,
                None => continue,
            }
        };
        if best.is_none_or(|(known, _)| distance < known) {
            best = Some((distance, candidate));
        }
    }
    best.map(|(_, candidate)| candidate)
}

/// Optimal string alignment distance, or `None` beyond `limit`.
fn edit_distance(a: &str, b: &str, limit: usize) -> Option<usize> {
    if a.len().abs_diff(b.len()) > limit * 4 {
        return None;
    }
    if a.is_ascii() && b.is_ascii() {
        return alignment_distance(a.as_bytes(), b.as_bytes(), limit);
    }
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    alignment_distance(&a, &b, limit)
}

/// Rows of names up to this long fit on the stack.
const STACK_WIDTH: usize = 64;

fn alignment_distance<T: PartialEq>(a: &[T], b: &[T], limit: usize) -> Option<usize> {
    if a.len().abs_diff(b.len()) > limit {
        return None;
    }
    // A shared namespace or suffix needs no edits. Trim on character
    // boundaries on the Unicode path, and never overlap the two ends.
    let prefix = a.iter().zip(b).take_while(|(a, b)| a == b).count();
    let (a, b) = (&a[prefix..], &b[prefix..]);
    let suffix = a
        .iter()
        .rev()
        .zip(b.iter().rev())
        .take_while(|(a, b)| a == b)
        .count();
    let (a, b) = (&a[..a.len() - suffix], &b[..b.len() - suffix]);
    if a.is_empty() || b.is_empty() {
        return Some(a.len() + b.len());
    }
    let width = b.len() + 1;
    let mut stack = [0usize; 3 * STACK_WIDTH];
    let mut heap = Vec::new();
    let rows: &mut [usize] = if width <= STACK_WIDTH {
        &mut stack[..3 * width]
    } else {
        heap.resize(3 * width, 0);
        &mut heap
    };
    for (j, cell) in rows[..width].iter_mut().enumerate() {
        *cell = j;
    }
    for i in 1..=a.len() {
        let (current, previous, before) = (i % 3, (i + 2) % 3, (i + 1) % 3);
        rows[current * width] = i;
        let mut smallest = i;
        for j in 1..=b.len() {
            let cost = usize::from(a[i - 1] != b[j - 1]);
            let mut value = (rows[previous * width + j] + 1)
                .min(rows[current * width + j - 1] + 1)
                .min(rows[previous * width + j - 1] + cost);
            if i > 1 && j > 1 && a[i - 1] == b[j - 2] && a[i - 2] == b[j - 1] {
                value = value.min(rows[before * width + j - 2] + 1);
            }
            rows[current * width + j] = value;
            smallest = smallest.min(value);
        }
        if smallest > limit {
            return None;
        }
    }
    let distance = rows[(a.len() % 3) * width + b.len()];
    (distance <= limit).then_some(distance)
}

/// A validator over a standalone schema, for tests.
#[cfg(test)]
pub(crate) struct TestValidator {
    validator: SchemaValidator,
    context: Option<Arc<BedrockSchemaContext>>,
}

#[cfg(test)]
impl TestValidator {
    pub(crate) fn new(schema: &Value) -> Self {
        Self {
            validator: SchemaValidator::standalone(schema.clone()),
            context: None,
        }
    }

    /// Reference sets read `context`'s values.
    pub(crate) fn with_context(schema: &Value, context: Arc<BedrockSchemaContext>) -> Self {
        Self {
            context: Some(context),
            ..Self::new(schema)
        }
    }

    fn environment(&self) -> Environment<'_> {
        Environment {
            schemas: None,
            context: self.context.as_deref(),
        }
    }

    pub(crate) fn is_valid(&self, instance: &Value) -> bool {
        let document = salp_json::JsonDocument::parse(instance.to_string());
        self.validator
            .is_valid(self.environment(), document.root().unwrap())
            .unwrap()
    }

    pub(crate) fn findings(&self, instance: &Value) -> Vec<BedrockSchemaDiagnostic> {
        let document = salp_json::JsonDocument::parse(instance.to_string());
        self.validator
            .validate(self.environment(), document.root().unwrap(), None)
            .unwrap()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use salp_json::JsonDocument;
    use serde_json::json;

    #[test]
    fn reference_cycles_report_where_validation_stopped() {
        // Each cycle reaches the depth limit without consuming the instance.
        for schema in [
            json!({"anyOf": [{"$ref": "#"}]}),
            json!({"allOf": [{"$ref": "#/definitions/a"}], "definitions": {
                "a": {"$ref": "#/definitions/a"}
            }}),
            json!({"allOf": [{"$ref": "#/definitions/a"}], "definitions": {
                "a": {"$ref": "#/definitions/b"},
                "b": {"not": {"$ref": "#/definitions/a"}}
            }}),
            json!({"properties": {"x": {"$ref": "#/definitions/loop"}}, "definitions": {
                "loop": {"oneOf": [{"$ref": "#/definitions/loop"}]}
            }}),
        ] {
            let found = TestValidator::new(&schema).findings(&json!({"x": 1}));
            assert!(
                found
                    .iter()
                    .any(|finding| finding.code == "validation-limit"
                        && finding.severity == Severity::Warning),
                "{schema}: {found:?}"
            );
        }
        // A cycle through the instance only follows the instance's depth.
        let tree = json!({"type": "array", "items": {"$ref": "#"}});
        let mut deep = json!("leaf");
        for _ in 0..salp_json::MAX_NESTING - 1 {
            deep = json!([deep]);
        }
        let found = TestValidator::new(&tree).findings(&deep);
        assert_eq!(found.len(), 1, "{found:?}");
        assert_eq!(found[0].code, "type");
        assert_eq!(found[0].severity, Severity::Error);
    }

    #[test]
    fn stopped_checks_are_not_reused_as_accepted() {
        let schema = json!({
            "properties": {"x": {"$ref": "#/definitions/loop"}, "y": {"type": "string"}},
            "definitions": {"loop": {"anyOf": [{"$ref": "#/definitions/loop"}]}}
        });
        let validator = SchemaValidator::standalone(schema);
        let environment = Environment {
            schemas: None,
            context: None,
        };
        for source in [r#"{"x": {}, "y": "a"}"#, r#"{"x": {}, "y": "b"}"#] {
            let document = Arc::new(JsonDocument::parse(source));
            let found = validator
                .validate(environment, document.root().unwrap(), Some(&document))
                .unwrap();
            let codes: Vec<_> = found.iter().map(|finding| finding.code.as_str()).collect();
            assert_eq!(codes, ["validation-limit"], "{source}");
        }
    }

    fn findings(schema: Value, instance: Value) -> Vec<BedrockSchemaDiagnostic> {
        let document = JsonDocument::parse(instance.to_string());
        SchemaValidator::standalone(schema)
            .validate(
                Environment {
                    schemas: None,
                    context: None,
                },
                document.root().unwrap(),
                None,
            )
            .unwrap()
    }

    // Independent full matrix, with no pruning or trimming.
    fn reference_distance(a: &str, b: &str) -> usize {
        let a = a.chars().collect::<Vec<_>>();
        let b = b.chars().collect::<Vec<_>>();
        let mut rows = vec![(0..=b.len()).collect::<Vec<_>>(); a.len() + 1];
        for i in 1..=a.len() {
            rows[i][0] = i;
            for j in 1..=b.len() {
                rows[i][j] = (rows[i - 1][j] + 1)
                    .min(rows[i][j - 1] + 1)
                    .min(rows[i - 1][j - 1] + usize::from(a[i - 1] != b[j - 1]));
                if i > 1 && j > 1 && a[i - 1] == b[j - 2] && a[i - 2] == b[j - 1] {
                    rows[i][j] = rows[i][j].min(rows[i - 2][j - 2] + 1);
                }
            }
        }
        rows[a.len()][b.len()]
    }

    #[test]
    fn random_names_preserve_suggestions_ties_and_fix_order() {
        let mut seed = 63_u32;
        let mut next = |n: usize| {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            (seed >> 8) as usize % n
        };
        let alphabet = ['a', 'b', 'A', 'c', '_', ':', 'é', '猫', 'İ', '😀'];
        for round in 0..800 {
            let mut word = || {
                let mut name = ["", "minecraft:", "試:", ""][next(4)].to_owned();
                for _ in 0..next(13) {
                    name.push(alphabet[next(if round % 2 == 0 { 6 } else { 10 })]);
                }
                name
            };
            let written = word();
            let mut names = (0..12).map(|_| word()).collect::<Vec<_>>();
            names.extend([format!("{written}a"), format!("{written}b")]);
            if round % 7 == 0 {
                names.push(format!("ns:{written}"));
            }
            if round % 9 == 0 {
                names.push(written.to_ascii_uppercase());
            }
            if round % 11 == 0 {
                names.push(written.clone());
            }
            let local = written
                .split_once(':')
                .map_or(&*written, |(_, local)| local);
            let limit = match local.chars().count() {
                0..=2 => usize::from(local.len() < written.len()),
                3..=5 => 1,
                6..=11 => 2,
                _ => 3,
            };
            let mut ranked = Vec::new();
            let mut best = None;
            for name in &names {
                let distance = reference_distance(&written, name);
                assert_eq!(
                    edit_distance(&written, name, limit),
                    (distance <= limit).then_some(distance),
                    "{written:?} {name:?}"
                );
                let distance = if name.eq_ignore_ascii_case(&written)
                    || name
                        .split_once(':')
                        .is_some_and(|(_, local)| local == written)
                {
                    0
                } else {
                    distance
                };
                if distance <= limit && best.is_none_or(|(d, _)| d > distance) {
                    best = Some((distance, name.as_str()));
                }
                if let Some(score) = fuzzy_completion_score(name, &written)
                    .or_else(|| fuzzy_completion_score(&written, name))
                {
                    ranked.push((score, Value::String(name.clone())));
                }
            }
            let expected = best
                .map(|(_, name)| name)
                .filter(|_| !names.contains(&written));
            assert_eq!(
                suggest(&written, names.iter().map(String::as_str)),
                expected
            );
            ranked.sort_by_key(|(score, _)| std::cmp::Reverse(*score));
            let expected = ranked
                .into_iter()
                .take(MAX_SCHEMA_FIXES)
                .map(|(_, value)| value)
                .collect::<Vec<_>>();
            let options = Options::References(Arc::new(names));
            assert_eq!(closest(&options, Some(&written)), expected);
        }
    }

    #[test]
    fn union_lists_are_shared_only_for_the_same_reference_sources() {
        let mut unions = Unions::default();
        let common = Arc::new(vec!["shared".to_owned()]);
        let owner = Arc::new(vec!["first".to_owned()]);
        let mut merge = |values| {
            let Options::Merged(list) = unions.merge(vec![
                Options::References(Arc::clone(&common)),
                Options::References(values),
            ]) else {
                unreachable!()
            };
            list
        };
        let first = merge(Arc::clone(&owner));
        assert!(Arc::ptr_eq(&first, &merge(owner)));
        let second = Options::Merged(merge(Arc::new(vec!["second".to_owned()])));
        assert_eq!(second.len(), 2);
        assert_eq!(second.text(0), Some("shared"));
        assert_eq!(second.text(1), Some("second"));
    }

    #[test]
    fn repeated_unions_keep_each_order_and_remove_duplicates() {
        let left = json!({"enum":["ace","acb"]});
        let right = json!({"enum":["acd","ace"]});
        let validator = TestValidator::new(&json!({"items":{"properties":{
            "a":{"anyOf":[left,right]}, "b":{"anyOf":[right,left]}
        }}}));
        let findings = validator.findings(&json!([{"a":"ac","b":"ac"},{"a":"ac","b":"ac"}]));
        assert_eq!(findings.len(), 4);
        for finding in findings {
            let fixes = finding
                .fixes
                .iter()
                .map(|fix| fix.value.as_ref().unwrap().as_str().unwrap())
                .collect::<Vec<_>>();
            assert_eq!(
                fixes,
                if finding.instance_path.ends_with("/a") {
                    ["ace", "acb", "acd"]
                } else {
                    ["acd", "ace", "acb"]
                }
            );
        }
    }

    #[test]
    fn edit_distance_counts_characters_on_every_path() {
        assert_eq!(edit_distance("health", "helath", 2), Some(1));
        assert_eq!(edit_distance("health", "hxalty", 2), Some(2));
        assert_eq!(edit_distance("health", "hx", 2), None);
        // Multibyte names count characters, not bytes.
        assert_eq!(edit_distance("größe", "grösse", 2), Some(2));
        assert_eq!(edit_distance("ééé", "abc", 3), Some(3));
        let long = "a".repeat(100);
        assert_eq!(edit_distance(&long, &format!("{long}b"), 1), Some(1));
    }

    #[test]
    fn distinct_keeps_first_appearances_in_order() {
        let values = vec![
            json!("b"),
            json!(1),
            json!("a"),
            json!("b"),
            json!(1),
            json!("1"),
        ];
        let schema = SchemaArc::from_value(&Value::Array(values));
        let mut unions = Unions::default();
        let inner = unions.merge(vec![Options::Values(schema.get().as_array().unwrap())]);
        let names = Arc::new(vec!["a".to_owned(), "é".to_owned()]);
        let merged = unions.merge(vec![inner, Options::References(Arc::clone(&names))]);
        assert_eq!(
            (0..merged.len())
                .map(|i| merged.value(i))
                .collect::<Vec<_>>(),
            vec![json!("b"), json!(1), json!("a"), json!("1"), json!("é")]
        );
        assert!(std::ptr::eq(merged.text(4).unwrap(), names[1].as_str()));
    }

    #[test]
    fn large_union_borrows_names_and_keeps_the_first_three_tied_fixes() {
        let names = Arc::new(
            (0..4096)
                .map(|i| format!("tile_{i:04}"))
                .collect::<Vec<_>>(),
        );
        let schema = SchemaArc::from_value(&json!(["tile_0002", "tile_0001", "tile_0002"]));
        let options = Unions::default().merge(vec![
            Options::Values(schema.get().as_array().unwrap()),
            Options::References(Arc::clone(&names)),
        ]);
        assert_eq!(options.len(), names.len());
        assert!(std::ptr::eq(
            options.text(4095).unwrap(),
            names[4095].as_str()
        ));
        assert_eq!(
            closest(&options, Some("tile_")),
            [json!("tile_0002"), json!("tile_0001"), json!("tile_0000")]
        );
    }

    #[test]
    fn suggestions_cover_namespaces_case_and_small_edits() {
        let names = ["minecraft:health", "minecraft:movement", "format_version"];
        assert_eq!(
            suggest("health", names.into_iter()),
            Some("minecraft:health")
        );
        assert_eq!(
            suggest("minecraft:helth", names.into_iter()),
            Some("minecraft:health")
        );
        assert_eq!(
            suggest("Format_Version", names.into_iter()),
            Some("format_version")
        );
        assert_eq!(
            suggest("fromat_version", names.into_iter()),
            Some("format_version")
        );
        assert_eq!(suggest("speed", names.into_iter()), None);
    }

    #[test]
    fn unknown_properties_point_at_their_key_and_suggest_a_name() {
        let schema = json!({"properties": {"minecraft:health": {}}, "additionalProperties": false});
        let source = r#"{"minecraft:helth": 1}"#;
        let document = JsonDocument::parse(source.to_owned());
        let found = SchemaValidator::standalone(schema)
            .validate(
                Environment {
                    schemas: None,
                    context: None,
                },
                document.root().unwrap(),
                None,
            )
            .unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].code, "unknown-property");
        assert_eq!(found[0].instance_path, "");
        assert_eq!(
            found[0].message,
            "Unknown property `minecraft:helth`. Did you mean `minecraft:health`?"
        );
        let span = found[0].span.unwrap();
        assert_eq!(
            &source[span.start as usize..span.end as usize],
            r#""minecraft:helth""#
        );
    }

    #[test]
    fn property_name_enums_report_unknown_keys() {
        let found = findings(
            json!({"propertyNames": {"enum": ["alpha", "beta"]}}),
            json!({"alpah": 1, "beta": 2}),
        );
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].code, "property-name");
        assert_eq!(
            found[0].message,
            "Property name `alpah` is not allowed here. Did you mean `alpha`?"
        );
        assert_eq!(found[0].fixes[0].pointer, "/alpah");
        // The likely fix comes before deleting it.
        let renames: Vec<_> = found[0]
            .fixes
            .iter()
            .map(|fix| fix.rename.as_deref())
            .collect();
        assert_eq!(renames, [Some("alpha"), None]);
    }

    #[test]
    fn unions_of_types_name_every_type() {
        let found = findings(
            json!({"anyOf": [{"type": "string"}, {"type": "object"}]}),
            json!(1),
        );
        assert_eq!(found[0].code, "type");
        assert_eq!(
            found[0].message,
            "Expected object or string, found a number."
        );
    }

    #[test]
    fn unions_of_values_list_every_value() {
        let found = findings(
            json!({"anyOf": [{"const": "minecraft:egg"}, {"enum": ["minecraft:sniffer_egg"]}]}),
            json!("minecraft:eg"),
        );
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].code, "enum");
        assert_eq!(
            found[0].message,
            r#"Expected one of "minecraft:egg" or "minecraft:sniffer_egg"; found "minecraft:eg". Did you mean `minecraft:egg`?"#
        );
    }

    #[test]
    fn unions_report_every_failure_of_the_closest_branch() {
        let schema = json!({"anyOf": [
            {"type": "string"},
            {"type": "object", "properties": {"a": {"type": "integer"}, "b": {"type": "string"}}}
        ]});
        let found = findings(schema, json!({"a": "x", "b": 2}));
        let paths = found
            .iter()
            .map(|finding| finding.instance_path.as_str())
            .collect::<Vec<_>>();
        assert_eq!(paths, ["/a", "/b"]);
    }

    #[test]
    fn failed_patterns_show_the_schemas_message() {
        let first = |schema: Value, instance: Value| {
            let mut found = findings(schema, instance);
            assert_eq!(found.len(), 1);
            let found = found.remove(0);
            (found.code, found.message, found.fixes.len())
        };
        let plain = json!({"pattern": "^#[a-z]+$"});
        let explained = json!({
            "pattern": "^#[a-z]+$",
            "patternErrorMessage": "Start with `#`."
        });
        assert_eq!(
            first(plain.clone(), json!("glow")),
            (
                "validation".into(),
                r#"Expected a string matching `^#[a-z]+$`; found "glow"."#.into(),
                0
            )
        );
        assert_eq!(
            first(explained.clone(), json!("glow")),
            (
                "validation".into(),
                r#""glow" is not valid here. Start with `#`."#.into(),
                0
            )
        );
        assert_eq!(
            first(json!({"propertyNames": plain}), json!({"glow": 1})),
            (
                "property-name".into(),
                "Property name `glow` must match `^#[a-z]+$`.".into(),
                1
            )
        );
        assert_eq!(
            first(json!({"propertyNames": explained}), json!({"glow": 1})),
            (
                "property-name".into(),
                "`glow` is not a valid name. Start with `#`.".into(),
                1
            )
        );
        // The union reports the branch that wanted a string.
        assert_eq!(
            first(
                json!({"anyOf": [{"type": "boolean"}, explained]}),
                json!("glow")
            )
            .1,
            r#""glow" is not valid here. Start with `#`."#
        );
        // The message alone asserts nothing.
        assert!(findings(json!({"patternErrorMessage": "Unused."}), json!("glow")).is_empty());
    }

    #[test]
    fn reused_acceptances_keep_the_reads_they_depended_on() {
        #[derive(Debug)]
        struct Items(Vec<String>);
        impl crate::SchemaReferenceSource for Items {
            fn reference_values(&self, _: &str, _: Option<&str>, _: &str) -> Vec<String> {
                self.0.clone()
            }
            fn block_state_domains(
                &self,
                _: &str,
            ) -> Option<std::collections::BTreeMap<String, Vec<Value>>> {
                None
            }
        }
        let context = |items: &[&str]| {
            BedrockSchemaContext::new(
                Default::default(),
                Default::default(),
                Default::default(),
                Some(Arc::new(Items(
                    items.iter().map(|item| (*item).into()).collect(),
                ))),
                Default::default(),
            )
        };
        let validator = SchemaValidator::standalone(json!({"properties": {
            "items": {"type": "array", "items": {
                REFERENCE_SET_KEYWORD: {"kind": "item", "key": "identifier"}
            }},
            "x": {}
        }}));
        let pass = |x: u32, context: &BedrockSchemaContext| {
            let document = Arc::new(JsonDocument::parse(
                json!({"items": ["demo:food", "demo:stone"], "x": x}).to_string(),
            ));
            let environment = Environment {
                schemas: None,
                context: Some(context),
            };
            validator
                .validate(environment, document.root().unwrap(), Some(&document))
                .unwrap()
        };
        let known = context(&["demo:food", "demo:stone"]);
        assert!(pass(1, &known).is_empty());
        // An edit elsewhere reuses the items' acceptance, without reading the
        // set again.
        assert!(pass(2, &context(&["demo:food", "demo:stone"])).is_empty());
        // The project drops an item: the next edit must check the items again.
        let findings = pass(3, &context(&["demo:stone"]));
        assert!(
            findings
                .iter()
                .any(|finding| finding.instance_path == "/items/0"),
            "{findings:#?}"
        );
    }

    #[test]
    fn unknown_project_names_are_told_apart_from_fixed_values() {
        #[derive(Debug)]
        struct Items;
        impl crate::SchemaReferenceSource for Items {
            fn reference_values(&self, _: &str, _: Option<&str>, _: &str) -> Vec<String> {
                vec!["demo:food".into()]
            }
            fn block_state_domains(
                &self,
                _: &str,
            ) -> Option<std::collections::BTreeMap<String, Vec<Value>>> {
                None
            }
        }
        let context = BedrockSchemaContext::new(
            Default::default(),
            Default::default(),
            Default::default(),
            Some(Arc::new(Items)),
            Default::default(),
        );
        let vanilla = json!({"type": "string", "enum": ["minecraft:egg"]});
        let project = json!({REFERENCE_SET_KEYWORD: {"kind": "item", "key": "identifier"}});
        let listed = json!({"anyOf": [vanilla, project]});
        let patterned = json!({"anyOf": [vanilla, project, {"type": "string", "pattern": "^x:"}]});
        let schema = json!({"properties": {
            "fixed": vanilla, "listed": listed, "patterned": patterned,
            "names": {"propertyNames": patterned}, "gated": {"items": false}
        }});
        let document = JsonDocument::parse(
            json!({
                "fixed": "demo:no", "listed": "demo:no", "patterned": "demo:no",
                "names": {"demo:no": 1, "demo:food": 1}, "gated": [1]
            })
            .to_string(),
        );
        let environment = Environment {
            schemas: None,
            context: Some(&context),
        };
        let codes = SchemaValidator::standalone(schema)
            .validate(environment, document.root().unwrap(), None)
            .unwrap()
            .into_iter()
            .map(|finding| (finding.instance_path, finding.code))
            .collect::<Vec<_>>();
        let found = |path: &str, code: &str| (path.to_owned(), code.to_owned());
        assert_eq!(
            codes,
            [
                found("/fixed", "enum"),
                found("/listed", "reference"),
                found("/patterned", "reference"),
                found("/names", "reference-name"),
                found("/gated/0", "unavailable"),
            ]
        );
    }

    #[test]
    fn conditional_switches_decide_as_each_condition_would() {
        // Discriminating conditions dispatch by value; the same conditions
        // with an always-true assertion added are evaluated one by one.
        let arms = |linear: bool| {
            let condition = |test: Value| {
                let mut condition = json!({"properties": {"test": test}});
                if linear {
                    condition["minProperties"] = json!(0);
                }
                condition
            };
            json!([
                {"if": condition(json!({"const": "a"})), "then": {"required": ["a"]}},
                {"if": condition(json!({"enum": ["b", "c"]})), "then": {"required": ["bc"]}},
                {"if": condition(json!({"type": "string", "const": "c"})), "then": {"required": ["c"]},
                 "else": {"properties": {"c": false}}},
                {"if": condition(json!({"const": "d"})), "then": {"properties": {"d": {"type": "integer"}}}},
                {"if": condition(json!({"enum": ["a", "d"]})), "else": {"required": ["not_ad"]}}
            ])
        };
        let switched = TestValidator::new(&json!({"allOf": arms(false)}));
        let linear = TestValidator::new(&json!({"allOf": arms(true)}));
        for instance in [
            json!({}),
            json!({"test": "a"}),
            json!({"test": "a", "a": 1}),
            json!({"test": "b"}),
            json!({"test": "c", "c": 1, "bc": 1}),
            json!({"test": "d", "d": "x"}),
            json!({"test": "e", "c": 1}),
            json!({"test": 5, "c": 1}),
            json!("not an object"),
            json!([1]),
        ] {
            assert_eq!(
                switched.findings(&instance),
                linear.findings(&instance),
                "{instance}"
            );
            assert_eq!(
                switched.is_valid(&instance),
                linear.is_valid(&instance),
                "{instance}"
            );
        }
    }

    #[test]
    fn ref_siblings_are_ignored_and_cycles_terminate() {
        let schema = json!({
            "definitions": {"loop": {"$ref": "#/definitions/loop"}, "text": {"type": "string"}},
            "properties": {
                "a": {"$ref": "#/definitions/text", "type": "integer"},
                "b": {"$ref": "#/definitions/loop"}
            }
        });
        let found = findings(schema.clone(), json!({"a": "x", "b": 1}));
        let found: Vec<_> = found
            .iter()
            .map(|finding| (finding.code.as_str(), finding.instance_path.as_str()))
            .collect();
        assert_eq!(found, [("validation-limit", "/b")]);
        assert_eq!(findings(schema, json!({"a": 1}))[0].code, "type");
    }

    #[test]
    fn integer_fixes_keep_all_decimal_digits() {
        for number in [
            json!(9007199254740993_i64),
            json!(i64::MIN + 1),
            json!(u64::MAX),
        ] {
            let found = findings(json!({"type":"integer"}), json!(number.to_string()));
            assert_eq!(found[0].fixes[0].value.as_ref(), Some(&number));
        }
    }

    #[test]
    fn number_subsumes_integer_in_diagnostics_and_repairs() {
        let found = findings(json!({"type":["number","integer"]}), json!("1.5"));
        assert_eq!(found[0].fixes.len(), 1);
        assert_eq!(found[0].fixes[0].value, Some(json!(1.5)));
        assert!(found[0].message.contains("number"));
        assert!(!found[0].message.contains("integer"));
    }

    #[test]
    fn constant_folding_ignores_siblings_of_references() {
        let schema = json!({
            "definitions":{"s":{"type":"string"}},
            "not":{"$ref":"#/definitions/s","not":{}}
        });
        assert!(!findings(schema.clone(), json!("x")).is_empty());
        assert!(findings(schema, json!(1)).is_empty());
    }

    #[test]
    fn integral_float_limits_apply_to_strings_arrays_and_objects() {
        for (schema, instance) in [
            (json!({"minLength":2.0}), json!("x")),
            (json!({"maxItems":0.0}), json!([1])),
            (json!({"minProperties":1.0}), json!({})),
        ] {
            assert!(!findings(schema.clone(), instance).is_empty(), "{schema}");
        }
        assert!(findings(json!({"minLength":1.5}), json!("x")).is_empty());
    }

    #[test]
    fn large_number_divisor_has_one_decimal_meaning() {
        let schema = json!({"multipleOf":1.0000000000000001e18});
        for value in [json!(1000000000000000100_i64), json!(1.0000000000000001e18)] {
            assert!(findings(schema.clone(), value).is_empty());
        }
    }

    #[test]
    fn large_number_repairs_do_not_round_an_unsafe_fraction() {
        for text in ["9007199254740993.1", "9999999999999999999.1"] {
            let found = findings(json!({"type":"integer"}), json!(text));
            assert!(found[0].fixes.is_empty(), "{text}: {:?}", found[0].fixes);
        }
    }

    #[test]
    fn rounded_fraction_repairs_require_lossless_decimal_input() {
        for text in [
            "4503599627370496.5",
            "-4503599627370496.5",
            "1.49999999999999999",
        ] {
            for kind in ["integer", "number"] {
                let found = findings(json!({"type":kind}), json!(text));
                assert!(found[0].fixes.is_empty(), "{text}: {:?}", found[0].fixes);
            }
        }
        let found = findings(json!({"type":"integer"}), json!("1.5"));
        assert_eq!(found[0].fixes[0].value, Some(json!(2)));
    }

    #[test]
    fn large_number_diagnostics_show_the_schema_minimum() {
        for (schema, value) in [
            (json!({"minLength":1e20}), json!("x")),
            (json!({"minItems":1e20}), json!([])),
            (json!({"minProperties":1e20}), json!({})),
        ] {
            let found = findings(schema, value);
            assert!(
                found[0].message.contains(&json!(1e20).to_string()),
                "{}",
                found[0].message
            );
        }
    }

    #[test]
    fn decimal_boundary_keeps_integral_conversion_digits() {
        for text in [
            "9007199254740993.0",
            "9007199254740993e0",
            "90071992547409930e-1",
        ] {
            let found = findings(json!({"type":"integer"}), json!(text));
            assert_eq!(
                found[0].fixes[0].value,
                Some(json!(9007199254740993_i64)),
                "{text}"
            );
        }
    }

    #[test]
    fn decimal_boundary_obeys_minima_above_u64() {
        for (schema, instance) in [
            (json!({"minLength":1e20}), json!("x")),
            (json!({"minItems":1e20}), json!([1])),
            (json!({"minProperties":1e20}), json!({"a":1})),
        ] {
            assert!(!findings(schema, instance).is_empty());
        }
    }

    #[test]
    fn decimal_boundary_accepts_exact_multiples() {
        assert!(findings(json!({"multipleOf":0.07}), json!(140000000000000_i64)).is_empty());
    }

    #[test]
    fn decimal_boundary_rejects_a_large_fractional_quotient() {
        assert!(!findings(json!({"multipleOf":8}), json!(4000000000000001.0)).is_empty());
    }

    #[test]
    fn large_decimal_multiples_allow_division_roundoff() {
        let schema = json!({"multipleOf": 0.1});
        assert!(findings(schema.clone(), json!(100000000.1)).is_empty());
        assert!(!findings(schema, json!(100000000.15)).is_empty());
    }

    #[test]
    fn large_quotients_still_require_a_multiple() {
        for number in [1000000001_i64, -1000000001, 9007199254740993] {
            let schema = json!({"multipleOf":2});
            assert!(
                !findings(schema.clone(), json!(number)).is_empty(),
                "{number}"
            );
            assert!(findings(schema, json!(number - 1)).is_empty());
        }
        assert!(!findings(json!({"multipleOf":0.5}), json!(500000000.25)).is_empty());
        assert!(findings(json!({"multipleOf":0.1}), json!(0.3)).is_empty());
    }

    #[test]
    fn integer_validation_respects_the_authored_fraction() {
        let doc = JsonDocument::parse("[9007199254740992.5, 1e2]");
        let array = doc.root().unwrap();
        let integer = Types::named("integer");
        assert!(!integer.matches(array.get(0).unwrap()));
        assert!(integer.matches(array.get(1).unwrap()));
    }

    #[test]
    fn keywords_follow_draft_7() {
        let cases = [
            (json!({"type": "integer"}), json!(1.0), true),
            (json!({"type": "integer"}), json!(1.5), false),
            (json!({"multipleOf": 0.1}), json!(0.3), true),
            (json!({"exclusiveMaximum": 3}), json!(3), false),
            (json!({"minLength": 2}), json!("é"), false),
            (json!({"pattern": "^a"}), json!("ba"), false),
            (json!({"format": "uri"}), json!("https://example.com"), true),
            (json!({"format": "uri"}), json!("not a uri"), false),
            (
                json!({"items": [{"type": "string"}], "additionalItems": false}),
                json!(["a", 1]),
                false,
            ),
            (json!({"uniqueItems": true}), json!([1, 1.0]), false),
            (json!({"contains": {"const": 2}}), json!([1, 2]), true),
            (
                json!({"dependencies": {"a": ["b"]}}),
                json!({"a": 1}),
                false,
            ),
            (
                json!({"dependencies": {"a": {"required": ["c"]}}}),
                json!({"b": 1}),
                true,
            ),
            (
                json!({"oneOf": [{"type": "number"}, {"type": "integer"}]}),
                json!(1),
                false,
            ),
            (json!({"not": {"type": "string"}}), json!(1), true),
            (
                json!({"if": {"const": 1}, "then": {"const": 2}, "else": {"const": 1}}),
                json!(3),
                false,
            ),
            (
                json!({"patternProperties": {"^x": {"type": "string"}}}),
                json!({"xa": 1}),
                false,
            ),
            (json!({"maxProperties": 1}), json!({"a": 1, "b": 2}), false),
            (json!(false), json!(null), false),
        ];
        for (schema, instance, valid) in cases {
            let document = JsonDocument::parse(instance.to_string());
            let validator = SchemaValidator::standalone(schema.clone());
            let environment = Environment {
                schemas: None,
                context: None,
            };
            let root = document.root().unwrap();
            assert_eq!(
                validator.is_valid(environment, root).unwrap(),
                valid,
                "{schema} {instance}"
            );
            assert_eq!(
                validator
                    .validate(environment, root, None)
                    .unwrap()
                    .is_empty(),
                valid,
                "{schema} {instance}"
            );
        }
    }

    #[test]
    fn values_still_being_typed_are_not_reported() {
        let document = JsonDocument::parse(r#"{"a": }"#.to_owned());
        let found = SchemaValidator::standalone(json!({"properties": {"a": {"type": "string"}}}))
            .validate(
                Environment {
                    schemas: None,
                    context: None,
                },
                document.root().unwrap(),
                None,
            )
            .unwrap();
        assert!(found.is_empty());
    }

    #[test]
    fn a_fix_that_keeps_the_value_comes_before_one_that_replaces_it() {
        let found = findings(json!({"type": ["object", "integer"]}), json!("20"));
        let values = found[0].fixes.iter().map(|fix| fix.value.clone().unwrap());
        assert_eq!(values.collect::<Vec<_>>(), [json!(20), json!({})]);
    }

    #[test]
    fn single_property_checks_the_last_value_of_a_repeated_key() {
        let validator = TestValidator::new(&json!({"properties": {"a": {"type": "string"}}}));
        let document = JsonDocument::parse(r#"{"a":"ok","other":true,"\u0061":42}"#);
        let findings = validator
            .validator
            .validate(validator.environment(), document.root().unwrap(), None)
            .unwrap();
        assert_eq!(findings.len(), 1);
        assert_eq!(findings[0].instance_path, "/a");
        assert_eq!(findings[0].code, "type");
    }

    #[test]
    fn merged_additional_rules_keep_group_order_and_match_the_high_bit() {
        let mut groups = vec![json!({"properties": {"ignored": {}}}); MAX_MERGED];
        groups[1] = json!({"additionalProperties": {"type": "boolean"}});
        groups[MAX_MERGED - 1] = json!({
            "properties": {"known": {}},
            "patternProperties": {"^allowed": {}},
            "additionalProperties": {"type": "string"}
        });
        let validator = TestValidator::new(&json!({"allOf": groups}));
        assert!(validator.is_valid(&json!({"known": true, "allowed_key": true})));
        let findings = validator.findings(&json!({"other": 1}));
        assert_eq!(findings.len(), 2);
        assert!(findings[0].message.contains("boolean"));
        assert!(findings[1].message.contains("string"));
    }

    #[test]
    fn merged_property_groups_keep_each_groups_additional_properties() {
        let schema = json!({
            "definitions": {"strict": {"properties": {"a": {"type": "string"}}, "additionalProperties": false}},
            "allOf": [
                {"$ref": "#/definitions/strict"},
                {"properties": {"b": {"type": "integer"}}, "patternProperties": {"^x": {"type": "boolean"}}},
                {"properties": {"a": {"minLength": 2}}, "additionalProperties": {"type": "null"}}
            ]
        });
        let validator = TestValidator::new(&schema);
        // The strict group admits only `a`, whatever the others allow; the
        // last group's `additionalProperties` sees only names it lacks.
        let loose = json!({
            "allOf": [
                {"properties": {"b": {"type": "integer"}}, "patternProperties": {"^x": {"type": "boolean"}}},
                {"properties": {"a": {"minLength": 2}}, "additionalProperties": {"type": "null"}}
            ]
        });
        let loose = TestValidator::new(&loose);
        for (instance, strict, open) in [
            (json!({"a": "xy"}), true, true),
            (json!({"a": "x"}), false, false),
            (json!({"a": 1}), false, true),
            (json!({"b": 1}), false, false),
            (json!({"b": null}), false, false),
            (json!({"xa": true}), false, false),
            (json!({"xa": null}), false, false),
            (json!({"c": null}), false, true),
            (json!({"a": "xy", "b": "no"}), false, false),
        ] {
            assert_eq!(validator.is_valid(&instance), strict, "{instance}");
            assert_eq!(
                validator.findings(&instance).is_empty(),
                strict,
                "{instance}"
            );
            assert_eq!(loose.is_valid(&instance), open, "loose {instance}");
            assert_eq!(
                loose.findings(&instance).is_empty(),
                open,
                "loose {instance}"
            );
        }
    }

    #[test]
    fn deprecations_warn_from_the_branch_that_accepts_the_value() {
        let old = json!({"type": "string", "deprecationMessage": "Use an object."});
        let schema = json!({
            "definitions": {"old": old},
            "properties": {
                "list": {"items": {"anyOf": [old, {"type": "object"}]}},
                "one": {"oneOf": [{"type": "object"}, old]},
                // Another branch accepts the value without a deprecation.
                "either": {"anyOf": [old, {"const": "a"}]},
                // Questions about the value, not schemas for it.
                "asked": {"if": old, "then": {"const": "a"}},
                "contained": {"contains": old},
                "negated": {"not": {"allOf": [old, {"const": "b"}]}},
                "gone": {"x-salp-removed": true},
                "kept": {"x-salp-removed": false, "deprecationMessage": "Old."}
            }
        });
        let validator = |version: Option<&str>| {
            let mut validator = SchemaValidator::standalone(schema.clone());
            validator.format_version = version.map(Into::into);
            validator.document_version = DocumentVersion::parse(version);
            validator
        };
        let environment = Environment {
            schemas: None,
            context: None,
        };
        let check = |validator: &SchemaValidator, instance: &Value| {
            let document = Arc::new(JsonDocument::parse(instance.to_string()));
            let root = document.root().unwrap();
            let findings = validator
                .validate(environment, root, Some(&document))
                .unwrap();
            assert_eq!(
                validator.is_valid(environment, root).unwrap(),
                findings
                    .iter()
                    .all(|found| found.severity == Severity::Warning)
            );
            findings
                .into_iter()
                .map(|found| (found.instance_path, found.code))
                .collect::<Vec<_>>()
        };
        let found = |path: &str, code: &str| (path.to_owned(), code.to_owned());
        let instance = |last: &str| {
            json!({
                "list": [{}, "x"], "one": "x", "either": "a", "asked": "a",
                "contained": ["a"], "negated": "a", "gone": 1, "kept": last
            })
        };
        let expected = [
            found("/gone", "removed"),
            found("/list/1", "deprecated"),
            found("/one", "deprecated"),
            found("/kept", "deprecated"),
        ];
        let retained = validator(Some("1.20.0"));
        // An edit elsewhere keeps the warnings of what it left alone.
        for last in ["x", "y"] {
            let mut findings = check(&retained, &instance(last));
            findings.sort();
            let mut expected = expected.to_vec();
            expected.sort();
            assert_eq!(findings, expected);
        }
        assert_eq!(check(&validator(None), &instance("x")), []);
    }

    #[test]
    fn retained_documents_validate_like_fresh_ones_after_edits() {
        let schema = json!({
            "properties": {
                "groups": {"additionalProperties": {
                    "properties": {"scale": {"type": "number", "minimum": 0}},
                    "additionalProperties": false
                }},
                "list": {"items": {"enum": ["a", "b"]}}
            }
        });
        let retained = SchemaValidator::standalone(schema.clone());
        let environment = Environment {
            schemas: None,
            context: None,
        };
        let versions = [
            json!({"groups": {"g1": {"scale": 1}, "g2": {"scale": 2}}, "list": ["a", "b"]}),
            json!({"groups": {"g1": {"scale": -1}, "g2": {"scale": 2}}, "list": ["a", "b"]}),
            json!({"groups": {"g1": {"scale": -1}, "g2": {"scale": 2, "x": 1}}, "list": ["b", "c"]}),
            json!({"groups": {"g2": {"scale": 2}, "g1": {"scale": 1}}, "list": ["b", "a"]}),
            json!({"groups": {"g1": {"scale": 1}, "g2": {"scale": 2}}, "list": ["a", "b"]}),
        ];
        for version in versions {
            let document = Arc::new(JsonDocument::parse(version.to_string()));
            let root = document.root().unwrap();
            let incremental = retained
                .validate(environment, root, Some(&document))
                .unwrap();
            let fresh = SchemaValidator::standalone(schema.clone())
                .validate(environment, root, None)
                .unwrap();
            assert_eq!(incremental, fresh, "{version}");
        }
    }

    #[test]
    fn retained_documents_survive_edits_that_reparse_the_rest() {
        let schema = json!({
            "additionalProperties": {
                "properties": {"v": {"type": "number"}},
                "additionalProperties": false
            }
        });
        let retained = SchemaValidator::standalone(schema.clone());
        let environment = Environment {
            schemas: None,
            context: None,
        };
        let versions = [
            r#"{"a": {"v": 1}, "b": {"v": 2}, "c": {"v": 3}}"#,
            r#"{"a": {"v": 1}, "b": {"v": "2}, "c": {"v": 3}}"#,
            r#"{"a": {"v": 1}, "b": {"v": 2, "w": 1}, "c": {"v": 3}}"#,
            r#"{"a": {"v": 1}, "c": {"v": 3}}"#,
            r#"{"a": {"v": 1}, /* "b": */ "c": {"v": "3"}}"#,
            r#"{"a": {"v": 1}, "b": {"v": 2}, "c": {"v": 3}}"#,
            r#"{"x": {"v": 1}, "a": {"v": 1}, "b": {"v": 2}, "c": {"v": 3}}"#,
        ];
        for version in versions {
            let document = Arc::new(JsonDocument::parse(version));
            let root = document.root().unwrap();
            let incremental = retained
                .validate(environment, root, Some(&document))
                .unwrap();
            let fresh = SchemaValidator::standalone(schema.clone())
                .validate(environment, root, None)
                .unwrap();
            assert_eq!(incremental, fresh, "{version}");
        }
    }
}

#[cfg(test)]
mod string_set_tests {
    use super::StringSet;

    #[test]
    fn string_sets_find_exactly_their_strings() {
        let owned: Vec<String> = (0..3000)
            .map(|index| format!("minecraft:item_{index}"))
            .chain(["", "a", "minecraft:"].map(str::to_owned))
            .collect();
        let strings: Box<[&'static str]> = owned
            .iter()
            .map(|text| &*Box::leak(text.clone().into_boxed_str()))
            .collect();
        let set = StringSet::new(strings).unwrap();
        for text in &owned {
            assert!(set.contains(text), "{text}");
        }
        for missing in [
            "b",
            "minecraft:item_3000",
            "minecraft:item_",
            "Minecraft:item_1",
        ] {
            assert!(!set.contains(missing), "{missing}");
        }
        let empty = StringSet::new(Box::new([])).unwrap();
        assert!(!empty.contains("") && !empty.contains("x"));
    }
}
