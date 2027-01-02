//! Pinned bridge-core Bedrock file definitions and Draft-07 schemas.

mod block_states;
mod classification;
use classification::ClassificationCandidates;
pub use classification::FileClassification;
#[cfg(any(test, feature = "compile"))]
mod definitions;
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
#[cfg(any(test, feature = "compile"))]
mod graph_storage;
mod index_graph;
pub(crate) use index_graph::IndexGraphs;
#[cfg(test)]
mod index_graph_tests;
mod indexing;
#[cfg(any(test, feature = "compile"))]
mod reference_graph;
#[cfg(any(test, feature = "compile"))]
mod schema_graph;
#[cfg(any(test, feature = "compile"))]
mod schema_reach;

mod constraints;
use constraints::SchemaConstraintsExt;
mod spelling;
mod validation;
mod validator;
#[cfg(test)]
pub(crate) use validator::TestValidator;
pub use validator::UNDECLARED_HELP;

mod completion;
mod menus;
pub use menus::{schema_value_snippet, PropertyMatch, PropertyMatches};

mod traversal;

use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};

use crate::schema_ir::{self, bundle::SchemaBundle, Kind, Schema, SchemaArc};
use crate::schema_keywords::{
    compare_versions, record_reads, recording_reads, ContextRead, DocumentVersion, OutsideNames,
    ReferenceDescriptions, REFERENCE_SET_KEYWORD,
};
use globset::{Glob, GlobSet, GlobSetBuilder};
use salp_bedrock_data::BedrockDataHandle;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;

pub use salp_editor_types::{
    BedrockDynamicProperty, BedrockEmbeddedLanguage, BedrockPropertyNamePattern,
    BedrockSchemaConstraints, BedrockSchemaProperty, BedrockSchemaReference, BedrockSchemaValue,
    EmbeddedMcfunctionLeadingSlash, SchemaReferencePlace,
};

use salp_json::JsonPathSegment;

/// Shared projections and fragments outlive contexts; one component container
/// alone resolves several hundred of them.
const MAX_SHARED_FRAGMENT_CACHE_ENTRIES: usize = 8192;
pub use validation::CachedValidationResult;
use validation::SharedValidators;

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
    pub code: &'static str,
    pub instance_path: String,
    pub message: String,
    pub help: &'static str,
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
    path_content: Vec<String>,
    /// Bridge `detect.packType` — filters paths with explicit pack roots.
    pack_types: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileFeatureView {
    pub category: String,
    pub group: String,
    pub label: String,
    pub folder_label: String,
    pub show_file_name: bool,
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
    path_content: Vec<String>,
    pack_types: Vec<String>,
}

/// Reference-set values with their `"Label · path"` descriptions.
pub(crate) type DescribedValueSet = (crate::Names, ReferenceDescriptions);

/// Bundled schemas are sizeable, so keep their JSON text indexed separately
/// from the parsed documents.  A CLI lint normally touches only a handful of
/// schema roots and their `$ref` dependencies.
/// Projections by (document, validation). A document is its stored key's
/// address: bundled keys live for the process, and an instance holds its
/// overrides, so lookups compare an integer instead of building a key.
type SchemaProjectionCache = Arc<std::sync::RwLock<HashMap<(usize, bool), Projection>>>;
type SharedCache<K, T> = Arc<std::sync::RwLock<HashMap<K, Shared<T>>>>;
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

/// Receives what [`BedrockCatalog::collect_schema_metadata`] finds. Nodes live
/// as long as the catalog and the schema walked, so a sink can keep them.
trait SchemaMetadataSink<'s> {
    fn request(&self) -> SchemaMetadataRequest;

    /// Whether to read `schema`, of the document at `schema_path`. Sinks for
    /// which a repeated node adds nothing skip it.
    fn enter(&mut self, schema_path: &str, schema: Schema<'s>) -> bool {
        let _ = (schema_path, schema);
        true
    }

    fn record_field(&mut self, field: SchemaMetadataField<'s>);

    /// Whether `schema` asks not to be offered. The compiler of menus also
    /// asks what follows when a project lacks its requirements.
    fn hides(&mut self, schema_path: &str, schema: Schema<'s>) -> bool {
        let _ = schema_path;
        schema.get("doNotSuggest").and_then(Schema::as_bool) == Some(true)
    }

    /// Whether to read what a schema refers to in `document`.
    fn follows(&mut self, document: &str) -> bool {
        let _ = document;
        true
    }

    /// An allowed value, read where it is stored; sinks copy what they keep.
    fn record_value(&mut self, value: Schema<'s>, description: Option<Schema<'s>>);

    /// The values of an `enum`, one by one unless the sink reads the array.
    fn record_enum(&mut self, values: EnumValues<'s>) {
        for (index, value) in values.values.iter().enumerate() {
            self.record_value(value, values.description(index));
            if !self.wants_values() {
                break;
            }
        }
    }

    /// A project reference set allowed here, sorted and without repetition.
    fn record_value_set(&mut self, values: crate::Names, descriptions: ReferenceDescriptions);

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
    embedded_languages: Vec<BedrockEmbeddedLanguage>,
    constraints: BedrockSchemaConstraints,
    examples: Vec<Value>,
}

impl SchemaMetadata {
    /// Keeps `value` once, with its first description.
    fn add_value(&mut self, value: MetadataValue<'_>, description: Option<&str>) {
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
    }

    fn into_property(self, name: &str) -> BedrockSchemaProperty {
        BedrockSchemaProperty {
            name: name.to_owned(),
            title: self.title,
            description: self.description,
            markdown_description: self.markdown_description,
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

impl<'s> SchemaMetadataSink<'s> for SchemaMetadata {
    fn request(&self) -> SchemaMetadataRequest {
        SchemaMetadataRequest::full_property()
    }

    fn record_field(&mut self, field: SchemaMetadataField<'s>) {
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

    fn record_value(&mut self, value: Schema<'s>, description: Option<Schema<'s>>) {
        self.add_value(
            MetadataValue::Node(value),
            description.and_then(Schema::as_str),
        );
    }

    fn record_value_set(&mut self, values: crate::Names, descriptions: ReferenceDescriptions) {
        for value in values.iter() {
            let description = descriptions.get(value);
            self.add_value(MetadataValue::Text(value), description.as_deref());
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

impl<'s> SchemaMetadataSink<'s> for CompletionPropertyMetadata {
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

    fn record_field(&mut self, field: SchemaMetadataField<'s>) {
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

    fn record_value(&mut self, value: Schema<'s>, description: Option<Schema<'s>>) {
        if self.first_value_option.is_some() {
            return;
        }
        self.first_value_option = Some(BedrockSchemaValue {
            value: value.to_value(),
            description: description.and_then(Schema::as_str).map(str::to_owned),
        });
    }

    fn record_value_set(&mut self, values: crate::Names, _descriptions: ReferenceDescriptions) {
        if self.first_value_option.is_some() {
            return;
        }
        if let Some(value) = values.get(0) {
            self.first_value_option = Some(BedrockSchemaValue {
                value: Value::String(value.to_owned()),
                description: None,
            });
        }
    }
}

mod metadata_values;
use metadata_values::{EnumValues, MetadataValue, ValueIndex};
mod model_projection;
mod reference_places;
mod reference_values;
use reference_values::{collect_enum_values, ANIMATION_CONTROLLERS};
pub use reference_values::{
    ControllerReference, MissingName, RenderResource, SchemaReferenceValues, RENDER_CONTROLLER,
    RENDER_RESOURCES,
};
mod schema_shape;
mod value_menu;
pub use value_menu::{NameRequest, ValuePage, MENU_PAGE};

/// Whether the caller no longer wants the answer. Once true it stays true: a
/// walk that sees it ends early, and its caller discards what it found.
pub type Stopped<'a> = &'a dyn Fn() -> bool;

trait RootPropertySink<'s> {
    fn stopped(&self) -> bool {
        false
    }

    /// Takes over the object at the end of the path: a sink that knows its
    /// menu needs no walk below it.
    fn takes(&mut self, schema: Schema<'s>, schema_path: &'s str) -> bool {
        let _ = (schema, schema_path);
        false
    }

    /// The walk met `propertyNames`, or ended before it could tell.
    fn may_list_names(&mut self) {}

    fn add(
        &mut self,
        catalog: &BedrockCatalog,
        name: &'s str,
        schema: Schema<'s>,
        schema_path: &'s str,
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
        schema_path: &'s str,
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
        schema_path: &'s str,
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

#[derive(Debug, Clone)]
struct EmbeddedSchemas {
    /// The bundled documents, compiled; read through [`Self::bundle`].
    bundle: &'static SchemaBundle,
    /// Chunks handed out by this instance, kept so borrowed nodes outlive
    /// cache evictions for as long as the instance does.
    kept: Arc<Kept>,
    context: Arc<crate::BedrockSchemaContext>,
    /// `context.projection_base()`, taken once per context.
    base: crate::schema_keywords::ProjectionBase,
    projected: SchemaProjectionCache,
    /// Projections by (document, validation), shared by every catalog
    /// instance so they outlive context changes such as an edit.
    shared: SharedCache<(usize, bool), SchemaArc>,
    /// A test catalog's own reach over its overrides.
    #[cfg(test)]
    reach: Arc<OnceLock<schema_reach::SchemaReach>>,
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
            context: Arc::new(crate::BedrockSchemaContext::default()),
            base: crate::BedrockSchemaContext::default().projection_base(),
            projected: Default::default(),
            shared: Default::default(),
            #[cfg(test)]
            reach: Default::default(),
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
            context: Arc::new(crate::BedrockSchemaContext::default()),
            base: crate::BedrockSchemaContext::default().projection_base(),
            projected: Default::default(),
            shared: Default::default(),
            #[cfg(test)]
            reach: Default::default(),
            shared_validators: Default::default(),
            overrides: Arc::new(overrides),
        }
    }

    fn with_context(&self, context: Arc<crate::BedrockSchemaContext>) -> Self {
        // This context uses the bundle alone. Keep validators and reachability
        // computed with test overrides alongside those overrides.
        #[cfg(test)]
        if !self.overrides.is_empty() {
            return Self {
                base: context.projection_base(),
                context,
                ..Self::bundled().expect("the bundle is already loaded")
            };
        }
        Self {
            bundle: self.bundle,
            kept: Default::default(),
            base: context.projection_base(),
            context,
            projected: Default::default(),
            shared: Arc::clone(&self.shared),
            #[cfg(test)]
            reach: Arc::clone(&self.reach),
            shared_validators: Arc::clone(&self.shared_validators),
            overrides: Default::default(),
        }
    }

    /// Share immutable source documents while isolating context-dependent caches.
    fn with_fresh_context_caches(&self) -> Self {
        Self {
            bundle: self.bundle,
            kept: Default::default(),
            context: Arc::clone(&self.context),
            base: self.base,
            projected: Default::default(),
            shared: Arc::clone(&self.shared),
            #[cfg(test)]
            reach: Arc::clone(&self.reach),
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
    #[cfg(any(test, feature = "compile"))]
    #[inline]
    fn reach(&self) -> &schema_reach::SchemaReach {
        #[cfg(test)]
        if !self.overrides.is_empty() {
            return self.reach.get_or_init(|| self.build_reach());
        }
        sources::reach()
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

    /// The bundle's `chunk`, if its menus hold here: an override may replace
    /// what they were compiled from.
    fn menu_chunk(&self, chunk: &schema_ir::Chunk) -> Option<&'static schema_ir::Chunk> {
        let chunk = self.bundle.same_chunk(chunk)?;
        self.overrides.is_empty().then_some(chunk)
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

    #[cfg(test)]
    fn with_isolated_parse_cache(&self) -> Self {
        // Shared caches would answer without projecting anything.
        Self {
            shared: Default::default(),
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
/// Immutable catalog loaded from the pinned bridge-core editor package.
#[derive(Debug, Clone)]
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
    /// A test catalog's embedded languages, compiled over its overrides.
    #[cfg(test)]
    embedded_overrides: Arc<Mutex<HashMap<String, EmbeddedLanguages>>>,
}

/// Reusable project-specific schema documents for a validation pass.
///
/// A CLI lint validates many files against one immutable project index. Keeping
/// this context alive avoids rebuilding and hashing every generated document
/// for each file.
#[derive(Debug, Clone)]
pub struct BedrockValidationContext {
    schemas: Arc<EmbeddedSchemas>,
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
        Ok(collect_enum_values(&self.catalog, &self.key, schema))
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
            Cow::Owned(self.with_schemas((*context.schemas).clone()))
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
    /// Each catalog has its own context. Catalogs share immutable sources
    /// and reuse projections and validators when their context reads agree.
    pub fn bundled() -> Result<Self, BedrockSchemaError> {
        Self::bundled_ref().map(Self::fresh)
    }

    fn fresh(&self) -> Self {
        self.with_schemas(self.schemas.with_fresh_context_caches())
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

    fn with_schemas(&self, schemas: EmbeddedSchemas) -> Self {
        Self {
            classification_roots: self.classification_roots.clone(),
            definitions: Arc::clone(&self.definitions),
            classification_candidates: Arc::clone(&self.classification_candidates),
            file_type_meta: Arc::clone(&self.file_type_meta),
            feature_presentation: Arc::clone(&self.feature_presentation),
            schemas,
            #[cfg(test)]
            embedded_overrides: Arc::clone(&self.embedded_overrides),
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

    /// The category a file-definition kind is listed under, when authored.
    pub fn feature_category(&self, kind: &str) -> Option<&str> {
        self.feature_presentation
            .get(kind)
            .map(|presentation| presentation.view.category.as_str())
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
        crate::reference_presentation::format_identity_detail(self.feature_label(kind), path)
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
                    path_content: raw.path_content,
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
            #[cfg(test)]
            embedded_overrides: Arc::new(Mutex::new(HashMap::new())),
        })
    }

    /// Whether the active document's format version admits `schema`'s
    /// `x-salp-requires` `formatVersion` bound, for completion and hover.
    pub(super) fn admits_format(&self, schema: Schema<'_>) -> bool {
        crate::schema_keywords::format_requirement(schema)
            .is_none_or(|requirement| self.admits_requirement(requirement))
    }

    pub(super) fn admits_requirement(
        &self,
        requirement: crate::schema_keywords::FormatRequirement,
    ) -> bool {
        self.schemas.context.admits_requirement(requirement)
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
        Some(if self.admits_requirement(requirement) {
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
        Some(schema.get(if self.admits_requirement(requirement) {
            "then"
        } else {
            "else"
        }))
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
        self.resolve_schema_ref_if(base, reference, |_| true)
    }

    /// [`Self::resolve_schema_ref`] if `follows` accepts the document, which
    /// is not loaded for that.
    fn resolve_schema_ref_if(
        &self,
        base: &str,
        reference: &str,
        follows: impl FnOnce(&str) -> bool,
    ) -> Option<(&str, RefId, Schema<'_>)> {
        let (document, fragment) = reference.split_once('#').unwrap_or((reference, ""));
        let key = self.reference_document(base, document)?;
        if !follows(key) {
            return None;
        }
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
        let mut shape_budget = if recursive {
            MAX_RECURSIVE_SCHEMA_SHAPE_NODES
        } else {
            0
        };
        self.schema_property_depth(name, schema, schema_path, 0, &mut shape_budget, None)
    }

    #[allow(clippy::too_many_arguments)]
    fn schema_property_depth(
        &self,
        name: &str,
        schema: Schema<'_>,
        schema_path: &str,
        depth: usize,
        shape_budget: &mut usize,
        stopped: Option<Stopped<'_>>,
    ) -> BedrockSchemaProperty {
        let schema = match self.bounded_member(schema) {
            // A bounded member reads as its live link.
            Some(BoundedMember::Live(live)) => live,
            // A version that lacks the member has nothing to describe.
            Some(BoundedMember::Absent) => {
                let mut property = SchemaMetadata::default().into_property(name);
                property.do_not_suggest = true;
                return property;
            }
            None => schema,
        };
        self.schema_property_uncached(name, schema, schema_path, depth, shape_budget, stopped)
    }

    /// What a menu shows and inserts for a property with `schema`, read into
    /// `metadata`: whether its types include an object no `type` names, or
    /// `None` when the document's format version lacks the property.
    fn completion_metadata<'s, S: SchemaMetadataSink<'s>>(
        &'s self,
        schema: Schema<'s>,
        schema_path: &str,
        metadata: &mut S,
    ) -> Option<bool> {
        let schema = self.collect_property_metadata(schema, schema_path, metadata)?;
        if matches!(self.format_branch(schema), Some(None)) {
            metadata.record_field(SchemaMetadataField::DoNotSuggest(true));
        }
        Some(self.schema_is_objectish(schema, schema_path, &mut HashSet::default()))
    }

    /// Hand `metadata` what the property `schema` says about itself. Returns
    /// the schema it reads as, if its format version has it.
    fn collect_property_metadata<'s, S: SchemaMetadataSink<'s>>(
        &'s self,
        schema: Schema<'s>,
        schema_path: &str,
        metadata: &mut S,
    ) -> Option<Schema<'s>> {
        let schema = match self.bounded_member(schema) {
            // The bound can come with requirements on the project, which only
            // the compiler of menus knows to be there when they are met.
            Some(BoundedMember::Live(live)) if !metadata.hides(schema_path, schema) => live,
            Some(BoundedMember::Absent) => return None,
            _ => schema,
        };
        self.collect_schema_metadata(schema, schema_path, &mut HashSet::default(), metadata);
        Some(schema)
    }

    #[allow(clippy::too_many_arguments)]
    fn schema_property_uncached(
        &self,
        name: &str,
        schema: Schema<'_>,
        schema_path: &str,
        depth: usize,
        shape_budget: &mut usize,
        stopped: Option<Stopped<'_>>,
    ) -> BedrockSchemaProperty {
        let mut metadata = SchemaMetadata::default();
        self.collect_schema_metadata(schema, schema_path, &mut HashSet::default(), &mut metadata);
        let mut property = metadata.into_property(name);
        // A member only its format versions define is not offered elsewhere.
        if matches!(self.format_branch(schema), Some(None)) {
            property.do_not_suggest = true;
        }
        self.collect_embedded_language_rules(
            schema,
            schema_path,
            &mut HashSet::default(),
            &mut property.embedded_languages,
        );
        property.reference = self.schema_reference(schema, schema_path, &mut HashSet::default());
        let objectish = self.schema_is_objectish(schema, schema_path, &mut HashSet::default());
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
            self.collect_item_schemas(
                schema,
                schema_path,
                &mut HashSet::default(),
                &mut item_schemas,
            );
            for (item, item_path) in item_schemas {
                let item =
                    self.schema_property_depth("[]", item, &item_path, depth + 1, &mut 0, stopped);
                match property.items.as_mut() {
                    Some(existing) => merge_schema_property_value(existing, item),
                    None => property.items = Some(Box::new(item)),
                }
            }
        }
        // Entity component schemas contain large, mutually-referenced
        // unions. Keep recursive editor metadata bounded so requesting
        // the complete component catalog remains interactive.
        if *shape_budget == 0 {
            return property;
        }
        schema_shape::grow(
            self,
            property,
            schema,
            schema_path,
            depth,
            shape_budget,
            stopped,
        )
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
            &mut HashSet::default(),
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
        dedup_json_values(&mut metadata.value_literals);
        Some(metadata)
    }

    fn collect_schema_metadata<'s, S: SchemaMetadataSink<'s>>(
        &'s self,
        schema: Schema<'s>,
        schema_path: &str,
        visited: &mut Visited,
        sink: &mut S,
    ) {
        if !sink.enter(schema_path, schema) {
            return;
        }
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
            let hidden = sink.hides(schema_path, schema);
            sink.record_field(SchemaMetadataField::DoNotSuggest(hidden));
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
            if let Some(values) = EnumValues::of(schema) {
                sink.record_enum(values);
            }
            if sink.wants_values() {
                if let Some(value) = schema.get("const") {
                    let description = schema.get("description").filter(|node| node.is_string());
                    sink.record_value(value, description);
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
                    sink.record_value_set(values, descriptions);
                }
            }
        }
        if sink.is_complete() {
            return;
        }
        if let Some(reference) = schema.get("$ref").and_then(Schema::as_str) {
            if let Some((reference_path, reference_id, referenced)) =
                self.resolve_schema_ref_if(schema_path, reference, |document| {
                    sink.follows(document)
                })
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
            // An alternative can be accepted without being offered. Its
            // siblings still are, so the flag must not reach the value. It
            // does if it's all there is, as for components of older versions.
            let mut others_offered = None;
            for branch in branches() {
                if keyword != "allOf"
                    && sink.hides(schema_path, branch)
                    && *others_offered.get_or_insert_with(|| {
                        branches().any(|branch| !sink.hides(schema_path, branch))
                    })
                {
                    continue;
                }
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
            if !schema_ir::instance_is_one_of(value, values) {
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

impl<'s> SchemaMetadataSink<'s> for CompletionDocumentationBuilder {
    fn request(&self) -> SchemaMetadataRequest {
        match self.target {
            BedrockCompletionTarget::Property { include_values, .. } => {
                SchemaMetadataRequest::property_documentation(include_values)
            }
            BedrockCompletionTarget::Value(_) => SchemaMetadataRequest::value_documentation(),
        }
    }

    fn record_field(&mut self, field: SchemaMetadataField<'s>) {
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

    fn record_enum(&mut self, values: EnumValues<'s>) {
        let BedrockCompletionTarget::Value(label) = &self.target else {
            for value in values.values {
                self.record_value(value, None);
            }
            return;
        };
        if !values.values.is_sorted_strings() {
            for (index, value) in values.values.iter().enumerate() {
                self.record_value(value, values.description(index));
            }
            return;
        }
        let position = values.values.sorted_start(label);
        if values.sorted_text(position) != Some(label) {
            return;
        }
        self.value_found = true;
        if self.value_description.is_none() {
            self.value_description = values.sorted_description(position).map(str::to_owned);
        }
    }

    fn record_value(&mut self, value: Schema<'s>, description: Option<Schema<'s>>) {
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
        if !MetadataValue::Node(value).displays_as(label) {
            return;
        }
        self.value_found = true;
        if self.value_description.is_none() {
            self.value_description = description.and_then(Schema::as_str).map(str::to_owned);
        }
    }

    fn record_value_set(&mut self, values: crate::Names, descriptions: ReferenceDescriptions) {
        if let BedrockCompletionTarget::Value(label) = &self.target {
            if !values.contains(label) {
                return;
            }
            self.value_found = true;
            if self.value_description.is_none() {
                self.value_description = descriptions.get(label);
            }
            return;
        }
        // A property asks for values only to list them, without descriptions.
        for value in values.iter() {
            if !self.allowed_values.contains(value) {
                self.allowed_values.insert(value.to_owned());
            }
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
    /// The sorted project values a [`REFERENCE_SET_KEYWORD`] node allows, read
    /// from this catalog's context instead of an `enum` copied into the schema.
    /// An empty set constrains nothing, as the projected `{}` it replaces did.
    pub(crate) fn reference_set_at(&self, schema: Schema<'_>) -> Option<crate::Names> {
        self.reference_names_at(schema).map(|(_, values)| values)
    }

    /// The names a [`REFERENCE_SET_KEYWORD`] node allows here, if any, and the
    /// query they answer.
    fn reference_names_at(&self, schema: Schema<'_>) -> Option<(crate::IndexQuery, crate::Names)> {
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
    fn completion_names_at(&self, schema: Schema<'_>) -> Option<crate::Names> {
        self.schemas
            .context
            .completion_set_for(schema.get(crate::schema_keywords::COMPLETION_SET_KEYWORD)?)
            .filter(|values| !values.is_empty())
    }

    /// The strings a value set marker allows here: a project reference set or
    /// a string completion source, both read from this catalog's context.
    fn value_names_at(&self, schema: Schema<'_>) -> Option<crate::Names> {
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
        Some((values, self.describe_names(&query)))
    }

    /// Where the names `query` finds are from.
    fn describe_names(&self, query: &crate::IndexQuery) -> ReferenceDescriptions {
        self.schemas.context.reference_set_descriptions(
            query,
            &|kind| self.feature_label(kind).to_owned(),
            &|kind| self.feature_unit(kind).to_ascii_lowercase(),
        )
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
    let required = schema.as_object()?.get("required")?.as_array()?;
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
            code: "required",
            instance_path: String::new(),
            message: format!("Missing required property `{name}`."),
            help: "Add the required property to this object.",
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

/// A resolved `$ref` target: its document, by the stored key's address, and
/// its node. Walks compare these instead of building `key#fragment` strings.
pub(crate) type RefId = (usize, schema_ir::NodeId);

/// References a walk followed, with the length of the path still to walk
/// below them ([`WHOLE`] when the walk does not continue along a path).
pub(crate) type Visited = salp_syntax::FastSet<(RefId, usize)>;

/// The path length of a [`Visited`] entry for walks without a path.
pub(crate) const WHOLE: usize = usize::MAX;

thread_local! {
    /// Scratch for the key a relative reference resolves to.
    static REFERENCE_KEY: std::cell::RefCell<String> = const { std::cell::RefCell::new(String::new()) };
}

/// The bundled document key a non-empty `$ref` document part names, relative to `base`.
#[cfg(any(test, feature = "compile"))]
#[inline]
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

/// A format-bounded member, read in the active document's version.
#[derive(Clone, Copy)]
enum BoundedMember<'s> {
    /// The bare reference the member reads as.
    Live(Schema<'s>),
    /// The version lacks the member.
    Absent,
}

/// The URL prefix of bundled schema documents. The rest is the document's
/// path in the data, such as `bedrock/schema/entity/main.json`, which is also
/// its key.
pub(crate) const BUNDLED_SCHEMA_URL: &str = "file:///data/";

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

/// An empty URI fragment names the root. A slash names the empty key.
fn split_schema_reference(reference: &str) -> (&str, Option<String>) {
    match reference.split_once('#') {
        None => (reference, None),
        Some((path, "")) => (path, None),
        Some((path, fragment)) => (path, Some(format!("/{}", fragment.trim_start_matches('/')))),
    }
}

fn resolve_schema_reference_with_pointer(
    base: &str,
    reference: &str,
) -> Option<(String, Option<String>)> {
    let (path, fragment) = split_schema_reference(reference);
    let target = if path.is_empty() {
        base.to_owned()
    } else {
        resolve_schema_reference(base, path)?
    };
    Some((target, fragment))
}

fn normalize_schema_reference(reference: &str) -> Option<(String, Option<String>)> {
    let reference = reference
        .strip_prefix("/data/")
        .or_else(|| reference.strip_prefix(BUNDLED_SCHEMA_URL))
        .unwrap_or(reference);
    let (path, fragment) = split_schema_reference(reference);
    let path = path.trim_start_matches('/');
    if path.is_empty() {
        return None;
    }
    Some((path.to_owned(), fragment))
}

#[cfg(test)]
mod bundled_entity_predicate_tests;
#[cfg(test)]
mod conditional_reference_tests;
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
