//! Which JSON strings of a file definition hold Molang or mcfunction, and
//! how each is read.
//!
//! `cargo bedrock-data` compiles every definition's schema graph into one
//! [`salp_json::PointerAutomaton`]: schema locations are states, properties
//! are key edges, `items`, `additionalProperties` and `patternProperties`
//! are wildcard edges, and `$ref`s and applicators are empty moves, so a
//! recursive schema becomes a cycle and matches at any depth. Locations
//! annotated with `contentMediaType` accept that language's rule. The
//! automata and the few distinct rules are one artifact, read in place.
//!
//! Layout: `SEL1`, a `u32` header length, the JSON header (rules and each
//! definition's automaton range), zero padding to 4 bytes, the automata.

use super::*;
use salp_json::pointer_automaton::PointerMatch;
use salp_json::{PointerAutomaton, PointerRule};
#[cfg(any(test, feature = "compile"))]
use schema_graph::{applicators, SchemaGraph};

const MAGIC: &[u8; 4] = b"SEL1";

/// How a matched string is read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EmbeddedRule {
    Molang {
        context: Arc<salp_editor_types::MolangContext>,
        activation: EmbeddedLanguageActivation,
    },
    Mcfunction {
        leading_slash: EmbeddedMcfunctionLeadingSlash,
        activation: EmbeddedLanguageActivation,
    },
}

impl EmbeddedRule {
    pub fn activation(&self) -> &EmbeddedLanguageActivation {
        match self {
            Self::Molang { activation, .. } | Self::Mcfunction { activation, .. } => activation,
        }
    }

    /// Whether the decoded string `value` is in this language.
    pub fn activates(&self, value: &str) -> bool {
        self.activation().matches(value)
    }
}

/// One file definition's embedded languages: its automaton, in place, and
/// the rules it names. Cloning shares them.
#[derive(Clone)]
pub struct EmbeddedLanguages {
    set: Arc<EmbeddedLanguageSet>,
    /// The automaton's bytes in the set; empty for a definition without one.
    start: u32,
    end: u32,
    /// The definition's index in the set.
    at: u32,
}

impl std::fmt::Debug for EmbeddedLanguages {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EmbeddedLanguages")
            .field("bytes", &(self.end - self.start))
            .finish_non_exhaustive()
    }
}

/// An automaton that matches nothing.
static EMPTY: std::sync::LazyLock<Vec<u8>> = std::sync::LazyLock::new(|| {
    let mut nfa = salp_json::PointerNfa::new();
    let start = nfa.state();
    nfa.compile(start, |rules| Ok(rules.to_vec()))
        .expect("an empty automaton compiles")
});

impl EmbeddedLanguages {
    pub fn automaton(&self) -> PointerAutomaton<'_> {
        let bytes = &self.set.bytes[self.start as usize..self.end as usize];
        // Bundles are checked when built; a malformed one matches nothing.
        PointerAutomaton::new(bytes)
            .or_else(|_| PointerAutomaton::new(&EMPTY))
            .expect("the empty automaton reads")
    }

    pub fn rule(&self, rule: PointerRule) -> &EmbeddedRule {
        &self.set.rules[rule as usize]
    }

    /// The rules this definition's strings can match.
    pub fn rules(&self) -> Vec<&EmbeddedRule> {
        self.automaton()
            .named_rules()
            .into_iter()
            .map(|rule| self.rule(rule))
            .collect()
    }

    /// The Molang context this definition's fields read unless they name
    /// one: the file definition's `molangContext`.
    pub fn default_molang(&self) -> Option<&Arc<salp_editor_types::MolangContext>> {
        self.set.defaults.get(self.at as usize)?.as_ref()
    }

    /// The Molang context of the string at the decoded `path`: its rule's,
    /// or the definition's default where no rule reads it (a particle
    /// curve's key, say).
    pub fn molang_context_at<S: AsRef<str>>(
        &self,
        path: &[S],
    ) -> Option<Arc<salp_editor_types::MolangContext>> {
        self.rules_at(path)
            .into_iter()
            .find_map(|rule| match rule {
                EmbeddedRule::Molang { context, .. } => Some(Arc::clone(context)),
                EmbeddedRule::Mcfunction { .. } => None,
            })
            .or_else(|| self.default_molang().cloned())
    }

    /// Whether no string of this definition is in an embedded language.
    pub fn is_empty(&self) -> bool {
        self.automaton().root().is_dead()
    }

    /// Whether `other` is these very languages, not equal ones.
    pub fn same(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.set, &other.set) && self.start == other.start
    }

    /// Every embedded string of `document` whose text activates its rule,
    /// in document order. Subtrees no rule reaches are skipped unread.
    pub fn walk<'d>(
        &self,
        document: &'d salp_json::JsonDocument,
        mut found: impl FnMut(PointerMatch<'_, 'd>, &EmbeddedRule),
    ) {
        self.automaton().walk(document, |hit| {
            let rule = self.rule(hit.rule);
            if hit.node.as_str().is_some_and(|text| rule.activates(text)) {
                found(hit, rule);
            }
        });
    }

    /// [`walk`](Self::walk) over the members a lookup sees, skipping those a
    /// later duplicate key shadows: what the project index reads.
    pub fn walk_visible<'d>(
        &self,
        document: &'d salp_json::JsonDocument,
        mut found: impl FnMut(PointerMatch<'_, 'd>, &EmbeddedRule),
    ) {
        self.automaton().walk_visible(document, |hit| {
            let rule = self.rule(hit.rule);
            if hit.node.as_str().is_some_and(|text| rule.activates(text)) {
                found(hit, rule);
            }
        });
    }

    /// The rules a string at the decoded `path` matches, before activation.
    pub fn rules_at<S: AsRef<str>>(&self, path: &[S]) -> Vec<&EmbeddedRule> {
        self.automaton()
            .match_path(path)
            .map(|rule| self.rule(rule))
            .collect()
    }
}

/// Every definition's automaton and the rules they name.
pub(crate) struct EmbeddedLanguageSet {
    bytes: crate::schema_ir::Bytes,
    rules: Box<[EmbeddedRule]>,
    /// Sorted by id: each definition's automaton range in `bytes`.
    definitions: Box<[(Box<str>, u32, u32)]>,
    /// Each definition's default Molang context, in `definitions` order.
    defaults: Box<[Option<Arc<salp_editor_types::MolangContext>>]>,
}

#[derive(Serialize, Deserialize)]
struct Header {
    contexts: Vec<salp_editor_types::MolangContext>,
    rules: Vec<StoredRule>,
    /// `(definition, start, end)`, sorted by definition, ranges into the
    /// bytes after the header.
    definitions: Vec<(String, u32, u32)>,
    /// Each definition's default Molang context, in `definitions` order, as
    /// an index into `contexts`.
    #[serde(default)]
    defaults: Vec<Option<u32>>,
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "language", rename_all = "camelCase")]
enum StoredRule {
    Molang {
        context: u32,
        activation: EmbeddedLanguageActivation,
    },
    Mcfunction {
        leading_slash: EmbeddedMcfunctionLeadingSlash,
        activation: EmbeddedLanguageActivation,
    },
}

impl EmbeddedLanguageSet {
    /// Read an encoded set: its small header is decoded, the automata stay
    /// in `bytes`.
    pub(crate) fn decode(bytes: crate::schema_ir::Bytes) -> Result<Self, String> {
        let invalid = |what: &str| format!("invalid embedded languages: {what}");
        let len = bytes
            .strip_prefix(MAGIC.as_slice())
            .and_then(|rest| rest.get(..4))
            .map(|len| u32::from_le_bytes(len.try_into().unwrap()) as usize)
            .ok_or_else(|| invalid("magic"))?;
        let header = bytes.get(8..8 + len).ok_or_else(|| invalid("header"))?;
        let header: Header =
            serde_json::from_slice(header).map_err(|error| invalid(&error.to_string()))?;
        let base = (8 + len).div_ceil(4) * 4;
        let contexts: Vec<Arc<salp_editor_types::MolangContext>> =
            header.contexts.into_iter().map(Arc::new).collect();
        let rules = header
            .rules
            .into_iter()
            .map(|rule| match rule {
                StoredRule::Molang {
                    context,
                    activation,
                } => Ok(EmbeddedRule::Molang {
                    context: Arc::clone(
                        contexts
                            .get(context as usize)
                            .ok_or_else(|| invalid("context"))?,
                    ),
                    activation,
                }),
                StoredRule::Mcfunction {
                    leading_slash,
                    activation,
                } => Ok(EmbeddedRule::Mcfunction {
                    leading_slash,
                    activation,
                }),
            })
            .collect::<Result<Box<[_]>, String>>()?;
        let mut definitions = Vec::with_capacity(header.definitions.len());
        for (id, start, end) in header.definitions {
            let (start, end) = (base as u32 + start, base as u32 + end);
            if start > end || end as usize > bytes.len() {
                return Err(invalid("definition range"));
            }
            definitions.push((id.into_boxed_str(), start, end));
        }
        if !definitions.windows(2).all(|pair| pair[0].0 < pair[1].0) {
            return Err(invalid("definition order"));
        }
        let defaults = header
            .defaults
            .into_iter()
            .map(|context| {
                context
                    .map(|context| contexts.get(context as usize).cloned())
                    .map(|context| context.ok_or_else(|| invalid("default context")))
                    .transpose()
            })
            .collect::<Result<Box<[_]>, String>>()?;
        Ok(Self {
            bytes,
            rules,
            definitions: definitions.into(),
            defaults,
        })
    }

    pub(crate) fn languages(
        self: &Arc<Self>,
        definition: &str,
    ) -> Result<EmbeddedLanguages, BedrockSchemaError> {
        let at = self
            .definitions
            .binary_search_by(|(id, ..)| (**id).cmp(definition))
            .map_err(|_| {
                BedrockSchemaError::Data(format!("unknown file definition `{definition}`"))
            })?;
        let (_, start, end) = self.definitions[at];
        Ok(EmbeddedLanguages {
            set: Arc::clone(self),
            start,
            end,
            at: at as u32,
        })
    }

    /// Check every automaton and that each names only known rules: what
    /// reading trusts.
    pub(crate) fn check(self: &Arc<Self>) -> Result<(), String> {
        for (id, ..) in self.definitions.iter() {
            let languages = self.languages(id).map_err(|error| error.to_string())?;
            let bytes = &self.bytes[languages.start as usize..languages.end as usize];
            let automaton =
                PointerAutomaton::new(bytes).map_err(|error| format!("{id}: {error}"))?;
            automaton
                .check()
                .map_err(|error| format!("{id}: {error}"))?;
            if automaton
                .named_rules()
                .last()
                .is_some_and(|rule| *rule as usize >= self.rules.len())
            {
                return Err(format!("{id}: an unknown embedded-language rule"));
            }
        }
        Ok(())
    }
}

/// Rules shared across definitions, numbered as first seen.
#[cfg(any(test, feature = "compile"))]
#[derive(Default)]
pub(super) struct RuleTable {
    rules: Vec<EmbeddedRule>,
    /// Each compiled definition's default Molang context, when it names one.
    defaults: BTreeMap<String, Arc<salp_editor_types::MolangContext>>,
}

#[cfg(any(test, feature = "compile"))]
impl RuleTable {
    fn id(&mut self, rule: EmbeddedRule) -> Result<PointerRule, String> {
        if let Some(at) = self.rules.iter().position(|known| *known == rule) {
            return Ok(at as PointerRule);
        }
        let id = PointerRule::try_from(self.rules.len())
            .map_err(|_| "too many embedded-language rules".to_owned())?;
        self.rules.push(rule);
        Ok(id)
    }

    /// The set, encoded with `automata` (by definition id).
    pub(super) fn encode(&self, automata: &BTreeMap<String, Vec<u8>>) -> Vec<u8> {
        let mut contexts: Vec<salp_editor_types::MolangContext> = Vec::new();
        let mut intern = |context: &salp_editor_types::MolangContext| {
            contexts
                .iter()
                .position(|known| known == context)
                .unwrap_or_else(|| {
                    contexts.push(context.clone());
                    contexts.len() - 1
                }) as u32
        };
        let rules = self
            .rules
            .iter()
            .map(|rule| match rule {
                EmbeddedRule::Molang {
                    context,
                    activation,
                } => StoredRule::Molang {
                    context: intern(context),
                    activation: activation.clone(),
                },
                EmbeddedRule::Mcfunction {
                    leading_slash,
                    activation,
                } => StoredRule::Mcfunction {
                    leading_slash: *leading_slash,
                    activation: activation.clone(),
                },
            })
            .collect();
        let mut body = Vec::new();
        let definitions = automata
            .iter()
            .map(|(id, automaton)| {
                let start = body.len() as u32;
                body.extend_from_slice(automaton);
                (id.clone(), start, body.len() as u32)
            })
            .collect();
        let defaults = automata
            .keys()
            .map(|id| self.defaults.get(id).map(|context| intern(context)))
            .collect();
        let header = serde_json::to_vec(&Header {
            contexts,
            rules,
            definitions,
            defaults,
        })
        .expect("embedded languages serialize");
        let mut bytes = MAGIC.to_vec();
        bytes.extend((header.len() as u32).to_le_bytes());
        bytes.extend(header);
        bytes.resize(bytes.len().div_ceil(4) * 4, 0);
        bytes.extend(body);
        bytes
    }

    #[cfg(test)]
    pub(super) fn into_set(self, automata: &BTreeMap<String, Vec<u8>>) -> EmbeddedLanguageSet {
        EmbeddedLanguageSet::decode(crate::schema_ir::Bytes::Owned(self.encode(automata).into()))
            .expect("compiled embedded languages decode")
    }
}

/// The path graph of one definition's schemas.
#[cfg(any(test, feature = "compile"))]
struct GraphBuilder<'a> {
    graph: SchemaGraph<'a>,
    /// Documents that can lead to an embedded language; references to others
    /// are not followed.
    reachable: BTreeSet<String>,
    /// What each accepting location's annotation says, by raw rule id.
    options: Vec<(EmbeddedLanguageKind, EmbeddedLanguageOptions)>,
}

#[cfg(any(test, feature = "compile"))]
impl<'a> GraphBuilder<'a> {
    fn new(catalog: &'a BedrockCatalog) -> Self {
        Self {
            graph: SchemaGraph::new(catalog),
            reachable: BTreeSet::new(),
            options: Vec::new(),
        }
    }

    /// Expand every queued location.
    fn run(&mut self) -> Result<(), BedrockSchemaError> {
        while let Some((value, key, state)) = self.graph.pending.pop() {
            self.expand(value, &key, state)?;
        }
        Ok(())
    }

    fn expand(
        &mut self,
        value: Schema<'a>,
        key: &Arc<str>,
        state: u32,
    ) -> Result<(), BedrockSchemaError> {
        let Some(object) = value.as_object() else {
            return Ok(());
        };
        if let Some((language, options)) = annotation(value, key)? {
            self.options.push((language, options));
            let rule = PointerRule::try_from(self.options.len() - 1).map_err(|_| {
                BedrockSchemaError::Data("too many embedded-language annotations".into())
            })?;
            self.graph.nfa.accept(state, rule);
        }
        if let Some(reference) = object.get("$ref").and_then(Schema::as_str) {
            if let Some((document, fragment)) =
                resolve_schema_reference_with_pointer(key, reference)
            {
                if self.reachable.contains(&document) {
                    let (node, document) = self.graph.target(&document, fragment.as_deref())?;
                    let to = self.graph.state(node, &document);
                    self.graph.nfa.empty(state, to);
                }
            }
        }
        if let Some(properties) = object.get("properties").and_then(Schema::as_object) {
            for (name, schema) in properties {
                let to = self.graph.state(schema, key);
                // A property named `*` is how a pattern spells any key.
                if name == "*" {
                    self.graph.nfa.wildcard(state, to);
                } else {
                    self.graph.nfa.literal(state, name, to);
                }
            }
        }
        if let Some(patterns) = object.get("patternProperties").and_then(Schema::as_object) {
            for schema in patterns.values() {
                let to = self.graph.state(schema, key);
                self.graph.nfa.wildcard(state, to);
            }
        }
        for keyword in ["items", "additionalProperties"] {
            if let Some(schema) = object.get(keyword) {
                let to = self.graph.state(schema, key);
                self.graph.nfa.wildcard(state, to);
            }
        }
        for schema in applicators(object).chain(object.get("not")) {
            let to = self.graph.state(schema, key);
            self.graph.nfa.empty(state, to);
        }
        // Definitions only apply where referenced by a schema fragment.
        Ok(())
    }
}

/// The embedded-language annotation of `value`, with Molang argument sources
/// resolved against `key`.
#[cfg(any(test, feature = "compile"))]
fn annotation(
    value: Schema<'_>,
    key: &str,
) -> Result<Option<(EmbeddedLanguageKind, EmbeddedLanguageOptions)>, BedrockSchemaError> {
    let Some((language, mut options)) =
        embedded_language_annotation(value).map_err(|message| BedrockSchemaError::Schema {
            schema: key.to_owned(),
            message,
        })?
    else {
        return Ok(None);
    };
    if let Some(context) = options.molang.as_mut() {
        for reference in Arc::make_mut(context).arguments.values_mut() {
            let (target, fragment) = resolve_schema_reference_with_pointer(key, reference)
                .ok_or_else(|| {
                    BedrockSchemaError::Data(format!(
                        "invalid Molang argument source `{reference}`"
                    ))
                })?;
            *reference = format!("{target}#{}", fragment.unwrap_or_default());
        }
    }
    Ok(Some((language, options)))
}

#[cfg(any(test, feature = "compile"))]
impl BedrockCatalog {
    /// Every file definition's embedded languages, encoded.
    pub(crate) fn compile_embedded_languages(&self) -> Result<Vec<u8>, String> {
        let mut rules = RuleTable::default();
        let mut automata = BTreeMap::new();
        for definition in self.definitions.iter() {
            let automaton = self
                .compile_definition_languages(&definition.id, &mut rules)
                .map_err(|error| format!("{}: {error}", definition.id))?;
            automata.insert(definition.id.clone(), automaton);
        }
        Ok(rules.encode(&automata))
    }

    /// One definition's automaton, naming rules in `rules`.
    pub(super) fn compile_definition_languages(
        &self,
        definition_id: &str,
        rules: &mut RuleTable,
    ) -> Result<Vec<u8>, BedrockSchemaError> {
        let definition = self
            .definitions
            .iter()
            .find(|definition| definition.id == definition_id)
            .ok_or_else(|| {
                BedrockSchemaError::Data(format!("unknown file definition `{definition_id}`"))
            })?;
        let defaults = self.molang_context_defaults(definition)?;
        if definition.molang_context.is_some() {
            rules
                .defaults
                .insert(definition_id.to_owned(), Arc::clone(&defaults));
        }
        self.compile_schema_languages(&definition.schema, &defaults, rules)
    }

    /// The automaton of the documents under schema `root` (none when empty),
    /// whose Molang fields read `defaults` unless they name a context.
    pub(super) fn compile_schema_languages(
        &self,
        root: &str,
        defaults: &Arc<salp_editor_types::MolangContext>,
        rules: &mut RuleTable,
    ) -> Result<Vec<u8>, BedrockSchemaError> {
        let mut builder = GraphBuilder::new(self);
        let start = if root.is_empty() {
            builder.graph.nfa.state()
        } else {
            let reachable = self.embedded_reachable_schemas(root)?;
            builder.reachable = reachable
                .get(EmbeddedLanguageKind::Molang)
                .union(reachable.get(EmbeddedLanguageKind::Mcfunction))
                .cloned()
                .collect();
            let (node, key) = builder.graph.target(root, None)?;
            let start = builder.graph.state(node, &key);
            builder.run()?;
            start
        };
        let options = std::mem::take(&mut builder.options);
        builder
            .graph
            .nfa
            .compile(start, |raw| {
                resolve_rules(raw, &options, defaults)?
                    .into_iter()
                    .map(|rule| rules.id(rule))
                    .collect()
            })
            .map_err(BedrockSchemaError::Data)
    }

    /// The Molang context a definition's fields read unless they name one.
    fn molang_context_defaults(
        &self,
        definition: &Definition,
    ) -> Result<Arc<salp_editor_types::MolangContext>, BedrockSchemaError> {
        let Some(reference) = &definition.molang_context else {
            return Ok(Arc::default());
        };
        let missing = || BedrockSchemaError::Data(format!("missing Molang context `{reference}`"));
        let (key, fragment) = normalize_schema_reference(reference).ok_or_else(|| {
            BedrockSchemaError::Data(format!("invalid Molang context `{reference}`"))
        })?;
        // The annotation at the location itself, or behind its references
        // and applicators, without reading any key.
        let mut graph = SchemaGraph::new(self);
        let (node, key) = graph.target(&key, fragment.as_deref())?;
        let mut stack = vec![(node, key)];
        let mut seen = HashSet::new();
        while let Some((value, key)) = stack.pop() {
            if !seen.insert((value.id(), Arc::clone(&key))) {
                continue;
            }
            let Some(object) = value.as_object() else {
                continue;
            };
            if let Some((EmbeddedLanguageKind::Molang, options)) = annotation(value, &key)? {
                if let Some(context) = options.molang {
                    return Ok(context);
                }
            }
            if let Some(reference) = object.get("$ref").and_then(Schema::as_str) {
                if let Some((document, fragment)) =
                    resolve_schema_reference_with_pointer(&key, reference)
                {
                    stack.push(graph.target(&document, fragment.as_deref())?);
                }
            }
            for schema in applicators(object).chain(object.get("not")) {
                stack.push((schema, Arc::clone(&key)));
            }
        }
        Err(missing())
    }
}

/// The rules a string matches where the annotations `raw` (ids into
/// `options`) all apply: one per language. Annotations of one language agree,
/// except that a context-free marker defers to a field profile, and an
/// annotation without activation wins over one with it (either `anyOf`
/// branch may apply); a Molang field without one reads `defaults`.
#[cfg(any(test, feature = "compile"))]
fn resolve_rules(
    raw: &[PointerRule],
    options: &[(EmbeddedLanguageKind, EmbeddedLanguageOptions)],
    defaults: &Arc<salp_editor_types::MolangContext>,
) -> Result<Vec<EmbeddedRule>, String> {
    let mut merged: [Option<EmbeddedLanguageOptions>; 2] = [None, None];
    for &rule in raw {
        let (language, options) = &options[rule as usize];
        let slot = &mut merged[*language as usize];
        match slot {
            None => *slot = Some(options.clone()),
            Some(existing) => {
                // Either branch of an `anyOf` may apply: when one reads every
                // string there as the language, so does the place.
                let unconditional = EmbeddedLanguageActivation::default();
                let activation = if existing.activation == options.activation {
                    Some(options.activation.clone())
                } else if existing.activation == unconditional
                    || options.activation == unconditional
                {
                    Some(unconditional)
                } else {
                    None
                };
                if existing.leading_slash != options.leading_slash
                    || activation.is_none()
                    || (existing.molang.is_some()
                        && options.molang.is_some()
                        && existing.molang != options.molang)
                {
                    return Err(format!(
                        "conflicting embedded-language options at one place: {existing:?} and {options:?}"
                    ));
                }
                existing.activation = activation.expect("checked above");
                if existing.molang.is_none() {
                    existing.molang = options.molang.clone();
                }
            }
        }
    }
    let [molang, mcfunction] = merged;
    Ok(molang
        .map(|options| EmbeddedRule::Molang {
            context: options.molang.unwrap_or_else(|| Arc::clone(defaults)),
            activation: options.activation,
        })
        .into_iter()
        .chain(mcfunction.map(|options| EmbeddedRule::Mcfunction {
            leading_slash: options.leading_slash,
            activation: options.activation,
        }))
        .collect())
}

#[cfg(test)]
impl BedrockCatalog {
    /// The embedded languages under schema `root`, compiled on their own, and
    /// the rules they name: what a definition with that schema would get.
    pub(super) fn schema_languages(
        &self,
        root: &str,
    ) -> Result<(EmbeddedLanguages, Vec<EmbeddedRule>), BedrockSchemaError> {
        let mut rules = RuleTable::default();
        let automaton = self.compile_schema_languages(root, &Arc::default(), &mut rules)?;
        let listed = rules.rules.clone();
        let automata = BTreeMap::from([(String::new(), automaton)]);
        Ok((Arc::new(rules.into_set(&automata)).languages("")?, listed))
    }
}

#[cfg(test)]
impl EmbeddedLanguages {
    /// The decoded path of `pointer`, where `*` is a key no schema names.
    fn test_path(pointer: &str) -> Vec<String> {
        pointer
            .split('/')
            .skip(1)
            .map(|segment| match segment {
                "*" => "zz-any-key".to_owned(),
                segment => salp_json::decode_pointer_segment(segment),
            })
            .collect()
    }

    /// The Molang rule of a string at `pointer`.
    pub(crate) fn molang_at(
        &self,
        pointer: &str,
    ) -> Option<(
        Arc<salp_editor_types::MolangContext>,
        EmbeddedLanguageActivation,
    )> {
        self.rules_at(&Self::test_path(pointer))
            .into_iter()
            .find_map(|rule| match rule {
                EmbeddedRule::Molang {
                    context,
                    activation,
                } => Some((Arc::clone(context), activation.clone())),
                EmbeddedRule::Mcfunction { .. } => None,
            })
    }

    /// The mcfunction rule of a string at `pointer`.
    pub(crate) fn mcfunction_at(
        &self,
        pointer: &str,
    ) -> Option<(EmbeddedMcfunctionLeadingSlash, EmbeddedLanguageActivation)> {
        self.rules_at(&Self::test_path(pointer))
            .into_iter()
            .find_map(|rule| match rule {
                EmbeddedRule::Mcfunction {
                    leading_slash,
                    activation,
                } => Some((*leading_slash, activation.clone())),
                EmbeddedRule::Molang { .. } => None,
            })
    }

    /// The automaton's bytes, for comparing compilations.
    pub(crate) fn bytes(&self) -> &[u8] {
        &self.set.bytes[self.start as usize..self.end as usize]
    }
}
