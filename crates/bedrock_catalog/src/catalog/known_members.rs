//! Warn about object members no schema declares.
//!
//! Most authored objects leave out `additionalProperties`, so validation
//! accepts any member in them: a typo beside a component's real properties
//! passes, and so does a component Minecraft does not have. Rejecting them
//! would also reject what a newer Minecraft added, so they are warnings, and
//! so are the members a closed object rejects ([`report_alike`]).
//!
//! `cargo bedrock-data` compiles every definition's schema graph into one
//! [`PointerAutomaton`], entered by the definition's schema document.
//! A place in it stands for every schema that may apply there, whichever
//! format version, experiment or union branch it depends on, so a member some
//! other branch declares is known. An object is only checked where its schemas
//! declare names and none of them opens it: `additionalProperties` other than
//! `false`, `patternProperties` and `propertyNames` leave its names to the
//! author, as does a reference whose `output` is `properties`.

use super::*;
use salp_json::pointer_automaton::{pointer_of, PathSegment};
use salp_json::{JsonKind, JsonNode, JsonObject, PointerAutomaton, PointerRule, PointerState};
use salp_syntax::Severity;

/// The only rule of the compiled automaton: every name of an object here is
/// one of the state's edges.
const CLOSED: PointerRule = 0;

/// The code of a finding for a member no schema declares.
const UNKNOWN: &str = "unknown-property";
const HELP: &str =
    "Check the spelling. If Minecraft added this recently, Salp may not know it yet.";

/// The help for a member only another version or branch declares.
const ELSEWHERE_HELP: &str =
    "Another format version, experiment or form of this object has it. Check the `format_version` and the properties beside it.";

/// The segment array items sit under. Items and members are apart, or an
/// array beside an object in a union would declare every member.
const ITEMS: &str = "\0items";

/// Findings for the members of `instance`, a document of the definition whose
/// schema is `key`, that no schema declares.
pub(super) fn unknown_members(
    automaton: PointerAutomaton<'_>,
    key: &str,
    instance: JsonNode<'_>,
) -> Vec<BedrockSchemaDiagnostic> {
    let mut walk = Walk {
        automaton,
        path: Vec::new(),
        findings: Vec::new(),
    };
    let start = automaton.key(automaton.root(), key);
    if !start.is_dead() {
        walk.value(instance, start);
    }
    walk.findings
}

/// Whether any schema of the definition declares `name` in the object at
/// `pointer`. A wildcard does not count: it takes every name.
pub(super) fn declares(
    automaton: PointerAutomaton<'_>,
    key: &str,
    instance: JsonNode<'_>,
    pointer: &str,
    name: &str,
) -> bool {
    let mut state = automaton.key(automaton.root(), key);
    let mut node = Some(instance);
    for segment in pointer.split('/').skip(1) {
        let segment = salp_json::decode_pointer_segment_cow(segment);
        let (label, next) = match node.and_then(|node| node.as_array()) {
            Some(items) => {
                let at = segment.parse().ok();
                (ITEMS, at.and_then(|at| items.into_iter().nth(at)))
            }
            None => (&*segment, node.and_then(|node| node.get(&segment))),
        };
        state = automaton.key(state, label);
        node = next;
    }
    !state.is_dead() && automaton.labels(state).any(|label| label == name)
}

struct Walk<'a, 'd> {
    automaton: PointerAutomaton<'a>,
    path: Vec<PathSegment<'d>>,
    findings: Vec<BedrockSchemaDiagnostic>,
}

impl<'d> Walk<'_, 'd> {
    fn value(&mut self, node: JsonNode<'d>, state: PointerState) {
        if state.is_leaf() && !state.is_hit() {
            return;
        }
        match node.kind() {
            JsonKind::Object => {
                if let Some(object) = node.as_object() {
                    self.object(object, state);
                }
            }
            JsonKind::Array => {
                let items = self.automaton.key(state, ITEMS);
                if items.is_dead() {
                    return;
                }
                for (index, item) in node.as_array().into_iter().flatten().enumerate() {
                    self.path.push(PathSegment::Index(index));
                    self.value(item, items);
                    self.path.pop();
                }
            }
            _ => {}
        }
    }

    fn object(&mut self, object: JsonObject<'d>, state: PointerState) {
        let closed = self.automaton.rules(state).any(|rule| rule == CLOSED);
        for member in object.entries() {
            let name = member.key.as_str();
            let next = self.automaton.key(state, name);
            if !next.is_dead() {
                self.path.push(PathSegment::Key(name));
                self.value(member.value, next);
                self.path.pop();
            } else if closed && could_be_minecraft(name) {
                self.report(name, state, member.key.span(), member.value.span());
            }
        }
    }

    #[cold]
    fn report(
        &mut self,
        name: &str,
        state: PointerState,
        key: salp_syntax::Span,
        value: salp_syntax::Span,
    ) {
        let known = self.automaton.labels(state).filter(|label| *label != ITEMS);
        let suggestion = spelling::suggest(name, known);
        let message = spelling::did_you_mean(format!("Unknown property `{name}`."), suggestion);
        let pointer = pointer_of(&self.path);
        // The member may be a new one: never offer to delete it.
        let fixes = suggestion
            .map(|suggestion| {
                let target = BedrockSchemaFixTarget::Existing {
                    key_start: key.start,
                    value,
                };
                rename_fix(&pointer, name, suggestion, Some(target))
            })
            .into_iter()
            .collect();
        self.findings.push(BedrockSchemaDiagnostic {
            declare: None,
            severity: Severity::Warning,
            code: UNKNOWN,
            instance_path: pointer,
            message,
            help: HELP,
            fixes,
            accepts_string: false,
            span: Some(key),
            pointer_span: Some(key),
        });
    }
}

/// Report the members of `instance` no schema declares alike, whether an
/// object leaves unknown members open or closes with `additionalProperties:
/// false`. `findings` are the schema's own, where only a closed object rejects
/// a member; `unknown` are those of [`unknown_members`], which know the names
/// of every version and branch and so replace them. A member `declared`, by
/// object and name, says that it belongs to another version or branch.
pub(super) fn report_alike(
    findings: &mut Vec<BedrockSchemaDiagnostic>,
    unknown: Vec<BedrockSchemaDiagnostic>,
    instance: JsonNode<'_>,
    target: Option<&str>,
    declared: impl Fn(&str, &str) -> bool,
) {
    if unknown.is_empty() && !findings.iter().any(|finding| finding.code == UNKNOWN) {
        return;
    }
    let covers = catalog_covers(instance, target);
    let (source, start) = (instance.source_text(), instance.span().start);
    findings.retain_mut(|finding| {
        if finding.code != UNKNOWN {
            return true;
        }
        let name = finding.span.and_then(|span| {
            source.get(span.start.checked_sub(start)? as usize..(span.end - start) as usize)
        });
        let Some(raw) = name else {
            return false;
        };
        let decoded = salp_json::decode_string_literal(raw);
        let name = decoded.as_deref().unwrap_or_else(|| raw.trim_matches('\''));
        if !covers
            || !could_be_minecraft(name)
            || unknown.iter().any(|other| other.span == finding.span)
        {
            return false;
        }
        finding.severity = Severity::Warning;
        finding.help = HELP;
        // As in `report`, only a misspelling can be fixed.
        finding.fixes.retain(|fix| fix.rename.is_some());
        if declared(&finding.instance_path, name) {
            finding.message = format!("Property `{name}` is not available here.");
            finding.help = ELSEWHERE_HELP;
            finding.fixes.clear();
        }
        true
    });
    if covers {
        findings.extend(unknown);
    }
}

/// Whether Minecraft could be meant to read `name`. Other namespaces are the
/// author's, and names it reads start with a letter, after the `+` or
/// `-` of a material's list keys, unlike `$schema`, `//comment` or the
/// variables of JSON UI.
fn could_be_minecraft(name: &str) -> bool {
    name.strip_prefix(['+', '-'])
        .unwrap_or(name)
        .starts_with(|first: char| first.is_ascii_alphabetic())
        && name
            .split_once(':')
            .is_none_or(|(namespace, _)| namespace == "minecraft")
}

/// Whether the catalog covers the `format_version` of `instance` and the
/// project's `target` version. It cannot tell what a newer one added.
pub(super) fn catalog_covers(instance: JsonNode<'_>, target: Option<&str>) -> bool {
    let format = instance.get("format_version").and_then(JsonNode::as_str);
    if format.is_some_and(|format| DocumentVersion::parse(Some(format)) == DocumentVersion::Unknown)
    {
        return false;
    }
    let versions = salp_bedrock_data::format_version_slice().unwrap_or_default();
    // `beta` is no version to compare; the target bounds it.
    [format, target].into_iter().flatten().all(|version| {
        compare_versions(version, version).is_none()
            || versions
                .iter()
                .rev()
                .any(|known| compare_versions(version, known).is_some_and(|order| !order.is_gt()))
    })
}

#[cfg(any(test, feature = "compile"))]
pub(super) mod compile {
    use super::*;
    use crate::schema_ir::Object;
    use schema_graph::{applicators, SchemaGraph};

    // What a schema says about a place, before the places that share a path
    // are taken together.
    /// The place exists.
    const VALUE: PointerRule = 0;
    /// Some of the object's names are declared.
    const NAMES: PointerRule = 1;
    /// The object's names are the author's.
    const OPEN: PointerRule = 2;

    impl BedrockCatalog {
        /// The automaton of every file definition's schema.
        #[inline]
        pub(crate) fn compile_known_members(&self) -> Result<Vec<u8>, String> {
            let schemas: BTreeSet<&str> = self
                .definitions
                .iter()
                .map(|definition| definition.schema.as_str())
                .filter(|schema| !schema.is_empty())
                .collect();
            self.compile_members_of(schemas)
                .map_err(|error| error.to_string())
        }

        pub(super) fn compile_members_of<'k>(
            &self,
            schemas: impl IntoIterator<Item = &'k str>,
        ) -> Result<Vec<u8>, BedrockSchemaError> {
            let mut graph = SchemaGraph::new(self);
            let root = graph.nfa.state();
            for schema in schemas {
                let (node, key) = graph.target(schema, None)?;
                let start = graph.state(node, &key);
                graph.nfa.literal(root, schema, start);
            }
            // Where a schema requires a member without describing it.
            let required = graph.nfa.state();
            graph.nfa.accept(required, VALUE);
            while let Some((value, key, state)) = graph.pending.pop() {
                expand(&mut graph, value, &key, state, required)?;
            }
            graph
                .nfa
                .compile(root, |found| {
                    Ok(if found.contains(&NAMES) && !found.contains(&OPEN) {
                        vec![CLOSED]
                    } else {
                        Vec::new()
                    })
                })
                .map_err(BedrockSchemaError::Data)
        }
    }

    #[inline]
    fn expand<'a>(
        graph: &mut SchemaGraph<'a>,
        value: Schema<'a>,
        key: &Arc<str>,
        state: u32,
        required: u32,
    ) -> Result<(), BedrockSchemaError> {
        graph.nfa.accept(state, VALUE);
        let Some(object) = value.as_object() else {
            return Ok(());
        };
        if let Some(reference) = object.get("$ref").and_then(Schema::as_str) {
            if let Some((document, fragment)) =
                resolve_schema_reference_with_pointer(key, reference)
            {
                let (node, document) = graph.target(&document, fragment.as_deref())?;
                let to = graph.state(node, &document);
                graph.nfa.empty(state, to);
            }
        }
        for schema in applicators(object) {
            let to = graph.state(schema, key);
            graph.nfa.empty(state, to);
        }
        if let Some(properties) = object.get("properties").and_then(Schema::as_object) {
            for (name, schema) in properties {
                let to = graph.state(schema, key);
                graph.nfa.literal(state, name, to);
                graph.nfa.accept(state, NAMES);
            }
        }
        for name in object
            .get("required")
            .and_then(Schema::as_array)
            .into_iter()
            .flatten()
            .filter_map(Schema::as_str)
        {
            graph.nfa.literal(state, name, required);
        }
        for schema in object
            .get("patternProperties")
            .and_then(Schema::as_object)
            .into_iter()
            .flat_map(|patterns| patterns.values())
            .chain(object.get("additionalProperties"))
        {
            if schema.as_bool() != Some(false) {
                let to = graph.state(schema, key);
                graph.nfa.wildcard(state, to);
                graph.nfa.accept(state, OPEN);
            }
        }
        if object.contains_key("propertyNames") || names_come_from_the_project(object) {
            graph.nfa.accept(state, OPEN);
        }
        let items = object.get("items").into_iter().flat_map(|items| {
            let tuple = items.as_array().into_iter().flatten();
            tuple.chain(items.as_object().is_some().then_some(items))
        });
        for schema in items.chain(object.get("additionalItems")) {
            let to = graph.state(schema, key);
            graph.nfa.literal(state, ITEMS, to);
        }
        Ok(())
    }

    /// Whether a reference or completion here proposes object keys.
    #[inline]
    fn names_come_from_the_project(object: Object<'_>) -> bool {
        ["x-salp-reference", "x-salp-completion"]
            .into_iter()
            .filter_map(|keyword| object.get(keyword))
            .flat_map(|source| [Some(source), source.get("path")])
            .flatten()
            .any(|source| source.get("output").and_then(Schema::as_str) == Some("properties"))
    }
}
