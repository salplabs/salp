//! Vanilla behavior and resource packs from `Mojang/bedrock-samples`, pinned
//! to immutable revisions and cached persistently by the host.
//!
//! Paths are always canonical repository paths below `behavior_pack/` or
//! `resource_pack/`, in catalogs, feature groups and file reads alike.

use super::*;

/// The exact sample revision a catalog, feature group or file comes from.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct VanillaVersion {
    pub edition: MinecraftEdition,
    /// Game version the samples describe, e.g. `1.26.60.5`.
    pub version: String,
    /// Full commit SHA of the version's release tag.
    pub revision: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct VanillaCatalogFile {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional, type = "number"))]
    pub size: Option<u64>,
}

/// Every pack file of one cached release archive, in path order.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct VanillaCatalog {
    pub version: VanillaVersion,
    pub files: Vec<VanillaCatalogFile>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct VanillaCatalogRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub edition: Option<MinecraftEdition>,
    /// Game version; catalog reads use the newest installed release when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub version: Option<String>,
}

/// What an edition and version from settings resolve to on this device.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct VanillaStatus {
    /// The installed release the request selects: its version, else the newest
    /// installed release on its edition. Catalog reads use the same release.
    pub selected: Option<VanillaVersion>,
    /// Largest release ZIP the service installs, in bytes.
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub max_archive_bytes: u64,
}

/// A published release that includes a verified full archive.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct VanillaRelease {
    pub edition: MinecraftEdition,
    pub version: String,
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub bytes: u64,
    pub download_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct VanillaDownloadProgress {
    pub edition: MinecraftEdition,
    pub version: String,
    /// resolving, download, unpack, or ready. Archives stay compressed in storage.
    pub phase: String,
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub completed: u64,
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub total: u64,
}

/// Install an official full release ZIP downloaded through the browser.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct VanillaInstallRequest {
    /// The ZIP's filename, which names its release; the service verifies the
    /// bytes against that release's published digest.
    pub file_name: String,
    #[cfg_attr(feature = "typescript", ts(type = "Uint8Array"))]
    pub contents: Blob,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct VanillaPathRequest {
    pub version: VanillaVersion,
    pub path: String,
}

/// The features of one duplicable file type in a vanilla release.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct VanillaFeatureCatalogRequest {
    pub version: VanillaVersion,
    pub kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum VanillaResponse {
    Releases {
        releases: Vec<VanillaRelease>,
    },
    Progress {
        progress: Option<VanillaDownloadProgress>,
    },
    Catalog(VanillaCatalog),
    FeatureCatalog {
        entries: Vec<crate::FeatureCatalogEntry>,
    },
    File {
        #[cfg_attr(feature = "typescript", ts(type = "Uint8Array"))]
        bytes: Blob,
    },
    Status(VanillaStatus),
    Empty,
}
