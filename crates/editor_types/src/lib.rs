//! Data-only schema and editor projections shared by catalog, analysis and wire contracts.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

pub mod editor_wire;

/// Image formats Bedrock reads for a texture, in the order a reference
/// without an extension resolves them. One list for packs, previews and the
/// IDE (exported as `IMAGE_EXTENSIONS` in `@salplabs/protocol`).
pub const IMAGE_EXTENSIONS: [&str; 4] = ["png", "tga", "jpg", "jpeg"];

/// Whether `extension` (without the dot, any case) is one of [`IMAGE_EXTENSIONS`].
pub fn is_image_extension(extension: &str) -> bool {
    IMAGE_EXTENSIONS
        .iter()
        .any(|image| image.eq_ignore_ascii_case(extension))
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", ts(rename = "JsonEditorProperty", optional_fields = nullable))]
pub struct BedrockSchemaProperty {
    pub name: String,
    pub title: Option<String>,
    pub description: Option<String>,
    pub markdown_description: Option<String>,
    pub values: Vec<String>,
    pub value_descriptions: BTreeMap<String, String>,
    /// Typed enum/const values. `values` remains for older consumers that
    /// only understand strings, while this field preserves the JSON shape
    /// required to insert booleans, numbers, nulls, and mixed enums safely.
    pub value_options: Vec<BedrockSchemaValue>,
    /// JSON types accepted directly by this property. This is intentionally
    /// additive metadata: schemas that express their type only through a
    /// complex combinator may leave it empty.
    pub types: Vec<String>,
    #[cfg_attr(feature = "typescript", ts(type = "unknown", optional))]
    pub default: Option<Value>,
    #[cfg_attr(feature = "typescript", ts(type = "unknown[]"))]
    pub default_snippets: Vec<Value>,
    pub deprecated: bool,
    /// `doNotSuggest` is intentionally separate from deprecation. A schema
    /// may hide a property from completion without marking existing content
    /// as deprecated.
    pub do_not_suggest: bool,
    pub read_only: bool,
    /// Whether this property is required by the containing object schema.
    pub required: bool,
    pub sort_text: Option<String>,
    /// Known child properties for object-valued schemas. Unknown JSON keys are
    /// intentionally not represented here, but remain valid source content.
    pub properties: Vec<BedrockSchemaProperty>,
    /// The schema for each item of an array-valued property.
    pub items: Option<Box<BedrockSchemaProperty>>,
    /// Metadata for object-valued properties that accept schema-defined
    /// dynamic keys (for example component, event, or animation maps).
    pub dynamic: Option<BedrockDynamicProperty>,
    /// Embedded language editors that may be used for string values at this
    /// schema location. Multiple entries are valid for union schemas whose
    /// activation prefixes distinguish the language.
    #[cfg_attr(feature = "typescript", ts(as = "Option<_>", optional))]
    pub embedded_languages: Vec<BedrockEmbeddedLanguage>,
    /// What this value refers to, from the schema's `x-salp-reference`
    /// annotation (for example `{ kind: "entity", key: "event" }` for an
    /// entity event identifier). Editors use it to find wiring points without
    /// guessing from property names or descriptions.
    pub reference: Option<BedrockSchemaReference>,
    /// Validation keywords a visual editor can check while the user types
    /// (`minimum`, `maxLength`, `pattern`, `maxItems`, …). Omitted when empty.
    #[serde(skip_serializing_if = "BedrockSchemaConstraints::is_empty")]
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(as = "Option<_>", optional))]
    pub constraints: BedrockSchemaConstraints,
    /// Schema `examples`, offered as suggestions for free-form values.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(type = "unknown[]", optional = nullable))]
    pub examples: Vec<Value>,
}

/// JSON Schema validation keywords exposed to editors. The first value found
/// while following `$ref` and combinators wins, matching other metadata.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(
    feature = "typescript",
    ts(rename = "JsonEditorConstraints", optional_fields)
)]
pub struct BedrockSchemaConstraints {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(type = "number", optional))]
    pub minimum: Option<serde_json::Number>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(type = "number", optional))]
    pub maximum: Option<serde_json::Number>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(type = "number", optional))]
    pub exclusive_minimum: Option<serde_json::Number>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(type = "number", optional))]
    pub exclusive_maximum: Option<serde_json::Number>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(type = "number", optional))]
    pub multiple_of: Option<serde_json::Number>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(type = "number", optional))]
    pub min_length: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(type = "number", optional))]
    pub max_length: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pattern: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub format: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(type = "number", optional))]
    pub min_items: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(type = "number", optional))]
    pub max_items: Option<u64>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(as = "Option<_>", optional))]
    pub unique_items: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(type = "number", optional))]
    pub min_properties: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(type = "number", optional))]
    pub max_properties: Option<u64>,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", ts(rename = "JsonEditorReference", optional_fields = nullable))]
pub struct BedrockSchemaReference {
    pub kind: String,
    pub key: String,
    /// `document` when the referenced values live in the same file.
    pub scope: String,
}

/// A place that a schema has for a reference, for example for the name of an event.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SchemaReferencePlace {
    /// Keys from the location down, with `*` for the items of a list.
    pub path: Vec<String>,
    /// The title of each key, or nothing if it has none.
    pub titles: Vec<String>,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", ts(rename = "JsonEditorValue", optional_fields = nullable))]
pub struct BedrockSchemaValue {
    #[cfg_attr(feature = "typescript", ts(type = "unknown"))]
    pub value: Value,
    pub description: Option<String>,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", ts(rename = "JsonEditorEmbeddedLanguage", optional_fields = nullable))]
pub struct BedrockEmbeddedLanguage {
    pub language: String,
    pub starts_with: Vec<String>,
    pub not_starts_with: Vec<String>,
    pub leading_slash: EmbeddedMcfunctionLeadingSlash,
}

/// A `propertyNames` pattern and the schema's `patternErrorMessage` for it.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[cfg_attr(
    feature = "typescript",
    ts(rename = "JsonEditorPropertyNamePattern", optional_fields)
)]
pub struct BedrockPropertyNamePattern {
    pub pattern: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// Schema metadata needed to safely insert a named property into an open
/// object map. This deliberately contains no Studio-specific terminology.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", ts(rename = "JsonEditorDynamicProperty", optional_fields = nullable))]
pub struct BedrockDynamicProperty {
    pub key_patterns: Vec<String>,
    pub key_pattern_required: bool,
    /// Every name must match all of these, whatever `key_patterns` allow.
    /// Patterns that only some branches of a union ask for are left out.
    pub property_name_patterns: Vec<BedrockPropertyNamePattern>,
    pub property_name_values: Vec<String>,
    pub value_types: Vec<String>,
    pub values: Vec<String>,
    /// Raw enum/const values, including numbers and booleans that cannot be
    /// represented by the legacy string-only `values` field.
    #[cfg_attr(feature = "typescript", ts(type = "unknown[]", optional = nullable))]
    pub value_literals: Vec<Value>,
    #[cfg_attr(feature = "typescript", ts(type = "unknown", optional))]
    pub default: Option<Value>,
    #[cfg_attr(feature = "typescript", ts(type = "unknown[]"))]
    pub default_snippets: Vec<Value>,
    pub title: Option<String>,
    pub description: Option<String>,
}

/// How a JSON string location uses `/` to distinguish embedded commands.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EmbeddedMcfunctionLeadingSlash {
    /// Both command spellings are accepted.
    #[default]
    Optional,
    /// The location is command-only and reports a diagnostic without `/`.
    Required,
    /// The location is command-only and reports a diagnostic when `/` is present.
    Forbidden,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JsonEditorModel {
    pub file_type: Option<String>,
    pub pointer: String,
    pub properties: Vec<BedrockSchemaProperty>,
    pub allows_dynamic_properties: bool,
    pub dynamic_properties: Option<BedrockDynamicProperty>,
    pub valid: bool,
    pub diagnostics: Vec<JsonEditorDiagnostic>,
    /// A bounded projection: request a narrower pointer to expand omitted descendants.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(as = "Option<_>", optional))]
    pub truncated: bool,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct JsonEditorDiagnostic {
    pub code: String,
    pub pointer: String,
    pub message: String,
    pub help: String,
}

impl BedrockSchemaConstraints {
    pub fn is_empty(&self) -> bool {
        self == &Self::default()
    }
}

/// Portable policy and semantic argument bindings for one embedded Molang field.
/// Sources are schema references interpreted by the host, never by the parser.
#[derive(Debug, Clone, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MolangContext {
    /// Adjacent strings in this array are fragments of one logical script.
    #[serde(default)]
    pub join_array: bool,
    #[serde(default)]
    pub queries: MolangQueryPolicy,
    /// None means the host environment is unknown, preserving standalone behavior.
    #[serde(default)]
    pub capabilities: Option<std::collections::BTreeSet<String>>,
    #[serde(default)]
    pub arguments: std::collections::BTreeMap<String, String>,
    /// Whose variables the field reads and writes. None: an actor's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub variables: Option<MolangVariableOwner>,
}

/// The instance a Molang field's `variable.*` belongs to, which sets the
/// strings that share it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MolangVariableOwner {
    /// An entity, attachable or other actor, on one side of the pack.
    Actor,
    /// A particle emitter, in its effect file.
    Particle,
    /// A script that starts a particle effect and sets up the emitter's
    /// variables from the actor's files.
    ParticleSetup,
    /// One world generation feature or feature rule.
    Worldgen,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MolangQueryPolicy {
    /// None or ["*"] allows all queries; [] allows none. Denials win.
    #[serde(default)]
    pub allow: Option<std::collections::BTreeSet<String>>,
    #[serde(default)]
    pub deny: std::collections::BTreeSet<String>,
}

impl MolangQueryPolicy {
    pub fn allows(&self, name: &str) -> bool {
        self.allow
            .as_ref()
            .is_none_or(|allow| allow.contains("*") || allow.contains(name))
            && !self.deny.contains("*")
            && !self.deny.contains(name)
    }
}
