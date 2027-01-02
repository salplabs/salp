//! Language transport contracts.

use super::*;

/// One blob per message: JSON-RPC in UTF-8, or the answer to a binary request
/// for colors or a completion menu, as [`editor_wire`] describes it.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspMessageBatch {
    #[cfg_attr(feature = "typescript", ts(type = "Array<Uint8Array>"))]
    pub messages: Vec<Blob>,
    pub pending: bool,
}

/// What other programs changed in the project, once the session has taken it in.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspOutsideChanges {
    pub batch: LspMessageBatch,
    pub paths: Vec<String>,
    /// Any other file may have changed too: the session read them all again.
    pub everything: bool,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspSessionOpen {
    pub session_id: String,
    pub root_uri: String,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileChange {
    pub path: String,
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub source: Option<String>,
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(type = "number | null", optional = nullable))]
    pub revision: Option<u64>,
}

/// Generic text storage lets LSP services retain Arc<str> without copying payloads.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LspWorkspaceFile<S = String> {
    pub path: String,
    pub source: S,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LspWorkspaceSnapshot<S = String> {
    pub root_uri: String,
    pub config_source: String,
    pub files: Vec<LspWorkspaceFile<S>>,
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(type = "number", optional = nullable))]
    pub revision: u64,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspOpenRequest {
    pub path: String,
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub root_uri: Option<String>,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionIdRequest {
    pub session_id: String,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScriptModulesRequest {
    pub session_id: String,
    /// Look for newer types of the same Minecraft version first, and use them
    /// in every open project.
    pub update: bool,
}

/// A Minecraft module that scripts are checked with.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ScriptModule {
    pub name: String,
    /// The npm version of its types.
    pub version: String,
    /// The folder of the pack that selects it, or `None` for a library that
    /// every script can import.
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub pack: Option<String>,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspSendRequest {
    pub session_id: String,
    /// JSON-RPC in UTF-8, or a binary edit or request for colors or a
    /// completion menu, as [`editor_wire`] describes it.
    #[cfg_attr(feature = "typescript", ts(type = "Array<Uint8Array>"))]
    pub messages: Vec<Blob>,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspPollRequest {
    pub session_id: String,
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub force: Option<bool>,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspFileChangeRequest {
    pub session_id: String,
    pub change: WorkspaceFileChange,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspFileChangesRequest {
    pub session_id: String,
    pub changes: Vec<WorkspaceFileChange>,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspSnapshotRequest<S = String> {
    pub session_id: String,
    pub snapshot: LspWorkspaceSnapshot<S>,
}

/// A zero-based position in a document (LSP line/UTF-16 character).
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TextPosition {
    pub line: u32,
    pub character: u32,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TextRange {
    pub start: TextPosition,
    pub end: TextPosition,
}

/// Project data answered from a language session's analysis, for editors
/// that are not plain text views (visual JSON editors, feature groups, …).
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum LanguageQuery {
    /// Monotonic retained analysis revision, including effective open sources.
    ProjectRevision,
    RenamePlan {
        path: String,
        position: TextPosition,
        new_name: String,
    },
    CodeActionPlans {
        path: String,
        range: TextRange,
    },
    /// Read-only declarations bundled with the script language engine.
    TypeScriptSource {
        path: String,
    },
    /// Editor models at several pointers of one document, answered in one
    /// round trip against the same document version (visual editors ask for
    /// the root and every expanded group at once).
    JsonEditorModels {
        uri: String,
        pointers: Vec<String>,
        #[serde(default)]
        recursive: bool,
        /// Hosts using published diagnostics can request metadata without
        /// synchronously validating the entire document before first paint.
        #[serde(default)]
        #[cfg_attr(feature = "typescript", ts(optional = nullable))]
        skip_validation: Option<bool>,
        /// Shapes the client has kept from earlier answers. With this, the answer names the
        /// shape of each model, and leaves out those the client has or that came before.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[cfg_attr(feature = "typescript", ts(optional = nullable))]
        known: Option<Vec<String>>,
    },
    /// Every place below a pointer whose schema refers to a kind and key of
    /// names, whether the document has it or not. For example all places in
    /// the components of an entity that can trigger an event.
    SchemaReferencePlaces {
        uri: String,
        pointer: String,
        kind: String,
        key: String,
    },
    /// The document's top-level transformer comment and the transformers the
    /// project knows, for visual editing of `@import(…)`-style statements.
    JsonTransformers {
        uri: String,
    },
    /// Files connected to a project-relative path (packSpider). With a
    /// release, a `__vanilla__/` seed is the release's own file and its
    /// members resolve layered, the project's file at a member's pack path
    /// first; see `salp_bedrock::Layers::feature_group`.
    FeatureGroup {
        path: String,
        /// The vanilla release layered under the project.
        #[serde(default)]
        #[cfg_attr(feature = "typescript", ts(optional = nullable))]
        vanilla: Option<crate::VanillaVersion>,
    },
    /// Every connected feature in the retained project index.
    FeatureGroups,
    /// The files that use a project file and the files it uses, each with
    /// the values that name the other.
    FileReferences {
        path: String,
    },
    /// Project files nothing is known to use: no references, no vanilla
    /// file they replace, no command or script naming them, not kept.
    UnusedFiles,
    /// Geometries, textures and animations bound by the model owners of a path.
    ModelAssets {
        path: String,
        /// The vanilla release layered under the project; see `FeatureVisual`.
        #[serde(default)]
        #[cfg_attr(feature = "typescript", ts(optional = nullable))]
        vanilla: Option<crate::VanillaVersion>,
    },
    /// What shows the feature a path defines.
    FeatureVisual {
        path: String,
        /// The vanilla release layered under the project; see `FeatureVisual`.
        #[serde(default)]
        #[cfg_attr(feature = "typescript", ts(optional = nullable))]
        vanilla: Option<crate::VanillaVersion>,
    },
    /// Every definition of a duplicable file type (`entity`, `block`, ...)
    /// Create Feature can start from, named from the language files.
    FeatureCatalog {
        kind: String,
    },
    /// Provenance-aware indexed references, with revision-bound continuation.
    SymbolReferences {
        path: String,
        position: TextPosition,
        #[serde(default)]
        allow_text_fallback: bool,
        #[serde(default)]
        offset: u32,
        #[serde(default = "reference_page_limit")]
        limit: u32,
        #[serde(default)]
        #[cfg_attr(feature = "typescript", ts(type = "number | null", optional = nullable))]
        expected_revision: Option<u64>,
    },
    /// Paths whose lightning-cache values intersect `matches`.
    LightningFind {
        file_types: Vec<String>,
        cache_key: String,
        matches: Vec<String>,
        #[serde(default)]
        fetch_all: bool,
        /// The vanilla release layered under the project.
        #[serde(default)]
        #[cfg_attr(feature = "typescript", ts(optional = nullable))]
        vanilla: Option<crate::VanillaVersion>,
    },
    /// Lightning-cache data for a file type: every key, or one key's values.
    LightningCacheData {
        file_type: String,
        #[cfg_attr(feature = "typescript", ts(optional = nullable))]
        path: Option<String>,
        #[cfg_attr(feature = "typescript", ts(optional = nullable))]
        cache_key: Option<String>,
        /// The vanilla release layered under the project.
        #[serde(default)]
        #[cfg_attr(feature = "typescript", ts(optional = nullable))]
        vanilla: Option<crate::VanillaVersion>,
    },
    /// The values a schema location allows, as completion offers them there:
    /// its enums and vanilla catalogs, and what the project's index declares
    /// for its references. `reference` names the schema, optionally with a
    /// pointer: `general/reference/material.json`.
    SchemaValues {
        reference: String,
    },
    /// Every material vanilla and the project's `.material` files define,
    /// with what it inherits.
    Materials,
    /// The image each resource pack texture reference (`textures/blocks/stone`)
    /// names, layered: buffer, project file, then vanilla; see
    /// `salp_bedrock::Layers::texture_file`.
    TextureFiles {
        references: Vec<String>,
        /// The vanilla release layered under the project.
        #[serde(default)]
        #[cfg_attr(feature = "typescript", ts(optional = nullable))]
        vanilla: Option<crate::VanillaVersion>,
    },
    /// The images texture references name (resolved like `TextureFiles`),
    /// decoded into one array of square RGBA tiles for a block renderer's
    /// texture array. The service resolves, reads and decodes them off the
    /// session, so a world asks once per batch instead of once per face.
    BlockTextures {
        /// References whose first animation frame (the top square) fills a tile.
        frames: Vec<String>,
        /// References whose whole image fills a tile (model sheets).
        sheets: Vec<String>,
        /// Tile edge in texels; clamped to `1..=256`.
        tile: u32,
        /// Unsaved image buffers, read before the files at their paths.
        #[serde(default)]
        overlays: Vec<TextureOverlay>,
        /// The vanilla release layered under the project.
        #[serde(default)]
        #[cfg_attr(feature = "typescript", ts(optional = nullable))]
        vanilla: Option<crate::VanillaVersion>,
    },
    /// The world block library (blocks, terrain atlas, block geometry and
    /// inventory shapes) layered: buffer, project file, then vanilla; see
    /// `salp_bedrock::Layers::world_blocks`.
    WorldBlocks {
        /// The vanilla release layered under the project.
        #[serde(default)]
        #[cfg_attr(feature = "typescript", ts(optional = nullable))]
        vanilla: Option<crate::VanillaVersion>,
    },
    /// The terrain atlas keys whose textures name the image at `path` and
    /// the block materials that tint them by biome, layered: buffer, project
    /// file, then vanilla; see `salp_bedrock::Layers::biome_tints`.
    BiomeTints {
        path: String,
        /// The vanilla release layered under the project.
        #[serde(default)]
        #[cfg_attr(feature = "typescript", ts(optional = nullable))]
        vanilla: Option<crate::VanillaVersion>,
    },
    /// Go-to-definition for the JSON reference at `position`, layered:
    /// buffer, project file, then vanilla, so a project declaration hides
    /// the release's and an identifier or file only vanilla has resolves to
    /// its `__vanilla__/` file. A `__vanilla__/` path is the release's own
    /// file, its references resolved the same way; see
    /// `salp_bedrock::Layers::definitions`. Needs a language session.
    Definitions {
        path: String,
        position: TextPosition,
        /// The vanilla release layered under the project.
        vanilla: crate::VanillaVersion,
    },
    /// Every indexed `.lang` file.
    TranslationFiles,
    /// Every locale's value for a translation key.
    TranslationLookup {
        key: String,
    },
}

/// The sources a query reads. Only document queries can leave edits pending.
pub enum QueryInputs<'a> {
    Document,
    Project,
    /// The project and a release, with no answer from the release alone.
    Definitions(&'a crate::VanillaVersion),
    /// Resolve through layers even when no release is installed.
    Layers(Option<&'a crate::VanillaVersion>),
    /// Use the project index directly when no release is installed.
    OptionalLayers(Option<&'a crate::VanillaVersion>),
    /// Decode images outside the session using a snapshot of its packs.
    BlockTextures,
}

impl LanguageQuery {
    pub fn inputs(&self) -> QueryInputs<'_> {
        match self {
            Self::TypeScriptSource { .. }
            | Self::JsonEditorModels { .. }
            | Self::SchemaReferencePlaces { .. }
            | Self::JsonTransformers { .. } => QueryInputs::Document,
            Self::ProjectRevision
            | Self::SymbolReferences { .. }
            | Self::RenamePlan { .. }
            | Self::CodeActionPlans { .. }
            | Self::FeatureGroups
            | Self::FileReferences { .. }
            | Self::UnusedFiles
            | Self::FeatureCatalog { .. }
            | Self::TranslationFiles
            | Self::TranslationLookup { .. }
            | Self::SchemaValues { .. }
            | Self::Materials => QueryInputs::Project,
            Self::Definitions { vanilla, .. } => QueryInputs::Definitions(vanilla),
            Self::TextureFiles { vanilla, .. }
            | Self::WorldBlocks { vanilla }
            | Self::BiomeTints { vanilla, .. } => QueryInputs::Layers(vanilla.as_ref()),
            Self::FeatureGroup { vanilla, .. }
            | Self::ModelAssets { vanilla, .. }
            | Self::FeatureVisual { vanilla, .. }
            | Self::LightningFind { vanilla, .. }
            | Self::LightningCacheData { vanilla, .. } => {
                QueryInputs::OptionalLayers(vanilla.as_ref())
            }
            Self::BlockTextures { .. } => QueryInputs::BlockTextures,
        }
    }
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspQueryRequest {
    /// The language session whose project answers. Without one, the layered
    /// queries that carry `vanilla` answer over the release alone (the same
    /// `Layers` resolver with no project layer), so previews ask one way
    /// before a project is indexed; every other query needs a session.
    pub session_id: Option<String>,
    pub query: LanguageQuery,
}

/// An unsaved image buffer a block texture batch reads before the file.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextureOverlay {
    /// Project path of the image (`RP/textures/blocks/stone.png`).
    pub path: String,
    #[cfg_attr(feature = "typescript", ts(type = "Uint8Array"))]
    pub bytes: Blob,
}

/// Tile index of a reference no layer has an image for, or whose image
/// could not be decoded.
pub const BLOCK_TEXTURE_MISSING: u32 = u32::MAX;

/// Color of a tile whose image format the service does not decode (JPEG,
/// WebP): its pixels are empty and the client decodes `files[tile]` itself.
pub const BLOCK_TEXTURE_UNDECODED: u32 = u32::MAX - 1;

/// A `BlockTextures` answer, columnar so the renderer copies tiles straight
/// into its texture array. Little-endian `u32` columns:
///
/// - `indices`: one tile index per requested reference, `frames` then
///   `sheets`, or [`BLOCK_TEXTURE_MISSING`]. References naming the same
///   image share a tile.
/// - `colors`: one average opaque color (`0xRRGGBB`) per tile, or
///   [`BLOCK_TEXTURE_UNDECODED`] for a tile the client decodes.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockTextureArray {
    /// Tile edge in texels.
    pub tile: u32,
    /// The answer path each tile was decoded from, by tile.
    pub files: Vec<String>,
    #[cfg_attr(feature = "typescript", ts(type = "Uint8Array"))]
    pub indices: Blob,
    #[cfg_attr(feature = "typescript", ts(type = "Uint8Array"))]
    pub colors: Blob,
    /// `tile × tile × 4` RGBA bytes per tile, top row first.
    #[cfg_attr(feature = "typescript", ts(type = "Uint8Array"))]
    pub pixels: Blob,
}

/// The leading `/* … */` comment. Offsets are UTF-16 code units, matching
/// JavaScript strings; `end` is just past `*/`.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TransformerComment {
    pub start: u32,
    pub end: u32,
    /// The comment does not parse; statements are empty.
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub error: Option<String>,
    pub statements: Vec<TransformerStatementInfo>,
}

/// One `@name<option=value>(arguments)` statement.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TransformerStatementInfo {
    pub name: String,
    pub arguments: Vec<String>,
    pub options: BTreeMap<String, String>,
    /// `arguments` and `options` as the comment writes them. The plain values
    /// don't tell `"42"` from `42`.
    pub argument_literals: Vec<String>,
    pub option_literals: BTreeMap<String, String>,
    /// UTF-16 offsets of the statement text.
    pub start: u32,
    pub end: u32,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TransformerOptionDescriptor {
    pub name: String,
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub description: Option<String>,
    /// Allowed values; empty means free text.
    pub values: Vec<String>,
}

/// What a transformer is and accepts.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TransformerDescriptor {
    pub name: String,
    pub detail: String,
    pub options: Vec<TransformerOptionDescriptor>,
    /// `"path"` (project files), `"text"` or `"none"`.
    pub argument_kind: String,
    pub argument_label: String,
    pub argument_description: String,
    pub argument_required: bool,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FeatureGroupMember {
    pub path: String,
    pub kind: String,
    pub role: String,
    pub identifiers: Vec<String>,
    /// Set on shared files (`blocks.json`, texture atlases, ...): the records
    /// in them this feature uses. A copy of the feature adds records instead
    /// of copying the file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub records: Option<Vec<FeatureGroupRecord>>,
    /// Values in this file that name a record of a shared member.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub references: Option<Vec<FeatureGroupReference>>,
    /// Single-group queries of a duplicable feature: whether a copy owns this
    /// member, so it takes the new identifier, by the seed kind's rule.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub owned: Option<bool>,
}

/// One record of a shared file, found through lightning provenance.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub struct FeatureGroupRecord {
    /// JSON pointer of the whole record: an object member or an array item.
    pub pointer: String,
    /// The value the record is found by, such as a texture key or identifier.
    pub key: String,
    /// JSON pointer of `key` when it is a property inside the record rather
    /// than the record's own object key.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub key_pointer: Option<String>,
}

/// A value in a member that names a record of a shared member.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub struct FeatureGroupReference {
    /// JSON pointer of the referencing string.
    pub pointer: String,
    pub value: String,
    /// Path of the shared member whose record it names.
    pub target: String,
}

/// How a feature of the seed's kind is duplicated, from its file definition.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FeatureDuplicateRule {
    /// What a duplicate is called in the UI, such as `Entity`.
    pub label: String,
    /// Member kinds a copy can own; members report `owned` themselves.
    pub owns: Vec<String>,
    /// Translation key of the feature's name, with `{identifier}`; absent
    /// when the game shows no name for it, such as a particle's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub name_key: Option<String>,
    /// Other translation keys of the feature, such as its spawn egg's name.
    pub related_name_keys: Vec<String>,
    /// Member kinds a copy never includes, such as recipes and scripts.
    pub skip: Vec<String>,
}

/// A directed connection followed by the feature-group resolver.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FeatureGroupConnection {
    pub from: String,
    pub to: String,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FeatureGroup {
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub seed_path: Option<String>,
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub seed_identifier: Option<String>,
    pub members: Vec<FeatureGroupMember>,
    /// Direct connections from a single-path query. Bulk listings omit these.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub connections: Option<Vec<FeatureGroupConnection>>,
    /// Present when the seed's kind can be duplicated.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub duplicate: Option<FeatureDuplicateRule>,
}

/// Who uses a project file and what it uses, from the project index's
/// static references (PackSpider edges), unsaved buffers included.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileReferences {
    pub path: String,
    /// The file's type (`entity`, `function`, `texture`, ...).
    pub kind: String,
    /// Files that name this one; their sites are in them. Sorted by path.
    pub incoming: Vec<FileReferenceLink>,
    /// What this file names; the sites are in this file. Sorted by path.
    pub outgoing: Vec<FileReferenceLink>,
    /// False when the project has sources that can name files at runtime
    /// (scripts), so a file without incoming references may still be used.
    pub complete: bool,
    /// What the references cover.
    pub coverage: String,
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub revision: u64,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UnusedFile {
    pub path: String,
    pub kind: String,
    /// Why it looks unused, and what may still use it.
    pub reason: String,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileReferenceLink {
    pub path: String,
    pub kind: String,
    /// Whether the project holds a file at `path`; a missing one is a
    /// vanilla or unresolved path.
    pub exists: bool,
    /// The values naming the other file. Empty when the link comes through
    /// a shared catalog record (a block's texture through `terrain_texture.json`).
    pub sites: Vec<FileReferenceSite>,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileReferenceSite {
    /// The value's range in the referencing file, when it can be located.
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub range: Option<TextRange>,
    pub value: String,
}

/// A feature Create Feature can start from: one definition of a duplicable
/// file type, with the other definitions of the same feature as variants.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub struct FeatureCatalogEntry {
    /// The definition a copy starts from: the newest variant.
    pub path: String,
    pub identifier: String,
    /// The name the game shows (from the language file), else one read from
    /// the identifier, such as `Zombie Villager`.
    pub display_name: String,
    /// The definition's folder inside its pack, such as `entities/chemistry`.
    pub folder: String,
    /// Every definition of this feature, newest first, including `path`
    /// (`villager_v2.json` and `villager.json`); one entry when it has none.
    pub variants: Vec<FeatureCatalogVariant>,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub struct FeatureCatalogVariant {
    pub path: String,
    pub identifier: String,
}

/// A geometry identifier an owner names; `path` is absent when no indexed file declares it.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub struct ModelGeometryBinding {
    pub identifier: String,
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub path: Option<String>,
}

/// A client entity, block or attachable and the model assets it binds.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub struct ModelAssetOwner {
    pub path: String,
    pub kind: String,
    /// The description's `default` geometry first.
    pub geometries: Vec<ModelGeometryBinding>,
    /// The description's `default` texture first and the item icon last, so
    /// the first texture skins the model.
    pub texture_paths: Vec<String>,
    /// The item icon the owner shows outside the world: a client entity's
    /// spawn egg, or the icon of the item an attachable belongs to.
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub icon_texture_path: Option<String>,
    /// Animation and controller identifiers the owner names.
    pub animation_identifiers: Vec<String>,
    /// Client animations named directly or through animation controllers.
    pub animation_paths: Vec<String>,
    /// Animation and controller identifiers no indexed file declares. A
    /// controller's short state-animation name the owner declares is resolved.
    pub unresolved_animation_identifiers: Vec<String>,
    /// Client animation controllers the owner names.
    pub animation_controller_paths: Vec<String>,
    /// Render controller identifiers the owner names, in its order.
    pub render_controller_identifiers: Vec<String>,
    /// Files declaring the owner's render controllers.
    pub render_controller_paths: Vec<String>,
    /// Render controller identifiers no indexed file declares.
    pub unresolved_render_controller_identifiers: Vec<String>,
}

/// Model owners of a seed file. Entity, geometry and animation seeds list the
/// owners that reference their `seedIdentifiers`; a texture lists the owners
/// that draw it, and its terrain atlas keys as `seedIdentifiers`.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub struct ModelAssets {
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub seed_kind: Option<String>,
    pub seed_identifiers: Vec<String>,
    pub owners: Vec<ModelAssetOwner>,
}

/// What shows a feature, resolved from the layered index in one query: the
/// data a preview or studio needs to draw it, never the pixels. Every path is
/// resolved project first, then vanilla: a project path, or a
/// `__vanilla__/<edition>/<version>/<revision>/...` resource path for a file
/// only vanilla provides. Clients read them as given.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum FeatureVisual {
    /// The client entity or attachable model that shows an entity, client
    /// entity, attachable or geometry: its first geometry and texture are the
    /// description's defaults, and its geometry and animation paths resolved.
    Model { owner: Box<ModelAssetOwner> },
    /// A block, drawn by its identifier; `path` is its definition, absent
    /// for blocks the engine defines.
    Block {
        identifier: String,
        #[cfg_attr(feature = "typescript", ts(optional = nullable))]
        path: Option<String>,
    },
    /// A flat texture: an item icon, a particle's texture or a texture file.
    Sprite {
        texture_path: String,
        /// A particle definition whose billboard frame crops the texture.
        #[serde(default)]
        #[cfg_attr(feature = "typescript", ts(optional = nullable))]
        frame_source: Option<String>,
    },
    /// A structure file, or the one a jigsaw, template pool or feature places.
    Structure { path: String },
    /// Nothing the index connects can show it.
    #[default]
    None,
}

fn reference_page_limit() -> u32 {
    100
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ReferenceProvenance {
    Semantic,
    TextFallback,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ReferenceSymbolKind {
    Typed,
    Function,
    Translation,
    Text,
    Unavailable,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SymbolReferenceHit {
    pub path: String,
    pub range: TextRange,
    pub provenance: ReferenceProvenance,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolReferencePage {
    pub symbol: Option<String>,
    pub kind: ReferenceSymbolKind,
    pub hits: Vec<SymbolReferenceHit>,
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub revision: u64,
    pub offset: u32,
    pub total: u32,
    pub next_offset: Option<u32>,
    /// All available indexed results were returned, within stated coverage.
    pub complete: bool,
    /// Coverage remains partial even when the page is not truncated.
    pub coverage: String,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TranslationFile {
    pub path: String,
    pub locale: String,
    pub uri: String,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TranslationEntry {
    pub locale: String,
    pub value: String,
    pub uri: String,
    pub range: TextRange,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum LanguageQueryResult {
    ProjectRevision {
        #[cfg_attr(feature = "typescript", ts(type = "number"))]
        revision: u64,
    },

    RenamePlan {
        plan: SemanticEditPlan,
    },
    CodeActionPlans {
        actions: Vec<SemanticCodeAction>,
    },
    TypeScriptSource {
        source: Option<String>,
    },
    /// One entry per requested pointer, in request order.
    JsonEditorModels {
        models: Vec<Option<std::sync::Arc<JsonEditorModel>>>,
        /// Names of what the models are apart from their pointers, if `known` was sent.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[cfg_attr(feature = "typescript", ts(as = "Option<_>", optional))]
        shapes: Vec<Option<String>>,
    },
    SchemaReferencePlaces {
        places: Vec<SchemaReferencePlace>,
    },
    JsonTransformers {
        #[cfg_attr(feature = "typescript", ts(optional = nullable))]
        comment: Option<TransformerComment>,
        catalog: Vec<TransformerDescriptor>,
    },
    FeatureGroup {
        group: FeatureGroup,
    },
    FeatureGroups {
        groups: Vec<FeatureGroup>,
    },
    FileReferences {
        references: FileReferences,
    },
    UnusedFiles {
        files: Vec<UnusedFile>,
        #[cfg_attr(feature = "typescript", ts(type = "number"))]
        revision: u64,
    },
    ModelAssets {
        assets: ModelAssets,
    },
    FeatureVisual {
        visual: FeatureVisual,
    },
    FeatureCatalog {
        entries: Vec<FeatureCatalogEntry>,
    },
    SymbolReferences {
        page: SymbolReferencePage,
    },
    Paths {
        paths: Vec<String>,
    },
    CacheValues {
        values: Vec<String>,
    },
    CacheData {
        data: BTreeMap<String, Vec<String>>,
    },
    /// What a `SchemaValues` query's schema location allows, sorted.
    SchemaValues {
        values: Vec<String>,
    },
    Materials {
        materials: Vec<ResolvedMaterial>,
    },
    /// One answer path per requested reference, in request order; null for
    /// a reference no layer has.
    TextureFiles {
        paths: Vec<Option<String>>,
    },
    BlockTextures {
        textures: BlockTextureArray,
    },
    WorldBlocks {
        blocks: Box<crate::LayeredWorldBlocks>,
    },
    TranslationFiles {
        files: Vec<TranslationFile>,
    },
    TranslationLookup {
        key: String,
        entries: Vec<TranslationEntry>,
    },
    /// Definition targets at answer paths, project first.
    Definitions {
        locations: Vec<DefinitionLocation>,
    },
    BiomeTints {
        tints: BiomeTints,
    },
}

/// One way a material can look; a material with none draws solid faces that
/// show only their front.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub enum MaterialLook {
    /// Pixels are either there or not, by the texture's alpha.
    Cutout,
    /// Mixes with what is behind it, by the texture's alpha.
    Blended,
    /// When blended, brightens what is behind it instead.
    Additive,
    /// Faces show from behind, too.
    DoubleSided,
    /// Draws over what is in front of it.
    IgnoresDepth,
    /// The texture's alpha marks pixels that ignore lighting.
    Glows,
    /// Takes on the overlay color, as a hurt mob does.
    Overlay,
    /// The texture's alpha marks pixels that a color tints.
    ColorMask,
    /// Draws several textures over each other.
    Layered,
    /// Its texture moves.
    Scrolls,
    /// Shimmers like an enchanted item.
    Glint,
}

/// How an entity or particle material looks with everything it inherits; see
/// `salp_bedrock::materials`.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedMaterial {
    pub name: String,
    /// The materials it inherits from, nearest first, up to vanilla's.
    pub inherits: Vec<String>,
    /// The parent nothing defines, where the inheritance ends early.
    pub unknown_parent: Option<String>,
    /// Whether a project file defines it or something it inherits from.
    pub project: bool,
    pub looks: std::collections::BTreeSet<MaterialLook>,
}

/// How a block material takes its color from the biome (`tint_method`).
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
pub enum BiomeTintMethod {
    Grass,
    DefaultFoliage,
    BirchFoliage,
    EvergreenFoliage,
    DryFoliage,
    Water,
}

impl BiomeTintMethod {
    /// The method a `tint_method` value names, ignoring case; `none` and
    /// unknown values name none.
    pub fn parse(value: &str) -> Option<Self> {
        Some(match value.trim().to_ascii_lowercase().as_str() {
            "grass" => Self::Grass,
            "default_foliage" => Self::DefaultFoliage,
            "birch_foliage" => Self::BirchFoliage,
            "evergreen_foliage" => Self::EvergreenFoliage,
            "dry_foliage" => Self::DryFoliage,
            "water" => Self::Water,
            _ => return None,
        })
    }
}

/// What a biome tints through one texture: the terrain atlas keys naming
/// it, and the block materials that tint those keys.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BiomeTints {
    /// Terrain atlas keys whose textures name the image, project records
    /// first; a project record hides vanilla's of its key.
    pub atlas_keys: Vec<BiomeTintAtlasKey>,
    /// Block materials with a `tint_method` that draw one of `atlas_keys`.
    pub usages: Vec<BiomeTintUsage>,
}

/// A terrain atlas key and the answer path of its texture naming the
/// queried image (project-relative, or `__vanilla__/`).
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BiomeTintAtlasKey {
    pub key: String,
    pub texture: String,
}

/// One block material that tints an atlas key by biome.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BiomeTintUsage {
    pub block_identifier: String,
    /// The answer path of the block definition (project, or `__vanilla__/`).
    pub block_path: String,
    /// The material instance: `*`, a face, or the named instance a face uses.
    pub material_instance: String,
    pub atlas_key: String,
    /// The answer path of the atlas key's texture.
    pub texture_path: String,
    pub tint_method: BiomeTintMethod,
    /// JSON pointer of the material inside the block definition.
    pub source_pointer: String,
}

/// A definition target: an answer path (project-relative, or `__vanilla__/`)
/// and the range inside it, empty at the start for a whole-file target.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DefinitionLocation {
    pub path: String,
    pub range: TextRange,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticTextChange {
    pub path: String,
    pub expected_source: Option<String>,
    pub source: String,
}
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum SemanticResourceOperation {
    Rename { from: String, to: String },
    Create { path: String },
    Delete { path: String },
}
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticEditPlan {
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub revision: u64,
    pub title: String,
    pub changes: Vec<SemanticTextChange>,
    pub resources: Vec<SemanticResourceOperation>,
    pub coverage: String,
}
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticCodeAction {
    pub id: String,
    pub title: String,
    pub preferred: bool,
    pub plan: Option<SemanticEditPlan>,
    pub unavailable: Option<String>,
}
