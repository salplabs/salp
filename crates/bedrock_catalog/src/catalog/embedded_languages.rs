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
mod compile;
#[cfg(test)]
pub(super) use compile::RuleTable;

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
