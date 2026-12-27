//! Bedrock reference knowledge fetched live from public sources.
//!
//! Microsoft Learn's creator docs, the Bedrock Wiki, bedrock.dev and Mojang's
//! vanilla `bedrock-samples`. Nothing is bundled: hosts fetch on demand through
//! their HTTP capability and cache in memory. Agents and editors share it.

use super::*;

/// Where a documentation page comes from.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub enum DocSource {
    /// learn.microsoft.com/minecraft/creator
    Learn,
    /// wiki.bedrock.dev
    Wiki,
    /// bedrock.dev generated reference
    BedrockDev,
    /// The Blockbench Minecraft Style Guide (read-only; not a search source).
    Blockbench,
}

/// One search hit, with a snippet around the matching text.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DocResult {
    pub source: DocSource,
    pub title: String,
    pub url: String,
    pub snippet: String,
}

/// A documentation page as Markdown (or plain text for HTML-only sources).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DocPage {
    pub source: DocSource,
    pub title: String,
    pub url: String,
    pub markdown: String,
    pub truncated: bool,
}

/// A vanilla file matching an identifier, e.g. `behavior_pack/entities/bee.json`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct VanillaFile {
    pub path: String,
    /// The pack folder it lives in, e.g. `entities` or `entity`.
    pub kind: String,
    pub url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct VanillaText {
    pub path: String,
    pub url: String,
    pub text: String,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum KnowledgeRequest {
    /// Full-text search across Learn and the Bedrock Wiki.
    SearchDocs {
        query: String,
        #[cfg_attr(feature = "typescript", ts(optional))]
        limit: Option<u32>,
    },
    /// Read one page from an allowed documentation site.
    ReadDoc { url: String },
    /// Vanilla files for an identifier, plus the most relevant one's text.
    VanillaExample {
        identifier: String,
        #[cfg_attr(feature = "typescript", ts(optional))]
        edition: Option<MinecraftEdition>,
    },
    /// A vanilla texture (`.png` or `.tga`) by its `bedrock-samples` path, as a style reference.
    VanillaImage {
        path: String,
        #[cfg_attr(feature = "typescript", ts(optional))]
        edition: Option<MinecraftEdition>,
    },
    /// Read one vanilla file by its `bedrock-samples` path.
    ReadVanilla {
        path: String,
        #[cfg_attr(feature = "typescript", ts(optional))]
        edition: Option<MinecraftEdition>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum KnowledgeResponse {
    Docs {
        results: Vec<DocResult>,
    },
    Doc(DocPage),
    Vanilla {
        /// Game version the samples describe, from `version.json`.
        version: Option<String>,
        files: Vec<VanillaFile>,
        primary: Option<VanillaText>,
    },
    VanillaFile(VanillaText),
    VanillaImage {
        path: String,
        url: String,
        #[cfg_attr(feature = "typescript", ts(type = "Uint8Array"))]
        bytes: Blob,
    },
}
