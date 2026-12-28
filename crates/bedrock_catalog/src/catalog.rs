//! Pinned bridge-core Bedrock file definitions and Draft-07 schemas.

mod block_states;
mod classification;
use classification::ClassificationCandidates;
pub use classification::FileClassification;
mod embedded_languages;
pub(crate) mod known_members;
#[cfg(any(test, feature = "compile"))]
pub(crate) mod namespaces;
#[cfg(any(test, feature = "compile"))]
mod reference_kinds;
#[cfg(any(test, feature = "compile"))]
pub(crate) mod sources;

pub(crate) use embedded_languages::EmbeddedLanguageSet;
pub use embedded_languages::{EmbeddedLanguages, EmbeddedRule};
mod graph_storage;
mod index_graph;
#[cfg(test)]
mod index_graph_tests;
mod indexing;
mod reference_graph;
#[cfg(any(test, feature = "compile"))]
mod schema_graph;
mod schema_reach;
pub(crate) use schema_reach::SchemaReach;

mod validation;
mod validator;
#[cfg(test)]
pub(crate) use validator::TestValidator;
pub use validator::UNDECLARED_HELP;

mod completion;

mod traversal;

use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::sync::{Arc, Mutex, OnceLock};

/// Each definition's compiled index graph by definition position, built by
/// whichever caller asks first; `None` when its schema does not load.
type IndexGraphs = Arc<OnceLock<Box<[OnceLock<Option<index_graph::IndexSchemaGraph>>]>>>;

use crate::schema_ir::{self, bundle::SchemaBundle, Kind, Schema, SchemaArc};
use crate::schema_keywords::{
    compare_versions, record_reads, recording_reads, ContextRead, DocumentVersion, OutsideNames,
    REFERENCE_SET_KEYWORD,
};
use globset::{Glob, GlobSet, GlobSetBuilder};
use salp_bedrock_data::BedrockDataHandle;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;

pub use salp_editor_types::{
    BedrockDynamicProperty, BedrockEmbeddedLanguage, BedrockPropertyNamePattern,
    BedrockSchemaConstraints, BedrockSchemaProperty, BedrockSchemaReference, BedrockSchemaValue,
    EmbeddedMcfunctionLeadingSlash,
};

use salp_json::JsonPathSegment;

const MAX_COMPLETION_VALUE_CACHE_ENTRIES: usize = 128;
/// Shared projections and fragments outlive contexts; one component container
/// alone resolves several hundred of them.
const MAX_SHARED_FRAGMENT_CACHE_ENTRIES: usize = 8192;
const MAX_SHARED_VALIDATOR_ENTRIES: usize = 128;
pub use validation::CachedValidationResult;

const MAX_SHARED_VALIDATORS_PER_SELECTION: usize = 4;
#[cfg(any(test, feature = "compile"))]
/// Projection reads the semantic context only below these keywords.
const CONTEXT_KEYWORDS: [&[u8]; 4] = [
    b"x-salp-reference",
    b"x-salp-completion",
    b"x-salp-requires",
    b"x-salp-version",
];
const MAX_SCHEMA_PROPERTY_TRAVERSAL_NODES: usize = 8_192;
const MAX_SCHEMA_PROPERTY_TRAVERSAL_DEPTH: usize = 128;
const MAX_RECURSIVE_SCHEMA_SHAPE_NODES: usize = 2_048;
const MAX_RECURSIVE_SCHEMA_SHAPE_DEPTH: usize = 16;

fn consume_schema_property_traversal_budget(budget: &mut usize, depth: usize) -> bool {
    if depth > MAX_SCHEMA_PROPERTY_TRAVERSAL_DEPTH || *budget == 0 {
        return false;
    }
    *budget -= 1;
    true
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BedrockSchemaDiagnostic {
    /// An error for a violation; a warning where checking stopped undecided.
    pub severity: salp_syntax::Severity,
    pub code: String,
    pub instance_path: String,
    pub message: String,
    pub help: String,
    /// Edits that resolve the finding, best first. Editors offer them as quick
    /// fixes (text) or buttons (visual editors).
    pub fixes: Vec<BedrockSchemaFix>,
    /// The name nothing defines, when `salp.check.definedElsewhere` can list it.
    pub declare: Option<UndeclaredName>,
    /// A direct type check failed and string is an accepted type.
    pub accepts_string: bool,
    /// The offending source: an unknown property's key, otherwise the value.
    pub span: Option<salp_syntax::Span>,
    /// Precomputed byte span matching [`salp_json::JsonDocument::pointer_range`]:
    /// the member's key span for an object property, or the first token for an
    /// array item or root. Avoids O(N) pointer rescans on large documents.
    pub pointer_span: Option<salp_syntax::Span>,
}

/// A name for the `list` of `salp.check.definedElsewhere` in config.json.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct UndeclaredName {
    pub list: String,
    pub name: String,
}

/// Precomputed source spans for a [`BedrockSchemaFix`] so edit computation
/// avoids O(N) JSON pointer rescans and linear container close scans.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BedrockSchemaFixTarget {
    /// Fix targets an existing property or array item starting at `key_start`
    /// with value byte range `value`.
    Existing {
        key_start: u32,
        value: salp_syntax::Span,
    },
    /// Fix inserts a missing property into the object spanning `parent`.
    InsertInto { parent: salp_syntax::Span },
}

/// One quick fix: set the value at `pointer`, call its property `rename`
/// instead, or remove it when both are `None`. "Add" fixes for required properties carry `null`; the language
/// server replaces it with the property's starter value.
#[derive(Debug, Clone, Serialize)]
pub struct BedrockSchemaFix {
    pub title: String,
    pub pointer: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rename: Option<String>,
    /// Transient source-span hint attached by the validator; omitted from wire
    /// JSON and equality checks.
    #[serde(skip)]
    pub target: Option<BedrockSchemaFixTarget>,
}

impl PartialEq for BedrockSchemaFix {
    fn eq(&self, other: &Self) -> bool {
        self.title == other.title
            && self.pointer == other.pointer
            && self.value == other.value
            && self.rename == other.rename
    }
}
impl Eq for BedrockSchemaFix {}

/// Fixes offered per finding; more choices than this become noise.
const MAX_SCHEMA_FIXES: usize = 3;

trait SchemaConstraintsExt {
    fn collect(&mut self, schema: Schema<'_>);
    fn merge(&mut self, incoming: Self);
}

impl SchemaConstraintsExt for BedrockSchemaConstraints {
    /// Record every keyword of `schema` that is still unset.
    fn collect(&mut self, schema: Schema<'_>) {
        fn number(schema: Schema<'_>, key: &str, slot: &mut Option<serde_json::Number>) {
            if slot.is_none() {
                *slot = schema.get(key).and_then(Schema::as_number);
            }
        }
        fn count(schema: Schema<'_>, key: &str, slot: &mut Option<u64>) {
            if slot.is_none() {
                *slot = schema.get(key).and_then(Schema::as_u64);
            }
        }
        fn text(schema: Schema<'_>, key: &str, slot: &mut Option<String>) {
            if slot.is_none() {
                *slot = schema.get(key).and_then(Schema::as_str).map(str::to_owned);
            }
        }
        number(schema, "minimum", &mut self.minimum);
        number(schema, "maximum", &mut self.maximum);
        // Draft-04 spells exclusive bounds as booleans next to `minimum`.
        match schema.get("exclusiveMinimum").and_then(Schema::as_bool) {
            Some(true) if self.exclusive_minimum.is_none() => {
                self.exclusive_minimum = self.minimum.take();
            }
            _ => number(schema, "exclusiveMinimum", &mut self.exclusive_minimum),
        }
        match schema.get("exclusiveMaximum").and_then(Schema::as_bool) {
            Some(true) if self.exclusive_maximum.is_none() => {
                self.exclusive_maximum = self.maximum.take();
            }
            _ => number(schema, "exclusiveMaximum", &mut self.exclusive_maximum),
        }
        number(schema, "multipleOf", &mut self.multiple_of);
        count(schema, "minLength", &mut self.min_length);
        count(schema, "maxLength", &mut self.max_length);
        text(schema, "pattern", &mut self.pattern);
        text(schema, "format", &mut self.format);
        count(schema, "minItems", &mut self.min_items);
        count(schema, "maxItems", &mut self.max_items);
        self.unique_items |= schema.get("uniqueItems").and_then(Schema::as_bool) == Some(true);
        count(schema, "minProperties", &mut self.min_properties);
        count(schema, "maxProperties", &mut self.max_properties);
    }

    fn merge(&mut self, incoming: Self) {
        macro_rules! fill {
            ($($field:ident),*) => {$(
                if self.$field.is_none() {
                    self.$field = incoming.$field;
                }
            )*};
        }
        fill!(
            minimum,
            maximum,
            exclusive_minimum,
            exclusive_maximum,
            multiple_of,
            min_length,
            max_length,
            pattern,
            format,
            min_items,
            max_items,
            min_properties,
            max_properties
        );
        self.unique_items |= incoming.unique_items;
    }
}

/// Prefix-filtered schema values used by editor completion.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BedrockValueCompletion {
    pub options: Vec<BedrockSchemaValue>,
    pub property_description: Option<String>,
    pub types: Vec<String>,
    pub known_schema: bool,
    pub has_more: bool,
}

/// The schema entity for which completion documentation is requested.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BedrockCompletionTarget {
    Property { name: String, include_values: bool },
    Value(String),
}

/// Documentation resolved for one completion candidate.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BedrockCompletionDocumentation {
    pub detail: Option<String>,
    pub documentation: Option<String>,
    pub allowed_values: Vec<String>,
}

#[derive(Debug, Clone, Error)]
pub enum BedrockSchemaError {
    /// Authored JSONC retains its native source/spans through service adaptation.
    #[error("bundled Bedrock data is invalid: {0}")]
    Json(#[source] Arc<salp_json::JsonParseError>),
    #[error("bundled Bedrock data is invalid: {0}")]
    Data(String),
    #[error("Bedrock schema `{schema}` is invalid: {message}")]
    Schema { schema: String, message: String },
}

impl From<salp_bedrock_data::BedrockDataError> for BedrockSchemaError {
    fn from(error: salp_bedrock_data::BedrockDataError) -> Self {
        match error {
            salp_bedrock_data::BedrockDataError::Data(message) => Self::Data(message),
        }
    }
}

/// Predicate applied to a decoded JSON string before an embedded language is
/// activated. Both lists are conjunctive: one allowed prefix must match (when
/// configured), and no excluded prefix may match.
#[derive(Debug, Clone, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct EmbeddedLanguageActivation {
    pub starts_with: Vec<String>,
    pub not_starts_with: Vec<String>,
}

impl EmbeddedLanguageActivation {
    pub fn matches(&self, value: &str) -> bool {
        let value = value.trim_start();
        (self.starts_with.is_empty()
            || self
                .starts_with
                .iter()
                .any(|prefix| value.starts_with(prefix)))
            && !self
                .not_starts_with
                .iter()
                .any(|prefix| value.starts_with(prefix))
    }
}

#[derive(Debug, Clone)]
struct Definition {
    #[cfg(any(test, feature = "compile"))]
    molang_context: Option<String>,
    id: String,
    schema: String,
    /// Compiled only when `scope_prefixes` is empty; scoped definitions classify
    /// by prefix and never match against globs.
    matchers: Option<GlobSet>,
    /// `detect.matcher` entries that start with `!`. GlobSet has no negation, so
    /// a file is excluded when any path suffix matches one of these.
    negative_matchers: Option<GlobSet>,
    /// Bridge `detect.scope` plus pack-root prefixes, computed once per catalog.
    /// These take precedence over matcher globs when non-empty.
    scope_prefixes: Vec<String>,
    /// Bridge `detect.fileExtensions` (e.g. `.json`). Empty means any.
    extensions: Vec<String>,
    /// Bridge `detect.fileContent` paths used when an external file has no pack path.
    content_paths: Vec<String>,
    /// Bridge `detect.packType` — filters paths with explicit pack roots.
    pack_types: Vec<String>,
}

#[cfg(any(test, feature = "compile"))]
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RawFeatureView {
    category: String,
    group: Option<String>,
    label: String,
    folder_label: String,
    #[serde(default)]
    show_file_name: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileFeatureView {
    pub category: String,
    pub group: String,
    pub label: String,
    pub folder_label: String,
    pub show_file_name: bool,
}

#[cfg(any(test, feature = "compile"))]
impl FileFeatureView {
    fn group_labels(&self) -> (&str, &str, bool) {
        (&self.label, &self.folder_label, self.show_file_name)
    }
}

#[cfg(any(test, feature = "compile"))]
#[derive(Debug, Default, Deserialize)]
struct RawDocumentation {
    #[serde(default, rename = "baseUrl")]
    base_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct FeaturePresentation {
    view: FileFeatureView,
    docs_url: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct FileTypeMeta {
    pack_spider_seed: bool,
    pack_spider_seed_priority: Option<u32>,
    lightning_cache: Option<String>,
    shared: bool,
    feature: FeatureMembership,
    duplicate: Option<FeatureDuplication>,
}

/// Which files a feature with this file includes (`feature` in its file
/// definition). The schema references of each file decide which files those
/// are; these lists only name the kinds that count.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct FeatureMembership {
    /// Files of these kinds this file names belong to its feature.
    #[serde(default)]
    pub parts: Vec<String>,
    /// This file joins the feature of each file of these kinds it names.
    #[serde(default)]
    pub part_of: Vec<String>,
    /// This file is the file of this kind it names, split across packs: a
    /// client entity and its entity. One per feature.
    #[serde(default)]
    pub same_as: Vec<String>,
}

/// A member kind a duplicate owns: a bare kind is owned when its `identifier`
/// is the feature's; `by` names another cache key that must contain it, such
/// as a recipe's `resultIdentifier`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(untagged)]
pub enum OwnedMember {
    Kind(String),
    By { kind: String, by: String },
}

impl OwnedMember {
    pub fn kind(&self) -> &str {
        match self {
            Self::Kind(kind) | Self::By { kind, .. } => kind,
        }
    }

    /// The cache key that must contain the feature's identifier.
    pub fn cache_key(&self) -> &str {
        match self {
            Self::Kind(_) => "identifier",
            Self::By { by, .. } => by,
        }
    }
}

/// How a feature rooted at this file type is duplicated (`duplicate` in its
/// file definition).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
pub struct FeatureDuplication {
    /// What a duplicate is called in the UI, such as `Entity`.
    pub label: String,
    /// Members a copy owns: they take the new identifier.
    pub owns: Vec<OwnedMember>,
    /// Translation key of the feature's name, with `{identifier}`; absent
    /// when the game shows no name for it, such as a particle's.
    #[serde(default, rename = "nameKey")]
    pub name_key: Option<String>,
    /// Other translation keys of the feature, such as its spawn egg's name.
    /// A copy takes the original's text with its name swapped for the copy's.
    #[serde(default, rename = "relatedNameKeys")]
    pub related_name_keys: Vec<String>,
    /// Member kinds a copy never includes.
    #[serde(default)]
    pub skip: Vec<String>,
}

#[derive(Serialize, Deserialize)]
pub(crate) struct PreparedDefinitions {
    #[serde(skip)]
    #[cfg(any(test, feature = "compile"))]
    pub(crate) numeric_key_order: Vec<String>,
    definitions: Vec<PreparedDefinition>,
    file_type_meta: BTreeMap<String, FileTypeMeta>,
    feature_presentation: BTreeMap<String, FeaturePresentation>,
}

impl PreparedDefinitions {
    /// Each definition's schema entry, `(id, document)`, for chunking.
    #[cfg(any(test, feature = "compile"))]
    pub(crate) fn schema_entries(&self) -> Vec<(String, String)> {
        let mut entries: Vec<(String, String)> = Vec::new();
        for definition in &self.definitions {
            if !definition.schema.is_empty() && !entries.iter().any(|(id, _)| *id == definition.id)
            {
                entries.push((definition.id.clone(), definition.schema.clone()));
            }
        }
        entries
    }
}

#[derive(Serialize, Deserialize)]
struct PreparedDefinition {
    #[cfg(any(test, feature = "compile"))]
    molang_context: Option<String>,
    id: String,
    schema: String,
    positive: Vec<String>,
    negative: Vec<String>,
    scope_prefixes: Vec<String>,
    extensions: Vec<String>,
    content_paths: Vec<String>,
    pack_types: Vec<String>,
}

#[cfg(any(test, feature = "compile"))]
#[derive(Debug, Deserialize)]
struct RawDefinition {
    #[serde(default, rename = "numericKeyOrder")]
    numeric_key_order: Vec<String>,
    #[cfg(any(test, feature = "compile"))]
    #[serde(default, rename = "molangContext")]
    molang_context: Option<String>,
    id: String,
    #[serde(default)]
    schema: Option<String>,
    #[serde(default)]
    detect: RawDetect,
    #[serde(default, rename = "packSpiderSeed")]
    pack_spider_seed: bool,
    #[serde(default, rename = "packSpiderSeedPriority")]
    pack_spider_seed_priority: Option<u32>,
    #[serde(default, rename = "lightningCache")]
    lightning_cache: Option<String>,
    /// One file per pack that many features add records to.
    #[serde(default)]
    shared: bool,
    #[serde(default)]
    feature: FeatureMembership,
    #[serde(default)]
    duplicate: Option<FeatureDuplication>,
    #[serde(rename = "featureView")]
    feature_view: RawFeatureView,
    #[serde(default)]
    documentation: Option<RawDocumentation>,
}

#[cfg(any(test, feature = "compile"))]
#[derive(Debug, Default, Deserialize)]
struct RawDetect {
    #[serde(default)]
    matcher: Matchers,
    #[serde(default)]
    scope: Matchers,
    #[serde(default, rename = "fileExtensions")]
    file_extensions: Vec<String>,
    #[serde(default, rename = "fileContent")]
    file_content: Vec<String>,
    #[serde(default, rename = "packType")]
    pack_type: Matchers,
}

#[cfg(any(test, feature = "compile"))]
#[derive(Debug, Default, Deserialize)]
#[serde(untagged)]
enum Matchers {
    One(String),
    Many(Vec<String>),
    #[default]
    None,
}

#[cfg(any(test, feature = "compile"))]
impl Matchers {
    fn into_vec(self) -> Vec<String> {
        match self {
            Self::One(value) => vec![value],
            Self::Many(values) => values,
            Self::None => Vec::new(),
        }
    }
}

/// Reference-set values with their `"Label - path"` descriptions.
pub(crate) type DescribedValueSet = (Arc<Vec<String>>, Arc<BTreeMap<String, String>>);

/// Bundled schemas are sizeable, so keep their JSON text indexed separately
/// from the parsed documents.  A CLI lint normally touches only a handful of
/// schema roots and their `$ref` dependencies.
/// Projections by (document, validation). A document is its stored key's
/// address: bundled keys live for the process, and an instance holds its
/// overrides, so lookups compare an integer instead of building a key.
type SchemaProjectionCache = Arc<std::sync::RwLock<HashMap<(usize, bool), Projection>>>;
type SharedCache<K, T> = Arc<std::sync::RwLock<HashMap<K, Shared<T>>>>;
/// Validators by (schema selection, `format_version`), newest first.
type SharedValidators = Arc<std::sync::RwLock<SharedValidatorTable>>;

/// Validators by schema selection, each with the `format_version` it was
/// specialized for, newest first. At most [`MAX_SHARED_VALIDATOR_ENTRIES`];
/// the least recently used goes first.
#[derive(Debug, Default)]
pub(super) struct SharedValidatorTable {
    pub(super) by_selection: HashMap<Box<str>, Vec<SharedValidator>>,
    len: usize,
    tick: std::sync::atomic::AtomicU64,
}

#[derive(Debug)]
pub(super) struct SharedValidator {
    pub(super) version: Option<Box<str>>,
    validator: Arc<validator::SchemaValidator>,
    used: std::sync::atomic::AtomicU64,
}

impl SharedValidatorTable {
    /// Up to [`MAX_SHARED_VALIDATORS_PER_SELECTION`] validators of
    /// `selection` for `format_version`, newest first, marked used.
    /// Runs under a shared read lock so parallel validation threads never serialize.
    fn find(
        &self,
        selection: &str,
        format_version: Option<&str>,
    ) -> [Option<Arc<validator::SchemaValidator>>; MAX_SHARED_VALIDATORS_PER_SELECTION] {
        use std::sync::atomic::Ordering;
        let mut found: [Option<_>; MAX_SHARED_VALIDATORS_PER_SELECTION] = Default::default();
        let Some(entries) = self.by_selection.get(selection) else {
            return found;
        };
        let tick = self.tick.fetch_add(1, Ordering::Relaxed) + 1;
        let candidates = entries
            .iter()
            .filter(|entry| entry.version.as_deref() == format_version);
        for (slot, entry) in found.iter_mut().zip(candidates) {
            entry.used.store(tick, Ordering::Relaxed);
            *slot = Some(Arc::clone(&entry.validator));
        }
        found
    }

    /// Add `validator` as the newest for its selection and version.
    fn insert(
        &mut self,
        selection: &str,
        format_version: Option<&str>,
        validator: &Arc<validator::SchemaValidator>,
    ) {
        use std::sync::atomic::{AtomicU64, Ordering};
        let used = self.tick.fetch_add(1, Ordering::Relaxed) + 1;
        let slots = self.by_selection.entry(selection.into()).or_default();
        let before = slots.len();
        slots.retain(|entry| !Arc::ptr_eq(&entry.validator, validator));
        slots.insert(
            0,
            SharedValidator {
                version: format_version.map(Box::from),
                validator: Arc::clone(validator),
                used: AtomicU64::new(used),
            },
        );
        // Keep the newest few per format version.
        let mut kept = 0;
        slots.retain(|entry| {
            let same = entry.version.as_deref() == format_version;
            kept += usize::from(same);
            !same || kept <= MAX_SHARED_VALIDATORS_PER_SELECTION
        });
        self.len = self.len + slots.len() - before;
        while self.len > MAX_SHARED_VALIDATOR_ENTRIES {
            self.evict_oldest();
        }
    }

    fn evict_oldest(&mut self) {
        use std::sync::atomic::Ordering;
        let Some((selection, at)) = self
            .by_selection
            .iter()
            .flat_map(|(selection, slots)| {
                slots
                    .iter()
                    .enumerate()
                    .map(move |(at, entry)| (entry.used.load(Ordering::Relaxed), selection, at))
            })
            .min_by_key(|(used, ..)| *used)
            .map(|(_, selection, at)| (selection.clone(), at))
        else {
            return;
        };
        let slots = self.by_selection.get_mut(&selection).expect("found above");
        slots.remove(at);
        if slots.is_empty() {
            self.by_selection.remove(&selection);
        }
        self.len -= 1;
    }
}

#[cfg(test)]
mod shared_validator_tests {
    use super::{validator::SchemaValidator, SharedValidatorTable, MAX_SHARED_VALIDATOR_ENTRIES};
    use std::sync::Arc;

    #[test]
    fn shared_validators_evict_the_least_recently_used() {
        let mut table = SharedValidatorTable::default();
        let validator = || Arc::new(SchemaValidator::standalone(serde_json::json!({})));
        let kept = validator();
        table.insert("kept", None, &kept);
        for index in 0..MAX_SHARED_VALIDATOR_ENTRIES * 2 {
            table.insert(&format!("other{index}"), Some("1.20.0"), &validator());
            // A selection in use is never the oldest.
            assert!(table.find("kept", None)[0].is_some(), "{index}");
        }
        assert_eq!(table.len, MAX_SHARED_VALIDATOR_ENTRIES);
        assert!(!table.by_selection.contains_key("other0"));
        assert!(table.find("kept", Some("1.20.0"))[0].is_none());
    }
}

/// A projection with the context answers it relied on, replayed on cache hits
/// so results derived from it record the same dependencies.
#[derive(Debug, Clone)]
struct Projection {
    value: SchemaArc,
    reads: Arc<[ContextRead]>,
}

/// A result derived from projections, reusable in any context with the same
/// projection base that gives the same recorded answers.
#[derive(Debug, Clone)]
struct Shared<T> {
    base: crate::schema_keywords::ProjectionBase,
    reads: Arc<[ContextRead]>,
    value: T,
}

/// A shallow property record and the context answers it read.
type ShallowProperty = Shared<Arc<BedrockSchemaProperty>>;

/// A shallow property record of the [`is_shared_property_node`] at `at` in a
/// bundled chunk.
#[derive(Debug)]
struct ShallowSlot {
    chunk: usize,
    at: u32,
    /// Whether `record` holds full editor-model metadata rather than the
    /// completion-only subset.
    full: bool,
    record: ShallowProperty,
}

/// Bounds [`EmbeddedSchemas::shallow_properties`]; it starts over when full.
const MAX_SHALLOW_PROPERTIES: usize = 8192;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct CompletionValueCacheKey {
    context_hash: u64,
    schema_path: String,
    schema_hash: u64,
}

#[derive(Debug, Clone)]
struct CompletionValueSet {
    values: Arc<Vec<String>>,
    /// `"Label - path"` per set member when lightning provenance is available.
    descriptions: Arc<BTreeMap<String, String>>,
}

#[derive(Debug, Clone)]
struct CompletionValueMetadata {
    options: Arc<CompletionValueOptions>,
    /// Shared sorted project reference sets, ranked in place.
    sets: Vec<CompletionValueSet>,
    property_description: Option<String>,
    types: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SchemaMetadataRequest {
    title: bool,
    description: bool,
    markdown_description: bool,
    types: bool,
    defaults: bool,
    snippets: bool,
    examples: bool,
    flags: bool,
    sort_text: bool,
    values: bool,
    constraints: bool,
}

impl SchemaMetadataRequest {
    const fn full_property() -> Self {
        Self {
            title: true,
            description: true,
            markdown_description: true,
            types: true,
            defaults: true,
            snippets: true,
            examples: true,
            flags: true,
            sort_text: true,
            values: true,
            constraints: true,
        }
    }

    const fn completion_property() -> Self {
        Self {
            title: true,
            description: true,
            markdown_description: true,
            types: true,
            defaults: true,
            snippets: true,
            examples: false,
            flags: true,
            sort_text: true,
            values: true,
            constraints: false,
        }
    }

    const fn value_completion() -> Self {
        Self {
            title: false,
            description: true,
            markdown_description: false,
            types: true,
            defaults: true,
            snippets: true,
            examples: true,
            flags: false,
            sort_text: false,
            values: true,
            constraints: false,
        }
    }

    const fn property_documentation(include_values: bool) -> Self {
        Self {
            title: true,
            description: true,
            markdown_description: true,
            types: false,
            defaults: false,
            snippets: false,
            examples: false,
            flags: false,
            sort_text: false,
            values: include_values,
            constraints: false,
        }
    }

    const fn value_documentation() -> Self {
        Self {
            title: false,
            description: true,
            markdown_description: false,
            types: false,
            defaults: false,
            snippets: false,
            examples: false,
            flags: false,
            sort_text: false,
            values: true,
            constraints: false,
        }
    }
}

#[derive(Debug)]
enum SchemaMetadataField<'a> {
    Title(&'a str),
    Description(&'a str),
    MarkdownDescription(&'a str),
    Type(&'a str),
    Default(Schema<'a>),
    DefaultSnippet(Schema<'a>),
    Example(Schema<'a>),
    Constraints(Schema<'a>),
    Deprecated(bool),
    DoNotSuggest(bool),
    ReadOnly(bool),
    SortText(&'a str),
}

trait SchemaMetadataSink {
    fn request(&self) -> SchemaMetadataRequest;
    fn record_field(&mut self, field: SchemaMetadataField<'_>);
    /// An allowed value, read where it is stored; sinks copy what they keep.
    fn record_value(
        &mut self,
        value: MetadataValue<'_>,
        description: Option<MetadataValue<'_>>,
        is_const: bool,
    );
    /// A project reference set allowed here. Sinks that keep their own value
    /// list receive each member as a plain value, using `descriptions` when
    /// lightning provenance is available (`Item - BP/items/new.json`).
    fn record_value_set(
        &mut self,
        values: &Arc<Vec<String>>,
        descriptions: &Arc<BTreeMap<String, String>>,
    ) {
        for value in values.iter() {
            self.record_value(
                MetadataValue::Text(value),
                descriptions
                    .get(value)
                    .map(|description| MetadataValue::Text(description)),
                false,
            );
        }
    }
    fn is_complete(&self) -> bool {
        false
    }

    /// Whether the sink still needs allowed values (`enum`, `const`, or
    /// reference value sets). Completion-only property metadata only reads the
    /// first value option when no `default` is present.
    fn wants_values(&self) -> bool {
        true
    }

    /// Whether the sink keeps what says where a reference set's names are
    /// from. A result without it stays valid when a file moves.
    fn wants_descriptions(&self) -> bool {
        true
    }
}

#[derive(Debug, Default)]
struct SchemaMetadata {
    title: Option<String>,
    description: Option<String>,
    markdown_description: Option<String>,
    types: BTreeSet<String>,
    default: Option<Value>,
    default_snippets: Vec<Value>,
    deprecated: bool,
    do_not_suggest: bool,
    read_only: bool,
    sort_text: Option<String>,
    value_options: Vec<BedrockSchemaValue>,
    value_index: ValueIndex,
    value_descriptions: BTreeMap<String, String>,
    embedded_languages: Vec<BedrockEmbeddedLanguage>,
    constraints: BedrockSchemaConstraints,
    examples: Vec<Value>,
}

impl SchemaMetadata {
    fn into_property(self, name: &str) -> BedrockSchemaProperty {
        let mut values = self
            .value_options
            .iter()
            .filter_map(|option| option.value.as_str().map(str::to_owned))
            .collect::<Vec<_>>();
        values.sort();
        values.dedup();
        BedrockSchemaProperty {
            name: name.to_owned(),
            title: self.title,
            description: self.description,
            markdown_description: self.markdown_description,
            values,
            value_descriptions: self.value_descriptions,
            value_options: self.value_options,
            types: self.types.into_iter().collect(),
            default: self.default,
            default_snippets: self.default_snippets,
            deprecated: self.deprecated,
            do_not_suggest: self.do_not_suggest,
            read_only: self.read_only,
            required: false,
            sort_text: self.sort_text,
            properties: Vec::new(),
            items: None,
            dynamic: None,
            embedded_languages: self.embedded_languages,
            reference: None,
            constraints: self.constraints,
            examples: self.examples,
        }
    }
}

impl SchemaMetadataSink for SchemaMetadata {
    fn request(&self) -> SchemaMetadataRequest {
        SchemaMetadataRequest::full_property()
    }

    fn record_field(&mut self, field: SchemaMetadataField<'_>) {
        match field {
            SchemaMetadataField::Title(value) if self.title.is_none() => {
                self.title = Some(value.to_owned());
            }
            SchemaMetadataField::Description(value) if self.description.is_none() => {
                self.description = Some(value.to_owned());
            }
            SchemaMetadataField::MarkdownDescription(value)
                if self.markdown_description.is_none() =>
            {
                self.markdown_description = Some(value.to_owned());
            }
            SchemaMetadataField::Type(value) => {
                self.types.insert(value.to_owned());
            }
            SchemaMetadataField::Default(value) if self.default.is_none() => {
                self.default = Some(value.to_value());
            }
            SchemaMetadataField::DefaultSnippet(value) => {
                self.default_snippets.push(value.to_value());
            }
            SchemaMetadataField::Example(value) => {
                if !self.examples.iter().any(|example| value.equals(example)) {
                    self.examples.push(value.to_value());
                }
            }
            SchemaMetadataField::Constraints(schema) => self.constraints.collect(schema),
            SchemaMetadataField::Deprecated(value) => self.deprecated |= value,
            SchemaMetadataField::DoNotSuggest(value) => self.do_not_suggest |= value,
            SchemaMetadataField::ReadOnly(value) => self.read_only |= value,
            SchemaMetadataField::SortText(value) if self.sort_text.is_none() => {
                self.sort_text = Some(value.to_owned());
            }
            _ => {}
        }
    }

    fn record_value(
        &mut self,
        value: MetadataValue<'_>,
        description: Option<MetadataValue<'_>>,
        is_const: bool,
    ) {
        let description = description.and_then(MetadataValue::as_str);
        let hash = value.hash();
        let options = &self.value_options;
        let found = self
            .value_index
            .find(hash, |index| value.equals_value(&options[index].value));
        if let Some(index) = found {
            if self.value_options[index].description.is_none() {
                self.value_options[index].description = description.map(str::to_owned);
            }
        } else {
            self.value_index.insert(hash, self.value_options.len());
            self.value_options.push(BedrockSchemaValue {
                value: value.to_value(),
                description: description.map(str::to_owned),
            });
        }
        if is_const {
            if let (Some(value), Some(description)) = (value.as_str(), description) {
                self.value_descriptions
                    .entry(value.to_owned())
                    .or_insert_with(|| description.to_owned());
            }
        }
    }
}

/// Minimal metadata sink for property completion: collects only the fields
/// completion reads, stopping after the first default snippet and first value
/// option instead of materializing full enum tables, examples or constraints.
#[derive(Debug, Default)]
struct CompletionPropertyMetadata {
    title: Option<String>,
    description: Option<String>,
    markdown_description: Option<String>,
    types: BTreeSet<String>,
    default: Option<Value>,
    first_default_snippet: Option<Value>,
    first_value_option: Option<BedrockSchemaValue>,
    deprecated: bool,
    do_not_suggest: bool,
    sort_text: Option<String>,
}

impl CompletionPropertyMetadata {
    fn into_property(self, name: &str) -> BedrockSchemaProperty {
        BedrockSchemaProperty {
            name: name.to_owned(),
            title: self.title,
            description: self.description,
            markdown_description: self.markdown_description,
            values: Vec::new(),
            value_descriptions: BTreeMap::new(),
            value_options: self.first_value_option.into_iter().collect(),
            types: self.types.into_iter().collect(),
            default: self.default,
            default_snippets: self.first_default_snippet.into_iter().collect(),
            deprecated: self.deprecated,
            do_not_suggest: self.do_not_suggest,
            read_only: false,
            required: false,
            sort_text: self.sort_text,
            properties: Vec::new(),
            items: None,
            dynamic: None,
            embedded_languages: Vec::new(),
            reference: None,
            constraints: BedrockSchemaConstraints::default(),
            examples: Vec::new(),
        }
    }
}

impl SchemaMetadataSink for CompletionPropertyMetadata {
    fn request(&self) -> SchemaMetadataRequest {
        SchemaMetadataRequest::completion_property()
    }

    fn wants_values(&self) -> bool {
        self.first_value_option.is_none() && self.default.is_none()
    }

    /// A key inserts the first value and shows nothing about it.
    fn wants_descriptions(&self) -> bool {
        false
    }

    fn record_field(&mut self, field: SchemaMetadataField<'_>) {
        match field {
            SchemaMetadataField::Title(value) if self.title.is_none() => {
                self.title = Some(value.to_owned());
            }
            SchemaMetadataField::Description(value) if self.description.is_none() => {
                self.description = Some(value.to_owned());
            }
            SchemaMetadataField::MarkdownDescription(value)
                if self.markdown_description.is_none() =>
            {
                self.markdown_description = Some(value.to_owned());
            }
            SchemaMetadataField::Type(value) => {
                self.types.insert(value.to_owned());
            }
            SchemaMetadataField::Default(value) if self.default.is_none() => {
                self.default = Some(value.to_value());
            }
            SchemaMetadataField::DefaultSnippet(value) if self.first_default_snippet.is_none() => {
                self.first_default_snippet = Some(value.to_value());
            }
            SchemaMetadataField::Deprecated(value) => self.deprecated |= value,
            SchemaMetadataField::DoNotSuggest(value) => self.do_not_suggest |= value,
            SchemaMetadataField::SortText(value) if self.sort_text.is_none() => {
                self.sort_text = Some(value.to_owned());
            }
            _ => {}
        }
    }

    fn record_value(
        &mut self,
        value: MetadataValue<'_>,
        description: Option<MetadataValue<'_>>,
        _is_const: bool,
    ) {
        if self.first_value_option.is_some() {
            return;
        }
        self.first_value_option = Some(BedrockSchemaValue {
            value: value.to_value(),
            description: description
                .and_then(MetadataValue::as_str)
                .map(str::to_owned),
        });
    }

    fn record_value_set(
        &mut self,
        values: &Arc<Vec<String>>,
        _descriptions: &Arc<BTreeMap<String, String>>,
    ) {
        if self.first_value_option.is_some() {
            return;
        }
        if let Some(value) = values.first() {
            self.first_value_option = Some(BedrockSchemaValue {
                value: Value::String(value.clone()),
                description: None,
            });
        }
    }
}

mod metadata_values;
use metadata_values::{
    CandidateValueRef, CompletionValueOptions, CompletionValueOptionsBuilder, MetadataValue,
    ValueIndex,
};
mod model_projection;
pub use model_projection::BedrockPropertyProjection;

trait RootPropertySink<'s> {
    fn checkpoint(&self) {}

    /// Whether the sink sorts what it receives, and so wants each object's
    /// properties in key order: sorted runs to merge. Others receive them
    /// in authored order, which limits that truncate keep.
    fn sorts_by_name(&self) -> bool {
        false
    }

    fn add(
        &mut self,
        catalog: &BedrockCatalog,
        name: &'s str,
        schema: Schema<'s>,
        schema_path: &str,
        required: bool,
        recursive: bool,
    );
}

impl<'s> RootPropertySink<'s> for BTreeMap<String, BedrockSchemaProperty> {
    fn add(
        &mut self,
        catalog: &BedrockCatalog,
        name: &'s str,
        schema: Schema<'s>,
        schema_path: &str,
        required: bool,
        recursive: bool,
    ) {
        match self.entry(name.to_owned()) {
            std::collections::btree_map::Entry::Vacant(entry) => {
                let mut property =
                    catalog.schema_property_with_shape(name, schema, schema_path, recursive);
                property.required = required;
                entry.insert(property);
            }
            std::collections::btree_map::Entry::Occupied(mut entry) => {
                entry.get_mut().required |= required;
            }
        }
    }
}

/// Shared property records, for [`BedrockResolvedSchema::properties_shared`].
/// The walk only notes where each property's schema is; once it ends, the
/// notes are sorted by name and a name that several branches list keeps its
/// first schema, so only one record is ever built per name.
pub(crate) struct SharedProperties<'s> {
    found: Vec<FoundProperty<'s>>,
    /// The schema paths the notes name, each once in a row.
    paths: Vec<String>,
    /// Whether records describe their shape recursively.
    recursive: bool,
}

struct FoundProperty<'s> {
    name: &'s str,
    schema: Schema<'s>,
    path: u32,
    required: bool,
}

impl SharedProperties<'_> {
    pub(crate) fn new(recursive: bool) -> Self {
        Self {
            found: Vec::new(),
            paths: Vec::new(),
            recursive,
        }
    }

    pub(crate) fn into_sorted(self, catalog: &BedrockCatalog) -> Vec<Arc<BedrockSchemaProperty>> {
        self.into_sorted_filtered(catalog, true, |_| true)
    }

    pub(crate) fn into_sorted_completion(
        self,
        catalog: &BedrockCatalog,
        keep_name: impl FnMut(&str) -> bool,
    ) -> Vec<Arc<BedrockSchemaProperty>> {
        self.into_sorted_filtered(catalog, false, keep_name)
    }

    fn into_sorted_filtered(
        mut self,
        catalog: &BedrockCatalog,
        full: bool,
        mut keep_name: impl FnMut(&str) -> bool,
    ) -> Vec<Arc<BedrockSchemaProperty>> {
        // Filtering before sorting skips non-matching names before touching
        // schema metadata or the shared shallow-property table.
        self.found.retain(|found| keep_name(found.name));
        // Each object's properties arrive in key order, so this merges a
        // few sorted runs. Stable, so the first schema of a repeated name
        // stays in front.
        self.found.sort_by(|left, right| left.name.cmp(right.name));
        self.found.dedup_by(|later, first| {
            // A later branch can only make the property required.
            first.required |= later.required && later.name == first.name;
            later.name == first.name
        });
        if self.found.is_empty() {
            return Vec::new();
        }
        if self.recursive
            || !catalog.schemas.overrides.is_empty()
            || catalog.schemas.context.place.is_some()
        {
            return self
                .found
                .iter()
                .map(|found| {
                    let path = &self.paths[found.path as usize];
                    let property = catalog.schema_property_arc_with_shape_mode(
                        found.name,
                        found.schema,
                        path,
                        self.recursive,
                        full,
                    );
                    if full && found.required && !property.required {
                        let mut owned = (*property).clone();
                        owned.required = true;
                        Arc::new(owned)
                    } else {
                        property
                    }
                })
                .collect();
        }
        // Batch lookups under one lock instead of locking the shallow table
        // once per property across hundreds of components.
        let mut results: Vec<Option<Arc<BedrockSchemaProperty>>> = vec![None; self.found.len()];
        let mut misses = Vec::new();
        {
            let table = catalog.schemas.shallow_properties.lock().unwrap();
            for (index, found) in self.found.iter().enumerate() {
                let (chunk, at) = found.schema.position();
                if chunk.is_bundled() {
                    let key = (chunk as *const schema_ir::Chunk as usize, at);
                    let hit = shallow_slots(&table, key).find(|slot| {
                        (!full || slot.full)
                            && slot.record.value.name == found.name
                            && catalog.schemas.answers_alike(&slot.record)
                    });
                    if let Some(slot) = hit {
                        record_reads(&slot.record.reads);
                        let property = Arc::clone(&slot.record.value);
                        results[index] = Some(if full && found.required && !property.required {
                            let mut owned = (*property).clone();
                            owned.required = true;
                            Arc::new(owned)
                        } else {
                            property
                        });
                        continue;
                    }
                }
                misses.push(index);
            }
        }
        if !misses.is_empty() {
            let mut inserts: Vec<ShallowSlot> = Vec::new();
            for index in misses {
                let found = &self.found[index];
                let path = &self.paths[found.path as usize];
                let (chunk, at) = found.schema.position();
                let node = chunk
                    .is_bundled()
                    .then_some((chunk as *const schema_ir::Chunk as usize, at))
                    .filter(|_| is_shared_property_node(found.schema));
                let (property, reads) = recording_reads(|| {
                    catalog.compute_shallow_property_arc(found.name, found.schema, path, full)
                });
                if let Some((chunk, at)) = node {
                    inserts.push(ShallowSlot {
                        chunk,
                        at,
                        full,
                        record: Shared {
                            base: catalog.schemas.base,
                            reads: reads.into(),
                            value: Arc::clone(&property),
                        },
                    });
                }
                results[index] = Some(if full && found.required && !property.required {
                    let mut owned = (*property).clone();
                    owned.required = true;
                    Arc::new(owned)
                } else {
                    property
                });
            }
            if !inserts.is_empty() {
                let mut table = catalog.schemas.shallow_properties.lock().unwrap();
                if table.len() + inserts.len() >= MAX_SHALLOW_PROPERTIES {
                    table.clear();
                }
                let sorted_len = table.len();
                let counts = |slot: &ShallowSlot| catalog.schemas.answers_alike(&slot.record);
                for slot in inserts {
                    let key = (slot.chunk, slot.at);
                    let sorted = &table[..sorted_len];
                    let start =
                        sorted.partition_point(|existing| (existing.chunk, existing.at) < key);
                    let end = start + shallow_slots(&sorted[start..], key).count();
                    match (start..end)
                        .find(|&at| table[at].record.value.name == slot.record.value.name)
                    {
                        Some(at) => {
                            if slot.full || !table[at].full || !counts(&table[at]) {
                                table[at].full = slot.full;
                                table[at].record = slot.record;
                            }
                        }
                        None => {
                            table.push(slot);
                        }
                    }
                }
                if table.len() > sorted_len {
                    table.sort_by_key(|slot| (slot.chunk, slot.at));
                }
            }
        }
        results
            .into_iter()
            .map(|property| property.expect("every property resolved"))
            .collect()
    }
}

impl<'s> RootPropertySink<'s> for SharedProperties<'s> {
    fn sorts_by_name(&self) -> bool {
        true
    }

    fn add(
        &mut self,
        _catalog: &BedrockCatalog,
        name: &'s str,
        schema: Schema<'s>,
        schema_path: &str,
        required: bool,
        _recursive: bool,
    ) {
        // An object's properties arrive together, under one path.
        if self.paths.last().is_none_or(|last| last != schema_path) {
            self.paths.push(schema_path.to_owned());
        }
        self.found.push(FoundProperty {
            name,
            schema,
            path: (self.paths.len() - 1) as u32,
            required,
        });
    }
}

/// One property of a [`BTreeMap<String, BedrockSchemaProperty>`] sink: the
/// same record, without materializing the others.
struct NamedPropertySink<'a> {
    name: &'a str,
    property: Option<BedrockSchemaProperty>,
}

impl<'s> RootPropertySink<'s> for NamedPropertySink<'_> {
    fn add(
        &mut self,
        catalog: &BedrockCatalog,
        name: &'s str,
        schema: Schema<'s>,
        schema_path: &str,
        required: bool,
        recursive: bool,
    ) {
        if name != self.name {
            return;
        }
        match &mut self.property {
            None => {
                let mut property =
                    catalog.schema_property_with_shape(name, schema, schema_path, recursive);
                property.required = required;
                self.property = Some(property);
            }
            Some(property) => property.required |= required,
        }
    }
}

#[derive(Debug)]
struct TargetPropertySchemaSink<'a, 's> {
    target: &'a str,
    schemas: Vec<(String, Schema<'s>)>,
}

impl<'a> TargetPropertySchemaSink<'a, '_> {
    fn new(target: &'a str) -> Self {
        Self {
            target,
            schemas: Vec::new(),
        }
    }
}

impl<'a, 's> RootPropertySink<'s> for TargetPropertySchemaSink<'a, 's> {
    fn add(
        &mut self,
        _catalog: &BedrockCatalog,
        name: &'s str,
        schema: Schema<'s>,
        schema_path: &str,
        _required: bool,
        _recursive: bool,
    ) {
        if name == self.target {
            self.schemas.push((schema_path.to_owned(), schema));
        }
    }
}

#[derive(Debug, Clone)]
struct EmbeddedSchemas {
    /// The bundled documents, compiled; read through [`Self::bundle`].
    bundle: &'static SchemaBundle,
    /// Chunks handed out by this instance, kept so borrowed nodes outlive
    /// cache evictions for as long as the instance does.
    kept: Arc<Kept>,
    completion_values: Arc<Mutex<HashMap<CompletionValueCacheKey, Arc<CompletionValueMetadata>>>>,
    context: Arc<crate::BedrockSchemaContext>,
    /// `context.projection_base()`, taken once per context.
    base: crate::schema_keywords::ProjectionBase,
    projected: SchemaProjectionCache,
    /// Projections by (document, validation), shared by every catalog
    /// instance so they outlive context changes such as an edit.
    shared: SharedCache<(usize, bool), SchemaArc>,
    /// Compiled `x-salp-index` schema graphs, one slot per definition. They
    /// read projected fragments, so only catalogs sharing a context share
    /// them. Each slot compiles once: concurrent first uses wait for it
    /// instead of compiling the same graph again.
    index_graphs: IndexGraphs,
    /// Which documents reach a declaration, for these sources and overrides.
    /// A test catalog's own reach over its overrides.
    #[cfg(test)]
    reach: Arc<OnceLock<schema_reach::SchemaReach>>,
    /// Shallow editor properties of bare references and format-bounded
    /// members in bundled chunks, sorted by (chunk, node position); a node may
    /// hold several names. Bundled references are absolute, so the node names
    /// its target, and a
    /// bundled chunk's address is stable for the process. Shared by every
    /// catalog instance, so warm lists such as entity `components` return
    /// hundreds of records without building them.
    shallow_properties: Arc<Mutex<Vec<ShallowSlot>>>,
    /// Validators by (schema selection, `format_version`). Every edit starts
    /// a new context, so validators and the references they resolved outlive
    /// contexts like projections.
    shared_validators: SharedValidators,
    /// Test documents replacing or adding bundled ones, compiled.
    overrides: Arc<BTreeMap<String, SchemaArc>>,
}

/// Chunks an [`EmbeddedSchemas`] instance lent nodes of.
#[derive(Debug, Default)]
struct Kept(Mutex<(Vec<Arc<schema_ir::Chunk>>, HashSet<usize>)>);

impl Kept {
    /// `node`, borrowed for as long as this arena lives.
    fn keep<'s>(&'s self, node: &SchemaArc) -> Schema<'s> {
        let chunk = node.chunk();
        let address = Arc::as_ptr(chunk) as usize;
        let mut kept = self.0.lock().unwrap();
        if kept.1.insert(address) {
            kept.0.push(Arc::clone(chunk));
        }
        // SAFETY: the arena holds an `Arc` of the chunk until it drops, and
        // the returned borrow does not outlive the arena.
        let chunk: &'s schema_ir::Chunk = unsafe { &*Arc::as_ptr(chunk) };
        chunk.node(node.word())
    }

    /// An owned handle to `node`, a node this arena lent.
    fn own(&self, node: Schema<'_>) -> Option<SchemaArc> {
        let kept = self.0.lock().unwrap();
        kept.0
            .iter()
            .find_map(|chunk| SchemaArc::new(Arc::clone(chunk), schema_ir::NULL).rebase(node))
    }
}

#[cfg(test)]
/// The predicate test overrides compile with: every Salp keyword is
/// projected where it is read, so a broken one fails there.
fn override_dynamic(object: &serde_json::Map<String, Value>) -> bool {
    object.keys().any(|key| key.starts_with("x-salp-"))
}

impl EmbeddedSchemas {
    fn bundled() -> Result<Self, BedrockSchemaError> {
        Ok(Self {
            bundle: crate::compiled::schema_bundle()?,
            kept: Default::default(),
            completion_values: Arc::new(Mutex::new(HashMap::new())),
            context: Arc::new(crate::BedrockSchemaContext::default()),
            base: crate::BedrockSchemaContext::default().projection_base(),
            projected: Default::default(),
            shared: Default::default(),
            index_graphs: Default::default(),
            #[cfg(test)]
            reach: Default::default(),
            shallow_properties: Default::default(),
            shared_validators: Default::default(),
            overrides: Default::default(),
        })
    }

    #[cfg(test)]
    fn with_overrides(&self, overrides: BTreeMap<String, Value>) -> Self {
        let overrides = overrides
            .into_iter()
            .map(|(key, value)| {
                let mut builder = schema_ir::Builder::new(Vec::new());
                let word = builder.schema(&value, &override_dynamic);
                (key, SchemaArc::new(Arc::new(builder.finish()), word))
            })
            .collect();
        Self {
            bundle: self.bundle,
            kept: Default::default(),
            completion_values: Arc::new(Mutex::new(HashMap::new())),
            context: Arc::new(crate::BedrockSchemaContext::default()),
            base: crate::BedrockSchemaContext::default().projection_base(),
            projected: Default::default(),
            shared: Default::default(),
            index_graphs: Default::default(),
            #[cfg(test)]
            reach: Default::default(),
            shallow_properties: Default::default(),
            shared_validators: Default::default(),
            overrides: Arc::new(overrides),
        }
    }

    fn with_context(&self, context: Arc<crate::BedrockSchemaContext>) -> Self {
        Self {
            bundle: self.bundle,
            kept: Default::default(),
            completion_values: Arc::clone(&self.completion_values),
            base: context.projection_base(),
            context,
            projected: Default::default(),
            shared: Arc::clone(&self.shared),
            index_graphs: Default::default(),
            // This context drops overrides, which the answers count.
            #[cfg(test)]
            reach: if self.overrides.is_empty() {
                Arc::clone(&self.reach)
            } else {
                Default::default()
            },
            shallow_properties: Arc::clone(&self.shallow_properties),
            shared_validators: Arc::clone(&self.shared_validators),
            overrides: Default::default(),
        }
    }

    /// Share immutable source documents while isolating context-dependent caches.
    fn with_fresh_context_caches(&self) -> Self {
        Self {
            bundle: self.bundle,
            kept: Default::default(),
            completion_values: Arc::new(Mutex::new(HashMap::new())),
            context: Arc::clone(&self.context),
            base: self.base,
            projected: Default::default(),
            shared: Arc::clone(&self.shared),
            index_graphs: Arc::clone(&self.index_graphs),
            #[cfg(test)]
            reach: Arc::clone(&self.reach),
            shallow_properties: Arc::clone(&self.shallow_properties),
            shared_validators: Arc::clone(&self.shared_validators),
            overrides: Arc::clone(&self.overrides),
        }
    }

    /// `node`, borrowed for as long as this instance lives.
    fn keep(&self, node: &SchemaArc) -> Schema<'_> {
        self.kept.keep(node)
    }

    /// An owned handle to `node`, a node this instance lent.
    fn own(&self, node: Schema<'_>) -> Option<SchemaArc> {
        self.kept.own(node)
    }

    /// What identifies these documents for caches outside the catalog: the
    /// bundle's, or this instance's overrides.
    fn identity(&self) -> Arc<dyn std::any::Any + Send + Sync> {
        static BUNDLED: OnceLock<Arc<()>> = OnceLock::new();
        if self.overrides.is_empty() {
            return BUNDLED.get_or_init(|| Arc::new(())).clone();
        }
        self.overrides.clone()
    }

    /// Every document key: the bundle's and the overrides'.
    #[cfg(test)]
    fn keys(&self) -> Vec<String> {
        let mut keys: Vec<String> = self
            .bundle
            .keys()
            .filter(|key| !self.overrides.contains_key(*key))
            .map(str::to_owned)
            .chain(self.overrides.keys().cloned())
            .collect();
        keys.sort();
        keys
    }

    fn get(&self, key: &str) -> Result<Schema<'_>, BedrockSchemaError> {
        self.projected(key, false)
    }

    fn projected(&self, key: &str, validation: bool) -> Result<Schema<'_>, BedrockSchemaError> {
        Ok(self.keep(&self.projected_arc(key, validation)?))
    }

    /// Document `key` projected in this context: the authored document
    /// itself when nothing in it reads the context.
    fn projected_arc(&self, key: &str, validation: bool) -> Result<SchemaArc, BedrockSchemaError> {
        let (key, raw) = self.form_arc_keyed(key, validation)?;
        if !raw.get().has_dynamic() {
            return Ok(raw);
        }
        let cache_key = (key.as_ptr() as usize, validation);
        if let Some(hit) = self.projected.read().unwrap().get(&cache_key).cloned() {
            record_reads(&hit.reads);
            return Ok(hit.value);
        }
        if let Some(hit) = self.shared_hit(key, &cache_key) {
            self.projected
                .write()
                .unwrap()
                .insert(cache_key, hit.clone());
            return Ok(hit.value);
        }
        let (projected, reads) =
            recording_reads(|| schema_ir::project::project(&raw, &self.context, validation));
        let hit = Projection {
            value: projected?,
            reads: reads.into(),
        };
        self.projected
            .write()
            .unwrap()
            .insert(cache_key, hit.clone());
        self.share(key, cache_key, &hit);
        Ok(hit.value)
    }

    /// A shared entry is valid here when this context has the same
    /// projection base and gives every recorded answer.
    fn shared_valid<T>(&self, key: &str, entry: &Shared<T>) -> bool {
        !self.overrides.contains_key(key) && self.answers_alike(entry)
    }

    /// Whether this context has the projection base of `entry` and gives every
    /// answer it recorded.
    #[inline]
    fn answers_alike<T>(&self, entry: &Shared<T>) -> bool {
        entry.base == self.base && self.context.answers_match(&entry.reads)
    }

    fn shared_hit(&self, document: &str, key: &(usize, bool)) -> Option<Projection> {
        let entry = self.shared.read().unwrap().get(key).cloned()?;
        if !self.shared_valid(document, &entry) {
            return None;
        }
        record_reads(&entry.reads);
        Some(Projection {
            value: entry.value,
            reads: entry.reads,
        })
    }

    fn share(&self, document: &str, key: (usize, bool), projection: &Projection) {
        if self.overrides.contains_key(document) {
            return;
        }
        let mut shared = self.shared.write().unwrap();
        if shared.len() >= MAX_SHARED_FRAGMENT_CACHE_ENTRIES && !shared.contains_key(&key) {
            if let Some(victim) = shared.keys().next().cloned() {
                shared.remove(&victim);
            }
        }
        shared.insert(
            key,
            Shared {
                base: self.base,
                reads: Arc::clone(&projection.reads),
                value: projection.value.clone(),
            },
        );
    }

    /// Which documents reach a declaration: the bundle's, or a test
    /// catalog's over its overrides.
    fn reach(&self) -> &schema_reach::SchemaReach {
        #[cfg(test)]
        if !self.overrides.is_empty() {
            return self.reach.get_or_init(|| self.build_reach());
        }
        &crate::compiled::inventory().reach
    }

    #[cfg(test)]
    fn build_reach(&self) -> schema_reach::SchemaReach {
        let sources = crate::compiled::json_sources();
        schema_reach::SchemaReach::build(
            sources
                .iter()
                .map(|(key, bytes)| (key.as_str(), &bytes[..])),
            self.overrides.keys().map(String::as_str),
        )
    }

    /// Whether a document declares `x-salp-index` itself. An override is
    /// assumed to, which only disables pruning for test catalogs.
    #[cfg(test)]
    fn declares_index(&self, key: &str) -> bool {
        if self.overrides.contains_key(key) {
            return true;
        }
        crate::compiled::json_sources()
            .get(key)
            .is_some_and(|source| {
                source
                    .windows(b"x-salp-index".len())
                    .any(|window| window == b"x-salp-index")
            })
    }

    /// The stored key of document `key`: an identity and a base path that
    /// outlive the lookup, so references resolve without allocating.
    fn document_key(&self, key: &str) -> Option<&str> {
        self.overrides
            .get_key_value(key)
            .map(|(key, _)| key.as_str())
            .or_else(|| self.bundle.key(key))
    }

    /// The node at `pointer` in document `key`, projected in this context.
    fn fragment(
        &self,
        key: &str,
        pointer: &str,
        validation: bool,
    ) -> Result<Option<Schema<'_>>, BedrockSchemaError> {
        Ok(self.projected(key, validation)?.pointer(pointer))
    }

    /// [`Self::fragment`], owned: for validators, which outlive this
    /// instance.
    fn fragment_arc(
        &self,
        key: &str,
        pointer: &str,
        validation: bool,
    ) -> Result<Option<SchemaArc>, BedrockSchemaError> {
        let root = self.projected_arc(key, validation)?;
        if pointer.is_empty() {
            return Ok(Some(root));
        }
        Ok(root
            .get()
            .pointer(pointer)
            .and_then(|node| root.rebase(node)))
    }

    /// Document `key` as authored: its dynamic objects unprojected.
    fn raw(&self, key: &str) -> Result<Schema<'_>, BedrockSchemaError> {
        Ok(self.keep(&self.raw_arc(key)?))
    }

    fn raw_arc(&self, key: &str) -> Result<SchemaArc, BedrockSchemaError> {
        self.form_arc(key, false)
    }

    /// Document `key` as authored, or as validation reads it before
    /// projection. Overrides have one form.
    fn form_arc(&self, key: &str, validation: bool) -> Result<SchemaArc, BedrockSchemaError> {
        self.form_arc_keyed(key, validation).map(|(_, form)| form)
    }

    /// [`Self::form_arc`] with the document's stored key, from one lookup.
    fn form_arc_keyed(
        &self,
        key: &str,
        validation: bool,
    ) -> Result<(&str, SchemaArc), BedrockSchemaError> {
        if let Some((key, value)) = self.overrides.get_key_value(key) {
            return Ok((key, value.clone()));
        }
        let (key, form) = self
            .bundle
            .form_keyed(key, validation)
            .ok_or_else(|| BedrockSchemaError::Data(format!("missing bundled schema {key}")))?;
        Ok((key, form.map_err(BedrockSchemaError::Data)?))
    }

    fn context_hash(&self) -> u64 {
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        self.context.id.hash(&mut hasher);
        for (key, value) in self.overrides.iter() {
            key.hash(&mut hasher);
            value.get().content_hash(&mut hasher);
        }
        hasher.finish()
    }

    #[cfg(test)]
    fn with_isolated_parse_cache(&self) -> Self {
        // Shared caches would answer without projecting anything.
        Self {
            shared: Default::default(),
            shallow_properties: Default::default(),
            shared_validators: Default::default(),
            ..self.with_fresh_context_caches()
        }
    }

    /// Documents this instance projected and kept.
    #[cfg(test)]
    fn parsed_len(&self) -> usize {
        self.projected.read().unwrap().len()
    }
}

/// Schemas a validation context projects for its documents.
#[derive(Debug, Clone)]
struct ValidationSchemas(Arc<EmbeddedSchemas>);

impl ValidationSchemas {
    fn new(schemas: EmbeddedSchemas) -> Self {
        Self(Arc::new(schemas))
    }
}

/// Immutable catalog loaded from the pinned bridge-core editor package.
#[derive(Debug)]
pub struct BedrockCatalog {
    classification_roots: Option<Arc<(String, crate::PackRoots)>>,
    definitions: Arc<Vec<Definition>>,
    classification_candidates: Arc<ClassificationCandidates>,
    /// Lightning-cache, seed and shared-file metadata for every fileDefinition id
    /// (including definitions without a Bedrock schema, e.g. `function`).
    file_type_meta: Arc<BTreeMap<String, FileTypeMeta>>,
    /// Feature-view presentation + docs URL per file-definition id.
    feature_presentation: Arc<BTreeMap<String, FeaturePresentation>>,
    schemas: EmbeddedSchemas,
    /// A test catalog's validators, which its overrides keep from being
    /// shared; bundled ones live in [`EmbeddedSchemas::shared_validators`].
    validators: Arc<Mutex<ValidatorCache>>,
    /// A test catalog's embedded languages, compiled over its overrides.
    #[cfg(test)]
    embedded_overrides: Arc<Mutex<HashMap<String, EmbeddedLanguages>>>,
    #[cfg(any(test, feature = "compile"))]
    embedded_reachable: Arc<Mutex<HashMap<String, Arc<EmbeddedReachableSchemas>>>>,
}

impl Clone for BedrockCatalog {
    fn clone(&self) -> Self {
        Self {
            classification_roots: self.classification_roots.clone(),
            definitions: Arc::clone(&self.definitions),
            classification_candidates: Arc::clone(&self.classification_candidates),
            file_type_meta: Arc::clone(&self.file_type_meta),
            feature_presentation: Arc::clone(&self.feature_presentation),
            schemas: self.schemas.clone(),
            validators: Arc::clone(&self.validators),
            #[cfg(test)]
            embedded_overrides: Arc::clone(&self.embedded_overrides),
            #[cfg(any(test, feature = "compile"))]
            embedded_reachable: Arc::clone(&self.embedded_reachable),
        }
    }
}

/// Validator cache key: schema id + project context hash + instance
/// `format_version` (the specialization input). Avoids hashing the specialized
/// schema tree on every validation.
type ValidatorKey = (String, u64, Option<String>);
/// A [`ValidatorKey`] borrowed, for lookups that allocate nothing.
type ValidatorQuery<'k> = (&'k str, u64, Option<&'k str>);

#[derive(Debug, Clone)]
struct ValidatorEntry {
    validator: Arc<validator::SchemaValidator>,
    last_used: u64,
}

#[derive(Debug, Default)]
struct ValidatorCache {
    /// Few enough to scan; the context hash is compared before any text.
    values: Vec<(ValidatorKey, ValidatorEntry)>,
    next_tick: u64,
}

impl ValidatorCache {
    const CAPACITY: usize = 128;

    fn position(&self, (selection, hash, version): ValidatorQuery<'_>) -> Option<usize> {
        self.values.iter().position(|(known, _)| {
            known.1 == hash && known.0 == selection && known.2.as_deref() == version
        })
    }

    fn get(&mut self, key: ValidatorQuery<'_>) -> Option<Arc<validator::SchemaValidator>> {
        self.next_tick = self.next_tick.wrapping_add(1);
        let position = self.position(key)?;
        let entry = &mut self.values[position].1;
        entry.last_used = self.next_tick;
        Some(Arc::clone(&entry.validator))
    }

    fn insert(&mut self, key: ValidatorKey, validator: Arc<validator::SchemaValidator>) {
        self.next_tick = self.next_tick.wrapping_add(1);
        let entry = ValidatorEntry {
            validator,
            last_used: self.next_tick,
        };
        match self.position((&key.0, key.1, key.2.as_deref())) {
            Some(position) => self.values[position].1 = entry,
            None if self.values.len() < Self::CAPACITY => self.values.push((key, entry)),
            None => {
                let oldest = (0..self.values.len())
                    .min_by_key(|&position| self.values[position].1.last_used)
                    .expect("a full cache has entries");
                self.values[oldest] = (key, entry);
            }
        }
    }
}

/// Reusable project-specific schema documents for a validation pass.
///
/// A CLI lint validates many files against one immutable project index. Keeping
/// this context alive avoids rebuilding and hashing every generated document
/// for each file.
#[derive(Debug, Clone)]
pub struct BedrockValidationContext {
    schemas: ValidationSchemas,
}

/// A standalone Draft-07 schema with local references, compiled once and
/// reused for every value it checks.
#[derive(Clone)]
pub struct InlineSchema(Arc<validator::SchemaValidator>);

impl std::fmt::Debug for InlineSchema {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("InlineSchema")
    }
}

impl InlineSchema {
    pub fn new(schema: Value) -> Self {
        Self(Arc::new(validator::SchemaValidator::standalone(schema)))
    }

    pub fn validate(&self, instance: salp_json::JsonNode<'_>) -> Vec<BedrockSchemaDiagnostic> {
        self.0
            .validate(
                validator::Environment {
                    schemas: None,
                    context: None,
                },
                instance,
                None,
            )
            .expect("standalone schema has no contextual reads")
    }
}

/// A schema target bound to an immutable catalog and optional semantic snapshot.
/// Definition IDs and standalone references share the same operations after
/// resolution. The unscoped form borrows the catalog; a scoped form retains its
/// existing shared context caches without taking ownership of a project index.
#[derive(Debug)]
pub struct BedrockResolvedSchema<'a> {
    catalog: Cow<'a, BedrockCatalog>,
    key: Cow<'a, str>,
    pointer: Option<String>,
    definition: bool,
}

impl BedrockResolvedSchema<'_> {
    fn for_instance<'v, I: JsonRead<'v>>(
        &self,
        instance: Option<I>,
    ) -> Option<BedrockResolvedSchema<'_>> {
        Some(BedrockResolvedSchema {
            catalog: Cow::Owned(self.catalog.with_instance_format_version(instance)?),
            key: Cow::Borrowed(self.key.as_ref()),
            pointer: self.pointer.clone(),
            definition: self.definition,
        })
    }

    /// This schema for suggestions at `path`, where names have an owner.
    fn at_place<'v, I: JsonRead<'v>>(
        &self,
        path: &[JsonPathSegment],
        instance: Option<I>,
    ) -> BedrockResolvedSchema<'_> {
        let place = crate::schema_keywords::Place::of(path, instance);
        let mut catalog = self.catalog.clone().into_owned();
        // What this place narrows is of no use to another.
        catalog.schemas.completion_values = Default::default();
        catalog.schemas.context = Arc::new(catalog.schemas.context.at(place));
        BedrockResolvedSchema {
            catalog: Cow::Owned(catalog),
            key: Cow::Borrowed(self.key.as_ref()),
            pointer: self.pointer.clone(),
            definition: self.definition,
        }
    }

    /// Whether the context is not at a place yet and one of `schemas` accepts
    /// the names of an owner, which the place tells.
    fn needs_place(&self, schemas: &[(String, Schema<'_>)]) -> bool {
        self.catalog.schemas.context.place.is_none()
            && schemas.iter().any(|(_, schema)| {
                owned_reference(*schema).is_some()
                    || schema
                        .get("if")
                        .is_some_and(|condition| self.catalog.knows_owner(condition, 0).is_some())
            })
    }

    /// String values from a reusable reference schema, including active overlays.
    pub fn string_values(&self) -> Result<Vec<String>, BedrockSchemaError> {
        let schema = self.root_schema(false)?;
        Ok(collect_enum_values(&self.catalog, &self.key, schema, 0))
    }

    fn root_schema_arc(&self, validation: bool) -> Result<SchemaArc, BedrockSchemaError> {
        self.catalog
            .schemas
            .fragment_arc(&self.key, self.pointer.as_deref().unwrap_or(""), validation)?
            .ok_or_else(|| {
                BedrockSchemaError::Data(format!(
                    "missing schema pointer {}#{}",
                    self.key,
                    self.pointer.as_deref().unwrap_or("")
                ))
            })
    }

    fn root_schema(&self, validation: bool) -> Result<Schema<'_>, BedrockSchemaError> {
        self.catalog
            .schemas
            .fragment(&self.key, self.pointer.as_deref().unwrap_or(""), validation)?
            .ok_or_else(|| {
                BedrockSchemaError::Data(format!(
                    "missing schema pointer {}#{}",
                    self.key,
                    self.pointer.as_deref().unwrap_or("")
                ))
            })
    }
}

impl BedrockCatalog {
    fn with_instance_format_version<'v, I: JsonRead<'v>>(
        &self,
        instance: Option<I>,
    ) -> Option<Self> {
        let version = DocumentVersion::parse(Some(instance?.get("format_version")?.as_str()?));
        let context = &self.schemas.context;
        if context.document_version() == version {
            return None;
        }
        let mut catalog = self.clone();
        catalog.schemas.context = Arc::new(context.with_document_version(version));
        Some(catalog)
    }

    /// Select a definition or standalone schema reference and bind its context.
    /// Schema documents remain lazy until an operation needs their projection.
    pub fn resolve_schema<'a>(
        &'a self,
        target: &str,
        context: Option<&BedrockValidationContext>,
    ) -> Result<BedrockResolvedSchema<'a>, BedrockSchemaError> {
        let (key, pointer, definition) = if let Some(definition) = self
            .definitions
            .iter()
            .find(|definition| definition.id == target)
        {
            (Cow::Borrowed(definition.schema.as_str()), None, true)
        } else {
            let (key, pointer) = normalize_schema_reference(target).ok_or_else(|| {
                BedrockSchemaError::Data(format!("invalid schema reference `{target}`"))
            })?;
            (Cow::Owned(key), pointer, false)
        };
        let catalog = context.map_or(Cow::Borrowed(self), |context| {
            Cow::Owned(self.with_schema_context(context))
        });
        Ok(BedrockResolvedSchema {
            catalog,
            key,
            pointer,
            definition,
        })
    }
}

static BUNDLED: OnceLock<Result<BedrockCatalog, BedrockSchemaError>> = OnceLock::new();

impl BedrockCatalog {
    /// Load the pinned Bedrock catalog.
    ///
    /// The external resource index and lazily parsed immutable schemas are
    /// shared process-wide. Each call returns an independent catalog with its
    /// own context-dependent projections, completion values, and validators.
    pub fn bundled() -> Result<Self, BedrockSchemaError> {
        Self::bundled_ref().map(Self::fresh)
    }

    fn bundled_ref() -> Result<&'static Self, BedrockSchemaError> {
        if let Some(catalog) = BUNDLED.get() {
            return catalog.as_ref().map_err(Clone::clone);
        }
        // Missing data can be installed later. Decoding errors are final for
        // this process, since installed bytes are immutable.
        let data = BedrockDataHandle::current()?;
        BUNDLED
            .get_or_init(|| {
                let inputs = crate::compiled::file_definitions(&data)?;
                Self::from_prepared_definitions(inputs)
            })
            .as_ref()
            .map_err(Clone::clone)
    }

    /// Eagerly build the process-wide bundled catalog cache.
    ///
    /// Native hosts call this from a background thread after Bedrock data
    /// succeeds so first classify/LSP use hits the warm OnceLock. The lazy
    /// [`Self::bundled`] path can retry if data was unavailable.
    #[cfg(not(target_arch = "wasm32"))]
    pub fn prefetch_bundled() -> Result<(), BedrockSchemaError> {
        Self::bundled().map(|_| ())
    }

    fn fresh(&self) -> Self {
        Self {
            classification_roots: self.classification_roots.clone(),
            definitions: Arc::clone(&self.definitions),
            classification_candidates: Arc::clone(&self.classification_candidates),
            file_type_meta: Arc::clone(&self.file_type_meta),
            feature_presentation: Arc::clone(&self.feature_presentation),
            schemas: self.schemas.with_fresh_context_caches(),
            validators: Arc::new(Mutex::new(ValidatorCache::default())),
            #[cfg(any(test, feature = "compile"))]
            // These caches depend only on immutable bundled schemas. Sharing
            // them avoids repeating the large entity-schema walk for every
            // language-server/session instance.
            #[cfg(test)]
            embedded_overrides: Arc::clone(&self.embedded_overrides),
            #[cfg(any(test, feature = "compile"))]
            embedded_reachable: Arc::clone(&self.embedded_reachable),
        }
    }

    /// Feature-view label for a file-definition kind (`item` → `Item`).
    /// Falls back to the kind id when no label is authored.
    pub fn feature_label<'a>(&'a self, kind: &'a str) -> &'a str {
        self.feature_presentation
            .get(kind)
            .map(|presentation| presentation.view.label.as_str())
            .unwrap_or(kind)
    }

    /// Plural folder label for membership counts (`entity` → `behaviors`).
    pub fn feature_unit<'a>(&'a self, kind: &'a str) -> &'a str {
        self.feature_presentation
            .get(kind)
            .map(|presentation| presentation.view.folder_label.as_str())
            .unwrap_or(kind)
    }

    pub fn file_feature_views(&self) -> impl Iterator<Item = (&str, &FileFeatureView)> {
        self.feature_presentation
            .iter()
            .map(|(kind, presentation)| (kind.as_str(), &presentation.view))
    }

    /// Bedrock docs URL for a file-definition kind, when authored.
    pub fn feature_docs_url(&self, kind: &str) -> Option<&str> {
        self.feature_presentation
            .get(kind)
            .and_then(|presentation| presentation.docs_url.as_deref())
    }

    /// Title/description text for a lightning-backed reference target.
    pub fn reference_source_label(&self, kind: &str, path: &str) -> String {
        crate::schema_keywords::format_reference_source(self.feature_label(kind), path)
    }

    #[cfg(any(test, feature = "compile"))]
    pub(crate) fn prepare_definitions() -> Result<PreparedDefinitions, BedrockSchemaError> {
        let mut numeric_key_order = Vec::new();
        let definition_files = BedrockDataHandle::current()?.files("fileDefinition/")?;
        let mut definitions = Vec::new();
        let mut file_type_meta = BTreeMap::new();
        let mut feature_presentation: BTreeMap<String, FeaturePresentation> = BTreeMap::new();
        let mut group_labels = BTreeMap::from([
            (
                "file".to_owned(),
                ("File".to_owned(), "Files".to_owned(), true),
            ),
            (
                "imported".to_owned(),
                ("Imported".to_owned(), "Imported Files".to_owned(), true),
            ),
        ]);
        for file in &definition_files {
            let text = std::str::from_utf8(file.contents()).map_err(|error| {
                BedrockSchemaError::Data(format!("{}: {error}", file.path().display()))
            })?;
            let raw: RawDefinition = salp_json::from_str(text).map_err(|error| {
                BedrockSchemaError::Data(format!("{}: {error}", file.path().display()))
            })?;
            numeric_key_order.extend(raw.numeric_key_order);
            if raw.lightning_cache.is_some()
                || raw.feature != FeatureMembership::default()
                || raw.shared
                || raw.duplicate.is_some()
            {
                file_type_meta.insert(
                    raw.id.clone(),
                    FileTypeMeta {
                        pack_spider_seed: raw.pack_spider_seed,
                        pack_spider_seed_priority: raw.pack_spider_seed_priority,
                        lightning_cache: raw.lightning_cache.clone(),
                        shared: raw.shared,
                        feature: raw.feature.clone(),
                        duplicate: raw.duplicate.clone(),
                    },
                );
            }
            let view = FileFeatureView {
                category: raw.feature_view.category,
                group: raw.feature_view.group.unwrap_or_else(|| raw.id.clone()),
                label: raw.feature_view.label,
                folder_label: raw.feature_view.folder_label,
                show_file_name: raw.feature_view.show_file_name,
            };
            for (field, value) in [
                ("id", raw.id.as_str()),
                ("featureView.category", &view.category),
                ("featureView.group", &view.group),
                ("featureView.label", &view.label),
                ("featureView.folderLabel", &view.folder_label),
            ] {
                if value.trim().is_empty() || value.trim() != value {
                    return Err(BedrockSchemaError::Data(format!(
                        "{}: {field} needs a nonempty string without surrounding whitespace",
                        file.path().display()
                    )));
                }
            }
            if feature_presentation
                .get(&raw.id)
                .is_some_and(|previous| previous.view != view)
            {
                return Err(BedrockSchemaError::Data(format!(
                    "{}: duplicate classifier aliases declare conflicting featureView metadata",
                    raw.id
                )));
            }
            let (label, folder, show_file_name) = view.group_labels();
            if let Some((previous_label, previous_folder, previous_show_file_name)) =
                group_labels.get(&view.group)
            {
                if (
                    previous_label.as_str(),
                    previous_folder.as_str(),
                    *previous_show_file_name,
                ) != (label, folder, show_file_name)
                {
                    return Err(BedrockSchemaError::Data(format!(
                        "{}: conflicting presentation for shared group {}",
                        raw.id, view.group
                    )));
                }
            } else {
                group_labels.insert(
                    view.group.clone(),
                    (label.to_owned(), folder.to_owned(), show_file_name),
                );
            }
            let docs_url = raw
                .documentation
                .and_then(|docs| docs.base_url)
                .filter(|url| !url.is_empty());
            feature_presentation.insert(raw.id.clone(), FeaturePresentation { view, docs_url });
            let schema = match raw.schema {
                Some(schema) => {
                    let Some(schema) = schema_key(&schema) else {
                        // Bridge has a handful of editor-internal definitions
                        // whose schemas live in a different package.
                        continue;
                    };
                    schema
                }
                // Schema-less definitions such as texture and sound still
                // belong to the classifier even though they cannot validate.
                None => String::new(),
            };
            let matchers = raw.detect.matcher.into_vec();
            let matchers = if matchers.is_empty() {
                vec![format!(
                    "**/{}",
                    file.path().file_name().unwrap().to_string_lossy()
                )]
            } else {
                matchers
            };
            let mut positive = Vec::new();
            let mut negative = Vec::new();
            for matcher in matchers {
                if let Some(negated) = matcher.strip_prefix('!') {
                    if negated.is_empty() {
                        return Err(BedrockSchemaError::Data(format!(
                            "{}: empty negated matcher",
                            raw.id
                        )));
                    }
                    negative.push(negated.to_owned());
                } else {
                    positive.push(matcher);
                }
            }
            if positive.is_empty() {
                return Err(BedrockSchemaError::Data(format!(
                    "{}: matcher list has no positive glob",
                    raw.id
                )));
            }
            let pack_types = raw.detect.pack_type.into_vec();
            let scope_prefixes = scope_needles(&pack_types, &raw.detect.scope.into_vec());
            // Validate authored globs when compiling source definitions even
            // when runtime classification uses `scope_prefixes` instead.
            let _ = build_glob_set(&positive)?;
            definitions.push(PreparedDefinition {
                molang_context: raw.molang_context,
                id: raw.id,
                schema,
                positive,
                negative,
                scope_prefixes,
                extensions: raw.detect.file_extensions,
                content_paths: raw.detect.file_content,
                pack_types,
            });
        }
        // Without project pack-type context, `manifest.json` is the ordinary
        // Bedrock pack manifest. Prefer it over editor/client manifests that
        // share the same file name.
        definitions.sort_by(|a, b| (a.id != "manifest", &a.id).cmp(&(b.id != "manifest", &b.id)));
        Ok(PreparedDefinitions {
            numeric_key_order,
            definitions,
            file_type_meta,
            feature_presentation,
        })
    }

    #[cfg(any(test, feature = "compile"))]
    pub(crate) fn seed_prepared_definitions(
        inputs: PreparedDefinitions,
    ) -> Result<Self, BedrockSchemaError> {
        BUNDLED
            .get_or_init(|| Self::from_prepared_definitions(inputs))
            .as_ref()
            .map(Self::fresh)
            .map_err(Clone::clone)
    }

    /// A catalog of its own, not shared with [`Self::bundled`], for tests.
    #[cfg(test)]
    fn load_bundled() -> Result<Self, BedrockSchemaError> {
        Self::from_prepared_definitions(Self::prepare_definitions()?)
    }

    fn from_prepared_definitions(inputs: PreparedDefinitions) -> Result<Self, BedrockSchemaError> {
        let schemas = EmbeddedSchemas::bundled()?;
        let definitions = inputs
            .definitions
            .into_iter()
            .map(|raw| {
                Ok(Definition {
                    #[cfg(any(test, feature = "compile"))]
                    molang_context: raw.molang_context,
                    id: raw.id,
                    schema: raw.schema,
                    matchers: if raw.scope_prefixes.is_empty() {
                        Some(build_glob_set(&raw.positive)?)
                    } else {
                        None
                    },
                    negative_matchers: if raw.negative.is_empty() {
                        None
                    } else {
                        Some(build_glob_set(&raw.negative)?)
                    },
                    scope_prefixes: raw.scope_prefixes,
                    extensions: raw.extensions,
                    content_paths: raw.content_paths,
                    pack_types: raw.pack_types,
                })
            })
            .collect::<Result<Vec<_>, BedrockSchemaError>>()?;
        Ok(Self {
            classification_roots: None,
            classification_candidates: Arc::new(ClassificationCandidates::new(&definitions)),
            definitions: Arc::new(definitions),
            file_type_meta: Arc::new(inputs.file_type_meta),
            feature_presentation: Arc::new(inputs.feature_presentation),
            schemas,
            validators: Arc::new(Mutex::new(ValidatorCache::default())),
            #[cfg(test)]
            embedded_overrides: Arc::new(Mutex::new(HashMap::new())),
            #[cfg(any(test, feature = "compile"))]
            embedded_reachable: Arc::new(Mutex::new(HashMap::new())),
        })
    }

    /// Whether the active document's format version admits `schema`'s
    /// `x-salp-requires` `formatVersion` bound, for completion and hover.
    pub(super) fn admits_format(&self, schema: Schema<'_>) -> bool {
        self.schemas.context.admits_format(schema)
    }

    /// The live branch of a condition on the document's format version alone
    /// (`{"if": {"x-salp-requires": {"formatVersion": …}}, "then": …}`), the
    /// form for members that are unconstrained outside their versions:
    /// `Some` when `schema` has such a condition, holding the branch, if any.
    /// A chain of such conditions through `else` resolves to its live link.
    pub(super) fn format_branch<'s>(&self, schema: Schema<'s>) -> Option<Option<Schema<'s>>> {
        let mut branch = self.format_link(schema)?;
        while let Some(next) = branch.and_then(|link| self.format_link(link)) {
            branch = next;
        }
        Some(branch)
    }

    /// The names that fit where `schema` asks whether the owner has a name
    /// (`"if": {"$ref": "#/definitions/own"}`): the owner's when the context
    /// is at a place that says who that is, or any project's.
    pub(super) fn owner_branch<'s>(&self, schema: Schema<'s>) -> Option<Schema<'s>> {
        let known = self.knows_owner(schema.get("if")?, 0)?;
        schema.get(if known { "else" } else { "then" })
    }

    /// Whether Salp knows every owner whose names `schema` accepts, or `None`
    /// when it accepts names without one.
    fn knows_owner(&self, schema: Schema<'_>, depth: usize) -> Option<bool> {
        if let Some(query) = owned_reference(schema) {
            return Some(self.schemas.context.narrowed(&query).is_some());
        }
        if depth == MAX_OWNER_CONDITION_DEPTH {
            return None;
        }
        let referenced = schema
            .get("$ref")
            .and_then(Schema::as_str)
            .and_then(|reference| self.resolve_schema_ref("", reference))
            .map(|(_, _, referenced)| referenced);
        let branches = schema.get("anyOf").and_then(Schema::as_array);
        referenced
            .into_iter()
            .chain(branches.into_iter().flatten())
            .filter_map(|branch| self.knows_owner(branch, depth + 1))
            .reduce(|known, other| known && other)
    }

    /// How a format-bounded member reads in the active document's version:
    /// the bare reference a version chain or a directly bounded member
    /// (`{"x-salp-requires": …, "$ref": …}`, composed into `allOf`) resolves
    /// to, or absent. The bound is recorded as a read of the caller.
    fn bounded_member<'s>(&self, schema: Schema<'s>) -> Option<BoundedMember<'s>> {
        let bare = |node: Schema<'s>| {
            node.as_object()
                .is_some_and(|object| object.len() == 1 && object.contains_key("$ref"))
        };
        if let Some(branch) = self.format_branch(schema) {
            // Members beside the chain would be lost by reading only its link.
            let object = schema.as_object()?;
            let chain = ["if", "then", "else"]
                .into_iter()
                .filter(|keyword| object.contains_key(keyword))
                .count();
            if object.len() != chain {
                return None;
            }
            return match branch {
                None => Some(BoundedMember::Absent),
                Some(branch) => bare(branch).then_some(BoundedMember::Live(branch)),
            };
        }
        let object = schema.as_object()?;
        if object.len() != 2 {
            return None;
        }
        let requirement = crate::schema_keywords::format_requirement(schema)?;
        let all_of = schema.get("allOf")?.as_array()?;
        let only = all_of.first().filter(|_| all_of.len() == 1)?;
        if !bare(only) {
            return None;
        }
        Some(if self.schemas.context.admits_requirement(requirement) {
            BoundedMember::Live(only)
        } else {
            BoundedMember::Absent
        })
    }

    fn format_link<'s>(&self, schema: Schema<'s>) -> Option<Option<Schema<'s>>> {
        let condition = schema.get("if")?;
        let alone = |node: Option<Schema<'_>>| {
            node.and_then(Schema::as_object)
                .is_some_and(|object| object.len() == 1)
        };
        if !alone(Some(condition)) || !alone(condition.get("x-salp-requires")) {
            return None;
        }
        let requirement = crate::schema_keywords::format_requirement(condition)?;
        Some(
            schema.get(if self.schemas.context.admits_requirement(requirement) {
                "then"
            } else {
                "else"
            }),
        )
    }

    /// [`schema_condition_matches`] for completion and hover: a condition
    /// the document's format version excludes never matches.
    pub(super) fn condition_matches<'v, I: JsonRead<'v>>(
        &self,
        condition: Schema<'_>,
        instance: Option<I>,
    ) -> Option<bool> {
        if !self.admits_format(condition) {
            return Some(false);
        }
        if let Some(known) = self.knows_owner(condition, 0) {
            // `else` holds the owner's names, `then` the project's.
            return Some(!known);
        }
        schema_condition_matches(condition, instance)
    }

    fn with_schema_context(&self, context: &BedrockValidationContext) -> Self {
        Self {
            classification_roots: self.classification_roots.clone(),
            definitions: Arc::clone(&self.definitions),
            classification_candidates: Arc::clone(&self.classification_candidates),
            file_type_meta: Arc::clone(&self.file_type_meta),
            feature_presentation: Arc::clone(&self.feature_presentation),
            schemas: (*context.schemas.0).clone(),
            validators: Arc::clone(&self.validators),
            #[cfg(test)]
            embedded_overrides: Arc::clone(&self.embedded_overrides),
            #[cfg(any(test, feature = "compile"))]
            embedded_reachable: Arc::clone(&self.embedded_reachable),
        }
    }

    /// The stored key of the document `document` names from `base`.
    fn reference_document(&self, base: &str, document: &str) -> Option<&str> {
        if document.is_empty() {
            return self.schemas.document_key(base);
        }
        REFERENCE_KEY.with_borrow_mut(|key| {
            resolve_schema_reference_into(base, document, key);
            self.schemas.document_key(key)
        })
    }

    /// The document and node `reference` names from `base`: the target's
    /// stored key, which later references resolve against, its identity and
    /// the node. Nothing here allocates.
    fn resolve_schema_ref(&self, base: &str, reference: &str) -> Option<(&str, RefId, Schema<'_>)> {
        let (document, fragment) = reference.split_once('#').unwrap_or((reference, ""));
        let key = self.reference_document(base, document)?;
        let referenced = self.schemas.fragment(key, fragment, false).ok()??;
        Some((key, (key.as_ptr() as usize, referenced.id()), referenced))
    }

    fn schema_property(
        &self,
        name: &str,
        schema: Schema<'_>,
        schema_path: &str,
    ) -> BedrockSchemaProperty {
        self.schema_property_with_shape(name, schema, schema_path, false)
    }

    fn schema_property_with_shape(
        &self,
        name: &str,
        schema: Schema<'_>,
        schema_path: &str,
        recursive: bool,
    ) -> BedrockSchemaProperty {
        Arc::unwrap_or_clone(self.schema_property_arc_with_shape(
            name,
            schema,
            schema_path,
            recursive,
        ))
    }

    fn schema_property_arc_with_shape(
        &self,
        name: &str,
        schema: Schema<'_>,
        schema_path: &str,
        recursive: bool,
    ) -> Arc<BedrockSchemaProperty> {
        self.schema_property_arc_with_shape_mode(name, schema, schema_path, recursive, true)
    }

    fn schema_property_arc_with_shape_mode(
        &self,
        name: &str,
        schema: Schema<'_>,
        schema_path: &str,
        recursive: bool,
        full: bool,
    ) -> Arc<BedrockSchemaProperty> {
        let mut shape_budget = if recursive {
            MAX_RECURSIVE_SCHEMA_SHAPE_NODES
        } else {
            0
        };
        self.schema_property_arc_depth_checked_mode(
            name,
            schema,
            schema_path,
            0,
            &mut HashSet::new(),
            &mut shape_budget,
            None,
            full,
        )
    }

    fn compute_shallow_property_arc(
        &self,
        name: &str,
        schema: Schema<'_>,
        schema_path: &str,
        full: bool,
    ) -> Arc<BedrockSchemaProperty> {
        match self.bounded_member(schema) {
            Some(BoundedMember::Live(live)) => self.schema_property_arc_depth_checked_mode(
                name,
                live,
                schema_path,
                0,
                &mut HashSet::new(),
                &mut 0,
                None,
                full,
            ),
            Some(BoundedMember::Absent) => {
                let mut property = SchemaMetadata::default().into_property(name);
                property.do_not_suggest = true;
                Arc::new(property)
            }
            None if full => Arc::new(self.schema_property_uncached(
                name,
                schema,
                schema_path,
                0,
                &mut HashSet::new(),
                &mut 0,
                None,
            )),
            None => Arc::new(self.schema_completion_property_uncached(name, schema, schema_path)),
        }
    }

    #[cfg(test)]
    fn schema_property_depth(
        &self,
        name: &str,
        schema: Schema<'_>,
        schema_path: &str,
        depth: usize,
        visited: &mut Visited,
        shape_budget: &mut usize,
    ) -> BedrockSchemaProperty {
        Arc::unwrap_or_clone(self.schema_property_arc_depth_checked(
            name,
            schema,
            schema_path,
            depth,
            visited,
            shape_budget,
            None,
        ))
    }

    #[allow(clippy::too_many_arguments)]
    fn schema_property_depth_checked(
        &self,
        name: &str,
        schema: Schema<'_>,
        schema_path: &str,
        depth: usize,
        visited: &mut Visited,
        shape_budget: &mut usize,
        checkpoint: Option<&dyn Fn()>,
    ) -> BedrockSchemaProperty {
        Arc::unwrap_or_clone(self.schema_property_arc_depth_checked(
            name,
            schema,
            schema_path,
            depth,
            visited,
            shape_budget,
            checkpoint,
        ))
    }

    #[allow(clippy::too_many_arguments)]
    fn schema_property_arc_depth_checked(
        &self,
        name: &str,
        schema: Schema<'_>,
        schema_path: &str,
        depth: usize,
        visited: &mut Visited,
        shape_budget: &mut usize,
        checkpoint: Option<&dyn Fn()>,
    ) -> Arc<BedrockSchemaProperty> {
        self.schema_property_arc_depth_checked_mode(
            name,
            schema,
            schema_path,
            depth,
            visited,
            shape_budget,
            checkpoint,
            true,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn schema_property_arc_depth_checked_mode(
        &self,
        name: &str,
        schema: Schema<'_>,
        schema_path: &str,
        depth: usize,
        visited: &mut Visited,
        shape_budget: &mut usize,
        checkpoint: Option<&dyn Fn()>,
        full: bool,
    ) -> Arc<BedrockSchemaProperty> {
        if let Some(checkpoint) = checkpoint {
            checkpoint();
        }
        // A shallow property behind a bare reference is the same in every
        // context that answers its recorded reads alike; component catalogs
        // list hundreds of them. So is a member that format-version bounds
        // select, so that a hit skips walking its bounds. Bundled references
        // are absolute, so the node names what it reads as, and the record
        // lives in a table on the chunk that holds the node, sorted by its
        // position.
        let shallow = depth == 0 && *shape_budget == 0 && self.schemas.overrides.is_empty();
        // Only shared nodes hold records, so a node is looked up by its
        // position first: a probe of the sorted table costs less than
        // deciding whether the node is shareable, which only a miss needs.
        // What a place narrows is of no use to another.
        let position = (shallow && self.schemas.context.place.is_none())
            .then(|| schema.position())
            .filter(|(chunk, _)| chunk.is_bundled())
            .map(|(chunk, at)| (chunk as *const schema_ir::Chunk as usize, at));
        if let Some(key) = position {
            let table = self.schemas.shallow_properties.lock().unwrap();
            // Equal nodes are shared, so several names can hold one.
            let hit = shallow_slots(&table, key).find(|slot| {
                (!full || slot.full)
                    && slot.record.value.name == name
                    && self.schemas.answers_alike(&slot.record)
            });
            if let Some(slot) = hit {
                record_reads(&slot.record.reads);
                return Arc::clone(&slot.record.value);
            }
        }
        let node = position.filter(|_| is_shared_property_node(schema));
        let (property, reads) = recording_reads(|| match self.bounded_member(schema) {
            // A bounded member reads as its live link, which a bare reference
            // shares with every list naming it.
            Some(BoundedMember::Live(live)) => self.schema_property_arc_depth_checked_mode(
                name,
                live,
                schema_path,
                depth,
                visited,
                shape_budget,
                checkpoint,
                full,
            ),
            // A version that lacks the member has nothing to describe.
            Some(BoundedMember::Absent) => {
                let mut property = SchemaMetadata::default().into_property(name);
                property.do_not_suggest = true;
                Arc::new(property)
            }
            None if full || !shallow => Arc::new(self.schema_property_uncached(
                name,
                schema,
                schema_path,
                depth,
                visited,
                shape_budget,
                checkpoint,
            )),
            None => Arc::new(self.schema_completion_property_uncached(name, schema, schema_path)),
        });
        if let Some((chunk, at)) = node {
            let record = Shared {
                base: self.schemas.base,
                reads: reads.into(),
                value: Arc::clone(&property),
            };
            let mut table = self.schemas.shallow_properties.lock().unwrap();
            if table.len() >= MAX_SHALLOW_PROPERTIES {
                table.clear();
            }
            let start = table.partition_point(|slot| (slot.chunk, slot.at) < (chunk, at));
            let end = start + shallow_slots(&table[start..], (chunk, at)).count();
            // Replace this name's record from another context, else add one. A
            // full record serves completion too, for as long as it counts.
            match (start..end).find(|&slot| table[slot].record.value.name == name) {
                Some(slot) => {
                    if full || !table[slot].full || !self.schemas.answers_alike(&table[slot].record)
                    {
                        table[slot].full = full;
                        table[slot].record = record;
                    }
                }
                None => table.insert(
                    end,
                    ShallowSlot {
                        chunk,
                        at,
                        full,
                        record,
                    },
                ),
            }
        }
        property
    }

    fn schema_completion_property_uncached(
        &self,
        name: &str,
        schema: Schema<'_>,
        schema_path: &str,
    ) -> BedrockSchemaProperty {
        let mut metadata = CompletionPropertyMetadata::default();
        self.collect_schema_metadata(schema, schema_path, &mut HashSet::new(), &mut metadata);
        let mut property = metadata.into_property(name);
        if matches!(self.format_branch(schema), Some(None)) {
            property.do_not_suggest = true;
        }
        if !property.types.iter().any(|kind| kind == "object")
            && self.schema_is_objectish(schema, schema_path, &mut HashSet::new())
        {
            property.types.push("object".to_owned());
        }
        property
    }

    #[allow(clippy::too_many_arguments)]
    fn schema_property_uncached(
        &self,
        name: &str,
        schema: Schema<'_>,
        schema_path: &str,
        depth: usize,
        visited: &mut Visited,
        shape_budget: &mut usize,
        checkpoint: Option<&dyn Fn()>,
    ) -> BedrockSchemaProperty {
        let mut metadata = SchemaMetadata::default();
        self.collect_schema_metadata(schema, schema_path, &mut HashSet::new(), &mut metadata);
        let mut property = metadata.into_property(name);
        // A member only its format versions define is not offered elsewhere.
        if matches!(self.format_branch(schema), Some(None)) {
            property.do_not_suggest = true;
        }
        self.collect_embedded_language_rules(
            schema,
            schema_path,
            &mut HashSet::new(),
            &mut property.embedded_languages,
        );
        property.reference = self.schema_reference(schema, schema_path, &mut HashSet::new());
        let objectish = self.schema_is_objectish(schema, schema_path, &mut HashSet::new());
        if objectish {
            if !property.types.iter().any(|kind| kind == "object") {
                property.types.push("object".to_owned());
            }
            property.dynamic = self.dynamic_properties_for_schema(schema, schema_path);
        }
        if *shape_budget == 0 && depth == 0 && property.items.is_none() {
            // Shallow models still describe array items (types, values,
            // constraints, embedded languages) so editors can render and add
            // list entries without a recursive request.
            let mut item_schemas = Vec::new();
            self.collect_item_schemas(schema, schema_path, &mut HashSet::new(), &mut item_schemas);
            for (item, item_path) in item_schemas {
                let item = self.schema_property_depth_checked(
                    "[]",
                    item,
                    &item_path,
                    depth + 1,
                    &mut HashSet::new(),
                    &mut 0,
                    checkpoint,
                );
                match property.items.as_mut() {
                    Some(existing) => merge_schema_property_value(existing, item),
                    None => property.items = Some(Box::new(item)),
                }
            }
        }
        // Entity component schemas contain large, mutually-referenced
        // unions. Keep recursive editor metadata bounded so requesting
        // the complete component catalog remains interactive.
        self.collect_recursive_schema_shape(
            schema,
            schema_path,
            depth,
            visited,
            &mut property,
            shape_budget,
            checkpoint,
        );
        property
    }

    /// Item schemas of an array-valued schema: direct `items` (or the first
    /// tuple item), followed through `$ref` and combinators.
    fn collect_item_schemas<'s>(
        &'s self,
        schema: Schema<'s>,
        schema_path: &str,
        visited: &mut Visited,
        out: &mut Vec<(Schema<'s>, String)>,
    ) {
        if !self.admits_format(schema) {
            return;
        }
        if let Some(items) = schema.get("items") {
            let item = match items.as_array() {
                Some(tuple) => tuple.first(),
                None => Some(items),
            };
            if let Some(item) = item.filter(|item| item.is_object()) {
                out.push((item, schema_path.to_owned()));
            }
        }
        if let Some(reference) = schema.get("$ref").and_then(Schema::as_str) {
            if let Some((reference_path, reference_id, referenced)) =
                self.resolve_schema_ref(schema_path, reference)
            {
                if visited.insert((reference_id, WHOLE)) {
                    self.collect_item_schemas(referenced, reference_path, visited, out);
                }
            }
        }
        for keyword in ["allOf", "anyOf", "oneOf"] {
            for branch in schema
                .get(keyword)
                .and_then(Schema::as_array)
                .into_iter()
                .flatten()
            {
                self.collect_item_schemas(branch, schema_path, visited, out);
            }
        }
    }

    /// The first `x-salp-reference` that applies to this value, following
    /// references and combinators the same way as embedded-language rules.
    fn schema_reference(
        &self,
        schema: Schema<'_>,
        schema_path: &str,
        visited: &mut Visited,
    ) -> Option<BedrockSchemaReference> {
        if let Some(found) = schema
            .get("x-salp-reference")
            .and_then(|spec| crate::IndexQuery::deserialize(spec).ok())
            .filter(|query| !query.kind.is_empty() && !query.key.is_empty())
            .map(|query| BedrockSchemaReference {
                kind: query.kind,
                key: query.key,
                scope: if query.scope == crate::schema_keywords::QueryScope::Document {
                    "document".to_owned()
                } else {
                    "project".to_owned()
                },
            })
        {
            return Some(found);
        }
        if let Some(reference) = schema.get("$ref").and_then(Schema::as_str) {
            if let Some((reference_path, reference_id, referenced)) =
                self.resolve_schema_ref(schema_path, reference)
            {
                if visited.insert((reference_id, WHOLE)) {
                    if let Some(found) = self.schema_reference(referenced, reference_path, visited)
                    {
                        return Some(found);
                    }
                }
            }
        }
        ["allOf", "anyOf", "oneOf"]
            .into_iter()
            .find_map(|keyword| {
                schema
                    .get(keyword)
                    .and_then(Schema::as_array)
                    .into_iter()
                    .flatten()
                    .find_map(|branch| self.schema_reference(branch, schema_path, visited))
            })
            .or_else(|| self.schema_reference(self.owner_branch(schema)?, schema_path, visited))
    }

    fn collect_embedded_language_rules(
        &self,
        schema: Schema<'_>,
        schema_path: &str,
        visited: &mut Visited,
        rules: &mut Vec<BedrockEmbeddedLanguage>,
    ) {
        if let Ok(Some((language, options))) = embedded_language_annotation(schema) {
            let language = match language {
                EmbeddedLanguageKind::Molang => "molang",
                EmbeddedLanguageKind::Mcfunction => "mcfunction",
            };
            let rule = BedrockEmbeddedLanguage {
                language: language.to_owned(),
                starts_with: options.activation.starts_with,
                not_starts_with: options.activation.not_starts_with,
                leading_slash: options.leading_slash,
            };
            if !rules.iter().any(|existing| existing == &rule) {
                rules.push(rule);
            }
        }
        if let Some(reference) = schema.get("$ref").and_then(Schema::as_str) {
            if let Some((reference_path, reference_id, referenced)) =
                self.resolve_schema_ref(schema_path, reference)
            {
                if visited.insert((reference_id, WHOLE)) {
                    self.collect_embedded_language_rules(
                        referenced,
                        reference_path,
                        visited,
                        rules,
                    );
                }
            }
        }
        for keyword in ["allOf", "anyOf", "oneOf"] {
            for branch in schema
                .get(keyword)
                .and_then(Schema::as_array)
                .into_iter()
                .flatten()
            {
                self.collect_embedded_language_rules(branch, schema_path, visited, rules);
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn collect_recursive_schema_shape(
        &self,
        schema: Schema<'_>,
        schema_path: &str,
        depth: usize,
        visited: &mut Visited,
        property: &mut BedrockSchemaProperty,
        budget: &mut usize,
        checkpoint: Option<&dyn Fn()>,
    ) {
        if let Some(checkpoint) = checkpoint {
            checkpoint();
        }
        if *budget == 0 || !self.admits_format(schema) {
            return;
        }
        // Count depth-limited leaves too; every descendant shares this budget.
        *budget -= 1;
        if depth >= MAX_RECURSIVE_SCHEMA_SHAPE_DEPTH {
            return;
        }
        let required = schema
            .get("required")
            .and_then(Schema::as_array)
            .into_iter()
            .flatten()
            .filter_map(Schema::as_str)
            .collect::<HashSet<_>>();
        if let Some(children) = schema.get("properties").and_then(Schema::as_object) {
            for (name, child_schema) in children {
                if *budget == 0 {
                    break;
                }
                let mut child_visited = HashSet::new();
                let mut child = self.schema_property_depth_checked(
                    name,
                    child_schema,
                    schema_path,
                    depth + 1,
                    &mut child_visited,
                    budget,
                    checkpoint,
                );
                child.required = required.contains(name);
                merge_schema_property(&mut property.properties, child);
            }
        }
        if let Some(items) = schema.get("items").filter(|_| *budget > 0) {
            let item = match items.as_array() {
                Some(tuple) => tuple.first(),
                None => Some(items),
            };
            if let Some(item) = item {
                let mut item_visited = HashSet::new();
                let child = self.schema_property_depth_checked(
                    "[]",
                    item,
                    schema_path,
                    depth + 1,
                    &mut item_visited,
                    budget,
                    checkpoint,
                );
                property.items = Some(Box::new(child));
            }
        }
        if let Some(reference) = schema.get("$ref").and_then(Schema::as_str) {
            if let Some((reference_path, reference_id, referenced)) =
                self.resolve_schema_ref(schema_path, reference)
            {
                if visited.insert((reference_id, WHOLE)) {
                    self.collect_recursive_schema_shape(
                        referenced,
                        reference_path,
                        depth + 1,
                        visited,
                        property,
                        budget,
                        checkpoint,
                    );
                }
            }
        }
        for keyword in ["allOf", "anyOf", "oneOf"] {
            for branch in schema
                .get(keyword)
                .and_then(Schema::as_array)
                .into_iter()
                .flatten()
            {
                let mut branch_visited = HashSet::new();
                self.collect_recursive_schema_shape(
                    branch,
                    schema_path,
                    depth + 1,
                    &mut branch_visited,
                    property,
                    budget,
                    checkpoint,
                );
            }
        }
        if let Some(Some(branch)) = self.format_branch(schema) {
            self.collect_recursive_schema_shape(
                branch,
                schema_path,
                depth + 1,
                &mut HashSet::new(),
                property,
                budget,
                checkpoint,
            );
        }
    }

    fn schema_is_objectish(
        &self,
        schema: Schema<'_>,
        schema_path: &str,
        visited: &mut Visited,
    ) -> bool {
        if schema.get("type").is_some_and(|value| match value.kind() {
            Kind::String(kind) => kind == "object",
            Kind::Array(kinds) => kinds.iter().any(|kind| kind.as_str() == Some("object")),
            _ => false,
        }) {
            return true;
        }
        if [
            "properties",
            "patternProperties",
            "additionalProperties",
            "propertyNames",
            "required",
            "minProperties",
            "maxProperties",
        ]
        .iter()
        .any(|keyword| schema.get(keyword).is_some())
        {
            return true;
        }
        if let Some(reference) = schema.get("$ref").and_then(Schema::as_str) {
            if let Some((reference_path, reference_id, referenced)) =
                self.resolve_schema_ref(schema_path, reference)
            {
                if visited.insert((reference_id, WHOLE))
                    && self.schema_is_objectish(referenced, reference_path, visited)
                {
                    return true;
                }
            }
        }
        ["allOf", "anyOf", "oneOf"].iter().any(|keyword| {
            schema
                .get(keyword)
                .and_then(Schema::as_array)
                .into_iter()
                .flatten()
                .any(|branch| self.schema_is_objectish(branch, schema_path, visited))
        })
    }

    fn dynamic_properties_for_schema(
        &self,
        schema: Schema<'_>,
        schema_path: &str,
    ) -> Option<BedrockDynamicProperty> {
        let mut metadata = BedrockDynamicProperty::default();
        let mut found = traversal::DynamicKeys::default();
        self.collect_schema_dynamic_properties(
            schema,
            schema_path,
            None::<&Value>,
            &mut HashSet::new(),
            &mut metadata,
            &mut found,
        );
        if !found.any {
            return None;
        }
        metadata.key_patterns.sort();
        metadata.key_patterns.dedup();
        metadata.property_name_patterns.sort();
        metadata.property_name_patterns.dedup();
        metadata.property_name_values.sort();
        metadata.property_name_values.dedup();
        metadata.value_types.sort();
        metadata.value_types.dedup();
        metadata.values.sort();
        metadata.values.dedup();
        dedup_json_values(&mut metadata.value_literals);
        Some(metadata)
    }

    fn collect_schema_metadata<S: SchemaMetadataSink>(
        &self,
        schema: Schema<'_>,
        schema_path: &str,
        visited: &mut Visited,
        sink: &mut S,
    ) {
        let request = sink.request();
        // A property the document's format version excludes is not offered;
        // excluded branches below are skipped rather than hiding it.
        if !self.admits_format(schema) {
            if request.flags {
                sink.record_field(SchemaMetadataField::DoNotSuggest(true));
            }
            return;
        }
        if request.title {
            if let Some(value) = schema.get("title").and_then(Schema::as_str) {
                sink.record_field(SchemaMetadataField::Title(value));
            }
        }
        if request.description {
            if let Some(value) = schema.get("description").and_then(Schema::as_str) {
                sink.record_field(SchemaMetadataField::Description(value));
            }
        }
        if request.markdown_description {
            if let Some(value) = schema.get("markdownDescription").and_then(Schema::as_str) {
                sink.record_field(SchemaMetadataField::MarkdownDescription(value));
            }
        }
        if request.types {
            if let Some(value) = schema.get("type") {
                match value.kind() {
                    Kind::String(value) => {
                        sink.record_field(SchemaMetadataField::Type(value));
                    }
                    Kind::Array(values) => {
                        for value in values.iter().filter_map(Schema::as_str) {
                            sink.record_field(SchemaMetadataField::Type(value));
                        }
                    }
                    _ => {}
                }
            }
        }
        if request.defaults {
            if let Some(value) = schema.get("default") {
                sink.record_field(SchemaMetadataField::Default(value));
            }
        }
        if request.snippets {
            for value in schema
                .get("defaultSnippets")
                .and_then(Schema::as_array)
                .into_iter()
                .flatten()
            {
                sink.record_field(SchemaMetadataField::DefaultSnippet(
                    value.get("body").unwrap_or(value),
                ));
            }
        }
        if request.examples {
            for value in schema
                .get("examples")
                .and_then(Schema::as_array)
                .into_iter()
                .flatten()
            {
                sink.record_field(SchemaMetadataField::Example(value));
            }
        }
        if request.constraints {
            sink.record_field(SchemaMetadataField::Constraints(schema));
        }
        if request.flags {
            sink.record_field(SchemaMetadataField::Deprecated(
                schema
                    .get("deprecated")
                    .and_then(Schema::as_bool)
                    .unwrap_or(false)
                    || schema.get("deprecationMessage").is_some(),
            ));
            sink.record_field(SchemaMetadataField::DoNotSuggest(
                schema
                    .get("doNotSuggest")
                    .and_then(Schema::as_bool)
                    .unwrap_or(false),
            ));
            sink.record_field(SchemaMetadataField::ReadOnly(
                schema
                    .get("readOnly")
                    .and_then(Schema::as_bool)
                    .unwrap_or(false),
            ));
        }
        if request.sort_text {
            if let Some(value) = schema.get("suggestSortText").and_then(Schema::as_str) {
                sink.record_field(SchemaMetadataField::SortText(value));
            }
        }
        if request.values && sink.wants_values() {
            let enum_descriptions = schema
                .get("markdownEnumDescriptions")
                .and_then(Schema::as_array)
                .or_else(|| schema.get("enumDescriptions").and_then(Schema::as_array));
            let enum_description = schema.get("description").filter(|node| node.is_string());
            for (index, value) in schema
                .get("enum")
                .and_then(Schema::as_array)
                .into_iter()
                .flatten()
                .enumerate()
            {
                let description = enum_descriptions
                    .and_then(|descriptions| descriptions.get(index))
                    .filter(|node| node.is_string())
                    .or(enum_description);
                sink.record_value(
                    MetadataValue::Node(value),
                    description.map(MetadataValue::Node),
                    false,
                );
                if !sink.wants_values() {
                    break;
                }
            }
            if sink.wants_values() {
                if let Some(value) = schema.get("const") {
                    sink.record_value(
                        MetadataValue::Node(value),
                        enum_description.map(MetadataValue::Node),
                        true,
                    );
                }
            }
            if sink.wants_values() {
                let set = if sink.wants_descriptions() {
                    self.value_set_at(schema)
                } else {
                    self.value_names_at(schema)
                        .map(|values| (values, Default::default()))
                };
                if let Some((values, descriptions)) = set {
                    sink.record_value_set(&values, &descriptions);
                }
            }
        }
        if sink.is_complete() {
            return;
        }
        if let Some(reference) = schema.get("$ref").and_then(Schema::as_str) {
            if let Some((reference_path, reference_id, referenced)) =
                self.resolve_schema_ref(schema_path, reference)
            {
                if self.admits_format(referenced) && visited.insert((reference_id, WHOLE)) {
                    self.collect_schema_metadata(referenced, reference_path, visited, sink);
                }
            }
        }
        if sink.is_complete() {
            return;
        }
        for keyword in ["allOf", "anyOf", "oneOf"] {
            let branches = || {
                schema
                    .get(keyword)
                    .and_then(Schema::as_array)
                    .into_iter()
                    .flatten()
                    .filter(|branch| self.admits_format(*branch))
            };
            let hidden = |branch: &Schema<'_>| {
                branch.get("doNotSuggest").and_then(Schema::as_bool) == Some(true)
            };
            // An alternative can be accepted without being offered. Its
            // siblings still are, so the flag must not reach the value. It
            // does if it's all there is, as for components of older versions.
            let mut others_offered = None;
            for branch in branches().filter(|branch| {
                keyword == "allOf"
                    || !hidden(branch)
                    || !*others_offered
                        .get_or_insert_with(|| branches().any(|branch| !hidden(&branch)))
            }) {
                self.collect_schema_metadata(branch, schema_path, visited, sink);
                if sink.is_complete() {
                    return;
                }
            }
        }
        if let Some(Some(branch)) = self.format_branch(schema) {
            self.collect_schema_metadata(branch, schema_path, visited, sink);
        }
        if let Some(branch) = self.owner_branch(schema) {
            self.collect_schema_metadata(branch, schema_path, visited, sink);
        }
    }
}

fn merge_schema_property(
    properties: &mut Vec<BedrockSchemaProperty>,
    incoming: BedrockSchemaProperty,
) {
    let Some(existing) = properties
        .iter_mut()
        .find(|property| property.name == incoming.name)
    else {
        properties.push(incoming);
        return;
    };
    merge_schema_property_value(existing, incoming);
}

fn merge_schema_property_value(
    existing: &mut BedrockSchemaProperty,
    incoming: BedrockSchemaProperty,
) {
    existing.required |= incoming.required;
    if existing.title.is_none() {
        existing.title = incoming.title;
    }
    if existing.description.is_none() {
        existing.description = incoming.description;
    }
    if existing.markdown_description.is_none() {
        existing.markdown_description = incoming.markdown_description;
    }
    if existing.default.is_none() {
        existing.default = incoming.default;
    }
    existing.types.extend(incoming.types);
    existing.types.sort();
    existing.types.dedup();
    existing.default_snippets.extend(incoming.default_snippets);
    existing.value_options.extend(incoming.value_options);
    for child in incoming.properties {
        merge_schema_property(&mut existing.properties, child);
    }
    match (existing.items.as_mut(), incoming.items) {
        (Some(existing_item), Some(incoming_item)) => {
            merge_schema_property_value(existing_item, *incoming_item);
        }
        (None, Some(incoming_item)) => {
            existing.items = Some(incoming_item);
        }
        _ => {}
    }
    if existing.dynamic.is_none() {
        existing.dynamic = incoming.dynamic;
    }
    for rule in incoming.embedded_languages {
        if !existing.embedded_languages.contains(&rule) {
            existing.embedded_languages.push(rule);
        }
    }
    if existing.reference.is_none() {
        existing.reference = incoming.reference;
    }
    existing.constraints.merge(incoming.constraints);
    for example in incoming.examples {
        if !existing.examples.contains(&example) {
            existing.examples.push(example);
        }
    }
}

/// Root schemas that dispatch on literal `format_version` values (the entity
/// `beta` branch) carry `allOf` branches that cannot apply to a document of
/// another version. Keep the shared constraints and the matching branches so
/// the validator compiles only those. Numeric ranges use `x-salp-requires`
/// `formatVersion` instead, which the validator checks itself.
/// Editor-package conditional references are predicates for sibling branches,
/// rather than unconditional constraints on the containing instance.
fn specialize_format_version_schema(
    schema: &SchemaArc,
    instance: salp_json::JsonNode<'_>,
) -> SchemaArc {
    let Some(version) = instance
        .get("format_version")
        .and_then(salp_json::JsonNode::as_str)
    else {
        return schema.clone();
    };
    let root = schema.get();
    let (Some(object), Some(branches)) = (
        root.as_object(),
        root.get("allOf").and_then(Schema::as_array),
    ) else {
        return schema.clone();
    };
    let applies = |branch: Schema<'_>| {
        let Some(condition) = branch.get("if") else {
            return true;
        };
        let Some(constraint) = condition.pointer("/properties/format_version") else {
            return true;
        };
        if let Some(expected) = constraint.get("const").and_then(Schema::as_str) {
            return expected == version;
        }
        if let Some(expected) = constraint.get("enum").and_then(Schema::as_array) {
            return expected.contains_str(version);
        }
        true
    };
    if branches.iter().all(applies) {
        return schema.clone();
    }
    let mut links = vec![Arc::clone(schema.chunk())];
    links.extend(schema.chunk().links().iter().take(2).cloned());
    let mut builder = schema_ir::Builder::new(links);
    let kept: Vec<_> = branches
        .iter()
        .filter(|branch| applies(*branch))
        .map(|branch| builder.import(branch))
        .collect();
    let mut members: Vec<(schema_ir::Word, schema_ir::Word)> = (0..object.len())
        .map(|member| {
            let (key, value) = object.member(member).expect("in range");
            let key_word = builder.import(object.key_node(member));
            (
                key_word,
                if key == "allOf" {
                    schema_ir::NULL
                } else {
                    builder.import(value)
                },
            )
        })
        .collect();
    let position = object.position("allOf").expect("allOf is a member");
    // JSON Schema requires allOf to contain at least one schema. An unmatched
    // version should produce instance diagnostics, not a schema compilation
    // error. As `serde_json::Map::remove`, the last member takes its place.
    if kept.is_empty() {
        members.swap_remove(position);
    } else {
        members[position].1 = builder.array(kept);
    }
    let word = builder.object(members, false);
    SchemaArc::new(Arc::new(builder.finish()), word)
}

use salp_json::JsonRead;

fn schema_condition_matches<'v, I: JsonRead<'v>>(
    schema: Schema<'_>,
    instance: Option<I>,
) -> Option<bool> {
    if schema.as_bool() == Some(true)
        || schema.as_object().is_some_and(|object| {
            object.is_empty()
                || (object.contains_key("x-salp-requires") && !object.contains_key("not"))
        })
    {
        return Some(true);
    }
    if schema.as_bool() == Some(false)
        || schema
            .get("not")
            .is_some_and(|value| value.as_object().is_some_and(schema_ir::Object::is_empty))
    {
        return Some(false);
    }
    let instance = instance?;
    // Only what members there are.
    if let Some(required) = schema
        .get("required")
        .and_then(Schema::as_array)
        .filter(|_| instance.is_object() && schema.as_object().is_some_and(|it| it.len() == 1))
    {
        return Some(
            required
                .iter()
                .filter_map(Schema::as_str)
                .all(|name| instance.get(name).is_some()),
        );
    }
    let properties = schema.get("properties")?.as_object()?;
    let mut known = false;
    for (name, condition) in properties {
        let value = instance.get(name)?;
        known = true;
        if let Some(range) = condition.get("x-salp-version") {
            if crate::schema_keywords::version_range_matches(&range.to_value(), value.as_str()?)
                == Some(false)
            {
                return Some(false);
            }
        }
        if let Some(values) = condition.get("enum").and_then(Schema::as_array) {
            if !values
                .iter()
                .any(|expected| schema_ir::instance_equals(value, expected))
            {
                return Some(false);
            }
        }
        if let Some(expected) = condition.get("const") {
            if !schema_ir::instance_equals(value, expected) {
                return Some(false);
            }
        }
    }
    known.then_some(true)
}

fn json_type_matches<'v>(kind: &str, instance: impl JsonRead<'v>) -> bool {
    match kind {
        "null" => instance.is_null(),
        "boolean" => instance.is_boolean(),
        "object" => instance.is_object(),
        "array" => instance.is_array(),
        "number" => instance.is_number(),
        "integer" => instance.is_integer(),
        "string" => instance.is_string(),
        _ => true,
    }
}

struct CompletionValueMetadataBuilder<'c> {
    options: CompletionValueOptionsBuilder<'c>,
    sets: Vec<CompletionValueSet>,
    property_description: Option<String>,
    types: BTreeSet<String>,
}

impl<'c> CompletionValueMetadataBuilder<'c> {
    fn new(schemas: &'c EmbeddedSchemas) -> Self {
        Self {
            options: CompletionValueOptionsBuilder::new(schemas),
            sets: Vec::new(),
            property_description: None,
            types: BTreeSet::new(),
        }
    }

    fn finish(self) -> CompletionValueMetadata {
        CompletionValueMetadata {
            options: Arc::new(self.options.finish()),
            sets: self.sets,
            property_description: self.property_description,
            types: self.types.into_iter().collect(),
        }
    }
}

impl SchemaMetadataSink for CompletionValueMetadataBuilder<'_> {
    fn request(&self) -> SchemaMetadataRequest {
        SchemaMetadataRequest::value_completion()
    }

    fn record_field(&mut self, field: SchemaMetadataField<'_>) {
        match field {
            SchemaMetadataField::Description(value) if self.property_description.is_none() => {
                self.property_description = Some(value.to_owned());
            }
            SchemaMetadataField::Type(value) => {
                self.types.insert(value.to_owned());
            }
            SchemaMetadataField::Default(value)
            | SchemaMetadataField::DefaultSnippet(value)
            | SchemaMetadataField::Example(value) => {
                self.options.push(MetadataValue::Node(value), None)
            }
            _ => {}
        }
    }

    fn record_value(
        &mut self,
        value: MetadataValue<'_>,
        description: Option<MetadataValue<'_>>,
        _is_const: bool,
    ) {
        self.options.push(value, description);
    }

    fn record_value_set(
        &mut self,
        values: &Arc<Vec<String>>,
        descriptions: &Arc<BTreeMap<String, String>>,
    ) {
        if !self.sets.iter().any(|set| Arc::ptr_eq(&set.values, values)) {
            self.sets.push(CompletionValueSet {
                values: Arc::clone(values),
                descriptions: Arc::clone(descriptions),
            });
        }
    }
}

#[derive(Debug)]
struct CompletionDocumentationBuilder {
    target: BedrockCompletionTarget,
    title: Option<String>,
    description: Option<String>,
    markdown_description: Option<String>,
    value_description: Option<String>,
    value_found: bool,
    /// Unique allowed values collected during schema walk. Sorted in `finish`
    /// so public `BedrockCompletionDocumentation.allowed_values` stays ordered.
    allowed_values: salp_syntax::FastSet<String>,
}

impl CompletionDocumentationBuilder {
    fn new(target: BedrockCompletionTarget) -> Self {
        Self {
            target,
            title: None,
            description: None,
            markdown_description: None,
            value_description: None,
            value_found: false,
            allowed_values: HashSet::default(),
        }
    }

    fn finish(self) -> Option<BedrockCompletionDocumentation> {
        match self.target {
            BedrockCompletionTarget::Property { .. } => {
                let detail = self.title.or_else(|| self.description.clone());
                let documentation = self
                    .markdown_description
                    .or_else(|| self.description.clone());
                (detail.is_some() || documentation.is_some() || !self.allowed_values.is_empty())
                    .then_some(BedrockCompletionDocumentation {
                        detail,
                        documentation,
                        allowed_values: {
                            let mut values: Vec<_> = self.allowed_values.into_iter().collect();
                            // Values are unique, so an unstable sort orders them identically.
                            values.sort_unstable();
                            values
                        },
                    })
            }
            BedrockCompletionTarget::Value(_) => {
                let documentation = self.value_description.clone().or(self.description);
                self.value_found.then_some(BedrockCompletionDocumentation {
                    // Prefer the resolved reference source (`Item - BP/...`) as
                    // the completion title/detail when present.
                    detail: self.value_description.or(self.title),
                    documentation,
                    allowed_values: Vec::new(),
                })
            }
        }
    }
}

impl SchemaMetadataSink for CompletionDocumentationBuilder {
    fn request(&self) -> SchemaMetadataRequest {
        match self.target {
            BedrockCompletionTarget::Property { include_values, .. } => {
                SchemaMetadataRequest::property_documentation(include_values)
            }
            BedrockCompletionTarget::Value(_) => SchemaMetadataRequest::value_documentation(),
        }
    }

    fn record_field(&mut self, field: SchemaMetadataField<'_>) {
        match field {
            SchemaMetadataField::Title(value) if self.title.is_none() => {
                self.title = Some(value.to_owned());
            }
            SchemaMetadataField::Description(value) if self.description.is_none() => {
                self.description = Some(value.to_owned());
            }
            SchemaMetadataField::MarkdownDescription(value)
                if self.markdown_description.is_none() =>
            {
                self.markdown_description = Some(value.to_owned());
            }
            _ => {}
        }
    }

    fn record_value(
        &mut self,
        value: MetadataValue<'_>,
        description: Option<MetadataValue<'_>>,
        _is_const: bool,
    ) {
        if matches!(
            &self.target,
            BedrockCompletionTarget::Property {
                include_values: true,
                ..
            }
        ) {
            if let Some(value) = value.as_str() {
                // Allocate once per unique; duplicate emissions from ref walks
                // hit the contains check and skip ownership.
                if !self.allowed_values.contains(value) {
                    self.allowed_values.insert(value.to_owned());
                }
            }
            return;
        }
        let BedrockCompletionTarget::Value(label) = &self.target else {
            return;
        };
        if !value.displays_as(label) {
            return;
        }
        self.value_found = true;
        if self.value_description.is_none() {
            self.value_description = description
                .and_then(MetadataValue::as_str)
                .map(str::to_owned);
        }
    }

    fn record_value_set(
        &mut self,
        values: &Arc<Vec<String>>,
        descriptions: &Arc<BTreeMap<String, String>>,
    ) {
        if let BedrockCompletionTarget::Value(label) = &self.target {
            if !values.iter().any(|value| value == label) {
                return;
            }
            self.value_found = true;
            if self.value_description.is_none() {
                self.value_description = descriptions.get(label).cloned();
            }
            return;
        }
        if matches!(
            self.target,
            BedrockCompletionTarget::Property {
                include_values: true,
                ..
            }
        ) {
            // Only the unique strings matter here; skip the per-value JSON
            // wrapper and description lookup `record_value` would do.
            for value in values.iter() {
                if !self.allowed_values.contains(value.as_str()) {
                    self.allowed_values.insert(value.clone());
                }
            }
            return;
        }
        for value in values.iter() {
            self.record_value(
                MetadataValue::Text(value),
                descriptions
                    .get(value)
                    .map(|description| MetadataValue::Text(description)),
                false,
            );
        }
    }

    fn is_complete(&self) -> bool {
        match self.target {
            BedrockCompletionTarget::Property { include_values, .. } => {
                !include_values
                    && self.title.is_some()
                    && self.description.is_some()
                    && self.markdown_description.is_some()
            }
            BedrockCompletionTarget::Value(_) => {
                self.value_found && self.value_description.is_some()
            }
        }
    }
}

impl BedrockCatalog {
    /// Completion choices from an inline schema, using the active workspace's existing keywords.
    pub fn inline_schema_values(
        &self,
        schema: &Value,
        context: Option<&BedrockValidationContext>,
    ) -> Vec<String> {
        let catalog = context.map_or(Cow::Borrowed(self), |context| {
            Cow::Owned(self.with_schema_context(context))
        });
        let mut schema = schema.clone();
        if crate::schema_keywords::project_schema(&mut schema, &catalog.schemas.context, false)
            .is_err()
        {
            return Vec::new();
        }
        let schema = SchemaArc::from_value(&schema);
        collect_enum_values(&catalog, "", schema.get(), 0)
    }

    /// Navigation targets for reference annotations on an inline schema.
    pub fn inline_schema_reference_paths(
        &self,
        schema: &Value,
        value: &str,
        context: Option<&BedrockValidationContext>,
    ) -> Vec<String> {
        let schemas = context.map_or(&self.schemas, |context| &*context.schemas.0);
        schema
            .get("x-salp-reference")
            .and_then(|reference| crate::IndexQuery::deserialize(reference).ok())
            .into_iter()
            .flat_map(|query| schemas.context.defining_paths(&query, value))
            .collect()
    }

    /// The sorted project values a [`REFERENCE_SET_KEYWORD`] node allows, read
    /// from this catalog's context instead of an `enum` copied into the schema.
    /// An empty set constrains nothing, as the projected `{}` it replaces did.
    pub(crate) fn reference_set_at(&self, schema: Schema<'_>) -> Option<Arc<Vec<String>>> {
        self.reference_names_at(schema).map(|(_, values)| values)
    }

    /// The names a [`REFERENCE_SET_KEYWORD`] node allows here, if any, and the
    /// query they answer.
    fn reference_names_at(
        &self,
        schema: Schema<'_>,
    ) -> Option<(crate::IndexQuery, Arc<Vec<String>>)> {
        use serde::Deserialize;
        let query =
            crate::schema_keywords::IndexQuery::deserialize(schema.get(REFERENCE_SET_KEYWORD)?)
                .ok()?;
        let context = &self.schemas.context;
        let query = context.narrowed(&query).unwrap_or(query);
        let values = context.recorded_reference_set(&query);
        (!values.is_empty()).then_some((query, values))
    }

    /// The strings a string completion source offers here, if any.
    fn completion_names_at(&self, schema: Schema<'_>) -> Option<Arc<Vec<String>>> {
        self.schemas
            .context
            .completion_set_for(schema.get(crate::schema_keywords::COMPLETION_SET_KEYWORD)?)
            .filter(|values| !values.is_empty())
    }

    /// The strings a value set marker allows here: a project reference set or
    /// a string completion source, both read from this catalog's context.
    fn value_names_at(&self, schema: Schema<'_>) -> Option<Arc<Vec<String>>> {
        self.reference_set_at(schema)
            .or_else(|| self.completion_names_at(schema))
    }

    /// [`Self::value_names_at`] with descriptions, which only lightning-backed
    /// reference sets have.
    pub(crate) fn value_set_at(&self, schema: Schema<'_>) -> Option<DescribedValueSet> {
        let Some((query, values)) = self.reference_names_at(schema) else {
            let values = self.completion_names_at(schema)?;
            return Some((values, Default::default()));
        };
        let descriptions = self.schemas.context.reference_set_descriptions(
            &query,
            &|kind| self.feature_label(kind).to_owned(),
            &|kind| self.feature_unit(kind).to_ascii_lowercase(),
        );
        Some((values, descriptions))
    }

    /// [`Self::value_names_at`] as the owner's list itself,
    /// for callers that only test or scan values.
    fn value_list_at(&self, schema: Schema<'_>) -> Option<SchemaValueList> {
        use serde::Deserialize;
        let query = schema
            .get(REFERENCE_SET_KEYWORD)
            .and_then(|marker| crate::schema_keywords::IndexQuery::deserialize(marker).ok());
        if let Some(query) = query {
            let context = &self.schemas.context;
            let values = context.recorded_reference_set(&query);
            let checked = query.check.is_some();
            if checked || !values.is_empty() {
                return Some(SchemaValueList::Names {
                    open: checked && context.may_miss(&query, values.is_empty(), None),
                    values,
                    outside: checked.then(|| Box::new(context.outside_names(&query))),
                });
            }
        }
        self.completion_names_at(schema)
            .map(SchemaValueList::Sorted)
    }
}

fn schema_completion_value_display(value: &Value) -> String {
    value.as_str().map_or_else(
        || serde_json::to_string(value).unwrap_or_default(),
        str::to_owned,
    )
}

fn json_value_key(value: &Value) -> String {
    match value {
        Value::Null => "null".to_owned(),
        Value::Bool(value) => format!("bool:{value}"),
        Value::Number(value) => format!("number:{value}"),
        Value::String(value) => format!("string:{}", serde_json::to_string(value).unwrap()),
        Value::Array(values) => format!(
            "array:[{}]",
            values
                .iter()
                .map(json_value_key)
                .collect::<Vec<_>>()
                .join(",")
        ),
        Value::Object(values) => {
            let mut entries = values
                .iter()
                .map(|(key, value)| (key, json_value_key(value)))
                .collect::<Vec<_>>();
            entries.sort_by(|left, right| left.0.cmp(right.0));
            format!(
                "object:{{{}}}",
                entries
                    .into_iter()
                    .map(|(key, value)| format!("{}={value}", serde_json::to_string(key).unwrap()))
                    .collect::<Vec<_>>()
                    .join(",")
            )
        }
    }
}

/// The reference of `schema`, when it is to the names of one owner.
fn owned_reference(schema: Schema<'_>) -> Option<crate::IndexQuery> {
    let reference = schema.get("x-salp-reference")?;
    reference.get("usedBy").or_else(|| reference.get("owner"))?;
    crate::IndexQuery::deserialize(reference).ok()
}

/// How deep [`BedrockCatalog::knows_owner`] follows a condition.
const MAX_OWNER_CONDITION_DEPTH: usize = 3;

fn dedup_json_values(values: &mut Vec<Value>) {
    let mut seen = HashSet::new();
    let mut deduped: Vec<Value> = Vec::with_capacity(values.len());
    for value in values.drain(..) {
        if seen.insert(json_value_key(&value)) {
            deduped.push(value);
        }
    }
    *values = deduped;
}

fn fix_preview(value: &Value) -> String {
    let text = match value {
        Value::String(text) => text.clone(),
        other => other.to_string(),
    };
    if text.chars().count() > 32 {
        format!("{}…", text.chars().take(31).collect::<String>())
    } else {
        text
    }
}

fn set_fix(
    pointer: &str,
    value: Value,
    target: Option<BedrockSchemaFixTarget>,
) -> BedrockSchemaFix {
    BedrockSchemaFix {
        title: format!("Change to `{}`", fix_preview(&value)),
        pointer: pointer.to_owned(),
        value: Some(value),
        rename: None,
        target,
    }
}

/// Correct the misspelled property `name` of the object at `pointer`.
fn rename_fix(
    pointer: &str,
    name: &str,
    suggestion: &str,
    target: Option<BedrockSchemaFixTarget>,
) -> BedrockSchemaFix {
    BedrockSchemaFix {
        title: format!("Change to `{suggestion}`"),
        pointer: format!("{pointer}/{}", salp_json::escape_pointer_segment(name)),
        value: None,
        rename: Some(suggestion.to_owned()),
        target,
    }
}

/// `value` converted to a JSON type, keeping its meaning where possible.
/// `value` converted to `json_type` for a quick fix. Reads the instance in
/// place; only wrapping it in an array copies it.
fn convert_value(value: salp_json::JsonNode<'_>, json_type: &str) -> Option<Value> {
    let text = value.as_str().map(str::trim);
    Some(match json_type {
        "boolean" => match text {
            Some("true" | "yes" | "on" | "1") => Value::Bool(true),
            Some("false" | "no" | "off" | "0" | "") => Value::Bool(false),
            _ if value.is_number() => Value::Bool(value.as_f64() != Some(0.0)),
            _ => Value::Bool(false),
        },
        "integer" | "number" => {
            let number = match text.or_else(|| value.number_text()) {
                Some(raw) => match salp_json::document::parse_exact_number(raw) {
                    Some(number) => number,
                    None if raw.parse::<f64>().is_err() => 0.into(),
                    None => return None,
                },
                None => u8::from(value.as_bool().unwrap_or(false)).into(),
            };
            if json_type == "integer" && number.is_f64() {
                Value::from(number.as_f64()?.round() as i64)
            } else {
                Value::Number(number)
            }
        }
        "string" => match value.as_bool() {
            Some(flag) => Value::String(flag.to_string()),
            None if value.is_number() => Value::String(value.to_value().to_string()),
            None => Value::String(String::new()),
        },
        "array" => Value::Array(vec![value.to_value()]),
        "object" => Value::Object(Default::default()),
        "null" => Value::Null,
        _ => return None,
    })
}

fn missing_required_root_diagnostics(
    schema: Schema<'_>,
    instance: salp_json::JsonNode<'_>,
) -> Option<Vec<BedrockSchemaDiagnostic>> {
    let object = instance.as_object()?;
    // The root holds a handful of keywords: scan them rather than hash.
    let schema = schema.as_object()?;
    let keyword = |name: &str| validator::schema_keyword(schema, name);
    let required = keyword("required").and_then(Schema::as_array)?;
    let root_span = instance.span();
    let root_pointer_span = salp_syntax::Span::new(root_span.start, root_span.start + 1);
    let missing = required
        .iter()
        .filter_map(Schema::as_str)
        .filter(|name| !object.contains_key(name))
        .map(|name| BedrockSchemaDiagnostic {
            declare: None,
            accepts_string: false,
            severity: salp_syntax::Severity::Error,
            code: "required".into(),
            instance_path: String::new(),
            message: format!("missing required property `{name}`."),
            help: "Add the required property to this object.".into(),
            fixes: vec![BedrockSchemaFix {
                title: format!("Add `{name}`"),
                pointer: format!("/{}", salp_json::escape_pointer_segment(name)),
                value: Some(Value::Null),
                rename: None,
                target: Some(BedrockSchemaFixTarget::InsertInto { parent: root_span }),
            }],
            span: Some(root_span),
            pointer_span: Some(root_pointer_span),
        })
        .collect::<Vec<_>>();
    (!missing.is_empty()).then_some(missing)
}

fn file_extension(path: &str) -> Option<&str> {
    let basename = path.rsplit('/').next().unwrap_or(path);
    let (stem, ext) = basename.rsplit_once('.')?;
    if stem.is_empty() || ext.is_empty() {
        None
    } else {
        Some(ext)
    }
}

fn extension_matches(path_ext: &str, allowed: &str) -> bool {
    let allowed = allowed.strip_prefix('.').unwrap_or(allowed);
    if path_ext.eq_ignore_ascii_case(allowed) {
        return true;
    }
    // Treat JSONC as JSON for bridge definitions that only list `.json`.
    path_ext.eq_ignore_ascii_case("jsonc") && allowed.eq_ignore_ascii_case("json")
}

fn build_glob_set(patterns: &[String]) -> Result<GlobSet, BedrockSchemaError> {
    let mut builder = GlobSetBuilder::new();
    for pattern in patterns {
        builder
            .add(Glob::new(pattern).map_err(|error| BedrockSchemaError::Data(error.to_string()))?);
    }
    builder
        .build()
        .map_err(|error| BedrockSchemaError::Data(error.to_string()))
}

/// Bridge `prefixMatchers` approximation: bare scope plus pack-root prefixes.
#[cfg(any(test, feature = "compile"))]
fn scope_needles(pack_types: &[String], scopes: &[String]) -> Vec<String> {
    let mut needles = Vec::with_capacity(scopes.len() * (1 + pack_types.len()));
    for scope in scopes {
        needles.push(scope.clone());
        for pack_type in pack_types {
            let Some(prefix) = salp_bedrock_data::default_pack_path(pack_type)
                .ok()
                .flatten()
            else {
                continue;
            };
            needles.push(format!("{}/{scope}", prefix.trim_end_matches('/')));
        }
    }
    needles
}

/// A resolved `$ref` target: its document, by the stored key's address, and
/// its node. Walks compare these instead of building `key#fragment` strings.
pub(crate) type RefId = (usize, schema_ir::NodeId);

/// References a walk followed, with the length of the path still to walk
/// below them ([`WHOLE`] when the walk does not continue along a path).
pub(crate) type Visited = HashSet<(RefId, usize)>;

/// The path length of a [`Visited`] entry for walks without a path.
pub(crate) const WHOLE: usize = usize::MAX;

thread_local! {
    /// Scratch for the key a relative reference resolves to.
    static REFERENCE_KEY: std::cell::RefCell<String> = const { std::cell::RefCell::new(String::new()) };
}

/// The bundled document key a non-empty `$ref` document part names, relative to `base`.
#[cfg(any(test, feature = "compile"))]
fn schema_reference_key(base: &str, document: &str) -> String {
    let mut key = String::new();
    resolve_schema_reference_into(base, document, &mut key);
    key
}

/// [`schema_reference_key`] written into `key`, so a caller resolving many
/// references reuses one buffer. Relative parts resolve against the
/// directory of `base`: `.` and empty parts are skipped, `..` drops one.
fn resolve_schema_reference_into(base: &str, document: &str, key: &mut String) {
    key.clear();
    schema_reference_directory(base, key);
    apply_schema_reference(document, key);
}

/// Write the directory of the document at `base`, which its relative
/// references resolve against, into `directory`.
fn schema_reference_directory(base: &str, directory: &mut String) {
    let parent = base.rsplit_once('/').map_or("", |(parent, _)| parent);
    for part in parent.split('/').filter(|part| !part.is_empty()) {
        push_schema_key_part(directory, part);
    }
}

/// Resolve the `$ref` document part `document` in place: `key` holds the
/// referring document's directory and becomes the referenced key.
fn apply_schema_reference(document: &str, key: &mut String) {
    if let Some(bundled) = document.strip_prefix(BUNDLED_SCHEMA_URL) {
        key.clear();
        key.push_str(bundled);
        return;
    }
    for part in document.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                let parent = key.rfind('/').unwrap_or(0);
                key.truncate(parent);
            }
            part => push_schema_key_part(key, part),
        }
    }
}

fn push_schema_key_part(key: &mut String, part: &str) {
    if !key.is_empty() {
        key.push('/');
    }
    key.push_str(part);
}

/// The shallow property slots of the node `key` names, one per name.
fn shallow_slots(table: &[ShallowSlot], key: (usize, u32)) -> impl Iterator<Item = &ShallowSlot> {
    let start = table.partition_point(|slot| (slot.chunk, slot.at) < key);
    table[start..]
        .iter()
        .take_while(move |slot| (slot.chunk, slot.at) == key)
}

/// A format-bounded member, read in the active document's version.
#[derive(Clone, Copy)]
enum BoundedMember<'s> {
    /// The bare reference the member reads as.
    Live(Schema<'s>),
    /// The version lacks the member.
    Absent,
}

/// Whether `schema`'s shallow property records are shared: a schema that is
/// only a `$ref`, or a member bounded by the document's format version. Only
/// nodes of bundled chunks, whose addresses name them for the process, are
/// recorded.
fn is_shared_property_node(schema: Schema<'_>) -> bool {
    schema.has_format_bound()
        || schema
            .get("if")
            .is_some_and(crate::schema_ir::Schema::has_format_bound)
        || schema.as_object().is_some_and(|object| {
            object.len() == 1 && object.get("$ref").and_then(Schema::as_str).is_some()
        })
}

/// The URL prefix of bundled schema documents.
pub(crate) const BUNDLED_SCHEMA_URL: &str = "file:///data/packages/minecraftBedrock/schema/";

#[cfg(any(test, feature = "compile"))]
fn schema_key(url: &str) -> Option<String> {
    url.strip_prefix(BUNDLED_SCHEMA_URL).map(str::to_owned)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EmbeddedLanguageKind {
    Molang,
    Mcfunction,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct EmbeddedLanguageOptions {
    molang: Option<Arc<salp_editor_types::MolangContext>>,
    leading_slash: EmbeddedMcfunctionLeadingSlash,
    activation: EmbeddedLanguageActivation,
}

fn embedded_language_annotation(
    value: Schema<'_>,
) -> Result<Option<(EmbeddedLanguageKind, EmbeddedLanguageOptions)>, String> {
    let Some(object) = value.as_object() else {
        return Ok(None);
    };
    let Some(language) = embedded_language_kind(value) else {
        return Ok(None);
    };
    let options = match object.get("x-salp-embedded-language") {
        None => None,
        Some(options) => match options.as_object() {
            Some(options) => Some(options),
            None => return Err("`x-salp-embedded-language` must be an object".into()),
        },
    };
    if let Some(options) = options {
        for key in options.keys() {
            if !["leadingSlash", "activation", "molang"].contains(&key) {
                return Err(format!("unknown embedded-language option `{key}`"));
            }
        }
    }
    let molang = options
        .and_then(|options| options.get("molang"))
        .map(|value| serde_json::from_value(value.to_value()).map_err(|error| error.to_string()))
        .transpose()?;
    let leading_slash = match options.and_then(|options| options.get("leadingSlash")) {
        None => EmbeddedMcfunctionLeadingSlash::Optional,
        Some(value) if value.as_str() == Some("optional") => {
            EmbeddedMcfunctionLeadingSlash::Optional
        }
        Some(value) if value.as_str() == Some("required") => {
            EmbeddedMcfunctionLeadingSlash::Required
        }
        Some(value) if value.as_str() == Some("forbidden") => {
            EmbeddedMcfunctionLeadingSlash::Forbidden
        }
        Some(_) => {
            return Err("`leadingSlash` must be `optional`, `required`, or `forbidden`".into());
        }
    };
    let activation = match options.and_then(|options| options.get("activation")) {
        None => EmbeddedLanguageActivation::default(),
        Some(activation) => match activation.as_object() {
            Some(activation) => EmbeddedLanguageActivation {
                starts_with: embedded_activation_prefixes(activation.get("startsWith"))?,
                not_starts_with: embedded_activation_prefixes(activation.get("notStartsWith"))?,
            },
            None => return Err("`activation` must be an object".into()),
        },
    };
    Ok(Some((
        language,
        EmbeddedLanguageOptions {
            molang,
            leading_slash,
            activation,
        },
    )))
}

fn embedded_language_kind(value: Schema<'_>) -> Option<EmbeddedLanguageKind> {
    let media_type = value.get("contentMediaType")?.as_str()?;
    match media_type.split(';').next()?.trim() {
        "text/x-molang" => Some(EmbeddedLanguageKind::Molang),
        "text/x-mcfunction" => Some(EmbeddedLanguageKind::Mcfunction),
        _ => None,
    }
}

fn embedded_activation_prefixes(value: Option<Schema<'_>>) -> Result<Vec<String>, String> {
    match value.map(Schema::kind) {
        None => Ok(Vec::new()),
        Some(Kind::String(value)) if !value.is_empty() => Ok(vec![value.to_owned()]),
        Some(Kind::Array(values))
            if values
                .iter()
                .all(|value| value.as_str().is_some_and(|value| !value.is_empty())) =>
        {
            Ok(values
                .iter()
                .filter_map(Schema::as_str)
                .map(str::to_owned)
                .collect())
        }
        Some(_) => {
            Err("activation prefixes must be a string or an array of non-empty strings".into())
        }
    }
}

#[cfg(any(test, feature = "compile"))]
fn collect_embedded_schema_dependencies(
    value: Schema<'_>,
    schema_key: &str,
    dependencies: &mut BTreeSet<String>,
    markers: &mut [bool; 2],
) {
    match value.kind() {
        Kind::Object(object) => {
            if let Some(language) = embedded_language_kind(value) {
                markers[language as usize] = true;
            }
            if let Some(reference) = object.get("$ref").and_then(Schema::as_str) {
                if let Some(target) = resolve_schema_reference(schema_key, reference) {
                    dependencies.insert(target);
                }
            }
            for child in object.values() {
                collect_embedded_schema_dependencies(child, schema_key, dependencies, markers);
            }
        }
        Kind::Array(values) => {
            for child in values {
                collect_embedded_schema_dependencies(child, schema_key, dependencies, markers);
            }
        }
        _ => {}
    }
}

#[cfg(any(test, feature = "compile"))]
/// Schemas reachable from one root that can lead to each embedded language,
/// indexed by [`EmbeddedLanguageKind`].
#[derive(Debug)]
struct EmbeddedReachableSchemas([BTreeSet<String>; 2]);

#[cfg(any(test, feature = "compile"))]
impl EmbeddedReachableSchemas {
    fn get(&self, language: EmbeddedLanguageKind) -> &BTreeSet<String> {
        &self.0[language as usize]
    }
}

/// The document key `reference` names from `base`, without its fragment;
/// `None` for a reference with an empty document part. Compiled references
/// are absolute, so a reference into its own document names that document,
/// which reachability then counts as reaching it.
fn resolve_schema_reference(base: &str, reference: &str) -> Option<String> {
    let document = reference
        .split_once('#')
        .map_or(reference, |(document, _)| document);
    if document.is_empty() {
        return None;
    }
    let mut key = String::new();
    resolve_schema_reference_into(base, document, &mut key);
    (!key.is_empty()).then_some(key)
}

fn resolve_schema_reference_with_pointer(
    base: &str,
    reference: &str,
) -> Option<(String, Option<String>)> {
    let (path, fragment) =
        reference
            .split_once('#')
            .map_or((reference, None), |(path, fragment)| {
                (
                    path,
                    (!fragment.is_empty())
                        .then(|| format!("/{}", fragment.trim_start_matches('/'))),
                )
            });
    let target = if path.is_empty() {
        base.to_owned()
    } else {
        resolve_schema_reference(base, path)?
    };
    Some((target, fragment))
}

fn normalize_schema_reference(reference: &str) -> Option<(String, Option<String>)> {
    let reference = reference
        .strip_prefix("/data/packages/minecraftBedrock/schema/")
        .or_else(|| reference.strip_prefix("file:///data/packages/minecraftBedrock/schema/"))
        .unwrap_or(reference);
    let (path, fragment) = match reference.split_once('#') {
        Some((path, fragment)) => (
            path.trim_start_matches('/'),
            Some(format!("/{}", fragment.trim_start_matches('/'))),
        ),
        None => (reference.trim_start_matches('/'), None),
    };
    if path.is_empty() {
        return None;
    }
    Some((path.to_owned(), fragment))
}

/// Display details of every reference-set node reachable from `value`.
fn collect_value_descriptions(
    catalog: &BedrockCatalog,
    schema_key: &str,
    value: Schema<'_>,
    depth: usize,
    out: &mut BTreeMap<String, String>,
) {
    if depth > 6 || !catalog.admits_format(value) {
        return;
    }
    if let Some((_, descriptions)) = catalog.value_set_at(value) {
        for (value, description) in descriptions.iter() {
            out.entry(value.clone())
                .or_insert_with(|| description.clone());
        }
        return;
    }
    if let Some(reference) = value.get("$ref").and_then(Schema::as_str) {
        if let Some((target, pointer)) =
            resolve_schema_reference_with_pointer(schema_key, reference)
        {
            if let Ok(schema) = catalog.schemas.get(&target) {
                let node = pointer
                    .as_deref()
                    .and_then(|pointer| schema.pointer(pointer))
                    .unwrap_or(schema);
                collect_value_descriptions(catalog, &target, node, depth + 1, out);
            }
        }
    }
    for keyword in ["anyOf", "oneOf", "allOf"] {
        for item in value
            .get(keyword)
            .and_then(Schema::as_array)
            .into_iter()
            .flatten()
        {
            collect_value_descriptions(catalog, schema_key, item, depth + 1, out);
        }
    }
}

/// `x-salp-reference` queries in an unprojected schema, following the same
/// composition keywords as [`collect_enum_values`].
fn collect_reference_queries(
    catalog: &BedrockCatalog,
    schema_key: &str,
    value: Schema<'_>,
    depth: usize,
    out: &mut Vec<crate::IndexQuery>,
) {
    if depth > 6 {
        return;
    }
    if let Some(spec) = value.get("x-salp-reference") {
        if let Ok(query) = crate::IndexQuery::deserialize(spec) {
            // Lightning kind/key lookups and direct file path references both
            // feed completion details and hover cards for schemaReference args.
            if query.provider.is_none()
                && (query.path.is_some() || (!query.kind.is_empty() && !query.key.is_empty()))
            {
                out.push(query);
            }
        }
    }
    if let Some(reference) = value.get("$ref").and_then(Schema::as_str) {
        if let Some((target, pointer)) =
            resolve_schema_reference_with_pointer(schema_key, reference)
        {
            if let Ok(schema) = catalog.schemas.raw(&target) {
                let node = pointer
                    .as_deref()
                    .and_then(|pointer| schema.pointer(pointer))
                    .unwrap_or(schema);
                collect_reference_queries(catalog, &target, node, depth + 1, out);
            }
        }
    }
    for keyword in ["anyOf", "oneOf", "allOf"] {
        for item in value
            .get(keyword)
            .and_then(Schema::as_array)
            .into_iter()
            .flatten()
        {
            collect_reference_queries(catalog, schema_key, item, depth + 1, out);
        }
    }
}

fn collect_enum_values(
    catalog: &BedrockCatalog,
    schema_key: &str,
    value: Schema<'_>,
    depth: usize,
) -> Vec<String> {
    if depth > 6 || !catalog.admits_format(value) {
        return Vec::new();
    }
    if let Some(values) = value.get("enum").and_then(Schema::as_array) {
        return values
            .iter()
            .filter_map(Schema::as_str)
            .map(str::to_owned)
            .collect();
    }
    if let Some(values) = catalog.value_names_at(value) {
        return values.to_vec();
    }
    let mut values = BTreeSet::new();
    if let Some(reference) = value.get("$ref").and_then(Schema::as_str) {
        if let Some((target, pointer)) =
            resolve_schema_reference_with_pointer(schema_key, reference)
        {
            if let Ok(schema) = catalog.schemas.get(&target) {
                let node = pointer
                    .as_deref()
                    .and_then(|pointer| schema.pointer(pointer))
                    .unwrap_or(schema);
                values.extend(collect_enum_values(catalog, &target, node, depth + 1));
            }
        }
    }
    for keyword in ["anyOf", "oneOf", "allOf"] {
        if let Some(items) = value.get(keyword).and_then(Schema::as_array) {
            for item in items {
                values.extend(collect_enum_values(catalog, schema_key, item, depth + 1));
            }
        }
    }
    values.into_iter().collect()
}

/// One list a schema reference unions, shared with its owner where possible.
#[derive(Debug, Clone)]
enum SchemaValueList {
    /// The project's names, sorted and deduplicated. `open` when it may
    /// define more; `outside` are the names from elsewhere, when a name
    /// nothing defines is reported.
    Names {
        values: Arc<Vec<String>>,
        open: bool,
        outside: Option<Box<OutsideNames>>,
    },
    /// A reference or completion set: sorted and deduplicated.
    Sorted(Arc<Vec<String>>),
    /// A large all-string `enum` of a chunk, read in place.
    Shared(SchemaArc),
    /// An authored `enum`, in authored order.
    Inline(Vec<String>),
}

impl SchemaValueList {
    fn iter(&self) -> Box<dyn Iterator<Item = &str> + '_> {
        match self {
            Self::Names { values, .. } | Self::Sorted(values) => {
                Box::new(values.iter().map(String::as_str))
            }
            Self::Inline(values) => Box::new(values.iter().map(String::as_str)),
            Self::Shared(set) => Box::new(
                set.get()
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Schema::as_str),
            ),
        }
    }

    fn is_empty(&self) -> bool {
        self.iter().next().is_none()
    }

    fn contains(&self, value: &str) -> bool {
        let sorted = |values: &[String]| {
            values
                .binary_search_by(|known| known.as_str().cmp(value))
                .is_ok()
        };
        match self {
            Self::Names {
                values, outside, ..
            } => {
                sorted(values)
                    || outside
                        .as_ref()
                        .is_some_and(|outside| outside.contains(value))
            }
            Self::Sorted(values) => sorted(values),
            Self::Shared(set) => set
                .get()
                .as_array()
                .is_some_and(|options| options.contains_str(value)),
            Self::Inline(values) => values.iter().any(|known| known == value),
        }
    }
}

/// A name nothing in the project defines.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MissingName {
    /// Something Salp cannot see, such as a script, may define it.
    pub unseen: bool,
    /// The list of `salp.check.definedElsewhere` for names of its kind.
    pub list: Option<String>,
}

/// The values a schema reference accepts, as the lists it unions. Membership
/// tests and scans read the shared lists in place; nothing is copied, merged
/// or described. A value can appear in more than one list.
#[derive(Debug, Clone, Default)]
pub struct SchemaReferenceValues {
    lists: Arc<[SchemaValueList]>,
}

impl SchemaReferenceValues {
    pub fn is_empty(&self) -> bool {
        self.lists.iter().all(SchemaValueList::is_empty)
    }

    pub fn contains(&self, value: &str) -> bool {
        self.lists.iter().any(|list| list.contains(value))
    }

    /// What it means that `value` is missing: `None` when it isn't, when the
    /// project may define more names, or when the reference lists nothing.
    pub fn missing(&self, value: &str) -> Option<MissingName> {
        let mut missing = MissingName::default();
        let mut decided = false;
        for list in self.lists.iter() {
            match list {
                SchemaValueList::Names { open: true, .. } => return None,
                SchemaValueList::Names {
                    outside: Some(outside),
                    ..
                } => {
                    decided = true;
                    if missing.list.is_none() || (outside.unseen && !missing.unseen) {
                        missing.list.clone_from(&outside.list);
                    }
                    missing.unseen |= outside.unseen;
                }
                list => decided |= !list.is_empty(),
            }
        }
        (decided && !self.contains(value)).then_some(missing)
    }

    pub fn iter(&self) -> impl Iterator<Item = &str> {
        self.lists.iter().flat_map(SchemaValueList::iter)
    }
}

/// [`collect_enum_values`] without the union: the same nodes contribute, but
/// each one hands over its list instead of copying strings into a merged set.
fn collect_value_lists(
    catalog: &BedrockCatalog,
    schema_key: &str,
    value: Schema<'_>,
    depth: usize,
    out: &mut Vec<SchemaValueList>,
) {
    if depth > 6 || !catalog.admits_format(value) {
        return;
    }
    if let Some(values) = value.get("enum").and_then(Schema::as_array) {
        if values.is_sorted_strings() {
            if let Some(shared) = catalog.schemas.own(values.node()) {
                out.push(SchemaValueList::Shared(shared));
                return;
            }
        }
        out.push(SchemaValueList::Inline(
            values
                .iter()
                .filter_map(Schema::as_str)
                .map(str::to_owned)
                .collect(),
        ));
        return;
    }
    if let Some(list) = catalog.value_list_at(value) {
        out.push(list);
        return;
    }
    if let Some(reference) = value.get("$ref").and_then(Schema::as_str) {
        if let Some((target, pointer)) =
            resolve_schema_reference_with_pointer(schema_key, reference)
        {
            if let Ok(schema) = catalog.schemas.get(&target) {
                let node = pointer
                    .as_deref()
                    .and_then(|pointer| schema.pointer(pointer))
                    .unwrap_or(schema);
                collect_value_lists(catalog, &target, node, depth + 1, out);
            }
        }
    }
    for keyword in ["anyOf", "oneOf", "allOf"] {
        if let Some(items) = value.get(keyword).and_then(Schema::as_array) {
            for item in items {
                collect_value_lists(catalog, schema_key, item, depth + 1, out);
            }
        }
    }
}

#[cfg(test)]
mod bundled_entity_predicate_tests;
#[cfg(test)]
mod conditional_reference_tests;
#[cfg(test)]
mod issue_780_schema_tests;
#[cfg(test)]
mod legacy_project_schema_tests;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod vanilla_resource_schema_tests;
#[cfg(test)]
mod vanilla_schema_tests;

#[cfg(test)]
mod minecraft_samples_tests;
