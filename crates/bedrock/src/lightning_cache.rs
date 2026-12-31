//! Typed declarative extraction from shared JSON, translation, command, and
//! Script AST (`script.query`) analysis. Instructions compile JSON paths once
//! and evaluate record predicates/transforms in Rust. Vendored executable
//! scripts are rejected by typed deserialization.

use crate::lightning_entry::EntryBuilder;
use salp_bedrock_catalog::PackRoots;
#[cfg(test)]
use salp_bedrock_catalog::SchemaIndexValue;

use std::collections::{BTreeMap, BTreeSet};
use std::io::Write as _;
use std::sync::Arc;

use salp_fs::normalize_slashes;

#[cfg(test)]
use salp_bedrock_data::BedrockDataHandle;
use salp_bedrock_data::DataBytes;
use salp_json::pointer_automaton::{PointerAutomaton, PointerState};
use salp_json::{JsonKind, JsonNode, NodeId};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[cfg(any(test, feature = "compile"))]
mod compile;
#[cfg(any(test, feature = "compile"))]
pub(crate) use compile::{check_hosts, compile_lightning_file, encode_lightning};
#[cfg(any(test, feature = "compile"))]
pub use compile::{load_lightning_instructions, LightningInstruction};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize, Serialize)]
pub enum LightningSource {
    #[default]
    #[serde(rename = "json.values")]
    Json,
    #[serde(rename = "lang.entries")]
    Lang,
    #[serde(rename = "mcfunction.arguments")]
    Commands,
    /// Structural Oxc query (`match` + `select` path into the hit).
    #[serde(rename = "script.query")]
    ScriptQuery,
    /// The `variable.` names Molang expressions read and write.
    #[serde(rename = "molang.variables")]
    MolangVariables,
    /// The `variable.` names Molang expressions read and write through
    /// `->`, with the subject they belong to (`context.owning_entity`).
    #[serde(rename = "molang.redirectedVariables")]
    MolangRedirectedVariables,
    /// String and integer leaves at a path into a binary file's NBT, such
    /// as a `.mcstructure`'s jigsaw blocks: compound members are keys, list
    /// elements indexes.
    #[serde(rename = "nbt.values")]
    Nbt,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Predicate {
    pub equals: Option<String>,
    pub starts_with: Option<String>,
    pub ends_with: Option<String>,
    pub contains: Option<String>,
    #[serde(default, deserialize_with = "deserialize_string_list")]
    pub not_starts_with: Vec<String>,
}
impl Predicate {
    pub(crate) fn matches(&self, value: &str) -> bool {
        self.equals
            .as_ref()
            .is_none_or(|expected| value == expected)
            && self
                .starts_with
                .as_ref()
                .is_none_or(|prefix| value.starts_with(prefix))
            && self
                .ends_with
                .as_ref()
                .is_none_or(|suffix| value.ends_with(suffix))
            && self
                .contains
                .as_ref()
                .is_none_or(|needle| value.contains(needle))
            && self
                .not_starts_with
                .iter()
                .all(|prefix| !value.starts_with(prefix))
    }
}

fn deserialize_string_list<'de, D>(deserializer: D) -> Result<Vec<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum OneOrMany {
        One(String),
        Many(Vec<String>),
    }
    Ok(match Option::<OneOrMany>::deserialize(deserializer)? {
        None => Vec::new(),
        Some(OneOrMany::One(value)) => vec![value],
        Some(OneOrMany::Many(values)) => values,
    })
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
pub enum Transform {
    Prefix {
        value: String,
    },
    StripPrefix {
        value: String,
    },
    EnsureSuffix {
        value: String,
    },
    Replace {
        from: String,
        to: String,
    },
    /// The text before the first `value`: a material's `ghost:entity_alphatest`
    /// key as `ghost`. A value without it stays whole; one that starts with it
    /// produces nothing.
    TruncateAt {
        value: String,
    },
    /// The text after the first `value`: the parent of a material's
    /// `ghost:entity_alphatest` key. A value without it, or with nothing
    /// after it, produces nothing.
    TextAfter {
        value: String,
    },
    DefaultNamespace {
        value: String,
    },
    ResolvePackPath {
        pack: PackType,
    },
    WithExtension {
        extensions: Vec<String>,
        fallback: String,
    },
    /// Resolve a relative JS/TS specifier against known project files.
    ResolveScriptImport,
    /// Resolve a path relative to the document's directory to an existing
    /// file, trying `extensions` when the value has none of them. Values that
    /// name no existing file (uniform numbers, colors) produce nothing.
    ResolveRelativeToFile {
        extensions: Vec<String>,
    },
    /// A Molang variable's path (`variable.<name>` or `v.<name>`, in any
    /// case) as its lowercase name; anything else produces nothing.
    VariableName,
    /// The event of an entity type string, `demo:villager<demo:grow>` as
    /// `demo:grow`, which the game runs on the entity it spawns; a string
    /// without one produces nothing.
    TypeEvent,
}
#[derive(Debug, Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PackType {
    BehaviorPack,
    ResourcePack,
    SkinPack,
    WorldTemplate,
}
impl PackType {
    fn id(self) -> &'static str {
        match self {
            Self::BehaviorPack => "behaviorPack",
            Self::ResourcePack => "resourcePack",
            Self::SkinPack => "skinPack",
            Self::WorldTemplate => "worldTemplate",
        }
    }
}

/// A field of the records a rule reads, fixed by its source:
/// `json.values` has `value` (or `json`), `lang.entries` `key` and `value`,
/// `mcfunction.arguments` `role`, `value` and `isDefinition`, and
/// `script.query` the `value` its selector reads. Names resolve to fields
/// when the rules compile, so extraction compares no field names.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Field {
    Value,
    /// A JSON value written as JSON text, in the record's `value`.
    Json,
    Key,
    Role,
    IsDefinition,
    /// A redirected variable's subject.
    Subject,
}

/// Which strings of a file a rule reads, in its source's language:
/// `in` in a declaration.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LightningHost {
    /// The values at the rule's JSON paths.
    #[default]
    Path,
    /// The file itself is in the language: an `.mcfunction` file's commands,
    /// a `.lang` file's entries, a script's syntax tree.
    File,
    /// The strings the file declares in the language: in JSON, those its
    /// schema gives the language's `contentMediaType`; in a script, those its
    /// file definition's `embeddedLanguages` names.
    Embedded,
}

/// What one value offers the rules that reach it. A source fills the fields
/// it has; the rest stay empty and no rule of that source reads them.
#[derive(Debug, Clone, Copy, Default)]
struct Record<'a> {
    value: &'a str,
    key: &'a str,
    role: &'a str,
    subject: &'a str,
    is_definition: bool,
}

impl<'a> Record<'a> {
    fn value(value: &'a str) -> Self {
        Self {
            value,
            ..Self::default()
        }
    }

    fn argument(argument: &'a salp_language_analysis::CommandOperand) -> Self {
        Self {
            value: &argument.value,
            role: argument.role,
            is_definition: argument.is_definition,
            ..Self::default()
        }
    }

    fn get(&self, field: Field) -> &'a str {
        match field {
            Field::Value | Field::Json => self.value,
            Field::Key => self.key,
            Field::Role => self.role,
            Field::Subject => self.subject,
            Field::IsDefinition if self.is_definition => "true",
            Field::IsDefinition => "false",
        }
    }
}

/// Rule flags, packed.
mod flags {
    /// Objects and arrays at the path are skipped.
    pub const SCALARS_ONLY: u32 = 1;
    /// Only strings at the path are read.
    pub const STRINGS_ONLY: u32 = 1 << 1;
    /// Each non-whitespace character of a string is a value.
    pub const CHARACTERS: u32 = 1 << 2;
}

/// One instruction as extraction reads it: fields resolved, flags packed,
/// its cache key a number. Compiled into the bundle.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct LightningRule {
    /// Index into the file's sorted cache keys.
    key: u32,
    source: LightningSource,
    #[serde(default, rename = "in", skip_serializing_if = "is_path")]
    host: LightningHost,
    select: Field,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    predicates: Vec<(Field, Predicate)>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    transform: Vec<Transform>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    filter: Vec<String>,
    #[serde(default, skip_serializing_if = "is_zero")]
    flags: u32,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    value_schema: BTreeMap<String, String>,
}

fn is_zero(flags: &u32) -> bool {
    *flags == 0
}

fn is_path(host: &LightningHost) -> bool {
    *host == LightningHost::Path
}

impl LightningRule {
    fn has(&self, flag: u32) -> bool {
        self.flags & flag != 0
    }

    /// The selected field of `record`, when it passes the rule's `where`
    /// and is not one of its filtered values.
    fn selects<'a>(&self, record: &Record<'a>) -> Option<&'a str> {
        if !self
            .predicates
            .iter()
            .all(|(field, predicate)| predicate.matches(record.get(*field)))
        {
            return None;
        }
        let selected = record.get(self.select);
        (!self.filter.iter().any(|value| value == selected)).then_some(selected)
    }

    fn inventory_need(&self) -> InventoryNeed {
        let mut need = InventoryNeed::None;
        for transform in &self.transform {
            let step = match transform {
                Transform::WithExtension { extensions, .. } => extension_need(extensions),
                // Relative imports can name arbitrary files outside scripts/.
                Transform::ResolveScriptImport => InventoryNeed::All,
                Transform::ResolveRelativeToFile { .. } => InventoryNeed::All,
                _ => InventoryNeed::None,
            };
            need = need.union(step);
        }
        need
    }
}

pub(crate) const TEXTURE_SET_SUFFIX: &str = ".texture_set.json";
pub(crate) const IMAGE_SUFFIXES: &[&str] = &[".png", ".tga", ".jpg", ".jpeg"];
pub(crate) const SOUND_SUFFIXES: &[&str] = &[".fsb", ".ogg", ".wav"];

/// Which subset of workspace paths a file type's lightning rules can probe.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum InventoryNeed {
    /// Rules never read `known_files`.
    None,
    /// Only probes image paths (`.png`, `.tga`, `.jpg`, `.jpeg`).
    Images,
    /// Only probes audio paths (`.fsb`, `.ogg`, `.wav`).
    Sounds,
    /// May probe arbitrary project paths.
    All,
}

/// What a rule appending one of `extensions` probes.
fn extension_need(extensions: &[String]) -> InventoryNeed {
    let all = |suffixes: &[&str]| {
        extensions
            .iter()
            .all(|ext| suffixes.contains(&ext.as_str()))
    };
    if extensions.is_empty() {
        InventoryNeed::None
    } else if all(IMAGE_SUFFIXES) {
        InventoryNeed::Images
    } else if all(SOUND_SUFFIXES) {
        InventoryNeed::Sounds
    } else {
        InventoryNeed::All
    }
}

impl InventoryNeed {
    /// Whether the presence of `path` can matter.
    pub(crate) fn reads(self, path: &str) -> bool {
        let suffixes = match self {
            Self::None => return false,
            Self::All => return true,
            Self::Images => IMAGE_SUFFIXES,
            Self::Sounds => SOUND_SUFFIXES,
        };
        suffixes
            .iter()
            .any(|suffix| crate::project_index::ends_with_ignore_ascii_case(path, suffix))
    }

    fn union(self, other: Self) -> Self {
        match (self, other) {
            (Self::None, x) | (x, Self::None) => x,
            (a, b) if a == b => a,
            _ => Self::All,
        }
    }
}

/// One lightning file compiled: its rules, sorted cache keys, path automata
/// and script queries. `cargo bedrock-data` writes every file's into
/// [`crate::compiled::LIGHTNING`]; hosts decode that once and read the
/// automata in place.
#[derive(Debug, Clone)]
pub(crate) struct CompiledLightningInstructions {
    rules: Box<[LightningRule]>,
    /// Cache key names, sorted; rules name them by index, so rows group by
    /// comparing numbers.
    keys: Box<[Box<str>]>,
    /// Every rule's paths as one deterministic automaton (see
    /// [`salp_json::pointer_automaton`]); its rule ids index `rules`.
    paths: DataBytes,
    /// The `script.query` rules' patterns as `(rule, match, select)`, kept
    /// to store them; `script_queries` runs them.
    #[cfg(any(test, feature = "compile"))]
    queries: Vec<(u32, crate::script_query::ScriptMatch, String)>,
    script_queries: crate::script_query::CompiledScriptQueries,
    /// The script command declaration, when a whole-file command rule reads it.
    command_embedding: Option<&'static crate::script_query::ScriptCommandEmbedding>,
    inventory_need: InventoryNeed,
}

/// One file's compiled instructions in the artifact's header; the automata
/// are byte ranges into the blobs after it.
#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct StoredLightning {
    keys: Vec<Box<str>>,
    rules: Vec<LightningRule>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    queries: Vec<(u32, crate::script_query::ScriptMatch, String)>,
    paths: (u32, u32),
}

/// The artifact's magic: `SLC` and its layout version.
const LIGHTNING_MAGIC: &[u8; 4] = b"SLC1";

impl CompiledLightningInstructions {
    pub(crate) fn inventory_need(&self) -> InventoryNeed {
        self.inventory_need
    }

    /// Whether a rule fills `key`.
    pub(crate) fn collects(&self, key: &str) -> bool {
        self.keys
            .binary_search_by(|collected| (**collected).cmp(key))
            .is_ok()
    }

    /// Object keys are emitted at the child pointer of the rule's path.
    /// A rule reading that child directly instead names a scalar field.
    pub(crate) fn reads_key_at(&self, key: &str, pointer: &str) -> bool {
        let Ok(automaton) = PointerAutomaton::new(&self.paths) else {
            return false;
        };
        let state = pointer
            .split('/')
            .skip(1)
            .fold(automaton.root(), |state, segment| {
                automaton.key(state, &salp_json::decode_pointer_segment_cow(segment))
            });
        automaton
            .rules(state)
            .any(|rule| self.keys[self.rules[usize::from(rule)].key as usize].as_ref() == key)
    }

    /// Bind compiled parts: check what the walks trust and compile the
    /// script queries, which are cheap and hold no bytes to store.
    fn assemble(
        rules: Box<[LightningRule]>,
        keys: Box<[Box<str>]>,
        paths: DataBytes,
        queries: Vec<(u32, crate::script_query::ScriptMatch, String)>,
    ) -> Result<Self, String> {
        let automaton = PointerAutomaton::new(&paths)?;
        automaton.check()?;
        if automaton
            .named_rules()
            .last()
            .is_some_and(|rule| usize::from(*rule) >= rules.len())
        {
            return Err("a path names a missing rule".into());
        }
        if rules.iter().any(|rule| rule.key as usize >= keys.len()) {
            return Err("a rule names a missing cache key".into());
        }
        if queries.iter().any(|(rule, ..)| {
            rules
                .get(*rule as usize)
                .is_none_or(|rule| rule.source != LightningSource::ScriptQuery)
        }) {
            return Err("a script query names no script.query rule".into());
        }
        // A whole-file command rule reads the commands the script file
        // definition declares.
        let command_embedding = rules
            .iter()
            .any(|rule| {
                rule.source == LightningSource::Commands && rule.host == LightningHost::Embedded
            })
            .then(crate::script_query::bundled_script_command_embedding)
            .flatten();
        let script_queries = crate::script_query::CompiledScriptQueries::compile(
            queries
                .iter()
                .map(|(rule, pattern, select)| (*rule, pattern, select.as_str()))
                .chain(
                    command_embedding
                        .into_iter()
                        .flat_map(|embedding| embedding.queries()),
                ),
        )?;
        let inventory_need = rules.iter().fold(InventoryNeed::None, |acc, rule| {
            acc.union(rule.inventory_need())
        });
        Ok(Self {
            rules,
            keys,
            paths,
            #[cfg(any(test, feature = "compile"))]
            queries,
            script_queries,
            command_embedding,
            inventory_need,
        })
    }
}

/// Decode [`encode_lightning`]'s artifact, checking every automaton, rule
/// and key it names.
pub(crate) fn decode_lightning(
    bytes: &DataBytes,
) -> Result<BTreeMap<String, Arc<CompiledLightningInstructions>>, String> {
    let invalid = |what: &str| format!("invalid lightning rules: {what}");
    let len = bytes
        .strip_prefix(LIGHTNING_MAGIC.as_slice())
        .and_then(|rest| rest.get(..4))
        .map(|len| u32::from_le_bytes(len.try_into().unwrap()) as usize)
        .ok_or_else(|| invalid("magic"))?;
    let header = bytes.get(8..8 + len).ok_or_else(|| invalid("header"))?;
    let header: BTreeMap<String, StoredLightning> =
        serde_json::from_slice(header).map_err(|error| invalid(&error.to_string()))?;
    let base = (8 + len).div_ceil(4) * 4;
    let blob = |(start, end): (u32, u32)| {
        bytes
            .slice(base + start as usize..base + end as usize)
            .ok_or_else(|| invalid("automaton range"))
    };
    header
        .into_iter()
        .map(|(name, stored)| {
            let compiled = CompiledLightningInstructions::assemble(
                stored.rules.into(),
                stored.keys.into(),
                blob(stored.paths)?,
                stored.queries,
            )
            .map_err(|error| format!("lightningCache/{name}: {error}"))?;
            Ok((name, Arc::new(compiled)))
        })
        .collect()
}

/// Resources own their compiled declarations; callers share the validated trie.
///
/// Returns `Ok(None)` when the cache file is absent. Compile / data-load failures
/// are `Err` — do not treat them as a missing cache.
pub(crate) fn load_compiled_lightning_instructions(
    file_name: &str,
) -> Result<Option<Arc<CompiledLightningInstructions>>, crate::BedrockSchemaError> {
    crate::resources::bundled_lightning_resources()?.load_lightning_instructions(file_name)
}

/// Where a `script.query` rule looks for the file a value names.
pub(crate) struct ScriptFileRule {
    /// The folder in the pack, ending in `/`.
    pub folder: String,
    pub extension: String,
}

/// The strings the script `source` puts together, rather than spelling them
/// as one literal, to run as commands or to name files.
pub fn script_texts(file_path: &str, source: &str) -> Vec<crate::ScriptText> {
    let Ok(Some(instructions)) = load_compiled_lightning_instructions("script.json") else {
        return Vec::new();
    };
    let file_rule = |index: usize| {
        let transform = &instructions.rules.get(index)?.transform;
        if !matches!(transform.last(), Some(Transform::ResolvePackPath { .. })) {
            return None;
        }
        let mut rule = ScriptFileRule {
            folder: String::new(),
            extension: String::new(),
        };
        for step in transform {
            match step {
                Transform::Prefix { value } => rule.folder.clone_from(value),
                Transform::EnsureSuffix { value } => rule.extension.clone_from(value),
                _ => {}
            }
        }
        Some(rule)
    };
    crate::script_query::computed::script_texts(
        file_path,
        source,
        &instructions.script_queries,
        file_rule,
    )
}

/// Like [`load_compiled_lightning_instructions`] for language-server paths that
/// must not take the process down: packaged caches are validated at packaging
/// time, so an error here means corrupt data. It is reported on stderr (and
/// trips a debug assertion) and the file is treated as having no declarations.
pub(crate) fn load_compiled_lightning_instructions_or_report(
    file_name: &str,
) -> Option<Arc<CompiledLightningInstructions>> {
    match load_compiled_lightning_instructions(file_name) {
        Ok(instructions) => instructions,
        Err(error) => {
            // Unlike `eprintln!`, this doesn't panic when nobody reads it.
            let _ = writeln!(
                std::io::stderr(),
                "salp: failed to compile lightning cache {file_name}: {error}"
            );
            debug_assert!(false, "lightning cache {file_name} failed: {error}");
            None
        }
    }
}

/// One document's cache data, rows and value schemas, for tests.
#[cfg(test)]
pub(crate) type Extracted = (
    BTreeMap<String, Vec<String>>,
    Vec<SchemaIndexValue>,
    BTreeMap<String, BTreeMap<String, Value>>,
);

/// Extract lightning-cache key → values for one JSON document.
#[cfg(test)]
pub fn extract_lightning_data(
    instructions: &[LightningInstruction],
    source: &Value,
    pack_roots: &PackRoots,
    known_files: &BTreeSet<String>,
) -> BTreeMap<String, Vec<String>> {
    extract_lightning_data_with_provenance(instructions, source, pack_roots, known_files).0
}

/// Extract lightning-cache values and retain the JSON pointer that emitted each
/// value. The aggregate map remains the bridge-compatible cache surface; the
/// provenance is used by semantic editor features such as go-to-definition.
#[cfg(test)]
pub fn extract_lightning_data_with_provenance(
    instructions: &[LightningInstruction],
    source: &Value,
    pack_roots: &PackRoots,
    known_files: &BTreeSet<String>,
) -> Extracted {
    extract_lightning_data_at(instructions, "", source, pack_roots, known_files)
}

/// [`extract_lightning_data_with_provenance`] for a file at `path`, whose
/// file type's schema says which strings are commands.
#[cfg(test)]
pub(crate) fn extract_lightning_data_at(
    instructions: &[LightningInstruction],
    path: &str,
    source: &Value,
    pack_roots: &PackRoots,
    known_files: &BTreeSet<String>,
) -> Extracted {
    let compiled = CompiledLightningInstructions::new(instructions.to_vec()).unwrap();
    extract_compiled_lightning_data_with_provenance(
        &compiled,
        path,
        source,
        pack_roots,
        known_files,
    )
}

#[cfg(test)]
pub(crate) fn extract_compiled_lightning_data_with_provenance(
    instructions: &CompiledLightningInstructions,
    file_path: &str,
    source: &Value,
    pack_roots: &PackRoots,
    known_files: &BTreeSet<String>,
) -> Extracted {
    let document = salp_json::JsonDocument::parse(source.to_string());
    // The bundled schema's commands for the file type at `file_path`.
    let embedded = crate::BedrockCatalog::bundled().ok().and_then(|catalog| {
        let file_type = catalog.classify(file_path, "")?.to_owned();
        catalog.embedded_languages(&file_type).ok()
    });
    let mut entry = EntryBuilder::default();
    let schemas = extract_document_data(
        instructions,
        document.root(),
        embedded.as_ref(),
        None,
        file_path,
        "",
        &|_, source| Arc::new(salp_language_analysis::CommandDocument::new(source)),
        pack_roots,
        known_files,
        &mut entry,
    );
    let entry = entry.finish("", BTreeMap::new());
    (
        entry.data_map(),
        entry.rows().map(|row| row.to_index_value()).collect(),
        schemas,
    )
}

/// Evaluate compiled declarations against shared JSON/translation/command/script analysis.
/// Bundled command name catalogs filter on `isDefinition`; semantic references
/// remain available to instructions that need uses instead of declarations.
///
/// Emit `instructions`' rows for one document into `entry`; returns the
/// declared value schemas.
#[allow(clippy::too_many_arguments)]
pub(crate) fn extract_document_data<'doc>(
    instructions: &CompiledLightningInstructions,
    json: Option<JsonNode<'doc>>,
    embedded: Option<&salp_bedrock_catalog::EmbeddedLanguages>,
    lang: Option<&crate::LangDocument>,
    file_path: &str,
    source: &str,
    commands: &dyn Fn(Option<NodeId>, &str) -> Arc<salp_language_analysis::CommandDocument>,
    pack_roots: &PackRoots,
    known_files: &BTreeSet<String>,
    entry: &mut EntryBuilder,
) -> BTreeMap<String, BTreeMap<String, Value>> {
    let whole = json.map(Place::root);
    extract_place(
        instructions,
        whole,
        embedded,
        lang,
        file_path,
        source,
        commands,
        pack_roots,
        known_files,
        entry,
    )
}

/// A value and how the walk of its document gets there.
pub(crate) struct Place<'doc> {
    pub node: JsonNode<'doc>,
    /// Of the rules' paths, or `None` at the root.
    pub state: Option<PointerState>,
    segments: Vec<(PointerSegment<'doc>, usize)>,
}

impl<'doc> Place<'doc> {
    pub fn root(node: JsonNode<'doc>) -> Self {
        Self {
            node,
            state: None,
            segments: Vec::new(),
        }
    }

    fn copy_segments(&self) -> Vec<(PointerSegment<'doc>, usize)> {
        let copy = |segment: &PointerSegment<'doc>| match segment {
            PointerSegment::Key(key) => PointerSegment::Key(key),
            PointerSegment::Index(index) => PointerSegment::Index(*index),
        };
        self.segments
            .iter()
            .map(|(segment, _)| (copy(segment), 0))
            .collect()
    }

    fn pointer(&self) -> String {
        let mut path = PointerPath {
            segments: self.copy_segments(),
            ..PointerPath::default()
        };
        path.as_pointer().to_owned()
    }
}

/// [`extract_document_data`] for the rows of one value.
#[allow(clippy::too_many_arguments)]
fn extract_place<'doc>(
    instructions: &CompiledLightningInstructions,
    place: Option<Place<'doc>>,
    embedded: Option<&salp_bedrock_catalog::EmbeddedLanguages>,
    lang: Option<&crate::LangDocument>,
    file_path: &str,
    source: &str,
    commands: &dyn Fn(Option<NodeId>, &str) -> Arc<salp_language_analysis::CommandDocument>,
    pack_roots: &PackRoots,
    known_files: &BTreeSet<String>,
    entry: &mut EntryBuilder,
) -> BTreeMap<String, BTreeMap<String, Value>> {
    let (json, state, above) = match place {
        Some(place) => (Some(place.node), place.state, place.segments),
        None => (None, None, Vec::new()),
    };
    let mut schemas: BTreeMap<String, BTreeMap<String, Value>> = BTreeMap::new();
    let ExtractionScratch {
        segments,
        rendered,
        mut transformed,
        mut embedded_commands,
    } = SCRATCH.take().unwrap_or_default();
    let mut pointer = PointerPath {
        segments,
        rendered,
        ..PointerPath::default()
    };
    pointer.segments.extend(above);
    let mut emit_at = |index: usize,
                       pointer_str: &str,
                       range: Option<std::ops::Range<usize>>,
                       record: Record<'_>| {
        emit_rule(
            instructions,
            index,
            pointer_str,
            range,
            record,
            &mut transformed,
            pack_roots,
            known_files,
            file_path,
            entry,
        );
    };
    let mut wants_embedded_commands = false;
    #[cfg(feature = "molang")]
    let (mut wants_molang_variables, mut wants_redirected_variables) = (false, false);
    for rule in &instructions.rules {
        match (rule.source, rule.host) {
            (LightningSource::Commands, LightningHost::Embedded) => {
                wants_embedded_commands = true;
            }
            #[cfg(feature = "molang")]
            (LightningSource::MolangVariables, LightningHost::Embedded) => {
                wants_molang_variables = true;
            }
            #[cfg(feature = "molang")]
            (LightningSource::MolangRedirectedVariables, LightningHost::Embedded) => {
                wants_redirected_variables = true;
            }
            _ => {}
        }
    }
    #[cfg(feature = "molang")]
    let wants_embedded_molang = wants_molang_variables || wants_redirected_variables;
    let mut schema_commands: Vec<(NodeId, &str, String)> = Vec::new();
    #[cfg(feature = "molang")]
    let mut molang_parsed: Vec<(salp_molang::VariableExpression<'doc>, bool, String)> = Vec::new();
    if let Some(json) = json {
        let mut on_path_match = |index: usize,
                                 path: &mut PointerPath<'doc>,
                                 value: JsonNode<'doc>| {
            let rule = &instructions.rules[index];
            if rule.has(flags::SCALARS_ONLY) && (value.is_object() || value.is_array()) {
                return;
            }
            if rule.has(flags::STRINGS_ONLY) && !value.is_string() {
                return;
            }
            if !rule.value_schema.is_empty() {
                if let Some(definitions) = value.as_object() {
                    for member in definitions.members() {
                        let (key, definition) = (member.key.as_str(), member.value);
                        path.push(PointerSegment::Key(key));
                        emit_at(index, path.as_pointer(), None, Record::value(key));
                        path.pop();
                        if let Some(schema) = value_schema_json(&rule.value_schema, definition) {
                            schemas
                                .entry(instructions.keys[rule.key as usize].to_string())
                                .or_default()
                                .insert(key.to_owned(), schema);
                        }
                    }
                    return;
                }
            }
            if rule.has(flags::CHARACTERS) {
                if let Some(text) = value.as_str() {
                    let mut offset = 0;
                    for character in text.chars() {
                        let end = offset + character.len_utf8();
                        if !character.is_whitespace() {
                            let value = character.to_string();
                            emit_at(
                                index,
                                path.as_pointer(),
                                Some(offset..end),
                                Record::value(&value),
                            );
                        }
                        offset = end;
                    }
                    return;
                }
            }
            // Preserve a structured domain as one cache value. Ordinary
            // `value` extraction continues to emit object keys/scalar leaves.
            if rule.select == Field::Json {
                // Written from the arena; no value tree in between.
                let json = value.to_json_string(salp_json::JsonWriteOptions::default());
                emit_at(index, path.as_pointer(), None, Record::value(&json));
                return;
            }
            visit_values(value, path, &mut |pointer, node, value| {
                match rule.source {
                    LightningSource::Json => {
                        emit_at(index, pointer.as_pointer(), None, Record::value(value))
                    }
                    // Only strings hold commands.
                    LightningSource::Commands if json.document().node(node).is_string() => {
                        if embedded_commands.is_empty() {
                            embedded_commands.resize(json.document().node_count(), None);
                        }
                        let document = embedded_commands[node.0 as usize]
                            .get_or_insert_with(|| commands(Some(node), value));
                        for argument in document.arguments() {
                            // Embedded command ranges are relative to the decoded string; its
                            // JSON pointer is the host provenance, avoiding incorrect byte spans.
                            emit_at(
                                index,
                                pointer.as_pointer(),
                                None,
                                Record::argument(argument),
                            );
                        }
                    }
                    LightningSource::Commands
                    | LightningSource::Nbt
                    | LightningSource::Lang
                    | LightningSource::ScriptQuery
                    | LightningSource::MolangVariables
                    | LightningSource::MolangRedirectedVariables => {}
                }
            });
        };
        #[cfg(feature = "molang")]
        let wants_embedded = wants_embedded_commands || wants_embedded_molang;
        #[cfg(not(feature = "molang"))]
        let wants_embedded = wants_embedded_commands;
        let embedded_pair = wants_embedded
            .then_some(embedded)
            .flatten()
            .map(|embedded| (embedded, embedded.automaton()))
            .filter(|(_, automaton)| !automaton.root().is_dead());
        if let Some((embedded, emb_aut)) = embedded_pair {
            let mut on_embedded = |node, text: &'doc str, kind, path: &mut PointerPath<'doc>| {
                match kind {
                    EmbeddedKind::Mcfunction if wants_embedded_commands => {
                        schema_commands.push((node, text, path.as_pointer().to_owned()));
                    }
                    // Only expressions naming a variable are parsed, and those
                    // without `->` only when plain variables are read.
                    #[cfg(feature = "molang")]
                    EmbeddedKind::Molang if wants_embedded_molang => {
                        let has_arrow = text.contains("->");
                        if (wants_molang_variables || has_arrow) && names_variable(text) {
                            let expression = salp_molang::VariableExpression::parse(text);
                            molang_parsed.push((
                                expression,
                                has_arrow,
                                path.as_pointer().to_owned(),
                            ));
                        }
                    }
                    _ => {}
                }
            };
            // Compiled and checked with the instructions; should the paths
            // still not decode, the embedded strings are collected anyway.
            if let Ok(path_aut) = PointerAutomaton::new(&instructions.paths) {
                walk_paths_and_embedded(
                    &path_aut,
                    &emb_aut,
                    embedded,
                    json,
                    path_aut.root(),
                    emb_aut.root(),
                    &mut pointer,
                    &mut on_path_match,
                    &mut on_embedded,
                );
            } else {
                walk_embedded_only(
                    &emb_aut,
                    embedded,
                    json,
                    emb_aut.root(),
                    &mut pointer,
                    &mut on_embedded,
                );
            }
        } else {
            walk_compiled_paths(
                json,
                &instructions.paths,
                state,
                &mut pointer,
                &mut on_path_match,
            );
        }
    }
    // Every script.query and the command calls share one parse. `select`
    // already ran, so emit reads `value`.
    let script = crate::project_index::is_script_path(file_path);
    let mut command_hits = Vec::new();
    let mut identifier_uses = Vec::new();
    if script && !instructions.script_queries.is_empty() {
        let script_hits = instructions.script_queries.execute_indexed(
            file_path,
            source,
            crate::project_index::is_runtime_script(file_path).then_some(&mut identifier_uses),
        );
        for (query, query_hits) in script_hits.into_iter().enumerate() {
            let instruction_index = instructions.script_queries.instruction_index(query);
            if instruction_index == crate::script_query::COMMAND_QUERY as usize {
                command_hits.extend(query_hits);
                continue;
            }
            for hit in &query_hits {
                emit_at(
                    instruction_index,
                    "",
                    Some(hit.range.clone()),
                    Record::value(&hit.value),
                );
            }
        }
    }
    let mut whole_file_commands = None;
    let mut script_commands = None;
    for (index, rule) in instructions.rules.iter().enumerate() {
        match (rule.source, rule.host) {
            // Path rules ran in the walk; script queries with the parse.
            (_, LightningHost::Path) | (LightningSource::ScriptQuery, _) => {}
            (LightningSource::Lang, _) => {
                if let Some(lang) = lang {
                    // In key order, so the cache data the entry sorts by
                    // value arrives sorted: one sort per document, shared
                    // with the project's translations.
                    for entry in lang.key_order().iter().map(|&at| lang.entry(at as usize)) {
                        let range = if rule.select == Field::Key {
                            entry.key_range()
                        } else {
                            entry.value_range()
                        };
                        emit_at(
                            index,
                            "",
                            Some(range),
                            Record {
                                key: entry.key(),
                                value: entry.value(),
                                ..Record::default()
                            },
                        );
                    }
                }
            }
            // A JSON file's commands are the strings its schema declares as
            // commands, collected in the single lockstep JSON walk above.
            (LightningSource::Commands, LightningHost::Embedded) if json.is_some() => {
                let Some(json) = json else {
                    continue;
                };
                let document = json.document();
                for (node, text, at) in &schema_commands {
                    if embedded_commands.is_empty() {
                        embedded_commands.resize(document.node_count(), None);
                    }
                    let command = embedded_commands[node.0 as usize]
                        .get_or_insert_with(|| commands(Some(*node), text));
                    for argument in command.arguments() {
                        // Ranges are relative to the decoded string; the JSON
                        // pointer is the host provenance.
                        emit_at(index, at, None, Record::argument(argument));
                    }
                }
            }
            (LightningSource::Commands, LightningHost::Embedded) if script => {
                let literals = script_commands.get_or_insert_with(|| {
                    instructions
                        .command_embedding
                        .map(|embedding| {
                            embedding.literals(source, std::mem::take(&mut command_hits))
                        })
                        .unwrap_or_default()
                        .into_iter()
                        .map(|literal| {
                            let (command, offset, _) =
                                salp_language_analysis::embedded_command_source(&literal.value);
                            // Unescaped, a command offset is a source offset
                            // from the literal; escaped, there is no one range.
                            let start = literal
                                .is_plain(source)
                                .then_some(literal.range.start + offset);
                            (start, salp_language_analysis::CommandDocument::new(command))
                        })
                        .collect::<Vec<_>>()
                });
                for (start, document) in literals.iter() {
                    for argument in document.arguments() {
                        emit_at(
                            index,
                            "",
                            start.map(|start| {
                                start + argument.range.start..start + argument.range.end
                            }),
                            Record::argument(argument),
                        );
                    }
                }
            }
            (LightningSource::Commands, LightningHost::Embedded) => {}
            // A JSON file's Molang is the strings its schema declares as
            // Molang; only those naming a variable were parsed once above.
            #[cfg(feature = "molang")]
            (LightningSource::MolangVariables, LightningHost::Embedded) => {
                for (expression, _, at) in &molang_parsed {
                    for access in expression.variable_accesses() {
                        emit_at(
                            index,
                            at,
                            None,
                            Record {
                                value: access.name,
                                is_definition: access.assigned,
                                ..Record::default()
                            },
                        );
                    }
                }
            }
            (LightningSource::MolangVariables, _) => {}
            // `->` reads another subject's variables: reuses the single parse
            // from the lockstep walk for strings containing an arrow.
            #[cfg(feature = "molang")]
            (LightningSource::MolangRedirectedVariables, LightningHost::Embedded) => {
                for (expression, has_arrow, at) in &molang_parsed {
                    if !*has_arrow {
                        continue;
                    }
                    for redirected in expression.redirected_variable_accesses() {
                        emit_at(
                            index,
                            at,
                            None,
                            Record {
                                value: redirected.access.name,
                                subject: &redirected.subject,
                                is_definition: redirected.access.assigned,
                                ..Record::default()
                            },
                        );
                    }
                }
            }
            (LightningSource::MolangRedirectedVariables, _) => {}
            (LightningSource::Commands, LightningHost::File) => {
                let document = whole_file_commands.get_or_insert_with(|| commands(None, source));
                for argument in document.arguments() {
                    emit_at(
                        index,
                        "",
                        Some(argument.range.clone()),
                        Record::argument(argument),
                    );
                }
            }
            // json.values and nbt.values read only paths.
            (LightningSource::Json | LightningSource::Nbt, _) => {}
        }
    }
    // Keep source spans separate from editable JSON pointers. A single
    // command or script can name the same identifier at several positions.
    for usage in identifier_uses {
        entry.push(
            &format!("use:{}", usage.kind),
            "",
            &usage.value,
            Some(usage.range),
        );
    }
    if let Some(command) = whole_file_commands {
        command.visit_identifiers(|kind, value, range| {
            // With a configured root the resolved functionPath already carries
            // this range. Standalone language tooling can have no pack roots.
            if kind != "function" || pack_roots.behavior_pack.is_none() {
                entry.push(&format!("use:{kind}"), "", value, Some(range));
            }
        });
    }
    if let Some(json) = json {
        let document = json.document();
        for (node, text, path) in schema_commands {
            let Some(command) = embedded_commands
                .get(node.0 as usize)
                .and_then(Option::as_ref)
            else {
                continue;
            };
            let Some(prefix) = text.strip_suffix(command.source()) else {
                continue;
            };
            let span = document.node(node).span();
            let start = span.start as usize + 1;
            let Some(raw) = document
                .source()
                .get(start..(span.end as usize).saturating_sub(1))
            else {
                continue;
            };
            // Only escaped strings need a translation from decoded command
            // offsets to the original JSON bytes, including any leading slash.
            let plain = raw == text;
            let offset = |at| {
                let at = prefix.len() + at;
                if plain {
                    Some(start + at)
                } else {
                    salp_json::source::encoded_length(raw, text.get(..at)?).map(|n| start + n)
                }
            };
            command.visit_identifiers(|kind, value, range| {
                if let (Some(from), Some(to)) = (offset(range.start), offset(range.end)) {
                    entry.push(&format!("use:{kind}"), &path, value, Some(from..to));
                }
            });
        }
    }
    pointer.rendered.clear();
    embedded_commands.clear();
    SCRATCH.set(Some(ExtractionScratch {
        segments: recycle(pointer.segments),
        rendered: pointer.rendered,
        transformed,
        embedded_commands,
    }));
    schemas
}

/// Select, transform and store one record of rule `index`.
#[allow(clippy::too_many_arguments)]
fn emit_rule(
    instructions: &CompiledLightningInstructions,
    index: usize,
    pointer_str: &str,
    range: Option<std::ops::Range<usize>>,
    record: Record<'_>,
    transformed: &mut [String; 2],
    pack_roots: &PackRoots,
    known_files: &BTreeSet<String>,
    file_path: &str,
    entry: &mut EntryBuilder,
) {
    let rule = &instructions.rules[index];
    let Some(selected) = rule.selects(&record) else {
        return;
    };
    let value = if rule.transform.is_empty() {
        selected
    } else {
        let [value, spare] = transformed;
        value.clear();
        value.push_str(selected);
        for transform in &rule.transform {
            if apply_transform(transform, value, spare, pack_roots, known_files, file_path)
                .is_none()
            {
                return;
            }
        }
        value.as_str()
    };
    if value.is_empty() {
        return;
    }
    entry.push_keyed(
        rule.key,
        &instructions.keys[rule.key as usize],
        pointer_str,
        value,
        range,
    );
}

impl CompiledLightningInstructions {
    /// Whether a rule reads a binary file's NBT.
    pub(crate) fn reads_nbt(&self) -> bool {
        self.rules
            .iter()
            .any(|rule| rule.source == LightningSource::Nbt)
    }

    /// `value` rewritten by the transforms of the first rule writing `key`,
    /// so consumers that resolve one value by hand (a jigsaw pool element's
    /// `location`) agree with the cache rows. `None` when no rule writes the
    /// key or a transform drops the value.
    pub(crate) fn transform_value(
        &self,
        key: &str,
        value: &str,
        pack_roots: &PackRoots,
        known_files: &BTreeSet<String>,
        file_path: &str,
    ) -> Option<String> {
        let key = self.keys.binary_search_by(|name| (**name).cmp(key)).ok()? as u32;
        let rule = self.rules.iter().find(|rule| rule.key == key)?;
        let mut value = value.to_owned();
        let mut spare = String::new();
        for transform in &rule.transform {
            apply_transform(
                transform,
                &mut value,
                &mut spare,
                pack_roots,
                known_files,
                file_path,
            )?;
        }
        (!value.is_empty()).then_some(value)
    }
}

/// Emit the `nbt.values` rules' string and integer leaves of one binary
/// file. Paths compile with the other rules: a compound's members are keys
/// and a list's elements indexes, so `*` reads either. Packed number arrays
/// (a structure's block indices) are leaves the walk never enters.
pub(crate) fn extract_nbt_data(
    instructions: &CompiledLightningInstructions,
    root: salp_bedrock_formats::NbtNode<'_, '_>,
    at: &[&'static str],
    file_path: &str,
    pack_roots: &PackRoots,
    known_files: &BTreeSet<String>,
    entry: &mut EntryBuilder,
) {
    let Ok(automaton) = PointerAutomaton::new(&instructions.paths) else {
        return;
    };
    let mut transformed = [String::new(), String::new()];
    let mut path = PointerPath::default();
    // `root` read in place of the member at `at` (an inflated payload).
    let mut state = automaton.root();
    for key in at {
        state = automaton.key(state, key);
        if state.is_dead() {
            return;
        }
        path.push(PointerSegment::Key(key));
    }
    let mut on_match =
        |index: usize, path: &mut PointerPath<'_>, node: salp_bedrock_formats::NbtNode<'_, '_>| {
            if instructions.rules[index].source != LightningSource::Nbt {
                return;
            }
            let integer;
            let value = match node.as_str() {
                Some(text) => text,
                None => match node.as_i64() {
                    Some(number) => {
                        integer = number.to_string();
                        integer.as_str()
                    }
                    None => return,
                },
            };
            emit_rule(
                instructions,
                index,
                path.as_pointer(),
                None,
                Record::value(value),
                &mut transformed,
                pack_roots,
                known_files,
                file_path,
                entry,
            );
        };
    walk_nbt_paths(&automaton, root, state, &mut path, &mut on_match);
}

fn walk_nbt_paths<'s>(
    automaton: &PointerAutomaton<'_>,
    node: salp_bedrock_formats::NbtNode<'_, 's>,
    state: PointerState,
    path: &mut PointerPath<'s>,
    on_match: &mut impl FnMut(usize, &mut PointerPath<'s>, salp_bedrock_formats::NbtNode<'_, 's>),
) {
    use salp_bedrock_formats::NbtTagType;
    if state.is_hit() {
        for rule in automaton.rules(state) {
            on_match(usize::from(rule), path, node);
        }
    }
    if state.is_leaf() {
        return;
    }
    match node.tag_type() {
        NbtTagType::Compound => {
            for member in node.members() {
                let key = member.name();
                let next = automaton.key(state, key);
                if next.is_dead() {
                    continue;
                }
                path.push(PointerSegment::Key(key));
                walk_nbt_paths(automaton, member, next, path, on_match);
                path.pop();
            }
        }
        NbtTagType::List => {
            for (index, item) in node.members().enumerate() {
                let next = automaton.index(state, index);
                if next.is_dead() {
                    continue;
                }
                path.push(PointerSegment::Index(index));
                walk_nbt_paths(automaton, item, next, path, on_match);
                path.pop();
            }
        }
        _ => {}
    }
}

/// Buffers extraction empties and refills for every file. Each thread keeps
/// the last file's, so the next file grows into that capacity instead of
/// reallocating from empty.
#[derive(Default)]
struct ExtractionScratch {
    segments: Vec<(PointerSegment<'static>, usize)>,
    rendered: String,
    transformed: [String; 2],
    /// Several command rules read each command; each document loads once per
    /// extraction, indexed by its JSON node.
    embedded_commands: Vec<Option<Arc<salp_language_analysis::CommandDocument>>>,
}

thread_local! {
    static SCRATCH: std::cell::Cell<Option<ExtractionScratch>> = const { std::cell::Cell::new(None) };
}

#[cfg(test)]
thread_local! {
    /// Values this thread's walks read.
    pub(crate) static VALUES_READ: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// What the rows of a file depend on.
pub(crate) struct Rules<'a> {
    pub instructions: &'a CompiledLightningInstructions,
    pub embedded: Option<&'a salp_bedrock_catalog::EmbeddedLanguages>,
    pub file_path: &'a str,
    pub commands: &'a dyn Fn(Option<NodeId>, &str) -> Arc<salp_language_analysis::CommandDocument>,
    pub roots: &'a PackRoots,
    pub known_files: &'a BTreeSet<String>,
}

impl Rules<'_> {
    /// The rows of the document `new` that `change` made of `old`, whose rows
    /// are `held`: `None` when they are the same. Only the smallest value
    /// around the change is read. `Err` when more has to be: a rule above
    /// reads into that value, or its strings are read as another language.
    pub fn change(
        &self,
        held: &crate::LightningFileEntry,
        old: JsonNode<'_>,
        new: JsonNode<'_>,
        change: salp_syntax::TextChange,
    ) -> Result<Option<crate::LightningFileEntry>, ()> {
        let instructions = self.instructions;
        let paths = PointerAutomaton::new(&instructions.paths).map_err(drop)?;
        let languages = self
            .embedded
            .filter(|_| {
                let mut rules = instructions.rules.iter();
                rules.any(|rule| rule.host == LightningHost::Embedded)
            })
            .map(|embedded| embedded.automaton());
        let mut language = languages
            .as_ref()
            .map_or(PointerState::DEAD, |languages| languages.root());
        let mut state = paths.root();
        let mut place = Place::root(new);
        let mut before = old;
        // Whether a rule above emits this member's key, with its pointer.
        let mut named = false;
        // The array whose items a rule at it emits, which is then read whole.
        let mut listed = None;
        while let Some((segment, old, new)) = changed_child(before, place.node, change) {
            let node = place.node;
            if state.is_hit() {
                let whole = |rule| {
                    let rule = &instructions.rules[usize::from(rule)];
                    rule.select == Field::Json || !rule.value_schema.is_empty()
                };
                if paths.rules(state).any(whole) {
                    return Err(());
                }
            }
            if !node.is_array() {
                named = state.is_hit() || listed.is_some();
                listed = None;
            } else if state.is_hit() && listed.is_none() {
                listed = Some((place.segments.len(), before, node, state, language, named));
            }
            (state, language) = match segment {
                PointerSegment::Key(key) => (
                    paths.key(state, key),
                    languages
                        .as_ref()
                        .map_or(PointerState::DEAD, |l| l.key(language, key)),
                ),
                PointerSegment::Index(index) => (
                    paths.index(state, index),
                    languages
                        .as_ref()
                        .map_or(PointerState::DEAD, |l| l.index(language, index)),
                ),
            };
            place.segments.push((segment, 0));
            (before, place.node) = (old, new);
            if state.is_dead() && language.is_dead() && listed.is_none() {
                return held.moved(change).ok_or(());
            }
        }
        if let Some((depth, old, new, ..)) = listed {
            place.segments.truncate(depth);
            (before, place.node) = (old, new);
            (state, language, named) = listed.map(|at| (at.3, at.4, at.5)).unwrap();
        }
        if !language.is_dead() {
            return Err(());
        }
        let pointer = place.pointer();
        // A definition's schema is kept by its name, not by its place.
        let defines = |rule: &LightningRule| {
            let key = &instructions.keys[rule.key as usize];
            !rule.value_schema.is_empty()
                && held
                    .rows_under(key, &pointer)
                    .iter()
                    .any(|rows| !rows.is_empty())
        };
        if instructions.rules.iter().any(defines) {
            return Err(());
        }
        let extract = |place: Place<'_>, commands: &dyn Fn(Option<NodeId>, &str) -> _| {
            let mut entry = EntryBuilder::default();
            let schemas = extract_place(
                instructions,
                Some(place),
                None,
                None,
                self.file_path,
                "",
                commands,
                self.roots,
                self.known_files,
                &mut entry,
            );
            let rows = entry.finish(held.file_type.clone(), BTreeMap::new());
            schemas.is_empty().then_some(rows).ok_or(())
        };
        place.state = Some(state);
        let old = Place {
            node: before,
            state: place.state,
            segments: place.copy_segments(),
        };
        // Shared commands are those of the new text.
        let old = extract(old, &|_, source| {
            let (command, ..) = salp_language_analysis::embedded_command_source(source);
            Arc::new(salp_language_analysis::CommandDocument::new(command))
        })?;
        let new = extract(place, self.commands)?;
        let moved = held.moved(change).ok_or(())?;
        let edited = moved
            .as_ref()
            .unwrap_or(held)
            .with_rows(&pointer, named, &old, &new)
            .ok_or(())?;
        Ok(edited.or(moved))
    }
}

/// Both versions of every value that holds all of `change`, from the roots to
/// the smallest. Everything beside them is the same in both documents.
pub(crate) fn edit_path<'a, 'b>(
    old: JsonNode<'a>,
    new: JsonNode<'b>,
    change: salp_syntax::TextChange,
) -> Vec<(JsonNode<'a>, JsonNode<'b>)> {
    let mut path = vec![(old, new)];
    let mut at = (old, new);
    while let Some((_, old, new)) = changed_child(at.0, at.1, change) {
        at = (old, new);
        path.push(at);
    }
    path
}

/// The value in both containers that holds all of `change`. What is around it
/// parses the same in both: the text before it is the same, and so is the text
/// after the end it has in both.
fn changed_child<'a, 'b>(
    old: JsonNode<'a>,
    new: JsonNode<'b>,
    change: salp_syntax::TextChange,
) -> Option<(PointerSegment<'b>, JsonNode<'a>, JsonNode<'b>)> {
    let holds = |old: JsonNode<'_>, new: JsonNode<'_>| {
        let (a, b) = (old.span(), new.span());
        old.kind() == new.kind()
            && !old.is_incomplete()
            && !new.is_incomplete()
            && a.start == b.start
            && a.start < change.start
            && change.old_end < a.end
            && change.new_end < b.end
            && a.end - change.old_end == b.end - change.new_end
    };
    if let (Some(old), Some(new)) = (old.as_object(), new.as_object()) {
        return old
            .members()
            .zip(new.members())
            .take_while(|(_, new)| new.key.span().start < change.start)
            .find(|(old, new)| holds(old.value, new.value))
            .map(|(old, new)| (PointerSegment::Key(new.key.as_str()), old.value, new.value));
    }
    let (old, new) = (old.as_array()?, new.as_array()?);
    old.iter()
        .zip(new.iter())
        .take_while(|(_, new)| new.span().start < change.start)
        .enumerate()
        .find(|(_, (old, new))| holds(*old, *new))
        .map(|(index, (old, new))| (PointerSegment::Index(index), old, new))
}

/// An emptied `items` as a vector of another element type with the same
/// layout, here only a longer borrow; collecting in place keeps the allocation.
fn recycle<T, U>(mut items: Vec<T>) -> Vec<U> {
    items.clear();
    items.into_iter().map(|_| unreachable!()).collect()
}

/// Copy declared fields out of one indexed object's definition.
fn value_schema_json(
    mapping: &BTreeMap<String, String>,
    definition: JsonNode<'_>,
) -> Option<Value> {
    let mut schema = serde_json::Map::new();
    for (keyword, pointer) in mapping {
        let pointer = if pointer.starts_with('/') {
            std::borrow::Cow::Borrowed(pointer.as_str())
        } else {
            std::borrow::Cow::Owned(format!("/{pointer}"))
        };
        let Some(found) = definition.pointer(&pointer) else {
            continue;
        };
        match keyword.as_str() {
            "enum" if found.is_array() => {
                schema.insert(keyword.clone(), found.to_value());
            }
            "minimum" | "maximum" if found.is_number() => {
                schema.insert(keyword.clone(), found.to_value());
            }
            _ => {}
        }
    }
    if schema.contains_key("minimum") || schema.contains_key("maximum") {
        schema.insert("type".into(), Value::String("number".into()));
    }
    (!schema.is_empty()).then(|| Value::Object(schema))
}

/// Rewrites `value` in place, using `spare` for transforms that need a second
/// buffer. `None` drops the row.
fn apply_transform(
    transform: &Transform,
    value: &mut String,
    spare: &mut String,
    roots: &PackRoots,
    files: &BTreeSet<String>,
    file_path: &str,
) -> Option<()> {
    match transform {
        Transform::Prefix { value: prefix } => value.insert_str(0, prefix),
        Transform::StripPrefix { value: prefix } => {
            if !value.starts_with(prefix.as_str()) {
                return None;
            }
            value.drain(..prefix.len());
        }
        Transform::EnsureSuffix { value: suffix } => {
            if !value.ends_with(suffix.as_str()) {
                value.push_str(suffix);
            }
        }
        Transform::Replace { from, to } => {
            if value.contains(from.as_str()) {
                spare.clear();
                let mut last = 0;
                for (start, part) in value.match_indices(from.as_str()) {
                    spare.push_str(&value[last..start]);
                    spare.push_str(to);
                    last = start + part.len();
                }
                spare.push_str(&value[last..]);
                std::mem::swap(value, spare);
            }
        }
        Transform::TruncateAt { value: separator } => {
            if let Some(at) = value.find(separator.as_str()) {
                if at == 0 {
                    return None;
                }
                value.truncate(at);
            }
        }
        Transform::TextAfter { value: separator } => {
            let start = value.find(separator.as_str())? + separator.len();
            if start == value.len() {
                return None;
            }
            value.drain(..start);
        }
        Transform::DefaultNamespace { value: namespace } => {
            if !value.contains(':') {
                value.insert(0, ':');
                value.insert_str(0, namespace);
            }
        }
        Transform::ResolvePackPath { pack } => {
            roots.resolve_into(pack.id(), value, spare)?;
            std::mem::swap(value, spare);
        }
        Transform::WithExtension {
            extensions,
            fallback,
        } => append_extension(value, extensions, fallback, files, |path| {
            // Callers may pass more of the inventory than the rule declares.
            extension_need(extensions).reads(path) && files.contains(path)
        }),
        Transform::ResolveScriptImport => {
            *value = crate::script_query::resolve_script_import(file_path, value, files)?;
        }
        Transform::ResolveRelativeToFile { extensions } => {
            *value = resolve_relative_to_file(file_path, value, extensions, files)?;
        }
        Transform::TypeEvent => {
            let event = value.strip_suffix('>')?.split_once('<')?.1;
            if event.is_empty() || event.contains(['<', '>']) {
                return None;
            }
            let start = value.len() - 1 - event.len();
            value.truncate(value.len() - 1);
            value.drain(..start);
        }
        Transform::VariableName => {
            let (namespace, name) = value.split_once('.')?;
            let variable =
                namespace.eq_ignore_ascii_case("variable") || namespace.eq_ignore_ascii_case("v");
            if !variable || name.is_empty() || name.contains('.') {
                return None;
            }
            let start = namespace.len() + 1;
            value.drain(..start);
            value.make_ascii_lowercase();
        }
    }
    Some(())
}

/// An existing file named relative to `file_path`'s directory. Other dot
/// suffixes are part of the stem, so only a listed extension counts as one.
fn resolve_relative_to_file(
    file_path: &str,
    value: &str,
    extensions: &[String],
    files: &BTreeSet<String>,
) -> Option<String> {
    let (parent, _) = file_path.rsplit_once('/')?;
    if value.starts_with(['/', '#']) || value.split('/').any(|part| part == "..") {
        return None;
    }
    let candidate = format!("{parent}/{value}");
    let has_extension = extensions
        .iter()
        .any(|extension| candidate.to_ascii_lowercase().ends_with(extension.as_str()));
    if has_extension {
        return files.contains(&candidate).then_some(candidate);
    }
    extensions
        .iter()
        .map(|extension| format!("{candidate}{extension}"))
        .find(|path| files.contains(path))
}

/// The embedded language a walk collects.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum EmbeddedKind {
    Mcfunction,
    Molang,
}

/// Whether a Molang expression can name a variable: `v.` or `variable.`,
/// in any case, so the others need no parse.
#[cfg(feature = "molang")]
fn names_variable(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes.windows(2).enumerate().any(|(at, pair)| {
        pair[1] == b'.'
            && (pair[0] | 0x20 == b'v'
                && (at == 0 || !bytes[at - 1].is_ascii_alphanumeric() && bytes[at - 1] != b'_')
                || at >= 7 && bytes[at - 7..=at].eq_ignore_ascii_case(b"variable"))
    })
}

/// Call `found` for every string of `document` its schema declares as a
/// command, once each in document order, with its decoded text and path.
pub(crate) fn walk_schema_commands<'doc>(
    embedded: &salp_bedrock_catalog::EmbeddedLanguages,
    document: &'doc salp_json::JsonDocument,
    found: impl FnMut(NodeId, &'doc str, &[salp_json::pointer_automaton::PathSegment<'doc>]),
) {
    walk_schema_strings(embedded, document, EmbeddedKind::Mcfunction, found);
}

/// Call `found` for every string of `document` its schema declares in
/// `kind`, once each in document order, with its decoded text and path.
fn walk_schema_strings<'doc>(
    embedded: &salp_bedrock_catalog::EmbeddedLanguages,
    document: &'doc salp_json::JsonDocument,
    kind: EmbeddedKind,
    mut found: impl FnMut(NodeId, &'doc str, &[salp_json::pointer_automaton::PathSegment<'doc>]),
) {
    let mut last = None;
    // Like path rules, skip members a later duplicate key shadows.
    embedded.walk_visible(document, |hit, rule| {
        let rule_kind = match rule {
            salp_bedrock_catalog::EmbeddedRule::Mcfunction { .. } => EmbeddedKind::Mcfunction,
            salp_bedrock_catalog::EmbeddedRule::Molang { .. } => EmbeddedKind::Molang,
        };
        if rule_kind != kind {
            return;
        }
        // Two rules of the language at one place read one string.
        if last == Some(hit.node.id()) {
            return;
        }
        if let Some(text) = hit.node.as_str() {
            last = Some(hit.node.id());
            found(hit.node.id(), text, hit.path);
        }
    });
}

/// Call `on_match` for every value of `value` some rule's path reaches, once
/// per rule, in document order and, at one value, in instruction order.
/// Subtrees no path reaches are not read. Callbacks can push a segment for
/// emission, then pop it before returning.
fn walk_compiled_paths<'doc>(
    value: JsonNode<'doc>,
    paths: &[u8],
    state: Option<PointerState>,
    source_path: &mut PointerPath<'doc>,
    on_match: &mut impl FnMut(usize, &mut PointerPath<'doc>, JsonNode<'doc>),
) {
    // Compiled and checked with the instructions.
    let Ok(automaton) = PointerAutomaton::new(paths) else {
        return;
    };
    let state = state.unwrap_or(automaton.root());
    walk_paths(&automaton, value, state, source_path, on_match);
}

#[allow(clippy::too_many_arguments)]
fn walk_paths_and_embedded<'doc>(
    path_aut: &PointerAutomaton<'_>,
    emb_aut: &PointerAutomaton<'_>,
    embedded: &salp_bedrock_catalog::EmbeddedLanguages,
    value: JsonNode<'doc>,
    path_state: PointerState,
    emb_state: PointerState,
    source_path: &mut PointerPath<'doc>,
    on_path: &mut impl FnMut(usize, &mut PointerPath<'doc>, JsonNode<'doc>),
    on_embedded: &mut impl FnMut(NodeId, &'doc str, EmbeddedKind, &mut PointerPath<'doc>),
) {
    #[cfg(test)]
    VALUES_READ.set(VALUES_READ.get() + 1);
    if emb_state.is_dead() {
        walk_paths(path_aut, value, path_state, source_path, on_path);
        return;
    }
    if path_state.is_dead() {
        walk_embedded_only(
            emb_aut,
            embedded,
            value,
            emb_state,
            source_path,
            on_embedded,
        );
        return;
    }
    if path_state.is_hit() {
        for rule in path_aut.rules(path_state) {
            on_path(usize::from(rule), source_path, value);
        }
    }
    if emb_state.is_hit() {
        emit_embedded_hits(
            emb_aut,
            embedded,
            value,
            emb_state,
            source_path,
            on_embedded,
        );
    }
    if path_state.is_leaf() && emb_state.is_leaf() {
        return;
    }
    if let Some(map) = value.as_object() {
        for member in map.members() {
            let key = member.key.as_str();
            let next_path = path_aut.key(path_state, key);
            let next_emb = emb_aut.key(emb_state, key);
            if next_path.is_dead() && next_emb.is_dead() {
                continue;
            }
            source_path.push(PointerSegment::Key(key));
            walk_paths_and_embedded(
                path_aut,
                emb_aut,
                embedded,
                member.value,
                next_path,
                next_emb,
                source_path,
                on_path,
                on_embedded,
            );
            source_path.pop();
        }
    } else if let Some(items) = value.as_array() {
        for (index, item) in items.iter().enumerate() {
            let next_path = path_aut.index(path_state, index);
            let next_emb = emb_aut.index(emb_state, index);
            if next_path.is_dead() && next_emb.is_dead() {
                continue;
            }
            source_path.push(PointerSegment::Index(index));
            walk_paths_and_embedded(
                path_aut,
                emb_aut,
                embedded,
                item,
                next_path,
                next_emb,
                source_path,
                on_path,
                on_embedded,
            );
            source_path.pop();
        }
    }
}

fn emit_embedded_hits<'doc>(
    emb_aut: &PointerAutomaton<'_>,
    embedded: &salp_bedrock_catalog::EmbeddedLanguages,
    value: JsonNode<'doc>,
    emb_state: PointerState,
    source_path: &mut PointerPath<'doc>,
    on_embedded: &mut impl FnMut(NodeId, &'doc str, EmbeddedKind, &mut PointerPath<'doc>),
) {
    // Like `walk_visible`: an unclosed string is not read.
    if value.is_incomplete() {
        return;
    }
    let Some(text) = value.as_str() else {
        return;
    };
    let mut seen_cmd = false;
    let mut seen_molang = false;
    for rule_id in emb_aut.rules(emb_state) {
        let rule = embedded.rule(rule_id);
        let kind = match rule {
            salp_bedrock_catalog::EmbeddedRule::Mcfunction { .. } => {
                if seen_cmd {
                    continue;
                }
                EmbeddedKind::Mcfunction
            }
            salp_bedrock_catalog::EmbeddedRule::Molang { .. } => {
                if seen_molang {
                    continue;
                }
                EmbeddedKind::Molang
            }
        };
        if !rule.activates(text) {
            continue;
        }
        match kind {
            EmbeddedKind::Mcfunction => seen_cmd = true,
            EmbeddedKind::Molang => seen_molang = true,
        }
        on_embedded(value.id(), text, kind, source_path);
        if seen_cmd && seen_molang {
            break;
        }
    }
}

fn walk_embedded_only<'doc>(
    emb_aut: &PointerAutomaton<'_>,
    embedded: &salp_bedrock_catalog::EmbeddedLanguages,
    value: JsonNode<'doc>,
    emb_state: PointerState,
    source_path: &mut PointerPath<'doc>,
    on_embedded: &mut impl FnMut(NodeId, &'doc str, EmbeddedKind, &mut PointerPath<'doc>),
) {
    if emb_state.is_hit() {
        emit_embedded_hits(
            emb_aut,
            embedded,
            value,
            emb_state,
            source_path,
            on_embedded,
        );
    }
    if emb_state.is_leaf() {
        return;
    }
    if let Some(map) = value.as_object() {
        for member in map.members() {
            let key = member.key.as_str();
            let next = emb_aut.key(emb_state, key);
            if next.is_dead() {
                continue;
            }
            source_path.push(PointerSegment::Key(key));
            walk_embedded_only(
                emb_aut,
                embedded,
                member.value,
                next,
                source_path,
                on_embedded,
            );
            source_path.pop();
        }
    } else if let Some(items) = value.as_array() {
        for (index, item) in items.iter().enumerate() {
            let next = emb_aut.index(emb_state, index);
            if next.is_dead() {
                continue;
            }
            source_path.push(PointerSegment::Index(index));
            walk_embedded_only(emb_aut, embedded, item, next, source_path, on_embedded);
            source_path.pop();
        }
    }
}

fn walk_paths<'doc>(
    automaton: &PointerAutomaton<'_>,
    value: JsonNode<'doc>,
    state: PointerState,
    source_path: &mut PointerPath<'doc>,
    on_match: &mut impl FnMut(usize, &mut PointerPath<'doc>, JsonNode<'doc>),
) {
    #[cfg(test)]
    VALUES_READ.set(VALUES_READ.get() + 1);
    if state.is_hit() {
        for rule in automaton.rules(state) {
            on_match(usize::from(rule), source_path, value);
        }
    }
    if state.is_leaf() {
        return;
    }
    if let Some(map) = value.as_object() {
        for member in map.members() {
            let key = member.key.as_str();
            let next = automaton.key(state, key);
            if next.is_dead() {
                continue;
            }
            source_path.push(PointerSegment::Key(key));
            walk_paths(automaton, member.value, next, source_path, on_match);
            source_path.pop();
        }
    } else if let Some(items) = value.as_array() {
        for (index, item) in items.iter().enumerate() {
            let next = automaton.index(state, index);
            if next.is_dead() {
                continue;
            }
            source_path.push(PointerSegment::Index(index));
            walk_paths(automaton, item, next, source_path, on_match);
            source_path.pop();
        }
    }
}

/// Visit the scalar leaves (and object keys) under `value` with their JSON
/// pointers, borrowing strings from the document.
fn visit_values<'doc>(
    value: JsonNode<'doc>,
    path: &mut PointerPath<'doc>,
    visit: &mut impl FnMut(&mut PointerPath<'doc>, NodeId, &str),
) {
    match value.kind() {
        JsonKind::Null | JsonKind::Missing | JsonKind::Key => {}
        JsonKind::True => visit(path, value.id(), "true"),
        JsonKind::False => visit(path, value.id(), "false"),
        JsonKind::Number => visit(path, value.id(), &number_text(value)),
        JsonKind::String => visit(path, value.id(), value.as_str().unwrap_or_default()),
        JsonKind::Array => {
            for (index, item) in value.as_array().into_iter().flatten().enumerate() {
                path.push(PointerSegment::Index(index));
                visit_values(item, path, visit);
                path.pop();
            }
        }
        JsonKind::Object => {
            for member in value.as_object().into_iter().flat_map(|map| map.members()) {
                let key = member.key.as_str();
                path.push(PointerSegment::Key(key));
                visit(path, member.key.id(), key);
                path.pop();
            }
        }
    }
}

/// Whether a JSON decimal float literal is already in the exact canonical
/// form `serde_json::Number::to_string()` produces, so we can borrow it
/// directly without parsing `f64` or running float-to-string formatting.
fn is_canonical_decimal_float(text: &str) -> bool {
    let bytes = text.as_bytes();
    let unsigned = bytes.strip_prefix(b"-").unwrap_or(bytes);
    let Some(dot) = unsigned.iter().position(|&b| b == b'.') else {
        return false;
    };
    let int_part = &unsigned[..dot];
    let frac_part = &unsigned[dot + 1..];
    if int_part.is_empty() || frac_part.is_empty() {
        return false;
    }
    // Reject leading zeros (`01.5`) or huge magnitudes where serde_json may
    // switch to scientific notation or lose decimal precision.
    if int_part.len() > 9 || (int_part.len() > 1 && int_part[0] == b'0') {
        return false;
    }
    if !int_part.iter().all(u8::is_ascii_digit) || !frac_part.iter().all(u8::is_ascii_digit) {
        return false;
    }
    // Fractional part must either be literally "0" (`0.0`, `1.0`, `-0.0`) or
    // end in a non-zero digit (`0.5`, `1.25`).
    if frac_part != b"0" && *frac_part.last().unwrap() == b'0' {
        return false;
    }
    // Keep total digits well inside IEEE-754 f64's 15-digit exact decimal
    // round-trip guarantee, and keep sub-1 values >= 1e-4 so fixed-point
    // formatting is guaranteed.
    if int_part == b"0" {
        frac_part.len() <= 4
    } else {
        int_part.len() + frac_part.len() <= 15
    }
}

/// A number as `serde_json::Number` displays it, so cache values do not
/// depend on how the author wrote it. Plain integers and canonical decimal
/// floats display verbatim.
fn number_text(value: JsonNode<'_>) -> std::borrow::Cow<'_, str> {
    let text = value.source_text();
    if value.is_integer_literal()
        && !text.starts_with("-0")
        && (value.as_u64().is_some() || value.as_i64().is_some())
    {
        return std::borrow::Cow::Borrowed(text);
    }
    if is_canonical_decimal_float(text) {
        return std::borrow::Cow::Borrowed(text);
    }
    std::borrow::Cow::Owned(
        text.parse::<serde_json::Number>()
            .map_or_else(|_| text.to_owned(), |number| number.to_string()),
    )
}

enum PointerSegment<'a> {
    Key(&'a str),
    Index(usize),
}

/// Keep traversal in segment form. The render buffer follows only the part
/// of the active path already needed for a row or a command lookup.
#[derive(Default)]
struct PointerPath<'a> {
    segments: Vec<(PointerSegment<'a>, usize)>,
    rendered: String,
    rendered_depth: usize,
    rendered_len: usize,
}

impl<'a> PointerPath<'a> {
    fn push(&mut self, segment: PointerSegment<'a>) {
        self.segments.push((segment, 0));
    }

    fn pop(&mut self) {
        let (_, start) = self.segments.pop().expect("a pushed path segment");
        if self.rendered_depth > self.segments.len() {
            self.rendered_depth = self.segments.len();
            self.rendered_len = start;
        }
    }

    fn as_pointer(&mut self) -> &str {
        if self.rendered_depth < self.segments.len() {
            self.rendered.truncate(self.rendered_len);
            for (segment, start) in &mut self.segments[self.rendered_depth..] {
                *start = self.rendered.len();
                self.rendered.push('/');
                match segment {
                    PointerSegment::Key(key) => append_escaped_key(&mut self.rendered, key),
                    PointerSegment::Index(index) => append_index(&mut self.rendered, *index),
                }
            }
            self.rendered_depth = self.segments.len();
            self.rendered_len = self.rendered.len();
        }
        &self.rendered[..self.rendered_len]
    }
}

fn append_escaped_key(pointer: &mut String, key: &str) {
    if key.bytes().any(|byte| byte == b'~' || byte == b'/') {
        for ch in key.chars() {
            match ch {
                '~' => pointer.push_str("~0"),
                '/' => pointer.push_str("~1"),
                other => pointer.push(other),
            }
        }
    } else {
        pointer.push_str(key);
    }
}

fn append_index(pointer: &mut String, mut index: usize) {
    if index < 10 {
        pointer.push(char::from(b'0' + index as u8));
        return;
    }
    let mut digits = [0; usize::MAX.ilog10() as usize + 1];
    let mut start = digits.len();
    while index != 0 {
        start -= 1;
        digits[start] = b'0' + (index % 10) as u8;
        index /= 10;
    }
    pointer.push_str(std::str::from_utf8(&digits[start..]).expect("ASCII digits"));
}

pub(crate) fn with_extension(
    path: &str,
    extensions: &[String],
    fallback: &str,
    known_files: &BTreeSet<String>,
) -> Option<String> {
    let mut path = path.to_owned();
    append_extension(&mut path, extensions, fallback, known_files, |path| {
        known_files.contains(path)
    });
    Some(path)
}

/// Append the first extension naming a known file, else `fallback`. `exact`
/// is whether a dotted path already names one.
fn append_extension(
    path: &mut String,
    extensions: &[String],
    fallback: &str,
    known_files: &BTreeSet<String>,
    exact: impl Fn(&str) -> bool,
) {
    path.truncate(path.trim_end_matches('/').len());
    // A dotted stem may still require an image suffix. Prefer an explicit
    // file and only extend a dotted name when the result actually exists.
    let dotted = path_has_file_extension(path);
    if dotted
        && (exact(path)
            // The image inventory omits explicit texture set sidecars.
            || crate::project_index::ends_with_ignore_ascii_case(path, TEXTURE_SET_SUFFIX)
            || crate::project_index::ends_with_ignore_ascii_case(path, ".texture_set.jsonc")
            || extensions.iter().any(|extension| {
                crate::project_index::ends_with_ignore_ascii_case(path, extension)
            }))
    {
        return;
    }
    let base = path.len();
    for extension in extensions {
        path.push_str(extension);
        if known_files.contains(path.as_str()) {
            return;
        }
        path.truncate(base);
    }
    if !dotted {
        path.push_str(fallback);
    }
}

/// Resolve a direct resource-pack texture reference to a concrete project path.
///
/// Catalog-backed references (such as `demo:pearl`) deliberately return
/// `None`: PackSpider resolves those through their texture catalog. A path-like
/// reference is instead resolved with the project pack roots and known files,
/// so consumers never need to guess an `RP/` prefix or image extension.
pub fn resolve_resource_texture_path(
    value: &str,
    pack_roots: &PackRoots,
    known_files: &BTreeSet<String>,
) -> Option<String> {
    let normalized = normalize_slashes(value.trim())
        .trim_start_matches('/')
        .to_owned();
    if normalized.is_empty() || !normalized.contains('/') {
        return None;
    }
    if known_files.contains(&normalized) {
        return Some(normalized);
    }

    let rooted = if pack_roots
        .resource_pack
        .as_deref()
        .is_some_and(|root| normalized == root || normalized.starts_with(&format!("{root}/")))
    {
        normalized
    } else {
        pack_roots.resolve("resourcePack", &normalized)?
    };
    with_extension(
        &rooted,
        &[".tga".into(), ".png".into(), ".jpg".into(), ".jpeg".into()],
        ".png",
        known_files,
    )
}

pub(crate) fn path_has_file_extension(path: &str) -> bool {
    let basename = path.rsplit('/').next().unwrap_or(path);
    match basename.rsplit_once('.') {
        Some((stem, ext)) => !stem.is_empty() && !ext.is_empty(),
        None => false,
    }
}

#[cfg(test)]
mod tests {
    use super::compile::*;
    use super::*;
    use salp_json::pointer_automaton::PointerRule;

    /// [`extract_document_data`] as the cache data, rows and value schemas.
    #[allow(clippy::too_many_arguments)]
    fn extract_rows(
        instructions: &CompiledLightningInstructions,
        json: Option<JsonNode<'_>>,
        lang: Option<&crate::LangDocument>,
        file_path: &str,
        source: &str,
        commands: &dyn Fn(
            Option<salp_json::NodeId>,
            &str,
        ) -> Arc<salp_language_analysis::CommandDocument>,
        pack_roots: &PackRoots,
        known_files: &BTreeSet<String>,
    ) -> Extracted {
        let mut entry = EntryBuilder::default();
        let embedded = crate::BedrockCatalog::bundled().ok().and_then(|catalog| {
            let file_type = catalog.classify(file_path, source)?.to_owned();
            catalog.embedded_languages(&file_type).ok()
        });
        let schemas = extract_document_data(
            instructions,
            json,
            embedded.as_ref(),
            lang,
            file_path,
            source,
            commands,
            pack_roots,
            known_files,
            &mut entry,
        );
        let entry = entry.finish("", BTreeMap::new());
        (
            entry.data_map(),
            entry.rows().map(|row| row.to_index_value()).collect(),
            schemas,
        )
    }

    use serde_json::json;

    /// The `(rule, pointer)` pairs a walk of `document` reports for `paths`.
    fn walk(paths: &[&str], document: &str) -> Vec<(usize, String)> {
        let mut compiled = LightningPaths::default();
        for (rule, path) in paths.iter().enumerate() {
            compiled.insert(path, rule as PointerRule);
        }
        let compiled = compiled.compile().unwrap();
        PointerAutomaton::new(&compiled).unwrap().check().unwrap();
        let document = salp_json::JsonDocument::parse(document);
        let mut seen = Vec::new();
        let mut pointer = PointerPath::default();
        walk_compiled_paths(
            document.root().unwrap(),
            &compiled,
            None,
            &mut pointer,
            &mut |rule, path, _| seen.push((rule, path.as_pointer().to_owned())),
        );
        assert_eq!(pointer.as_pointer(), "");
        seen
    }

    #[test]
    fn walking_reports_values_in_document_order_and_rules_in_instruction_order() {
        let seen = walk(
            &["b", "a/x", "*", "a/*", "$"],
            r#"{"b":2,"a":{"y":1,"x":3},"c":[]}"#,
        );
        assert_eq!(
            seen,
            [
                (4, ""),
                (0, "/b"),
                (2, "/b"),
                (2, "/a"),
                (3, "/a/y"),
                (1, "/a/x"),
                (3, "/a/x"),
                (2, "/c"),
            ]
            .map(|(rule, pointer)| (rule, pointer.to_owned()))
        );
    }

    #[test]
    fn recursive_segments_match_at_any_depth_once() {
        // `**` matches no segment or any number; `**/**` and two rules
        // reaching one value still report it once per rule.
        let seen = walk(
            &["events/**/command", "events/**/**/command"],
            r#"{"events":{"command":1,"e":{"sequence":[{"command":2},{"x":{"command":3}}]}}}"#,
        );
        assert_eq!(
            seen,
            [
                (0, "/events/command"),
                (1, "/events/command"),
                (0, "/events/e/sequence/0/command"),
                (1, "/events/e/sequence/0/command"),
                (0, "/events/e/sequence/1/x/command"),
                (1, "/events/e/sequence/1/x/command"),
            ]
            .map(|(rule, pointer)| (rule, pointer.to_owned()))
        );
    }

    #[test]
    fn numeric_segments_index_arrays_and_name_object_keys() {
        let seen = walk(&["a/1", "a/*/k"], r#"{"a":[{"k":0},{"k":1}]}"#);
        assert_eq!(
            seen,
            [(1, "/a/0/k"), (0, "/a/1"), (1, "/a/1/k")]
                .map(|(rule, pointer)| (rule, pointer.to_owned()))
        );
        assert_eq!(
            walk(&["a/1"], r#"{"a":{"1":true,"0":false}}"#),
            [(0, "/a/1".to_owned())]
        );
        // A shadowed duplicate key is not read, like a lookup.
        assert_eq!(walk(&["a/b"], r#"{"a":{"b":1,"b":2}}"#).len(), 1);
    }

    #[test]
    fn recycled_scratch_keeps_its_allocation() {
        let mut keys: Vec<&str> = Vec::with_capacity(32);
        keys.push("a");
        let capacity = keys.capacity();
        let recycled: Vec<&'static str> = recycle(keys);
        assert!(recycled.is_empty());
        assert_eq!(recycled.capacity(), capacity);
    }

    #[test]
    fn deferred_pointer_escapes_keys_and_restores_a_rendered_prefix() {
        let mut path = PointerPath::default();
        path.push(PointerSegment::Key("a~/🦀"));
        path.push(PointerSegment::Index(12));
        path.push(PointerSegment::Key("skipped"));
        path.pop();
        assert_eq!(path.as_pointer(), "/a~0~1🦀/12");

        path.pop();
        assert_eq!(path.as_pointer(), "/a~0~1🦀");
        path.push(PointerSegment::Key(""));
        assert_eq!(path.as_pointer(), "/a~0~1🦀/");
        path.pop();
        path.pop();

        path.push(PointerSegment::Index(usize::MAX));
        assert_eq!(path.as_pointer(), format!("/{}", usize::MAX));
        path.pop();
        assert_eq!(path.as_pointer(), "");
    }

    #[test]
    fn extracts_entity_identifier_and_animation_refs() {
        let instructions = load_lightning_instructions("entity.json").expect("entity cache");
        let source = json!({
            "minecraft:entity": {
                "description": {
                    "identifier": "demo:cow",
                    "animations": {
                        "idle": "animation.demo.cow.idle",
                        "controller": "controller.demo.cow"
                    }
                }
            }
        });
        let data = extract_lightning_data(
            &instructions,
            &source,
            &PackRoots::default(),
            &BTreeSet::new(),
        );
        assert_eq!(
            data.get("identifier").unwrap(),
            &vec!["demo:cow".to_owned()]
        );
        assert!(data
            .get("animationIdentifier")
            .unwrap()
            .contains(&"animation.demo.cow.idle".to_owned()));
    }

    #[test]
    fn extracts_single_object_geometry_identifier() {
        let instructions = load_lightning_instructions("geometry.json").expect("geometry cache");
        let source = json!({
            "format_version": "1.16.0",
            "minecraft:geometry": {
                "description": { "identifier": "geometry.single" }
            }
        });
        let data = extract_lightning_data(
            &instructions,
            &source,
            &PackRoots::default(),
            &BTreeSet::new(),
        );
        assert_eq!(
            data.get("identifier"),
            Some(&vec!["geometry.single".to_owned()])
        );
    }

    #[test]
    fn extracts_block_custom_components_from_v1_arrays_and_v2_keys() {
        let instructions = load_lightning_instructions("block.json").expect("block cache");
        let source = json!({
            "minecraft:block": {
                "description": { "identifier": "demo:lamp" },
                "components": {
                    "minecraft:custom_components": ["demo:glow"],
                    "minecraft:geometry": "geometry.lamp",
                    "demo:pulse": {}
                },
                "permutations": [{
                    "components": {
                        "minecraft:custom_components": ["demo:pulse_perm"],
                        "minecraft:material_instances": {},
                        "demo:alt": { "value": "nested:name" }
                    }
                }]
            }
        });
        let data = extract_lightning_data(
            &instructions,
            &source,
            &PackRoots::default(),
            &BTreeSet::new(),
        );
        let names = data.get("blockCustomComponent").expect("custom components");
        assert_eq!(
            names,
            &vec![
                "demo:alt".to_owned(),
                "demo:glow".to_owned(),
                "demo:pulse".to_owned(),
                "demo:pulse_perm".to_owned(),
            ]
        );
    }

    #[test]
    fn extracts_block_tint_methods_from_material_variants() {
        let instructions = load_lightning_instructions("block.json").expect("block cache");
        let source = json!({
            "minecraft:block": {
                "description": { "identifier": "demo:leaves" },
                "components": {
                    "minecraft:material_instances": {
                        "*": { "texture": "leaves", "tint_method": "default_foliage" }
                    },
                    "minecraft:item_visual": {
                        "material_instances": {
                            "*": { "texture": "item_leaves", "tint_method": "grass" }
                        }
                    }
                },
                "permutations": [{
                    "components": {
                        "minecraft:material_instances": {
                            "*": { "texture": "dry", "tint_method": "dry_foliage" }
                        }
                    }
                }]
            }
        });
        let data = extract_lightning_data(
            &instructions,
            &source,
            &PackRoots::default(),
            &BTreeSet::new(),
        );
        let methods = data.get("tintMethod").expect("tint methods");
        assert!(methods.contains(&"default_foliage".to_owned()));
        assert!(methods.contains(&"grass".to_owned()));
        assert!(methods.contains(&"dry_foliage".to_owned()));
        assert!(!methods.contains(&"none".to_owned()));
    }

    #[test]
    fn index_of_must_name_a_cache_key_of_the_document() {
        let instruction = |cache_key: &str, index_of: Option<&str>| LightningInstruction {
            cache_key: cache_key.into(),
            path: LightningPath::One(format!("a/{cache_key}")),
            index_of: index_of.map(Into::into),
            ..Default::default()
        };
        assert!(CompiledLightningInstructions::new(vec![
            instruction("texture", None),
            instruction("textureIndex", Some("texture")),
        ])
        .is_ok());
        let error =
            CompiledLightningInstructions::new(vec![instruction("textureIndex", Some("texture"))])
                .err()
                .unwrap();
        assert!(
            error.contains("indexOf names no cache key texture"),
            "{error}"
        );
    }

    #[test]
    fn extraction_walks_all_declared_paths() {
        let instructions = CompiledLightningInstructions::new(vec![
            LightningInstruction {
                cache_key: "eager".into(),
                path: LightningPath::One("minecraft:block/eager".into()),
                select: default_select(),
                ..Default::default()
            },
            LightningInstruction {
                cache_key: "deferred".into(),
                path: LightningPath::One("minecraft:block/deferred".into()),
                select: default_select(),
                ..Default::default()
            },
        ])
        .unwrap();
        let source = json!({
            "minecraft:block": {
                "eager": "kept",
                "deferred": "hydrated-later"
            }
        });
        let (data, _, _) = extract_compiled_lightning_data_with_provenance(
            &instructions,
            "",
            &source,
            &PackRoots::default(),
            &BTreeSet::new(),
        );
        assert_eq!(data.get("eager"), Some(&vec!["kept".to_owned()]));
        assert_eq!(
            data.get("deferred"),
            Some(&vec!["hydrated-later".to_owned()])
        );
    }

    #[test]
    fn extracts_modern_client_item_icon_key() {
        let instructions = load_lightning_instructions("clientItem.json").expect("cache");
        let source = json!({
            "minecraft:item": {
                "description": { "identifier": "demo:pearl" },
                "components": {
                    "minecraft:icon": { "texture": "pearl" }
                }
            }
        });
        let data = extract_lightning_data(
            &instructions,
            &source,
            &PackRoots::default(),
            &BTreeSet::new(),
        );
        assert_eq!(data.get("itemTexture").unwrap(), &vec!["pearl".to_owned()]);
    }

    #[test]
    fn extracts_material_names_without_their_parents() {
        let instructions = load_lightning_instructions("material.json").expect("cache");
        let source = json!({
            "materials": {
                "version": "1.0.0",
                "ghost:entity_alphatest": { "+states": ["Blending"] },
                "glow_ghost:ghost": {},
                "plain": {},
                ":orphan": {}
            }
        });
        let data = extract_lightning_data(
            &instructions,
            &source,
            &PackRoots::default(),
            &BTreeSet::new(),
        );
        // The version is no material, and a key naming only a parent names none.
        assert_eq!(
            data.get("identifier").unwrap(),
            &vec![
                "ghost".to_owned(),
                "glow_ghost".to_owned(),
                "plain".to_owned()
            ]
        );
        assert_eq!(
            data.get("parentIdentifier").unwrap(),
            &vec![
                "entity_alphatest".to_owned(),
                "ghost".to_owned(),
                "orphan".to_owned()
            ]
        );
    }

    #[test]
    fn extracts_legacy_client_item_icon_key() {
        let instructions = load_lightning_instructions("clientItem.json").expect("cache");
        let source = json!({
            "minecraft:item": {
                "description": { "identifier": "demo:bobber" },
                "components": { "minecraft:icon": "bobber_equipped" }
            }
        });
        let data = extract_lightning_data(
            &instructions,
            &source,
            &PackRoots::default(),
            &BTreeSet::new(),
        );
        assert_eq!(
            data.get("itemTexture").unwrap(),
            &vec!["bobber_equipped".to_owned()]
        );
    }

    #[test]
    fn extracts_legacy_client_block_texture_keys() {
        let instructions = load_lightning_instructions("clientBlock.json").expect("cache");
        let source = json!({
            "format_version": [1, 21, 0],
            "demo:ore": {
                "textures": {
                    "up": "ore_top",
                    "side": "ore_side"
                }
            }
        });
        let data = extract_lightning_data(
            &instructions,
            &source,
            &PackRoots::default(),
            &BTreeSet::new(),
        );
        assert!(data.get("texture").unwrap().contains(&"ore_top".to_owned()));
        assert!(data
            .get("texture")
            .unwrap()
            .contains(&"ore_side".to_owned()));
    }

    #[test]
    fn resolves_texture_paths_with_extension() {
        let instructions = load_lightning_instructions("clientEntity.json").expect("cache");
        let source = json!({
            "minecraft:client_entity": {
                "description": {
                    "identifier": "demo:cow",
                    "textures": { "default": "textures/entity/cow" }
                }
            }
        });
        let mut known = BTreeSet::new();
        known.insert("RP/textures/entity/cow.png".to_owned());
        let roots = PackRoots {
            resource_pack: Some("RP".into()),
            ..PackRoots::default()
        };
        let data = extract_lightning_data(&instructions, &source, &roots, &known);
        assert_eq!(
            data.get("texturePath").unwrap(),
            &vec!["RP/textures/entity/cow.png".to_owned()]
        );
    }

    #[test]
    fn with_extension_preserves_explicit_alternate_and_compound_suffixes() {
        let texture = "RP/textures/entity/cow.texture_set.json";
        let loot = "BP/loot_tables/boss.jsonc";
        let known = BTreeSet::from([loot.to_owned(), format!("{loot}.json")]);
        assert_eq!(
            [
                with_extension(texture, &[".png".into()], ".png", &known).as_deref(),
                with_extension(loot, &[".json".into()], ".json", &known).as_deref(),
            ],
            [Some(texture), Some(loot)]
        );
    }

    #[test]
    fn with_extension_keeps_path_that_already_has_extension() {
        let extensions = vec![
            ".tga".to_owned(),
            ".png".to_owned(),
            ".jpg".to_owned(),
            ".jpeg".to_owned(),
        ];
        let known = BTreeSet::new();
        assert_eq!(
            with_extension("RP/textures/entity/wisp.png", &extensions, ".png", &known).as_deref(),
            Some("RP/textures/entity/wisp.png")
        );
        assert_eq!(
            with_extension("RP/textures/entity/wisp.TGA", &extensions, ".png", &known).as_deref(),
            Some("RP/textures/entity/wisp.TGA")
        );

        let instructions = load_lightning_instructions("clientEntity.json").expect("cache");
        let source = json!({
            "minecraft:client_entity": {
                "description": {
                    "identifier": "demo:wisp",
                    "textures": { "default": "textures/entity/wisp.png" }
                }
            }
        });
        let roots = PackRoots {
            resource_pack: Some("RP".into()),
            ..PackRoots::default()
        };
        let data = extract_lightning_data(&instructions, &source, &roots, &BTreeSet::new());
        assert_eq!(
            data.get("texturePath").unwrap(),
            &vec!["RP/textures/entity/wisp.png".to_owned()]
        );
    }

    #[test]
    fn transforms_rewrite_reused_buffers_like_fresh_strings() {
        let roots = PackRoots {
            resource_pack: Some("packs\\RP/".into()),
            ..PackRoots::default()
        };
        let known = BTreeSet::from(["packs/RP/textures/a/b.tga".to_owned()]);
        let run = |transforms: Vec<Transform>, input: &str| {
            let (mut value, mut spare) = (input.to_owned(), "stale".to_owned());
            transforms
                .iter()
                .try_for_each(|transform| {
                    apply_transform(transform, &mut value, &mut spare, &roots, &known, "")
                })
                .map(|()| value)
        };
        let text = |value: &str| value.to_owned();
        assert_eq!(
            run(
                vec![
                    Transform::Replace {
                        from: text("."),
                        to: text("/")
                    },
                    Transform::StripPrefix { value: text("x/") },
                    Transform::ResolvePackPath {
                        pack: PackType::ResourcePack
                    },
                    Transform::WithExtension {
                        extensions: vec![text(".png"), text(".tga")],
                        fallback: text(".png"),
                    },
                ],
                "x.textures.a.b/",
            )
            .as_deref(),
            Some("packs/RP/textures/a/b.tga")
        );
        assert_eq!(
            run(
                vec![
                    Transform::Replace {
                        from: text(""),
                        to: text("-")
                    },
                    Transform::DefaultNamespace { value: text("ns") },
                    Transform::Prefix { value: text("<") },
                    Transform::EnsureSuffix { value: text(">") },
                ],
                "ab",
            )
            .as_deref(),
            Some("<ns:-a-b->")
        );
        assert_eq!(
            run(vec![Transform::StripPrefix { value: text("y") }], "x"),
            None
        );
        for (input, event) in [
            ("demo:villager<demo:grow>", Some("demo:grow")),
            (
                "minecraft:zombie<minecraft:as_baby>",
                Some("minecraft:as_baby"),
            ),
            ("demo:villager", None),
            ("demo:villager<>", None),
            ("demo:villager<a<b>", None),
        ] {
            assert_eq!(
                run(vec![Transform::TypeEvent], input).as_deref(),
                event,
                "{input}"
            );
        }
    }

    #[test]
    fn with_extension_unknown_file_prefers_png() {
        let extensions = vec![
            ".tga".to_owned(),
            ".png".to_owned(),
            ".jpg".to_owned(),
            ".jpeg".to_owned(),
        ];
        let known = BTreeSet::new();
        assert_eq!(
            with_extension("RP/textures/entity/cow", &extensions, ".png", &known).as_deref(),
            Some("RP/textures/entity/cow.png")
        );
    }

    #[test]
    fn function_path_extracts_only_function_commands() {
        let instructions = load_lightning_instructions("entity.json").expect("entity cache");
        let source = json!({
            "minecraft:entity": {
                "description": { "identifier": "minecraft:player" },
                "events": {
                    "minecraft:entity_spawned": {
                        "queue_command": {
                            "command": [
                                "playsound rod_charge @s",
                                "tag @e[name=main] add reel",
                                "/function tutorial/give_rod",
                                "function debug/seq_unHash"
                            ]
                        }
                    }
                },
                "components": {
                    "minecraft:loot": { "table": "loot_tables/empty.json" }
                }
            }
        });
        let roots = PackRoots {
            behavior_pack: Some("BP".into()),
            ..PackRoots::default()
        };
        let (data, ..) = extract_lightning_data_at(
            &instructions,
            "BP/entities/player.json",
            &source,
            &roots,
            &BTreeSet::new(),
        );
        let functions = data.get("functionPath").cloned().unwrap_or_default();
        assert!(
            functions
                .iter()
                .all(|path| path.contains("/functions/") && path.ends_with(".mcfunction")),
            "functionPath should only contain mcfunction paths, got {functions:?}"
        );
        assert!(functions.contains(&"BP/functions/tutorial/give_rod.mcfunction".to_owned()));
        assert!(functions.contains(&"BP/functions/debug/seq_unHash.mcfunction".to_owned()));
        assert!(!functions.iter().any(|path| path.contains("playsound")));
        assert!(!functions.iter().any(|path| path.contains("tag @")));
        assert_eq!(
            data.get("lootTablePath").unwrap(),
            &vec!["BP/loot_tables/empty.json".to_owned()]
        );
    }
    #[test]
    fn command_rules_load_each_command_once_per_extraction() {
        let instructions = load_lightning_instructions("entity.json").expect("entity cache");
        let compiled = CompiledLightningInstructions::new(instructions.clone()).unwrap();
        let source = json!({
            "minecraft:entity": {
                "description": { "identifier": "demo:a" },
                "events": { "spawn": { "queue_command": { "command": [
                    "tag @s add ready",
                    "function demo/start",
                    "tag @s add ready"
                ] } } }
            }
        });
        let document = salp_json::JsonDocument::parse(source.to_string());
        let loads = std::cell::RefCell::new(Vec::new());
        let commands = |node: Option<NodeId>, source: &str| {
            loads.borrow_mut().push(node.expect("an embedded command"));
            Arc::new(salp_language_analysis::CommandDocument::new(source))
        };
        let catalog = crate::BedrockCatalog::bundled().unwrap();
        let embedded = catalog.embedded_languages("entity").unwrap();
        let mut entry = EntryBuilder::default();
        extract_document_data(
            &compiled,
            document.root(),
            Some(&embedded),
            None,
            "BP/entities/a.json",
            "",
            &commands,
            &PackRoots::default(),
            &BTreeSet::new(),
            &mut entry,
        );
        let entry = entry.finish("", BTreeMap::new());
        let rows: Vec<_> = entry.rows().map(|row| row.to_index_value()).collect();
        let (_, fresh, _) = extract_lightning_data_at(
            &instructions,
            "BP/entities/a.json",
            &source,
            &PackRoots::default(),
            &BTreeSet::new(),
        );
        assert_eq!(rows, fresh);
        let mut strings = Vec::new();
        walk_schema_commands(&embedded, &document, |id, text, _| strings.push((id, text)));
        assert_eq!(
            strings.iter().map(|(_, text)| *text).collect::<Vec<_>>(),
            [
                "tag @s add ready",
                "function demo/start",
                "tag @s add ready"
            ]
        );
        let commands = document
            .root()
            .unwrap()
            .get("minecraft:entity")
            .and_then(|entity| entity.get("events"))
            .and_then(|events| events.get("spawn"))
            .and_then(|spawn| spawn.get("queue_command"))
            .and_then(|run| run.get("command"))
            .and_then(|command| command.as_array())
            .unwrap();
        assert_eq!(
            strings.iter().map(|(node, _)| *node).collect::<Vec<_>>(),
            commands
                .iter()
                .map(|command| command.id())
                .collect::<Vec<_>>()
        );
        assert_eq!(
            *loads.borrow(),
            strings.iter().map(|(node, _)| *node).collect::<Vec<_>>()
        );
    }

    #[test]
    fn bundled_declarations_are_valid_and_have_no_executable_fields() {
        let data = BedrockDataHandle::current().unwrap();
        for file in data.files("lightningCache/").unwrap() {
            assert_eq!(
                file.path()
                    .extension()
                    .and_then(|extension| extension.to_str()),
                Some("json")
            );
            compile_lightning_file(file.path().to_str().unwrap(), file.contents_utf8().unwrap())
                .unwrap();
        }
        for file in data.files("fileDefinition/").unwrap() {
            let definition =
                salp_json::JsonDocument::parse_strict(file.contents_utf8().unwrap(), None).unwrap();
            if let Some(cache) = definition
                .root()
                .and_then(|root| root.get("lightningCache"))
                .and_then(JsonNode::as_str)
            {
                assert!(
                    load_compiled_lightning_instructions(cache)
                        .unwrap_or_else(|e| panic!("{}: {e}", file.path().display()))
                        .is_some(),
                    "{} references {cache}",
                    file.path().display()
                );
            }
        }
        for invalid in [
            r#"{"cacheKey":"x","path":"a","script":"return 1"}"#,
            r#"{"cacheKey":"x","source":"unknown"}"#,
            r#"{"cacheKey":"x","path":"a","where":{"value":{"regex":".*"}}}"#,
            r#"{"cacheKey":"x","path":"a","transform":[{"op":"resolvePackPath","pack":"invalid"}]}"#,
        ] {
            assert!(serde_json::from_str::<LightningInstruction>(invalid).is_err());
        }
        for invalid in [
            r#"{"cacheKey":"x","path":""}"#,
            r#"{"cacheKey":"x","path":"/"}"#,
            r#"{"cacheKey":"x","path":"a//b"}"#,
            r#"{"cacheKey":"x","path":{"templates":["a/{x}"],"bindings":{"x":[""]}}}"#,
            r#"{"cacheKey":"x","path":{"templates":["a/{x}/{y}"],"bindings":{"x":["{y}"],"y":["value"]}}}"#,
            r#"{"cacheKey":"x","source":"mcfunction.arguments","where":{"role":{"equals":"typo"}}}"#,
            r#"{"cacheKey":"x","source":"lang.entries","select":"typo"}"#,
            r#"{"cacheKey":"x","source":"script.query","match":{"type":"CallExpression"},"select":"callee.name"}"#,
            r#"{"cacheKey":"x","source":"script.query","match":{"type":"Nope"},"select":"arguments.0.value"}"#,
            r#"{"cacheKey":"x","path":{"templates":["{missing}"],"bindings":{"component":["a"]}}}"#,
            r#"{"cacheKey":"x","path":"a","where":{"role":{"equals":"entityTag"}}}"#,
            r#"{"cacheKey":"x","path":"a","transform":[{"op":"withExtension","extensions":[".png"],"fallback":".tga"}]}"#,
        ] {
            assert!(
                compile_lightning_file("lightningCache/invalid.json", &format!("[{invalid}]"))
                    .is_err()
            );
        }
        // `in` says which strings a rule reads; a command rule must say it.
        for (invalid, message) in [
            (
                r#"{"cacheKey":"x","source":"mcfunction.arguments"}"#,
                "needs `in`",
            ),
            (
                r#"{"cacheKey":"x","source":"mcfunction.arguments","in":"embedded","path":"a"}"#,
                "remove path",
            ),
            (
                r#"{"cacheKey":"x","source":"mcfunction.arguments","in":"path"}"#,
                "requires path",
            ),
            (
                r#"{"cacheKey":"x","in":"file"}"#,
                "json.values cannot read `in: file`",
            ),
            (
                r#"{"cacheKey":"x","source":"lang.entries","in":"embedded"}"#,
                "lang.entries cannot read `in: embedded`",
            ),
        ] {
            let error =
                compile_lightning_file("lightningCache/invalid.json", &format!("[{invalid}]"))
                    .unwrap_err()
                    .to_string();
            assert!(error.contains(message), "{invalid}: {error}");
        }
    }

    #[test]
    fn hosts_must_fit_the_file_types_that_read_them() {
        let catalog = crate::BedrockCatalog::bundled().unwrap();
        let rules = |host: &str| -> Vec<LightningInstruction> {
            serde_json::from_str(&format!(
                r#"[{{"cacheKey":"x","source":"mcfunction.arguments","in":"{host}"}}]"#
            ))
            .unwrap()
        };
        let mcfunction = [".mcfunction".to_owned()];
        let json = [".json".to_owned()];
        let scripts = [".js".to_owned(), ".ts".to_owned()];
        check_hosts(&rules("file"), "function", &mcfunction, &catalog).unwrap();
        check_hosts(&rules("embedded"), "entity", &json, &catalog).unwrap();
        check_hosts(&rules("embedded"), "script", &scripts, &catalog).unwrap();
        for (host, file_type, extensions) in [
            ("file", "entity", &json[..]),
            ("embedded", "function", &mcfunction[..]),
            // A block's schema declares no commands.
            ("embedded", "block", &json[..]),
        ] {
            let error = check_hosts(&rules(host), file_type, extensions, &catalog).unwrap_err();
            assert!(
                error.contains(&format!("{file_type} files hold no mcfunction.arguments")),
                "{error}"
            );
        }
    }

    #[test]
    fn name_catalog_rules_keep_declarations_and_reference_rules_keep_uses() {
        let source = concat!(
            "tag @s add known\n",
            "tag @s remove missing_tag\n",
            "scoreboard objectives add known_score dummy\n",
            "scoreboard players set @s missing_score 1\n",
        );
        let mut instructions = load_lightning_instructions("function.json").unwrap();
        instructions.extend(
            serde_json::from_value::<Vec<LightningInstruction>>(json!([
                {"cacheKey":"tagUses", "source":"mcfunction.arguments", "in":"file", "where":{
                    "role":{"equals":"entityTag"}, "isDefinition":{"equals":"false"}
                }},
                {"cacheKey":"scoreUses", "source":"mcfunction.arguments", "in":"file", "where":{
                    "role":{"equals":"scoreboardObjective"}, "isDefinition":{"equals":"false"}
                }}
            ]))
            .unwrap(),
        );
        let compiled = CompiledLightningInstructions::new(instructions).unwrap();
        let (values, _, _) = extract_rows(
            &compiled,
            None,
            None,
            "",
            source,
            &|_, source| Arc::new(salp_language_analysis::CommandDocument::new(source)),
            &PackRoots::default(),
            &BTreeSet::new(),
        );
        assert_eq!(values["entityTag"], vec!["known"]);
        assert_eq!(values["scoreboardObjective"], vec!["known_score"]);
        assert_eq!(values["tagUses"], vec!["missing_tag"]);
        assert_eq!(values["scoreUses"], vec!["missing_score"]);
    }

    #[cfg(feature = "molang")]
    #[test]
    fn molang_variables_are_indexed_from_the_schema_s_molang() {
        let roots = PackRoots {
            resource_pack: Some("RP".into()),
            ..PackRoots::default()
        };
        let (data, rows, _) = extract_lightning_data_at(
            &load_lightning_instructions("clientEntity.json").unwrap(),
            "RP/entity/demo.entity.json",
            &json!({"format_version":"1.10.0","minecraft:client_entity":{"description":{
                "identifier":"demo:a",
                "scripts":{"pre_animation":[
                    "V.Speed = q.modified_move_speed;",
                    "v.lean = v.speed * 2;",
                    "t.local = 1;"
                ]}
            }}}),
            &roots,
            &BTreeSet::new(),
        );
        assert_eq!(data["molangVariable"], ["lean", "speed"]);
        assert_eq!(data["molangVariableDefinition"], ["lean", "speed"]);
        // Each access is a row at its string; reads are not definitions.
        let pointers = |key: &str| {
            rows.iter()
                .filter(|row| row.cache_key == key)
                .map(|row| (row.path.as_str(), row.value.as_str()))
                .collect::<Vec<_>>()
        };
        let scripts = "/minecraft:client_entity/description/scripts/pre_animation";
        assert_eq!(
            pointers("molangVariable"),
            [
                (format!("{scripts}/0").as_str(), "speed"),
                (format!("{scripts}/1").as_str(), "lean"),
                (format!("{scripts}/1").as_str(), "speed"),
            ]
        );
        assert_eq!(
            pointers("molangVariableDefinition"),
            [
                (format!("{scripts}/0").as_str(), "speed"),
                (format!("{scripts}/1").as_str(), "lean"),
            ]
        );
    }

    #[cfg(feature = "molang")]
    #[test]
    fn public_declarations_and_owner_reads_are_indexed() {
        let roots = PackRoots {
            resource_pack: Some("RP".into()),
            ..PackRoots::default()
        };
        // A client entity's public variables, in any case or short form.
        let (data, rows, _) = extract_lightning_data_at(
            &load_lightning_instructions("clientEntity.json").unwrap(),
            "RP/entity/player.entity.json",
            &json!({"format_version":"1.10.0","minecraft:client_entity":{"description":{
                "identifier":"minecraft:player",
                "scripts":{"variables":{
                    "Variable.Charge":"public",
                    "v.aim":"public",
                    "query.x":"public"
                }}
            }}}),
            &roots,
            &BTreeSet::new(),
        );
        assert_eq!(data["molangPublicVariable"], ["aim", "charge"]);
        assert!(rows.iter().any(|row| row.cache_key == "molangVariable"
            && row.value == "charge"
            && row.path
                == "/minecraft:client_entity/description/scripts/variables/Variable.Charge"));
        // An attachable reads them through `c.owning_entity->`; another
        // subject's variables and its own are not the owner's.
        let (data, rows, _) = extract_lightning_data_at(
            &load_lightning_instructions("attachable.json").unwrap(),
            "RP/attachables/bow.json",
            &json!({"format_version":"1.10.0","minecraft:attachable":{"description":{
                "identifier":"demo:bow",
                "scripts":{"pre_animation":[
                    "v.charge = c.owning_entity->v.charge + t.x->v.other;"
                ]}
            }}}),
            &roots,
            &BTreeSet::new(),
        );
        assert_eq!(data["molangOwnerVariable"], ["charge"]);
        assert_eq!(data["molangVariable"], ["charge"]);
        assert_eq!(
            rows.iter()
                .filter(|row| row.cache_key == "molangOwnerVariable")
                .map(|row| row.path.as_str())
                .collect::<Vec<_>>(),
            ["/minecraft:attachable/description/scripts/pre_animation/0"]
        );
    }

    #[cfg(feature = "molang")]
    #[test]
    fn only_strings_naming_a_variable_are_parsed() {
        for text in ["v.x", "V.x", "1 + v.x", "variable.x", "Variable.X", "(v.x)"] {
            assert!(names_variable(text), "{text}");
        }
        for text in ["q.health", "nav.x", "1", "t.v", "", "v", "temp.variablex"] {
            assert!(!names_variable(text), "{text}");
        }
    }

    #[test]
    fn json_commands_are_the_strings_the_schema_declares() {
        let roots = PackRoots {
            behavior_pack: Some("BP".into()),
            ..PackRoots::default()
        };
        // A timeline entry is a command when it starts with `/`, as the
        // editor reads it; otherwise it is Molang and holds no operands.
        let (data, provenance, _) = extract_lightning_data_at(
            &load_lightning_instructions("animation.json").unwrap(),
            "BP/animations/demo.json",
            &json!({"animations":{"animation.demo":{"timeline":{
                "0.0": ["/tag @s add command", "tag @s add molang"],
                // One event instead of a list, as Mojang's documentation allows.
                "1.0": "/tag @s add single"
            }}}}),
            &roots,
            &BTreeSet::new(),
        );
        assert_eq!(data["entityTag"], vec!["command", "single"]);
        assert_eq!(
            provenance
                .iter()
                .find(|row| row.cache_key == "entityTag")
                .map(|row| row.path.as_str()),
            Some("/animations/animation.demo/timeline/0.0/0")
        );
        // Commands nested in event `sequence` and `randomize` entries.
        let (data, ..) = extract_lightning_data_at(
            &load_lightning_instructions("entity.json").unwrap(),
            "BP/entities/demo.json",
            &json!({"minecraft:entity":{"events":{"go":{"sequence":[
                {"queue_command":{"command":"function demo:a"}},
                {"randomize":[{"weight":1,"queue_command":{"command":["function demo:b"]}}]}
            ]}}}}),
            &roots,
            &BTreeSet::new(),
        );
        assert_eq!(
            data["functionPath"],
            vec![
                "BP/functions/demo/a.mcfunction",
                "BP/functions/demo/b.mcfunction"
            ]
        );
        // A duplicate key shadows the earlier one: only its commands count,
        // as for path rules. Parsed from text: a `Value` keeps one key.
        let document = salp_json::JsonDocument::parse(
            r#"{"minecraft:entity":{"events":{"go":{
                "queue_command":{"command":"function demo:shadowed"},
                "queue_command":{"command":"function demo:kept"}
            }}}}"#,
        );
        let catalog = crate::BedrockCatalog::bundled().unwrap();
        let embedded = catalog.embedded_languages("entity").unwrap();
        let compiled =
            CompiledLightningInstructions::new(load_lightning_instructions("entity.json").unwrap())
                .unwrap();
        let mut entry = EntryBuilder::default();
        extract_document_data(
            &compiled,
            document.root(),
            Some(&embedded),
            None,
            "BP/entities/demo.json",
            "",
            &|_, source| Arc::new(salp_language_analysis::CommandDocument::new(source)),
            &roots,
            &BTreeSet::new(),
            &mut entry,
        );
        let entry = entry.finish("", BTreeMap::new());
        assert_eq!(
            entry.data("functionPath").unwrap().to_vec(),
            ["BP/functions/demo/kept.mcfunction"]
        );
        // A file of no known type has no schema, so no commands.
        let (data, ..) = extract_lightning_data_at(
            &load_lightning_instructions("entity.json").unwrap(),
            "",
            &json!({"minecraft:entity":{"events":{"go":{"queue_command":{"command":"tag @s add x"}}}}}),
            &roots,
            &BTreeSet::new(),
        );
        assert!(!data.contains_key("entityTag"));
    }

    #[test]
    fn typed_filters_transforms_and_event_paths_preserve_extraction() {
        let roots = PackRoots {
            behavior_pack: Some("BP".into()),
            resource_pack: Some("RP".into()),
            ..Default::default()
        };
        let source = json!({ "minecraft:item": {"components": {
            "tag:custom": {}, "minecraft:food": {"on_consume": {"event":"eat"}}, "unrelated": {"event":"skip"}
        }}});
        let data = extract_lightning_data(
            &load_lightning_instructions("item.json").unwrap(),
            &source,
            &roots,
            &BTreeSet::new(),
        );
        assert_eq!(data.get("tag"), Some(&vec!["custom".into()]));
        assert_eq!(data.get("eventReference"), Some(&vec!["eat".into()]));
        let loot = extract_lightning_data(
            &load_lightning_instructions("lootTable.json").unwrap(),
            &json!({"pools":[{"entries":[{"type":"loot_table","name":"loot_tables/yes.json"},{"type":"loot_table","name":"no"}]}]}),
            &roots,
            &BTreeSet::new(),
        );
        assert_eq!(
            loot.get("lootTablePath"),
            Some(&vec!["BP/loot_tables/yes.json".into()])
        );
        let timeline = json!({"animations":{"animation.demo":{"timeline":{"0.0":["/function demo:start"],"1.0":["/tag @s add arrived"]}}}});
        let (timeline_data, provenance, _) = extract_lightning_data_at(
            &load_lightning_instructions("animation.json").unwrap(),
            "BP/animations/demo.json",
            &timeline,
            &roots,
            &BTreeSet::new(),
        );
        assert_eq!(
            timeline_data["functionPath"],
            vec!["BP/functions/demo/start.mcfunction"]
        );
        assert_eq!(timeline_data["entityTag"], vec!["arrived"]);
        assert_eq!(
            provenance
                .iter()
                .filter(|entry| entry.cache_key == "functionPath")
                .count(),
            1
        );
        let entity_commands = json!({"minecraft:entity":{"events":{"go":{"queue_command":{"command":["function demo:start"]}}}}});
        let (_, provenance, _) = extract_lightning_data_at(
            &load_lightning_instructions("entity.json").unwrap(),
            "BP/entities/go.json",
            &entity_commands,
            &roots,
            &BTreeSet::new(),
        );
        assert_eq!(
            provenance
                .iter()
                .filter(|entry| entry.cache_key == "functionPath")
                .count(),
            1
        );
        let (dialogue, ..) = extract_lightning_data_at(
            &load_lightning_instructions("dialogue.json").unwrap(),
            "BP/dialogue/greeting.json",
            &json!({"minecraft:npc_dialogue":{"scenes":[{"scene_tag":"greeting","buttons":[{"commands":["/function demo:hello", "/tag @s add greeted"]}]}]}}),
            &roots,
            &BTreeSet::new(),
        );
        assert_eq!(
            dialogue.get("functionPath"),
            Some(&vec!["BP/functions/demo/hello.mcfunction".into()])
        );
        assert_eq!(dialogue.get("entityTag"), Some(&vec!["greeted".into()]));
        let biomes = extract_lightning_data(
            &load_lightning_instructions("biome.json").unwrap(),
            &json!({"minecraft:biome":{"description":{"identifier":"plains"}}}),
            &roots,
            &BTreeSet::new(),
        );
        assert_eq!(
            biomes.get("prefixedIdentifier"),
            Some(&vec!["minecraft:plains".into()])
        );
    }

    #[test]
    fn script_commands_index_run_command_operands() {
        let instructions = load_compiled_lightning_instructions("script.json")
            .unwrap()
            .expect("script lightning cache");
        let source = concat!(
            "import { world } from '@minecraft/server';\n",
            "world.getDimension('overworld').runCommand('function demo:start');\n",
            "player.runCommandAsync(\"tag @s add visible\");\n",
            "player.runCommand('scoreboard objectives add count dummy');\n",
            "player.runCommand('tag @s remove gone');\n",
            "player.runCommand('tag @s add \\u0061lpha');\n",
            "player.runCommand(`tag @s add ${name}`);\n",
            "player.sendMessage('function demo:not_a_command');\n",
        );
        let roots = PackRoots {
            behavior_pack: Some("BP".into()),
            ..PackRoots::default()
        };
        // The whole-file command analysis is the mcfunction file's; a script
        // never asks for it.
        let (data, provenance, _) = extract_rows(
            &instructions,
            None,
            None,
            "BP/scripts/main.ts",
            source,
            &|node, _| match node {
                None => panic!("a script has no whole-file command document"),
                Some(_) => unreachable!("a script has no JSON nodes"),
            },
            &roots,
            &BTreeSet::new(),
        );
        assert_eq!(
            data.get("functionPath"),
            Some(&vec!["BP/functions/demo/start.mcfunction".into()])
        );
        assert_eq!(
            data.get("entityTag"),
            Some(&vec!["alpha".into(), "visible".into()])
        );
        assert_eq!(data.get("scoreboardObjective"), Some(&vec!["count".into()]));
        // An unescaped literal's operands keep their source range; an escaped
        // one has none.
        let range = |value: &str| {
            provenance
                .iter()
                .find(|entry| entry.value == value)
                .map(|entry| entry.range.clone())
                .unwrap()
        };
        assert_eq!(
            range("visible").map(|range| &source[range]),
            Some("visible")
        );
        assert_eq!(range("alpha"), None);
        // An mcfunction file's whole-file rules still read the file itself.
        let function = load_compiled_lightning_instructions("function.json")
            .unwrap()
            .expect("function lightning cache");
        let (data, _, _) = extract_rows(
            &function,
            None,
            None,
            "BP/functions/demo.mcfunction",
            "tag @s add here\n",
            &|node, source| {
                assert!(node.is_none());
                Arc::new(salp_language_analysis::CommandDocument::new(source))
            },
            &roots,
            &BTreeSet::new(),
        );
        assert_eq!(data.get("entityTag"), Some(&vec!["here".into()]));
    }

    #[test]
    fn script_sources_emit_custom_components_and_imports() {
        let instructions = load_compiled_lightning_instructions("script.json")
            .unwrap()
            .expect("script lightning cache");
        let source = concat!(
            "import { system } from '@minecraft/server';\n",
            "import './helpers';\n",
            "system.beforeEvents.startup.subscribe(({ itemComponentRegistry, blockComponentRegistry }) => {\n",
            "  itemComponentRegistry.registerCustomComponent('demo:glow', {});\n",
            "  blockComponentRegistry.registerCustomComponent('demo:pulse', {});\n",
            "  blockComponentRegistry.registerCustomComponent('skip', {});\n",
            "  otherApi.doThing('demo:ignored');\n",
            "});\n",
        );
        let known = BTreeSet::from(["BP/scripts/main.ts".into(), "BP/scripts/helpers.ts".into()]);
        let (data, provenance, _) = extract_rows(
            &instructions,
            None,
            None,
            "BP/scripts/main.ts",
            source,
            &|_, source| Arc::new(salp_language_analysis::CommandDocument::new(source)),
            &PackRoots::default(),
            &known,
        );
        assert_eq!(
            data.get("itemCustomComponent"),
            Some(&vec!["demo:glow".into()])
        );
        assert_eq!(
            data.get("blockCustomComponent"),
            Some(&vec!["demo:pulse".into()])
        );
        assert_eq!(
            data.get("scriptImportPath"),
            Some(&vec!["BP/scripts/helpers.ts".into()])
        );
        assert!(provenance.iter().any(|entry| {
            entry.cache_key == "itemCustomComponent"
                && entry.value == "demo:glow"
                && entry.range.is_some()
        }));
        // Multiline call sites still resolve through the Oxc AST.
        let multiline = concat!(
            "itemComponentRegistry\n",
            "  .registerCustomComponent(\n",
            "    'demo:split',\n",
            "    {},\n",
            "  );\n",
        );
        let (multiline_data, _, _) = extract_rows(
            &instructions,
            None,
            None,
            "BP/scripts/main.ts",
            multiline,
            &|_, source| Arc::new(salp_language_analysis::CommandDocument::new(source)),
            &PackRoots::default(),
            &BTreeSet::new(),
        );
        assert_eq!(
            multiline_data.get("itemCustomComponent"),
            Some(&vec!["demo:split".into()])
        );

        let linked = concat!(
            "import type { Hidden } from './type_only';\n",
            "import { helpers } from './helpers.js';\n",
            "await import('./extra.js');\n",
        );
        let linked_files = BTreeSet::from([
            "BP/scripts/helpers.ts".into(),
            "BP/scripts/extra.ts".into(),
            "BP/scripts/type_only.ts".into(),
        ]);
        let (linked_data, _, _) = extract_rows(
            &instructions,
            None,
            None,
            "BP/scripts/main.ts",
            linked,
            &|_, source| Arc::new(salp_language_analysis::CommandDocument::new(source)),
            &PackRoots::default(),
            &linked_files,
        );
        assert_eq!(
            linked_data.get("scriptImportPath"),
            Some(&vec![
                "BP/scripts/extra.ts".into(),
                "BP/scripts/helpers.ts".into(),
            ])
        );
    }

    #[test]
    fn characters_and_value_schemas_come_from_the_indexed_value() {
        let (keys, rows, _) = extract_lightning_data_with_provenance(
            &serde_json::from_value::<Vec<LightningInstruction>>(json!([
                {"cacheKey":"recipeKey","path":"minecraft:recipe_shaped/pattern/*","collect":"characters"}
            ]))
            .unwrap(),
            &json!({"minecraft:recipe_shaped":{"pattern":["AB","C "]}}),
            &PackRoots::default(),
            &BTreeSet::new(),
        );
        assert_eq!(
            keys.get("recipeKey"),
            Some(&vec!["A".into(), "B".into(), "C".into()])
        );
        let spans: Vec<_> = rows
            .iter()
            .map(|row| (row.value.as_str(), row.range.clone(), row.path.as_str()))
            .collect();
        assert_eq!(
            spans,
            vec![
                ("A", Some(0..1), "/minecraft:recipe_shaped/pattern/0"),
                ("B", Some(1..2), "/minecraft:recipe_shaped/pattern/0"),
                ("C", Some(0..1), "/minecraft:recipe_shaped/pattern/1"),
            ]
        );

        let (names, _, schemas) = extract_lightning_data_with_provenance(
            &serde_json::from_value::<Vec<LightningInstruction>>(json!([{
                "cacheKey":"property",
                "path":"minecraft:entity/description/properties",
                "valueSchema":{"enum":"values","minimum":"range/0","maximum":"range/1"}
            }]))
            .unwrap(),
            &json!({"minecraft:entity":{"description":{"properties":{
                "demo:mode":{"type":"enum","values":["a","b"]},
                "demo:level":{"type":"int","range":[0,3]},
                "demo:flag":{"type":"bool"}
            }}}}),
            &PackRoots::default(),
            &BTreeSet::new(),
        );
        assert_eq!(
            names.get("property"),
            Some(&vec![
                "demo:flag".into(),
                "demo:level".into(),
                "demo:mode".into()
            ])
        );
        let property = schemas.get("property").unwrap();
        assert_eq!(property.get("demo:mode"), Some(&json!({"enum":["a","b"]})));
        assert_eq!(
            property.get("demo:level"),
            Some(&json!({"maximum":3,"minimum":0,"type":"number"}))
        );
        assert!(property.get("demo:flag").is_none());
    }

    #[test]
    fn number_text_fast_path_matches_serde_json_number_display() {
        let cases = [
            "0",
            "-0",
            "0.0",
            "-0.0",
            "0.00",
            "-0.00",
            "0.5",
            "-0.5",
            "0.25",
            "0.125",
            "0.0625",
            "0.0001",
            "0.00001",
            "0.000001",
            "1.0",
            "-1.0",
            "1.00",
            "1.50",
            "1.25",
            "-123.456",
            "16.0",
            "999999999.123456",
            "1000000000.5",
            "1e5",
            "1.5e-3",
            "12345678901234567890",
            "-9223372036854775808",
        ];
        for raw in cases {
            let doc = salp_json::JsonDocument::parse(raw);
            let node = doc.root().unwrap();
            let actual = number_text(node);
            let expected = raw
                .parse::<serde_json::Number>()
                .map_or_else(|_| raw.to_owned(), |n| n.to_string());
            assert_eq!(actual.as_ref(), expected, "mismatch for {raw}");
        }
        // Decimals of every digit count around the fast path's bounds.
        let mut seed = 0x9e37_79b9_7f4a_7c15_u64;
        let mut digits = |count: usize| -> String {
            (0..count)
                .map(|_| {
                    seed ^= seed << 13;
                    seed ^= seed >> 7;
                    seed ^= seed << 17;
                    char::from(b'0' + (seed % 10) as u8)
                })
                .collect()
        };
        for int_len in 1..=11 {
            for frac_len in 1..=17 {
                for _ in 0..8 {
                    let mut int_part = digits(int_len);
                    if int_len > 1 && int_part.starts_with('0') {
                        int_part.replace_range(..1, "7");
                    }
                    for int_part in [int_part.as_str(), "0"] {
                        let raw = format!("-{int_part}.{}", digits(frac_len));
                        for raw in [&raw[1..], raw.as_str()] {
                            let doc = salp_json::JsonDocument::parse(raw);
                            let expected = raw.parse::<serde_json::Number>().unwrap().to_string();
                            assert_eq!(
                                number_text(doc.root().unwrap()).as_ref(),
                                expected,
                                "mismatch for {raw}"
                            );
                        }
                    }
                }
            }
        }
    }

    /// The lockstep walk reads the strings `walk_visible` reads: once each,
    /// in document order, skipping shadowed members and unclosed strings.
    #[test]
    fn lockstep_walk_reads_the_strings_walk_visible_reads() {
        let catalog = crate::BedrockCatalog::bundled().unwrap();
        let embedded = catalog.embedded_languages("entity").unwrap();
        let automaton = embedded.automaton();
        let source = r#"{"minecraft:entity": {
            "description": {"identifier": "demo:a", "scripts": {
                "pre_animation": ["v.a = 1;", "q.x", "v.b = q.y->v.c;"],
                "animate": [{"walk": "v.moving"}, "idle"]
            }},
            "events": {
                "spawn": {"queue_command": {"command": ["say shadowed"]},
                    "set_property": {"demo:p": "v.shadowed"}},
                "spawn": {"queue_command": {"command": ["say a", "tag @s add b"]},
                    "set_property": {"demo:p": "v.d", "demo:q": "t.e->v.f"}},
                "open": {"queue_command": {"command": "say unclosed"#;
        let document = salp_json::JsonDocument::parse(source);
        let mut alone = Vec::new();
        walk_embedded_only(
            &automaton,
            &embedded,
            document.root().unwrap(),
            automaton.root(),
            &mut PointerPath::default(),
            &mut |node, text, kind, path| {
                alone.push((kind, node, text, path.as_pointer().to_owned()));
            },
        );
        // Fused with a path walk that hits the root and shares a prefix.
        let mut paths = LightningPaths::default();
        paths.insert("$", 0);
        paths.insert("minecraft:entity/events/*", 1);
        let paths = paths.compile().unwrap();
        let path_automaton = PointerAutomaton::new(&paths).unwrap();
        let (mut fused, mut path_hits) = (Vec::new(), Vec::new());
        walk_paths_and_embedded(
            &path_automaton,
            &automaton,
            &embedded,
            document.root().unwrap(),
            path_automaton.root(),
            automaton.root(),
            &mut PointerPath::default(),
            &mut |rule, path, _| path_hits.push((rule, path.as_pointer().to_owned())),
            &mut |node, text, kind, path| {
                fused.push((kind, node, text, path.as_pointer().to_owned()));
            },
        );
        assert_eq!(
            path_hits,
            [
                (0, String::new()),
                (1, "/minecraft:entity/events/spawn".to_owned()),
                (1, "/minecraft:entity/events/open".to_owned()),
            ]
        );
        for kind in [EmbeddedKind::Mcfunction, EmbeddedKind::Molang] {
            let mut expected = Vec::new();
            walk_schema_strings(&embedded, &document, kind, |node, text, _| {
                expected.push((node, text.to_owned(), document.pointer_of(node).unwrap()));
            });
            let of_kind = |hits: &Vec<(EmbeddedKind, NodeId, &str, String)>| {
                hits.iter()
                    .filter(|hit| hit.0 == kind)
                    .map(|(_, node, text, at)| (*node, text.to_string(), at.clone()))
                    .collect::<Vec<_>>()
            };
            assert_eq!(of_kind(&alone), expected);
            assert_eq!(of_kind(&fused), expected);
            assert!(!expected.is_empty(), "{kind:?} strings");
            assert!(expected
                .iter()
                .all(|(_, text, _)| !text.contains("shadowed") && !text.contains("unclosed")));
        }
    }
}
