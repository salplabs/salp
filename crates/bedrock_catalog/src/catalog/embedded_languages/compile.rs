//! Compiles every definition's schema graph into its automaton, and collects
//! the rules they share.
//!
//! Compile-only, so its functions are `#[inline]`: see `salp_bedrock_bundle`.

use super::schema_graph::{applicators, SchemaGraph};
use super::*;

/// Rules shared across definitions, numbered as first seen.
#[derive(Default)]
pub(in crate::catalog) struct RuleTable {
    pub(super) rules: Vec<EmbeddedRule>,
    /// Each compiled definition's default Molang context, when it names one.
    defaults: BTreeMap<String, Arc<salp_editor_types::MolangContext>>,
}

impl RuleTable {
    #[inline]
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
    #[inline]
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
    #[inline]
    pub(in crate::catalog) fn into_set(
        self,
        automata: &BTreeMap<String, Vec<u8>>,
    ) -> EmbeddedLanguageSet {
        EmbeddedLanguageSet::decode(crate::schema_ir::Bytes::Owned(self.encode(automata).into()))
            .expect("compiled embedded languages decode")
    }
}

/// The path graph of one definition's schemas.
struct GraphBuilder<'a> {
    graph: SchemaGraph<'a>,
    /// What each accepting location's annotation says, by raw rule id.
    options: Vec<(EmbeddedLanguageKind, EmbeddedLanguageOptions)>,
}

impl<'a> GraphBuilder<'a> {
    #[inline]
    fn new(catalog: &'a BedrockCatalog) -> Self {
        Self {
            graph: SchemaGraph::new(catalog),
            options: Vec::new(),
        }
    }

    /// Expand every queued location.
    #[inline]
    fn run(&mut self) -> Result<(), BedrockSchemaError> {
        while let Some((value, key, state)) = self.graph.pending.pop() {
            self.expand(value, &key, state)?;
        }
        Ok(())
    }

    #[inline]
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
                let (node, document) = self.graph.target(&document, fragment.as_deref())?;
                let to = self.graph.state(node, &document);
                self.graph.nfa.empty(state, to);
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
#[inline]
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

impl BedrockCatalog {
    /// Every file definition's embedded languages, encoded.
    #[inline]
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
    #[inline]
    pub(in crate::catalog) fn compile_definition_languages(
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
    #[inline]
    pub(in crate::catalog) fn compile_schema_languages(
        &self,
        root: &str,
        defaults: &Arc<salp_editor_types::MolangContext>,
        rules: &mut RuleTable,
    ) -> Result<Vec<u8>, BedrockSchemaError> {
        let mut builder = GraphBuilder::new(self);
        let start = if root.is_empty() {
            builder.graph.nfa.state()
        } else {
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
    #[inline]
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
#[inline]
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
